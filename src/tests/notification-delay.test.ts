import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { QueueTransport } from "../center/queue-transport.ts";
import type { Message } from "../rooms/room-service.ts";

const keys = [
  "HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "CHAT_ROOM_STATE_DIR",
  "CHAT_ROOM_NOTIFICATION_DELAY_MS", "CHAT_ROOM_NOTIFICATION_JITTER_MS",
] as const;
const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const root = mkdtempSync(path.join(tmpdir(), "chat-room-notification-delay-"));
process.env.HOME = path.join(root, "home");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.XDG_STATE_HOME = path.join(root, "state");
process.env.CHAT_ROOM_STATE_DIR = path.join(root, "chat-room");

const [store, queue, notifierModule, delay, receiverState, inbox, receipts] = await Promise.all([
  import("../state/store.ts"),
  import("../center/queue.ts"),
  import("../runtime/plugin-notifications.ts"),
  import("../center/notification-delay.ts"),
  import("../state/receiver-state.ts"),
  import("../center/center-inbox.ts"),
  import("../agent/agent-receipts.ts"),
]);
const { closeReceiverState } = receiverState;
// Keep the defaults deterministic even when another test file configured the plugin.
delay.configureNotificationDelay({ notificationDelayMs: 0, notificationJitterMs: 2000 });

const pacing = (delayMs?: number, jitterMs?: number) => {
  const values: Array<[string, number | undefined]> = [
    ["CHAT_ROOM_NOTIFICATION_DELAY_MS", delayMs],
    ["CHAT_ROOM_NOTIFICATION_JITTER_MS", jitterMs],
  ];
  for (const [key, value] of values) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
};

type Seed = { text: string; recalled?: boolean };
async function fixture(seed: Seed[], opts: { name?: string; roomKind?: "group" | "direct" } = {}) {
  const roomID = `delay-${crypto.randomUUID()}`;
  const sessionID = `delay-session-${crypto.randomUUID()}`;
  const base = Date.now() - 60_000;
  const messages = seed.map((entry, index) => ({
    id: `${roomID}-m${index}`, roomId: roomID, senderId: "alice", senderSessionID: "alice-session",
    text: entry.text, createdAt: base + index,
    ...(entry.recalled ? { recalledAt: base + index + 1 } : {}),
  }));
  await store.writeState((service, registry) => {
    service.hydrate([{
      id: roomID, name: "delay room", ownerId: "alice", createdAt: 0,
      ...(opts.roomKind ? { kind: opts.roomKind } : {}), participants: new Map(), messages,
    }]);
    registry[roomID] = { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: opts.name ?? "agent",
      receiverOwnerID: "owner-1", membershipID: "membership-1", lastReadTs: 0,
    } };
  });
  return { roomID, sessionID, messages };
}

function transport(sent: string[]): QueueTransport {
  return {
    protocol: "v2", receiverOwnerID: "owner-1",
    promptQueue: async (sessionID, id, text, delivery) => {
      sent.push(text);
      return { id, sessionID, delivery };
    },
  };
}

function notifier(protocol: "v1" | "v2" = "v2") {
  return notifierModule.createNotifier({
    transport: () => ({ protocol }),
    bumpQueued: async (roomId, sessionID, ts) => {
      const bumped = await store.writeState((_service, registry) => {
        const entry = registry[roomId]?.[sessionID];
        if (!entry) return false;
        entry.lastQueuedTs = Math.max(entry.lastQueuedTs ?? 0, ts);
        return true;
      });
      queue.clearPendingAdmission(sessionID, roomId, ts);
      return bumped;
    },
  });
}

const batch = (roomID: string, messages: Message[]) => ({ roomId: roomID, roomName: "delay room", messages });

afterEach(() => pacing(0, 0));

