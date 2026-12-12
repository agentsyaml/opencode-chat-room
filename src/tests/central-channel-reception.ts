import { hostname } from "node:os";
import { expect } from "bun:test";
import { default as server } from "../../src/server/chat-server";
import * as store from "../state/store.ts";
import { checkCenterInbox, RESTORE_CATCH_UP_MS } from "../center/center-inbox.ts";
import * as queue from "../center/queue.ts";

const opts = { center: "http://center.invalid", token: "receiver-test-token" };

// Route the receiver's fetch calls into the in-process server, never the network.
function routeFetchInProcess(): () => void {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    server.fetch(new Request(String(input), init))) as unknown as typeof fetch;
  return () => { globalThis.fetch = previous; };
}

type Prompt = (sessionID: string, id: string, text: string, delivery: "queue" | "steer") =>
  Promise<{ id: string; sessionID: string; delivery: "queue" | "steer" }>;

// Fixture: a room with a reception agent, an ordinary member and a Channel
// account. The channel message is older than the 24h restore window so the
// mention gate (not catch-up) decides the ordinary member; it carries no @.
export async function assertCentralChannelReception(ownerID: string, delayMs: number, label: string) {
  const previousDelay = process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS;
  process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS = String(delayMs);
  const reception = `${label}-reception`, ordinary = `${label}-ordinary`;
  const oldTs = Date.now() - RESTORE_CATCH_UP_MS - 10 * 60_000;
  const { roomID } = await store.writeState((service, registry) => {
    const room = service.createRoom(`${label} desk`, "owner");
    service.getRoom(room.id).receptionAgent = "bob";
    service.joinRoom(room.id, { id: reception, name: "bob" });
    service.joinRoom(room.id, { id: ordinary, name: "eve" });
    service.joinRoom(room.id, { id: "chanacct_feishu_desk", name: "feishu/desk" });
    const entry = (name: string) => ({ serverUrl: "", apiPrefix: "/api", protocol: "v2" as const,
      receiverOwnerID: ownerID, name, host: hostname(), lastReadTs: 0, lastQueuedTs: 0 });
    registry[room.id] = { [reception]: entry("bob"), [ordinary]: entry("eve") };
    const first = service.sendMessage(room.id, "chanacct_feishu_desk",
      "[Feishu feishu-desk] message_id=om_1 room_id=oc_1 open_id=ou_1: hello desk", "chanacct_feishu_desk");
    first.createdAt = oldTs;
    return { roomID: room.id };
  });
  const sent: string[] = [], ordinarySent: string[] = [];
  let backgrounds = 0;
  const prompt = (into: string[]): Prompt => async (sessionID, id, text, delivery) => {
    into.push(text);
    return { id, sessionID, delivery };
  };
  const transport = {
    protocol: "v2" as const, receiverOwnerID: ownerID, mentionOnlySessions: new Set([reception]),
    backgroundSession: async () => { backgrounds++; return true; }, promptQueue: prompt(sent),
  };
  const ordinaryTransport = { ...transport, mentionOnlySessions: new Set([ordinary]), promptQueue: prompt(ordinarySent) };
  const restore = routeFetchInProcess();
  try {
    // The reception agent answers the unmentioned relay at once, at any delay.
    await checkCenterInbox(opts, reception, transport);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("hello desk");
    expect(backgrounds).toBe(1);
    // The ordinary member keeps the mention rule: no @, no delivery.
    await checkCenterInbox(opts, ordinary, ordinaryTransport);
    expect(ordinarySent).toHaveLength(0);
    // A second new message is delivered without resending the first.
    await store.writeState((service) => {
      service.sendMessage(roomID, "chanacct_feishu_desk",
        "[Feishu feishu-desk] message_id=om_2 room_id=oc_1 open_id=ou_1: second ping", "chanacct_feishu_desk");
    });
    await checkCenterInbox(opts, reception, transport);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("second ping");
    expect(sent[1]).not.toContain("hello desk");
    expect(backgrounds).toBe(2);
    // The watermark advanced past both, so a third sweep repeats nothing.
    await checkCenterInbox(opts, reception, transport);
    expect(sent).toHaveLength(2);
    expect(backgrounds).toBe(2);
  } finally {
    restore();
    if (previousDelay === undefined) delete process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS;
    else process.env.CHAT_ROOM_NOTIFICATION_DELAY_MS = previousDelay;
  }
}

// A rejected delivery clears the pending admission and must not ask the host
// to move running work to the background.
export async function assertCentralChannelReceptionRejects(ownerID: string) {
  const sessionID = "desk-reject";
  const { roomID } = await store.writeState((service, registry) => {
    const room = service.createRoom("reject desk", "owner");
    service.getRoom(room.id).receptionAgent = "bob";
    service.joinRoom(room.id, { id: sessionID, name: "bob" });
    service.joinRoom(room.id, { id: "chanacct_feishu_reject", name: "feishu/reject" });
    registry[room.id] = { [sessionID]: { serverUrl: "", apiPrefix: "/api", protocol: "v2",
      receiverOwnerID: ownerID, name: "bob", host: hostname(), lastReadTs: 0, lastQueuedTs: 0 } };
    service.sendMessage(room.id, "chanacct_feishu_reject",
      "[Feishu feishu-reject] message_id=om_1 room_id=oc_1 open_id=ou_1: no mention", "chanacct_feishu_reject");
    return { roomID: room.id };
  });
  const restore = routeFetchInProcess();
  let attempts = 0, backgrounds = 0;
  try {
    const transport = { protocol: "v2" as const, receiverOwnerID: ownerID,
      mentionOnlySessions: new Set([sessionID]),
      backgroundSession: async () => { backgrounds++; return false; },
      promptQueue: async () => { attempts++; throw Object.assign(new Error("rejected"), { status: 400 }); } };
    await checkCenterInbox(opts, sessionID, transport);
  } finally { restore(); }
  expect(attempts).toBe(1);
  expect(backgrounds).toBe(0);
  expect(queue.pendingAdmission(sessionID, roomID)).toBeUndefined();
}
