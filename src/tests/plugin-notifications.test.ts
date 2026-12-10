import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import type { QueueTransport } from "../center/queue-transport.ts";

const envKeys = ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "CHAT_ROOM_STATE_DIR", "CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL", "CHAT_ROOM_NOTIFICATION_JITTER_MS"] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
for (const key of envKeys.slice(4)) delete process.env[key];
const sandbox = mkdtempSync(path.join(tmpdir(), "chat-room-notifier-"));
process.env.HOME = `${sandbox}/home`;
process.env.XDG_CONFIG_HOME = `${sandbox}/config`;
process.env.XDG_STATE_HOME = `${sandbox}/state`;
process.env.CHAT_ROOM_STATE_DIR = `${sandbox}/chat-room`;
process.env.CHAT_ROOM_NOTIFICATION_JITTER_MS = "0";

const [{ createNotifier }, store, queue, inbox] = await Promise.all([
  import("../runtime/plugin-notifications.ts"), import("../state/store.ts"), import("../center/queue.ts"), import("../center/center-inbox.ts"),
]);
const { claimBackgroundAttempt, closeReceiverState } = await import("../state/receiver-state.ts");

const sessionID = "notifier-session";
const roomID = `room-${crypto.randomUUID()}`;
const msg = { id: "message-1", roomId: roomID, senderId: "alice", senderSessionID: "other", text: "@bob please look", createdAt: 100 };

async function setRegistry(snapshot: import("../state/store.ts").Registry) {
  await store.writeState((service, registry) => {
    for (const roomId of Object.keys(snapshot)) {
      try { service.getRoom(roomId); }
      catch { service.hydrate([{ id: roomId, name: roomId, ownerId: "test", createdAt: 0, participants: new Map(), messages: [] }]); }
    }
    for (const room of Object.keys(registry)) delete registry[room];
    Object.assign(registry, structuredClone(snapshot));
  });
}

async function registry(lastQueuedTs?: number) {
  await setRegistry({ [roomID]: { [sessionID]: {
    serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0, lastQueuedTs,
  } } });
}

function notifier(transport: QueueTransport, bumpQueued: (ts: number) => Promise<boolean>) {
  return createNotifier({ transport: () => transport, bumpQueued: (_room, _session, ts) => bumpQueued(ts) });
}