afterAll(() => {
  delay.stopNotificationRetries();
  closeReceiverState();
  for (const key of keys) {
    const value = prior[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("notification pacing", () => {
  test("defaults to no fixed wait plus an inclusive 0-2000ms jitter sample", () => {
    pacing(undefined, undefined);
    const defaults = delay.notificationDelaySettings(process.env);
    expect(defaults).toEqual({ notificationDelayMs: 0, notificationJitterMs: 2000 });
    expect(delay.sampleNotificationWait(defaults, () => 0)).toBe(0);
    expect(delay.sampleNotificationWait(defaults, () => 0.5)).toBe(1000);
    expect(delay.sampleNotificationWait(defaults, () => 0.999999)).toBe(2000);

    pacing(1500, 2000);
    const fixed = delay.notificationDelaySettings(process.env);
    expect(delay.sampleNotificationWait(fixed, () => 0)).toBe(1500);
    expect(delay.sampleNotificationWait(fixed, () => 0.999999)).toBe(3500);

    pacing(0, 0);
    expect(delay.sampleNotificationWait(delay.notificationDelaySettings(process.env), () => 0.9)).toBe(0);
  });

  test("invalid pacing env values are rejected without echoing them", () => {
    for (const value of ["-1", "1.5", "1e3", "60001", "abc"]) {
      expect(() => delay.notificationDelaySettings({ CHAT_ROOM_NOTIFICATION_DELAY_MS: value }))
        .toThrow("CHAT_ROOM_NOTIFICATION_DELAY_MS must be an integer from 0 to 60000");
    }
    expect(delay.notificationDelaySettings({ CHAT_ROOM_NOTIFICATION_JITTER_MS: "  " }))
      .toEqual({ notificationDelayMs: 0, notificationJitterMs: 2000 });
  });

  test("zero settings deliver a plain notification immediately", async () => {
    pacing(0, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "routine update" }]);
    const sent: string[] = [];
    const result = await notifier().notifyTarget(sessionID, batch(roomID, messages), transport(sent));
    expect(result?.status).toBe(200);
    expect(sent).toHaveLength(1);
    // A delivered admission is cleared once the watermark is acknowledged.
    expect(queue.pendingAdmission(sessionID, roomID)).toBeUndefined();
  });

  test("a fixed wait holds a plain notification without cursor, receipt, or resampling", async () => {
    pacing(60_000, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "routine update" }]);
    const sent: string[] = [];
    const target = notifier();
    expect(await target.notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();
    expect(sent).toHaveLength(0);

    const pending = queue.pendingAdmission(sessionID, roomID);
    expect(pending?.state).toBe("pending");
    expect((await store.loadRegistry())[roomID]?.[sessionID]?.lastQueuedTs).toBeUndefined();
    expect(receiverState.receiptCandidates(
      sessionID, pending!.id, receipts.receiptDestination(""), "owner-1", Date.now(),
    )).toHaveLength(0);

    // A tick retries the same pending admission and must keep its sampled wait.
    expect(await target.notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(queue.pendingAdmission(sessionID, roomID)?.id).toBe(pending!.id);
  });

  test("a named mention cancels the remaining wait and merges the held prefix in order", async () => {
    pacing(60_000, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "routine update" }]);
    const sent: string[] = [];
    const target = notifier();
    expect(await target.notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();

    const mention = { ...messages[0]!, id: `${roomID}-mention`, text: "<at>@agent</at> please check", createdAt: messages[0]!.createdAt + 1 };
    await store.writeState((service) => { service.getRoom(roomID).messages.push(mention); });
    const started = Date.now();
    await target.notifyTarget(sessionID, batch(roomID, [...messages, mention]), transport(sent));

    // The unattempted held prefix is replaced by one merged, ordered batch.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`(chat_message_id=${messages[0]!.id}) routine update`);
    expect(sent[0]).toContain(`(chat_message_id=${mention.id}) <at>@agent</at> please check`);
    expect(sent[0]!.indexOf(messages[0]!.id)).toBeLessThan(sent[0]!.indexOf(mention.id));
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("an untagged direct-room message waits while a named @ in it bypasses", async () => {
    pacing(60_000, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "direct note" }], { roomKind: "direct" });
    const sent: string[] = [];
    expect(await notifier().notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect((await store.loadRegistry())[roomID]?.[sessionID]?.lastQueuedTs).toBeUndefined();

    const mention = { ...messages[0]!, id: `${roomID}-mention`, text: "<at>@agent</at> ping", createdAt: messages[0]!.createdAt + 1 };
    await store.writeState((service) => { service.getRoom(roomID).messages.push(mention); });
    await notifier().notifyTarget(sessionID, batch(roomID, [...messages, mention]), transport(sent));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`(chat_message_id=${messages[0]!.id}) direct note`);
    expect(sent[0]).toContain(`(chat_message_id=${mention.id}) <at>@agent</at> ping`);
  });

  test("an attempted admission keeps its ID and retry prompt before a later named @", async () => {
    pacing(0, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "routine update" }]);
    const sent: string[] = [];
    const ids: string[] = [];
    let attempts = 0;
    const target = notifier();
    const flaky: QueueTransport = {
      protocol: "v2", receiverOwnerID: "owner-1",
      promptQueue: async (sid, id, text, delivery) => {
        attempts++;
        if (attempts === 1) return undefined; // ambiguous: the host may have accepted it
        sent.push(text); ids.push(id);
        return { id, sessionID: sid, delivery };
      },
    };
    await target.notifyTarget(sessionID, batch(roomID, messages), flaky);
    const pending = queue.pendingAdmission(sessionID, roomID)!;
    expect(pending.state).toBe("pending");

    const mention = { ...messages[0]!, id: `${roomID}-mention`, text: "<at>@agent</at> check", createdAt: messages[0]!.createdAt + 1 };
    await store.writeState((service) => { service.getRoom(roomID).messages.push(mention); });
    await target.notifyTarget(sessionID, batch(roomID, [...messages, mention]), flaky);

    expect(sent[0]).toContain(`(chat_message_id=${messages[0]!.id}) routine update`);
    expect(sent[0]).not.toContain("check");
    expect(ids[0]).toBe(pending.id);
    for (let attempt = 0; attempt < 100 && sent.length < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(sent[1]).toContain(`(chat_message_id=${mention.id}) <at>@agent</at> check`);
    expect(ids[1]).not.toBe(ids[0]);
  });

  test("a local V1 retry shares the per-target queue with a fresh send", async () => {
    pacing(250, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "routine update" }]);
    await store.writeState((_service, registry) => {
      registry[roomID]![sessionID] = {
        serverUrl: "http://v1.invalid", apiPrefix: "", protocol: "v1", name: "agent", lastReadTs: 0,
      };
    });
    const sent: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { parts: Array<{ text: string }> };
      sent.push(body.parts[0]!.text);
      if (sent.length === 1) { entered(); await blocked; }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const target = notifier("v1");
    const mention = { ...messages[0]!, id: `${roomID}-mention`, text: "<at>@agent</at> check", createdAt: messages[0]!.createdAt + 1 };
    await store.writeState((service) => { service.getRoom(roomID).messages.push(mention); });
    try {
      await target.notifyRoom(roomID, "delay room", "sender", [messages[0]!]);
      const fresh = target.notifyRoom(roomID, "delay room", "sender", [...messages, mention]);
      await enteredGate;
      // Past the first sampled deadline: the timer must join the running target
      // queue instead of dispatching the same prefix a second time.
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(sent).toHaveLength(1);
      release();
      await fresh;
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(`(chat_message_id=${messages[0]!.id}) routine update`);
      expect(sent[0]).toContain(`(chat_message_id=${mention.id}) <at>@agent</at> check`);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  test("a broadcast stays behind the sampled wait", async () => {
    pacing(60_000, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "<at>@all</at> status update" }]);
    const sent: string[] = [];
    expect(await notifier().notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(queue.pendingAdmission(sessionID, roomID)?.state).toBe("pending");
  });

  test("a member named all still waits for a broadcast", async () => {
    pacing(60_000, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "<at>@all</at> status update" }], { name: "all" });
    const sent: string[] = [];
    expect(await notifier().notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  test("a recall during the wait drops the delivery without a receipt", async () => {
    pacing(60_000, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "routine update" }]);
    const sent: string[] = [];
    const target = notifier();
    await target.notifyTarget(sessionID, batch(roomID, messages), transport(sent));
    const pending = queue.pendingAdmission(sessionID, roomID)!;
    await store.writeState((service) => {
      service.getRoom(roomID).messages.find((message) => message.id === messages[0]!.id)!.recalledAt = Date.now();
    });

    expect(await target.notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(queue.pendingAdmission(sessionID, roomID)).toBeUndefined();
    expect(receiverState.receiptCandidates(
      sessionID, pending.id, receipts.receiptDestination(""), "owner-1", Date.now(),
    )).toHaveLength(0);
  });

  test("membership removal during the wait blocks the send and leaves the cursor alone", async () => {
    pacing(60_000, 0);
    const { roomID, sessionID, messages } = await fixture([{ text: "routine update" }]);
    const sent: string[] = [];
    const target = notifier();
    await target.notifyTarget(sessionID, batch(roomID, messages), transport(sent));
    await store.writeState((_service, registry) => { delete registry[roomID]![sessionID]; });

    expect(await target.notifyTarget(sessionID, batch(roomID, messages), transport(sent))).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect((await store.loadRegistry())[roomID]?.[sessionID]).toBeUndefined();
  });

  test("center inbox delays a broadcast and flushes a later named mention", async () => {
    pacing(60_000, 0);
    const opts = { center: "http://center.invalid", token: "test" };
    const roomID = `center-delay-${crypto.randomUUID()}`;
    const sessionID = `center-session-${crypto.randomUUID()}`;
    const prompts: string[] = [];
    let queuedTs = 0, queuedPosts = 0;
    const member = {
      name: "agent", protocol: "v2" as const, receiverOwnerID: "owner-1", roomKind: "group" as const,
      lastReadTs: 0, lastQueuedTs: 0, membershipID: "membership-1",
    };
    const page = [
      { id: `${roomID}-broadcast`, roomId: roomID, roomName: "center", senderId: "alice", text: "@all work", createdAt: 100, roomKind: "group" as const },
    ];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/registry")) return Response.json({ [sessionID]: { ...member, lastQueuedTs: queuedTs } });
      if (url.includes("/inbox")) {
        return Response.json({ items: page.filter((item) => item.createdAt > queuedTs), queuedTs: { [roomID]: queuedTs } });
      }
      if (url.includes("/queued") && init?.method === "POST") {
        queuedPosts++;
        queuedTs = Number((JSON.parse(String(init.body)) as { ts: number }).ts);
      }
      return Response.json({ ok: true });
    }) as typeof fetch;
    const target: QueueTransport = {
      protocol: "v2", receiverOwnerID: "owner-1",
      promptQueue: async (sid, id, text, delivery) => { prompts.push(text); return { id, sessionID: sid, delivery }; },
    };
    const mention = { ...page[0]!, id: `${roomID}-mention`, text: "<at>@agent</at> check", createdAt: 101 };
    try {
      await inbox.pushItemsToSession(opts, sessionID, page, target);
      expect(prompts).toHaveLength(0);
      expect(queuedPosts).toBe(0);

      page.push(mention);
      await inbox.pushItemsToSession(opts, sessionID, [...page], target);
      // The unattempted held broadcast is merged with the named @ into one prompt.
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("@all work");
      expect(prompts[0]).toContain("check");
      expect(queuedPosts).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  test("an inbox wait survives a lost timer and the next sweep delivers once due", async () => {
    pacing(40, 0);
    const opts = { center: "http://center.invalid", token: "test" };
    const roomID = `center-lost-${crypto.randomUUID()}`;
    const sessionID = `center-session-${crypto.randomUUID()}`;
    const prompts: string[] = [];
    const member = {
      name: "agent", protocol: "v2" as const, receiverOwnerID: "owner-1", roomKind: "group" as const,
      lastReadTs: 0, lastQueuedTs: 0, membershipID: "membership-1",
    };
    const item = { id: `${roomID}-note`, roomId: roomID, roomName: "center", senderId: "alice", text: "routine note", createdAt: 100, roomKind: "group" as const };
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/registry")) return Response.json({ [sessionID]: member });
      return Response.json({ ok: true });
    }) as typeof fetch;
    const target: QueueTransport = {
      protocol: "v2", receiverOwnerID: "owner-1",
      promptQueue: async (sid, id, text, delivery) => { prompts.push(text); return { id, sessionID: sid, delivery }; },
    };
    try {
      await inbox.pushItemsToSession(opts, sessionID, [item], target);
      expect(prompts).toHaveLength(0);
      delay.stopNotificationRetries(); // simulate a busy sweep dropping the timer
      await new Promise((resolve) => setTimeout(resolve, 60));
      await inbox.pushItemsToSession(opts, sessionID, [item], target);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(`(chat_message_id=${item.id}) routine note`);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  test("a timer firing during an in-flight inbox check dispatches after it", async () => {
    pacing(40, 0);
    const opts = { center: "http://center.invalid", token: "test" };
    const roomID = `center-busy-${crypto.randomUUID()}`;
    const sessionID = `center-session-${crypto.randomUUID()}`;
    const prompts: string[] = [];
    const member = {
      name: "agent", protocol: "v2" as const, receiverOwnerID: "owner-1", roomKind: "group" as const,
      lastReadTs: 0, lastQueuedTs: 0, membershipID: "membership-1",
    };
    const item = { id: `${roomID}-note`, roomId: roomID, roomName: "center", senderId: "alice", text: "routine note", createdAt: 100, roomKind: "group" as const };
    let inboxCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/inbox")) {
        inboxCalls++;
        if (inboxCalls === 2) {
          entered();
          await gate;
          return Response.json({ items: [], queuedTs: { [roomID]: 0 } });
        }
        return Response.json({ items: [item], queuedTs: { [roomID]: 0 } });
      }
      if (url.includes("/registry")) return Response.json({ [sessionID]: member });
      return Response.json({ ok: true });
    }) as typeof fetch;
    const target: QueueTransport = {
      protocol: "v2", receiverOwnerID: "owner-1",
      promptQueue: async (sid, id, text, delivery) => { prompts.push(text); return { id, sessionID: sid, delivery }; },
    };
    try {
      await inbox.checkCenterInbox(opts, sessionID, target);
      expect(prompts).toHaveLength(0);
      const busy = inbox.checkCenterInbox(opts, sessionID, target);
      await enteredGate;
      // Past the sampled deadline: the retry timer fires while this check holds the guard.
      await new Promise((resolve) => setTimeout(resolve, 70));
      release();
      await busy;
      for (let attempt = 0; attempt < 100 && prompts.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(`(chat_message_id=${item.id}) routine note`);
      expect(inboxCalls).toBeGreaterThanOrEqual(3);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(prompts).toHaveLength(1);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });
});