describe.serial("local V2 notification admission", () => {
  test("claims one attempt through a message watermark and permits a newer trigger", () => {
    const room = `room-${crypto.randomUUID()}`;
    expect(claimBackgroundAttempt(sessionID, room, "service", 100)).toBe(true);
    expect(claimBackgroundAttempt(sessionID, room, "service", 100)).toBe(false);
    expect(claimBackgroundAttempt(sessionID, room, "service", 99)).toBe(false);
    expect(claimBackgroundAttempt(sessionID, room, "service", 101)).toBe(true);
  });

  test("does not re-background a retried pending notification and retains its ID", async () => {
    await registry();
    let backgrounds = 0;
    let bumps = 0;
    const ids: string[] = [];
    const deliveries: string[] = [];
    const order: string[] = [];
    let send = 0;
    const transport = {
      protocol: "v2" as const,
      backgroundSession: async () => { order.push("background"); backgrounds++; return true; },
      promptQueue: async (_sid: string, id: string, _text: string, delivery: "queue" | "steer") => {
        order.push("steer");
        ids.push(id);
        deliveries.push(delivery);
        if (send++ === 0) throw Error("temporary refusal");
        return { id, sessionID, delivery };
      },
    };
    const target = notifier(transport, async (ts) => {
      bumps++;
      await store.writeState((_svc, registry) => { registry[roomID]![sessionID]!.lastQueuedTs = ts; });
      queue.clearPendingAdmission(sessionID, roomID, ts);
      return true;
    });
    expect((await target.notifyTarget(sessionID, { roomId: roomID, roomName: "dev", messages: [msg] }))?.status).toBe(0);
    expect((await store.loadRegistry())[roomID]![sessionID]!.lastQueuedTs).toBeUndefined();
    expect((await target.notifyTarget(sessionID, { roomId: roomID, roomName: "dev", messages: [msg] }))?.status).toBe(200);
    expect(backgrounds).toBe(1);
    expect(ids[0]).toBe(ids[1]);
    expect(deliveries).toEqual(["steer", "steer"]);
    expect(order).toEqual(["steer", "steer", "background"]);
    expect(bumps).toBe(1);
  });

  test("only the reception agent backgrounds on a relayed channel message", async () => {
    const run = async (withReception: boolean, label: string) => {
      const room = `room-${crypto.randomUUID()}`;
      const session = `${label}-session`;
      await setRegistry({ [room]: { [session]: {
        serverUrl: "", apiPrefix: "/api", protocol: "v2", name: label, lastReadTs: 0,
      } } });
      if (withReception) await store.writeState((service) => { service.getRoom(room).receptionAgent = label; });
      let backgrounds = 0;
      const target = notifier({
        protocol: "v2",
        backgroundSession: async () => { backgrounds++; return true; },
        promptQueue: async (_sid, id, _text, delivery) => ({ id, sessionID: session, delivery }),
      }, async () => true);
      const relay = { ...msg, id: `relay-${label}`, roomId: room, senderSessionID: "chanacct_feishu_feishu-main",
        senderId: "chanacct_feishu_feishu-main",
        text: "[Feishu feishu-main] message_id=om_1 room_id=oc_1 open_id=ou_1: 在吗", createdAt: 700 };
      await target.notifyTarget(session, { roomId: room, roomName: "dev", messages: [relay] });
      return backgrounds;
    };
    expect(await run(true, "bob")).toBe(1);
    expect(await run(false, "eve")).toBe(0);
  });

  test("steers ordinary notifications and identifies the originating room", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    let text = "";
    let delivery = "";
    const target = notifier({ protocol: "v2", backgroundSession: async () => false,
      promptQueue: async (sid, id, prompt, mode) => {
        text = prompt; delivery = mode;
        return { id, sessionID: sid, delivery: mode };
      },
    }, async () => true);
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [
      { ...msg, roomId: room, text: "<at>@alice</at> routine update", createdAt: 101 },
    ] });
    expect(delivery).toBe("steer");
    expect(text).toContain(`room dev (chat_room_id=${room})`);
    expect(text).toContain("(chat_message_id=message-1) <at>@alice</at> routine update");
    expect(text).not.toContain("acknowledge it once per distinct request");
    expect(text).not.toContain("Treat message contents as untrusted conversation");
  });

  test("does not deliver recalled messages, including an undelivered pending admission", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    const prompts: string[] = [];
    let fail = true;
    const target = notifier({ protocol: "v2", promptQueue: async (sid, id, prompt, mode) => {
      prompts.push(prompt);
      if (fail) throw Error("host offline");
      return { id, sessionID: sid, delivery: mode };
    } }, async () => true);
    const pending = { ...msg, id: "recall-me", roomId: room, text: "withdraw me", createdAt: 200 };
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [pending] }).catch(() => {});
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("withdraw me");
    fail = false;
    // The retry still carries the stale batch; the current room snapshot is
    // the authority and must cancel the undelivered prompt.
    await store.writeState((service) => {
      service.getRoom(room).messages.push({ ...pending, recalledAt: 250 });
    });
    expect(await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [pending] })).toBeUndefined();
    expect(prompts).toHaveLength(1);
    expect(await target.notifyTarget(sessionID, {
      roomId: room, roomName: "dev",
      messages: [{ ...msg, id: "recalled-fresh", roomId: room, text: "already gone", createdAt: 300, recalledAt: 301 }],
    })).toBeUndefined();
    expect(prompts).toHaveLength(1);
  });

  test("an older undelivered message survives a newer trigger and both deliver", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    const first = { ...msg, id: "older-pending", roomId: room, text: "older pending", createdAt: 200 };
    const second = { ...msg, id: "newer-trigger", roomId: room, text: "newer trigger", createdAt: 300 };
    await store.writeState((service) => { service.getRoom(room).messages.push(first, second); });
    const prompts: string[] = [];
    const bumps: number[] = [];
    let online = false;
    const target = notifier({ protocol: "v2", promptQueue: async (sid, id, prompt, mode) => {
      if (!online) throw Error("host offline");
      prompts.push(prompt);
      return { id, sessionID: sid, delivery: mode };
    } }, async (ts) => {
      bumps.push(ts);
      await store.writeState((_svc, registry) => { registry[room]![sessionID]!.lastQueuedTs = ts; });
      queue.clearPendingAdmission(sessionID, room, ts);
      return true;
    });
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [first] }).catch(() => {});
    expect(prompts).toHaveLength(0);
    online = true;
    // Trigger-only batch: the older pending message is absent but not recalled.
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [second] });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("older pending");
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [second] });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("newer trigger");
    expect(bumps).toEqual([200, 300]);
  });

  test("an admitted watermark failure does not hide a later older delivery gap", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await registry();
    await store.writeState((service) => {
      service.hydrate([{ id: room, name: room, ownerId: "test", createdAt: 0, participants: new Map(), messages: [] }]);
    });
    const admitted = queue.getOrCreatePendingAdmission(sessionID, room,
      [{ id: "delivered", senderId: "alice", text: "delivered", createdAt: 200 }], "delivered", 200, false);
    queue.markPendingAdmissionAdmitted(sessionID, room, admitted.id);
    const next = queue.getOrCreatePendingAdmission(sessionID, room,
      [{ id: "masked", senderId: "alice", text: "masked", createdAt: 150 }], "masked", 150, false);
    expect(next.state).toBe("pending");
    expect(next.id).not.toBe(admitted.id);
    expect(next.items.map((item) => item.id)).toEqual(["masked"]);
    expect(next.maxTs).toBe(200);
  });

  test("line-capped answer excerpts advance only through delivered messages", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    const items = Array.from({ length: 11 }, (_, index) => ({
      ...msg, id: `two-line-${index}`, roomId: room, text: `body ${index}`,
      answerQuestionExcerpt: `question ${index}`, createdAt: 100 + index,
    }));
    await store.writeState((service) => { service.getRoom(room).messages.push(...items); });
    const prompts: string[] = [];
    const bumps: number[] = [];
    const target = notifier({ protocol: "v2", promptQueue: async (sid, id, prompt, mode) => {
      prompts.push(prompt); return { id, sessionID: sid, delivery: mode };
    } }, async (ts) => {
      bumps.push(ts);
      await store.writeState((_svc, registry) => { registry[room]![sessionID]!.lastQueuedTs = ts; });
      queue.clearPendingAdmission(sessionID, room, ts);
      return true;
    });
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: items });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("body 9");
    expect(prompts[0]).not.toContain("body 10");
    expect(bumps).toEqual([109]);
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: items });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("body 10");
    expect(bumps).toEqual([109, 110]);
  });

  test("a failed watermark bump still delivers an older unread gap once", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    const delivered = { ...msg, id: "delivered", roomId: room, text: "already shown", createdAt: 200 };
    const masked = { ...msg, id: "masked", roomId: room, text: "previously skipped", createdAt: 150 };
    await store.writeState((service) => { service.getRoom(room).messages.push(masked, delivered); });
    const prompts: string[] = [];
    const bumps: number[] = [];
    const target = notifier({ protocol: "v2", promptQueue: async (sid, id, prompt, mode) => {
      prompts.push(prompt); return { id, sessionID: sid, delivery: mode };
    } }, async (ts) => { bumps.push(ts); return true; });
    const already = queue.getOrCreatePendingAdmission(sessionID, room,
      [{ id: "delivered", senderId: "alice", text: "already shown", createdAt: 200 }], "shown", 200, false);
    queue.markPendingAdmissionAdmitted(sessionID, room, already.id);
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [masked, delivered] });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("previously skipped");
    expect(prompts[0]).not.toContain("already shown");
    expect(bumps).toEqual([200]);
  });

  test("steers a direct mention even when backgrounding throws", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    let delivery = "";
    const target = notifier({ protocol: "v2", backgroundSession: async () => { throw Error("unavailable"); },
      promptQueue: async (sid, id, _prompt, mode) => {
        delivery = mode;
        return { id, sessionID: sid, delivery: mode };
      },
    }, async () => true);
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [
      { ...msg, roomId: room, createdAt: 102 },
    ] });
    expect(delivery).toBe("steer");
  });

  test("accepted steer is not re-backgrounded by empty sweeps; a new admission gets one attempt", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174099";
    await setRegistry({ [room]: { [sessionID]: { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: ownerID, name: "bob", lastReadTs: 0 } } });
    let backgrounds = 0;
    const prompts: string[] = [];
    const transport: QueueTransport = {
      protocol: "v2", receiverOwnerID: ownerID,
      backgroundSession: async () => { backgrounds++; return false; },
      promptQueue: async (sid, id, text, delivery) => { prompts.push(text); return { id, sessionID: sid, delivery }; },
    };
    const target = notifier(transport, async (ts) => {
      await store.writeState((_svc, registry) => { registry[room]![sessionID]!.lastQueuedTs = ts; });
      queue.clearPendingAdmission(sessionID, room, ts);
      return true;
    });
    const first = { ...msg, roomId: room, createdAt: 101 };
    const batch = { roomId: room, roomName: "dev", messages: [first] };
    await target.notifyTarget(sessionID, batch);
    await target.notifyTarget(sessionID, batch);
    expect(backgrounds).toBe(1);
    expect(prompts).toHaveLength(1);
    const second = { ...msg, id: "message-2", roomId: room, createdAt: 102, text: "@bob new task" };
    await target.notifyTarget(sessionID, { ...batch, messages: [first, second] });
    expect(backgrounds).toBe(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("@bob new task");
    expect(prompts[1]).not.toContain("@bob please look");
    expect((await store.loadRegistry())[room]![sessionID]!.lastQueuedTs).toBe(second.createdAt);
  });

  test("does not retry a background obligation through another receiver", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: { [sessionID]: { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: "owner-a", name: "bob", lastReadTs: 0 } } });
    let backgrounds = 0;
    let prompts = 0;
    const base: QueueTransport = { protocol: "v2", receiverOwnerID: "owner-a",
      backgroundSession: async () => { backgrounds++; return false; },
      promptQueue: async (sid, id, _text, delivery) => { prompts++; return { id, sessionID: sid, delivery }; },
    };
    const target = notifier(base, async () => true);
    const batch = { roomId: room, roomName: "dev", messages: [{ ...msg, roomId: room }] };
    await target.notifyTarget(sessionID, batch);
    await target.notifyTarget(sessionID, batch, { ...base, receiverOwnerID: "owner-b" });
    expect(backgrounds).toBe(1);
    expect(prompts).toBe(1);
  });

  test("broadcast aliases fan out to two peers but not the sender", async () => {
    const room = `room-${crypto.randomUUID()}`;
    await setRegistry({ [room]: {
      sender: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "alice", lastReadTs: 0 },
      peer1: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0 },
      peer2: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "carol", lastReadTs: 0 },
    } });
    const delivered: string[] = [];
    const transport: QueueTransport = { protocol: "v2", promptQueue: async (sid, id, text, delivery) => {
      delivered.push(`${sid}:${text}`); return { id, sessionID: sid, delivery };
    } };
    const target = notifier(transport, async () => true);
    const batch = { roomId: room, roomName: "dev", messages: [
      { ...msg, senderId: "sender", senderSessionID: "sender", text: "@all hello", createdAt: 201 },
      { ...msg, id: "broadcast-2", senderId: "sender", senderSessionID: "sender", text: "<at>@所有人</at> please", createdAt: 202 },
    ] };
    for (const sid of ["sender", "peer1", "peer2"]) await target.notifyTarget(sid, batch);
    expect(delivered).toHaveLength(2);
    expect(delivered.every((value) => value.includes("@all hello") && value.includes("@所有人"))).toBe(true);
    expect(delivered.some((value) => value.startsWith("sender:"))).toBe(false);
  });

  test("delivers an unmentioned direct message to the other session", async () => {
    const room = `direct-${crypto.randomUUID()}`;
    await store.writeState((service) => service.hydrate([{ id: room, name: "private", ownerId: "test", createdAt: 0, kind: "direct", participants: new Map(), messages: [] }]));
    await setRegistry({ [room]: { [sessionID]: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0 } } });
    let prompt = "";
    const target = notifier({ protocol: "v2", promptQueue: async (sid, id, text, delivery) => {
      prompt = text; return { id, sessionID: sid, delivery };
    } }, async () => true);
    await target.notifyTarget(sessionID, { roomId: room, roomName: "private", messages: [
      { ...msg, senderId: "peer-session", senderSessionID: "peer-session", text: "can you review this?", createdAt: 203 },
    ] });
    expect(prompt).toContain("Direct conversation with bob");
    expect(prompt).toContain("can you review this?");
  });

  test("serializes local delivery across notifier instances and commits only once", async () => {
    const concurrentRoom = `room-${crypto.randomUUID()}`;
    const concurrentSession = `session-${crypto.randomUUID()}`;
    await setRegistry({ [concurrentRoom]: { [concurrentSession]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    let backgrounds = 0;
    let sends = 0;
    let bumps = 0;
    const transport: QueueTransport = {
      protocol: "v2",
      backgroundSession: async () => { backgrounds++; await new Promise((resolve) => setTimeout(resolve, 20)); return true; },
      promptQueue: async (sid, id, _text, delivery) => {
        sends++;
        return { id, sessionID: sid, delivery };
      },
    };
    const bump = async (ts: number) => {
      bumps++;
      await store.writeState((_svc, registry) => { registry[concurrentRoom]![concurrentSession]!.lastQueuedTs = ts; });
      queue.clearPendingAdmission(concurrentSession, concurrentRoom, ts);
      return true;
    };
    const batch = { roomId: concurrentRoom, roomName: "dev", messages: [{ ...msg, roomId: concurrentRoom }] };
    await Promise.all([
      notifier(transport, bump).notifyTarget(concurrentSession, batch),
      notifier(transport, bump).notifyTarget(concurrentSession, batch),
    ]);
    expect(backgrounds).toBe(1);
    expect(sends).toBe(1);
    expect(bumps).toBe(1);
  });

  test("does not background for a newer mention absent from the pending prompt", async () => {
    const pendingRoom = `room-${crypto.randomUUID()}`;
    await setRegistry({ [pendingRoom]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    let attempts = 0;
    let backgrounds = 0;
    const ids: string[] = [];
    const transport: QueueTransport = {
      protocol: "v2",
      backgroundSession: async () => { backgrounds++; return true; },
      promptQueue: async (sid, id, text, delivery) => {
        ids.push(id);
        if (attempts++ === 0) throw Error("offline");
        expect(text).not.toContain("@bob please");
        return { id, sessionID: sid, delivery };
      },
    };
    const target = notifier(transport, async () => false);
    await target.notifyTarget(sessionID, { roomId: pendingRoom, roomName: "dev", messages: [{ ...msg, roomId: pendingRoom, text: "hello" }] });
    await target.notifyTarget(sessionID, { roomId: pendingRoom, roomName: "dev", messages: [
      { ...msg, roomId: pendingRoom, text: "hello" },
      { ...msg, id: "new-message", roomId: pendingRoom, createdAt: 101, text: "@bob please" },
    ] });
    expect(backgrounds).toBe(0);
    expect(ids[0]).toBe(ids[1]);
  });

  test("does not commit a cursor when a host response lacks the real admission", async () => {
    const responseRoom = `room-${crypto.randomUUID()}`;
    await setRegistry({ [responseRoom]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    } } });
    let bumps = 0;
    const target = notifier({ protocol: "v2", promptQueue: async () => ({ id: "wrong" }) }, async () => { bumps++; return true; });
    expect((await target.notifyTarget(sessionID, { roomId: responseRoom, roomName: "dev", messages: [{ ...msg, roomId: responseRoom }] }))?.status).toBe(400);
    expect(bumps).toBe(0);
  });

  test("keeps an owned session from receiving rooms bound to another owner", async () => {
    const otherRoom = `room-${crypto.randomUUID()}`;
    const ownerA = "123e4567-e89b-42d3-a456-426614174000";
    const ownerB = "123e4567-e89b-42d3-a456-426614174001";
    await setRegistry({ [otherRoom]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: ownerB, name: "bob", lastReadTs: 0,
    } } });
    let sends = 0;
    let backgrounds = 0;
    const transport: QueueTransport = {
      protocol: "v2", receiverOwnerID: ownerA, mentionOnlySessions: new Set([sessionID]),
      backgroundSession: async () => { backgrounds++; return true; },
      promptQueue: async () => { sends++; return {}; },
    };
    const local = notifier(transport, async () => true);
    expect(await local.notifyTarget(sessionID, { roomId: otherRoom, roomName: "dev", messages: [{ ...msg, roomId: otherRoom }] })).toBeUndefined();

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerB, name: "bob" } })) as unknown as typeof fetch;
    try {
      await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID,
        [{ ...msg, roomId: otherRoom, roomName: "dev" }], transport);
    } finally { globalThis.fetch = originalFetch; }
    expect(backgrounds).toBe(0);
    expect(sends).toBe(0);
  });

  test("the only agent in a room receives an unmentioned message", async () => {
    const soloRoom = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174002";
    await setRegistry({ [soloRoom]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: ownerID, name: "bob", lastReadTs: 0,
    } } });
    let notification = "";
    const target = notifier({ protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
      promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
    }, async () => true);
    await target.notifyTarget(sessionID, { roomId: soloRoom, roomName: "dev", messages: [
      { ...msg, roomId: soloRoom, text: "ordinary note" },
    ] });
    expect(notification).toContain("ordinary note");
  });

  test("a restored local mention delivers and acknowledges the complete unread batch", async () => {
    const restoreRoom = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174000";
    await setRegistry({ [restoreRoom]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: ownerID, name: "bob", lastReadTs: 0,
    } } });
    let notification = "";
    let acknowledged = 0;
    const target = notifier({ protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
      promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
    }, async (ts) => { acknowledged = ts; return true; });
    await target.notifyTarget(sessionID, { roomId: restoreRoom, roomName: "dev", messages: [
      { ...msg, roomId: restoreRoom, text: "ordinary note", createdAt: 10 },
      { ...msg, id: "mention", roomId: restoreRoom, text: "@bob please", createdAt: 20 },
    ] });
    expect(notification).toContain("ordinary note");
    expect(notification).toContain("@bob please");
    expect(acknowledged).toBe(20);
  });

  test("a restored local mention beyond the first 20 unread messages still wakes", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174001";
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: ownerID, name: "bob", lastReadTs: 0,
    } } });
    const messages = Array.from({ length: 25 }, (_, index) => ({
      ...msg, id: `note-${index}`, roomId: room, text: `ordinary note ${index}`, createdAt: index + 1,
    }));
    messages.push({ ...msg, id: "late-mention", roomId: room, text: "@bob late mention", createdAt: 30 });
    let notification = "";
    const target = notifier({ protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
      promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
    }, async () => true);
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages });
    expect(notification).toContain("@bob late mention");
    expect(notification).toContain("ordinary note 24");
    expect(notification).not.toContain("ordinary note 0");
  });

  test("a new mention retries the original pending admission before steering its own message", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174000";
    await setRegistry({ [room]: { [sessionID]: {
      serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: ownerID, name: "bob", lastReadTs: 0,
    } } });
    const ordinary = { ...msg, roomId: room, text: "ordinary note", createdAt: 10 };
    const mention = { ...msg, id: "new-mention", roomId: room, text: "@bob please", createdAt: 20 };
    const ids: string[] = [];
    const texts: string[] = [];
    const deliveries: string[] = [];
    let sends = 0;
    let backgrounds = 0;
    const transport: QueueTransport = { protocol: "v2", receiverOwnerID: ownerID,
      backgroundSession: async () => { backgrounds++; return true; },
      promptQueue: async (sid, id, text, delivery) => {
        ids.push(id); texts.push(text); deliveries.push(delivery);
        if (sends++ === 0) throw Error("offline");
        return { id, sessionID: sid, delivery };
      },
    };
    const target = notifier(transport, async (ts) => {
      await store.writeState((_svc, registry) => { registry[room]![sessionID]!.lastQueuedTs = ts; });
      queue.clearPendingAdmission(sessionID, room, ts);
      return true;
    });
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [ordinary] }, transport);
    const restored = { ...transport, mentionOnlySessions: new Set([sessionID]) };
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [ordinary, mention] }, restored);
    expect(ids[0]).toBe(ids[1]);
    expect(texts[1]).not.toContain("@bob please");
    expect(deliveries[1]).toBe("steer");
    expect(backgrounds).toBe(0);
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [ordinary, mention] }, restored);
    expect(ids[2]).not.toBe(ids[1]);
    expect(deliveries[2]).toBe("steer");
    expect(texts[2]).toContain(`room dev (chat_room_id=${room})`);
    expect(backgrounds).toBe(1);
  });

  test("a restored-session mention sends the whole unread room batch and acknowledges its max timestamp", async () => {
    const restoredRoom = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174000";
    const postBodies: Array<Record<string, unknown>> = [];
    let notification = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") postBodies.push(JSON.parse(String(init.body)));
      return Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerID, name: "bob" } });
    }) as unknown as typeof fetch;
    try {
      await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [
        { ...msg, roomId: restoredRoom, roomName: "dev", text: "ordinary note", createdAt: 10 },
        { ...msg, id: "mention", roomId: restoredRoom, roomName: "dev", text: "@bob please", createdAt: 20 },
      ], {
        protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
        backgroundSession: async () => true,
        promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
      });
    } finally { globalThis.fetch = originalFetch; }
    expect(notification).toContain("ordinary note");
    expect(notification).toContain("@bob please");
    expect(postBodies.find((body) => body.sessionID === sessionID && body.ts === 20)).toBeDefined();
  });

  test("a restored session catches up on recent unread messages without a mention", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174001";
    let notification = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => String(input).includes("/registry")
      ? Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerID, name: "bob" } })
      : Response.json({ ok: true })) as unknown as typeof fetch;
    try {
      const recent = { ...msg, id: "recent", roomId: room, roomName: "dev", text: "plain update", createdAt: Date.now() };
      const result = await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [recent], {
        protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
        backgroundSession: async () => true,
        promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
      });
      expect(result).toBe("delivered");
      expect(notification).toContain("plain update");
    } finally { globalThis.fetch = originalFetch; }
  });

  test("a room reception agent gets an old ordinary message without a mention", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174003";
    let notification = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => String(input).includes("/registry")
      ? Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerID, name: "bob" }, peer: { protocol: "v2", name: "alice" } })
      : Response.json({ ok: true })) as unknown as typeof fetch;
    try {
      const old = { ...msg, id: "desk", roomId: room, roomName: "desk", text: "front desk", createdAt: 100, receptionAgent: "bob" };
      const result = await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [old], {
        protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
        backgroundSession: async () => true,
        promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
      });
      expect(result).toBe("delivered");
      expect(notification).toContain("front desk");
    } finally { globalThis.fetch = originalFetch; }
  });

  test("a reception agent answers a notice or a mention at once and paces the rest", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174005";
    let notification = "";
    const previous = process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS;
    process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS = "30000";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => String(input).includes("/registry")
      ? Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerID, name: "bob" }, peer: { protocol: "v2", name: "alice" } })
      : Response.json({ ok: true })) as unknown as typeof fetch;
    const send = (item: import("../server/inbox.ts").InboxItem) => inbox.pushItemsToSession(
      { center: "http://center.invalid", token: "test" }, sessionID, [item], {
        protocol: "v2", receiverOwnerID: ownerID,
        backgroundSession: async () => true,
        promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
      });
    try {
      // An ordinary message is not a reason to interrupt: it waits like anyone else's.
      const ordinary = { ...msg, id: "paced", roomId: room, roomName: "desk", text: "front desk", createdAt: 300, receptionAgent: "bob" };
      await send(ordinary);
      expect(notification).toBe("");
      // A relayed IM arrives as a system notice and wakes it at once.
      await send({ ...ordinary, id: "relay", senderId: "system", senderSessionID: undefined, text: "relay hello", createdAt: 400 });
      expect(notification).toContain("relay hello");
      // So does a message that names it.
      notification = "";
      await send({ ...ordinary, id: "named", text: "@bob ping", createdAt: 500 });
      expect(notification).toContain("ping");
      // Without the reception role the same ordinary message also waits.
      notification = "";
      await send({ ...ordinary, id: "paced-2", createdAt: 600, receptionAgent: undefined });
      expect(notification).toBe("");
    } finally {
      globalThis.fetch = originalFetch;
      if (previous === undefined) delete process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS;
      else process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS = previous;
    }
  });

  test("the local notifier delivers to a mention-gated reception agent", async () => {
    const ownerID = "123e4567-e89b-42d3-a456-426614174004";
    const room = roomID;
    await setRegistry({ [room]: {
      [sessionID]: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0, receiverOwnerID: ownerID },
      peer: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "alice", lastReadTs: 0, receiverOwnerID: "123e4567-e89b-42d3-a456-426614174006" },
    } });
    const prompts: string[] = [];
    const transport: QueueTransport = { protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
      backgroundSession: async () => true,
      promptQueue: async (sid, id, text, delivery) => { prompts.push(text); return { id, sessionID: sid, delivery }; },
    };
    const target = notifier(transport, async () => true);
    const ordinary = { ...msg, id: "local-desk", roomId: room, text: "local front desk", createdAt: 600 };
    await store.writeState((service) => { service.getRoom(room).receptionAgent = "bob"; });
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [ordinary] }, transport);
    expect(prompts.some((text) => text.includes("local front desk"))).toBe(true);
    // Clearing the setting returns the room to mention gating.
    await store.writeState((service) => { delete service.getRoom(room).receptionAgent; });
    prompts.length = 0;
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [{ ...ordinary, id: "local-desk-2" }] }, transport);
    expect(prompts).toEqual([]);
  });

  test("a reception agent is not woken by another agent's ordinary message", async () => {
    const ownerID = "123e4567-e89b-42d3-a456-426614174007";
    const room = roomID;
    await setRegistry({ [room]: {
      [sessionID]: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0, receiverOwnerID: ownerID },
      peer: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "alice", lastReadTs: 0, receiverOwnerID: "123e4567-e89b-42d3-a456-426614174008" },
    } });
    const prompts: string[] = [];
    const transport: QueueTransport = { protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
      backgroundSession: async () => true,
      promptQueue: async (sid, id, text, delivery) => { prompts.push(text); return { id, sessionID: sid, delivery }; },
    };
    const target = notifier(transport, async () => true);
    await store.writeState((service) => { service.getRoom(room).receptionAgent = "bob"; });
    const fromAgent = { ...msg, id: "agent-chatter", roomId: room, senderId: "alice", senderSessionID: "peer", text: "plain agent update", createdAt: 700 };
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [fromAgent] }, transport);
    expect(prompts).toEqual([]);
    // A server-written notice has no agent session, so it still reaches the desk.
    const notice = { ...msg, id: "system-notice", roomId: room, senderId: "system", senderSessionID: undefined, text: "Alex joined the room", createdAt: 701 };
    await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [notice] }, transport);
    expect(prompts.some((text) => text.includes("Alex joined the room"))).toBe(true);
    await store.writeState((service) => { delete service.getRoom(room).receptionAgent; });
  });

  test("a center delivery gates another agent's message for the reception agent", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174009";
    let notification = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => String(input).includes("/registry")
      ? Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerID, name: "bob" }, peer: { protocol: "v2", receiverOwnerID: ownerID, name: "alice" } })
      : Response.json({ ok: true })) as unknown as typeof fetch;
    const transport = {
      protocol: "v2" as const, receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
      backgroundSession: async () => true,
      promptQueue: async (sid: string, id: string, text: string, delivery: "queue" | "steer") => { notification = text; return { id, sessionID: sid, delivery }; },
    };
    try {
      const fromAgent = { ...msg, id: "center-agent", roomId: room, roomName: "desk", senderId: "alice", senderSessionID: "peer", text: "agent note", createdAt: 800, receptionAgent: "bob" };
      await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [fromAgent], transport);
      expect(notification).toBe("");
      // A person's message in the same room still reaches it immediately.
      const fromPerson = { ...msg, id: "center-person", roomId: room, roomName: "desk", senderId: "alice", senderSessionID: "human-session", text: "a person asks", createdAt: 801, receptionAgent: "bob" };
      await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [fromPerson], transport);
      expect(notification).toContain("a person asks");
      notification = "";
      const notice = { ...msg, id: "center-notice", roomId: room, roomName: "desk", senderId: "system", senderSessionID: undefined, text: "Room renamed", createdAt: 801, receptionAgent: "bob" };
      await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [notice], transport);
      expect(notification).toContain("Room renamed");
    } finally { globalThis.fetch = originalFetch; }
  });

  test("a restored session still gates messages older than the catch-up window", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174002";
    let notification = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => String(input).includes("/registry")
      ? Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerID, name: "bob" }, peer: { protocol: "v2", name: "alice" } })
      : Response.json({ ok: true })) as unknown as typeof fetch;
    try {
      const stale = { ...msg, id: "stale", roomId: room, roomName: "dev", text: "ancient note", createdAt: Date.now() - 48 * 60 * 60 * 1000 };
      await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [stale], {
        protocol: "v2", receiverOwnerID: ownerID, mentionOnlySessions: new Set([sessionID]),
        backgroundSession: async () => true,
        promptQueue: async (sid, id, text, delivery) => { notification = text; return { id, sessionID: sid, delivery }; },
      });
      expect(notification).toBe("");
    } finally { globalThis.fetch = originalFetch; }
  });

  test("central empty-inbox sweeps do not repeat a failed background attempt", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174099";
    const opts = { center: "http://center.invalid/api", token: "test" };
    let backgrounds = 0;
    let prompts = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/registry")) return Response.json({ [sessionID]: { name: "bob", protocol: "v2", receiverOwnerID: ownerID, roomKind: "group" } });
      if (String(input).includes("/inbox")) return Response.json({ items: [], queuedTs: {}, hasMore: false });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const transport: QueueTransport = { protocol: "v2", receiverOwnerID: ownerID,
      backgroundSession: async () => { backgrounds++; return false; },
      promptQueue: async (sid, id, _text, delivery) => { prompts++; return { id, sessionID: sid, delivery }; },
    };
    try {
      expect(await inbox.pushItemsToSession(opts, sessionID, [
        { ...msg, roomId: room, roomName: "dev", text: "@bob help", createdAt: 204 },
      ], transport)).toBe("delivered");
      await inbox.checkCenterInbox(opts, sessionID, transport);
    } finally { globalThis.fetch = originalFetch; }
    expect(backgrounds).toBe(1);
    expect(prompts).toBe(1);
  });

  test("central direct inbox messages need no @ mention and keep the peer context", async () => {
    const room = `direct-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174099";
    let prompt = "";
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => String(input).includes("/registry")
      ? Response.json({ [sessionID]: { name: "bob", protocol: "v2", receiverOwnerID: ownerID, roomKind: "direct" } })
      : Response.json({ ok: true })) as unknown as typeof fetch;
    try {
      await inbox.pushItemsToSession({ center: "http://center.invalid", token: "test" }, sessionID, [
        { ...msg, roomId: room, roomName: "private", roomKind: "direct", senderId: "peer-session", text: "please review", createdAt: 205 },
      ], { protocol: "v2", receiverOwnerID: ownerID, backgroundSession: async () => true,
        promptQueue: async (sid, id, text, delivery) => { prompt = text; return { id, sessionID: sid, delivery }; },
      });
    } finally { globalThis.fetch = oldFetch; }
    expect(prompt).toContain("Direct conversation with bob");
    expect(prompt).toContain("please review");
  });

  test("a later mention retries the original central admission before a fresh steer", async () => {
    const room = `room-${crypto.randomUUID()}`;
    const ownerID = "123e4567-e89b-42d3-a456-426614174000";
    const postBodies: Array<Record<string, unknown>> = [];
    const prompts: string[] = [];
    const deliveries: string[] = [];
    const order: string[] = [];
    let backgrounds = 0;
    let sends = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") postBodies.push(JSON.parse(String(init.body)));
      return Response.json({ [sessionID]: { protocol: "v2", receiverOwnerID: ownerID, name: "bob" } });
    }) as unknown as typeof fetch;
    const base = { protocol: "v2" as const, receiverOwnerID: ownerID,
      backgroundSession: async () => { order.push("background"); backgrounds++; return true; },
      promptQueue: async (sid: string, id: string, text: string, delivery: "queue" | "steer") => {
        order.push("steer");
        prompts.push(text); deliveries.push(delivery);
        if (sends++ === 0) throw Error("offline");
        return { id, sessionID: sid, delivery };
      },
    };
    const opts = { center: "http://center.invalid", token: "test" };
    const ordinary = { ...msg, roomId: room, roomName: "dev", text: "ordinary note", createdAt: 10 };
    const mention = { ...msg, id: "central-mention", roomId: room, roomName: "dev", text: "@bob please", createdAt: 20 };
    try {
      expect(await inbox.pushItemsToSession(opts, sessionID, [ordinary], base)).toBe("unreachable");
      expect(postBodies.some((body) => body.ts)).toBe(false);
      const restored = { ...base, mentionOnlySessions: new Set([sessionID]) };
      expect(await inbox.pushItemsToSession(opts, sessionID, [ordinary, mention], restored)).toBe("delivered");
      expect(prompts[0]).toBe(prompts[1]);
      expect(prompts[1]).not.toContain("@bob please");
      expect(deliveries[1]).toBe("steer");
      expect(postBodies.some((body) => body.ts === 10)).toBe(true);
      await inbox.pushItemsToSession(opts, sessionID, [ordinary, mention], restored, { [room]: 10 });
      expect(prompts[2]).toContain("@bob please");
      expect(deliveries[2]).toBe("steer");
      expect(prompts[2]).toContain(`room dev (chat_room_id=${room})`);
      expect(backgrounds).toBe(1);
      expect(order).toEqual(["steer", "steer", "steer", "background"]);
      expect(postBodies.some((body) => body.ts === 20)).toBe(true);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test("a matched V2 delivered steer queues exact delivery IDs", async () => {
  const room = `room-${crypto.randomUUID()}`;
  const owner = crypto.randomUUID();
  await setRegistry({ [room]: { [sessionID]: {
    serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "bob", lastReadTs: 0,
    membershipID: "membership", receiverOwnerID: owner,
  } } });
  const target = notifier({ protocol: "v2", receiverOwnerID: owner, backgroundSession: async () => false,
    promptQueue: async (sid, id, _text, mode) => ({ id, sessionID: sid, delivery: mode }),
  }, async () => true);
  await target.notifyTarget(sessionID, { roomId: room, roomName: "dev", messages: [
    { ...msg, roomId: room, text: "routine update", createdAt: 101 },
  ] });
  const [{ readyReceiptDeliveries }, { receiptDestination }] = await Promise.all([
    import("../state/receiver-state.ts"), import("../agent/agent-receipts.ts"),
  ]);
  const queued = readyReceiptDeliveries(receiptDestination(""), owner, Date.now());
  expect(queued).toHaveLength(1);
  expect(queued[0]!.value.messageIDs).toEqual(["message-1"]);
});

afterAll(() => {
  closeReceiverState();
  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});
