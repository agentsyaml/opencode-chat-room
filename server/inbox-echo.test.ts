import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// The optimistic bubble is confirmed by exact correlation, so the server has to
// name the stored message on send, and echo the sender's retry key on its own
// message in the browser's incremental room poll only.
const stateDir = await mkdtemp(path.join(os.tmpdir(), "inbox-echo-"));
process.env.CHAT_ROOM_STATE_DIR = stateDir;
delete process.env.CHAT_ROOM_DATABASE_URL;
const { writeState } = await import("../src/state/store.ts");
const { createApp } = await import("./app.ts");

const token = "inbox-echo-test-token";
const roomID = await writeState((service, registry) => {
  const room = service.createRoom("__Test_echo", "Alice");
  service.joinRoom(room.id, { id: "Alice", name: "Alice" });
  service.joinRoom(room.id, { id: "Bob", name: "Bob" });
  registry[room.id] = {
    "alice-session": { serverUrl: "", apiPrefix: "/api", name: "Alice", membershipID: "m-alice", lastReadTs: 0, lastQueuedTs: 0 },
    "bob-session": { serverUrl: "", apiPrefix: "/api", name: "Bob", membershipID: "m-bob", lastReadTs: 0, lastQueuedTs: 0 },
  };
  return room.id;
});
const app = createApp({ here: stateDir, token, serveWakeUrl: "", channeld: () => undefined });

function call(method: string, url: string, body?: unknown) {
  return app(new Request(`http://localhost${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

type RoomPayload = { id: string; name: string; messages: Array<{ id: string; text: string; answerToMessageID?: string }>; sentMessageID?: string };
type InboxPayload = { items: Array<{ id: string; text: string; clientMessageID?: string }> };

const send = (body: Record<string, unknown>) => call("POST", `/rooms/${roomID}/messages`, body);
const poll = (sessionID: string, suffix: string) => call("GET", `/inbox?sessionID=${sessionID}&roomId=${roomID}${suffix}`);

afterAll(async () => {
  delete process.env.CHAT_ROOM_STATE_DIR;
  const { closeStateDatabases } = await import("../src/state/sqlite-state.ts");
  await closeStateDatabases();
  await rm(stateDir, { recursive: true, force: true });
});

test("a send names the stored message without changing the room payload", async () => {
  const response = await send({ sessionID: "alice-session", text: "__Test_hello", clientMessageID: "key-hello" });
  expect(response.status).toBe(201);
  const payload = await response.json() as RoomPayload;
  const stored = payload.messages.find((message) => message.text === "__Test_hello");
  expect(payload.id).toBe(roomID);
  expect(payload.name).toBe("__Test_echo");
  expect(payload.sentMessageID).toBe(stored?.id);
  // A retry with the same key reports the same message instead of a twin.
  const retried = await send({ sessionID: "alice-session", text: "__Test_hello", clientMessageID: "key-hello" });
  expect(((await retried.json()) as RoomPayload).sentMessageID).toBe(stored?.id);
});

test("a send answers with the reply's stored id", async () => {
  const peer = await send({ sessionID: "bob-session", text: "__Test_peer_question_target" });
  const target = ((await peer.json()) as RoomPayload).messages.find((message) => message.text === "__Test_peer_question_target")!;
  const replied = await send({ sessionID: "alice-session", text: "__Test_reply_body", clientMessageID: "key-reply", replyToMessageID: target.id });
  const payload = await replied.json() as RoomPayload;
  const stored = payload.messages.find((message) => message.text === "__Test_reply_body")!;
  expect(payload.sentMessageID).toBe(stored.id);
  expect(stored.answerToMessageID).toBe(target.id);
});

test("only the sender's incremental room poll echoes the retry key", async () => {
  const mine = await (await poll("alice-session", "&excludeSelf=0&afterTs=0")).json() as InboxPayload;
  expect(mine.items.find((item) => item.text === "__Test_hello")?.clientMessageID).toBe("key-hello");
  // The plugin poll has no afterTs, so it never receives the key.
  const plugin = await (await poll("alice-session", "&excludeSelf=0")).json() as InboxPayload;
  expect(plugin.items.find((item) => item.text === "__Test_hello")?.clientMessageID).toBeUndefined();
  // Another membership sees the same message without the key.
  const peer = await (await poll("bob-session", "&excludeSelf=0&afterTs=0")).json() as InboxPayload;
  expect(peer.items.find((item) => item.text === "__Test_hello")?.clientMessageID).toBeUndefined();
});

test("a room inbox acknowledgement applies only to the observed membership", async () => {
  expect((await send({ sessionID: "alice-session", text: "__Test_bound_ack" })).status).toBe(201);
  const before = await (await poll("bob-session", "&excludeSelf=1")).json();
  const item = before.items.find((entry: { text: string }) => entry.text === "__Test_bound_ack");
  expect(before.membershipID).toBe("m-bob");
  expect(item).toBeDefined();
  await writeState((_service, registry) => {
    registry[roomID]!["bob-session"]!.membershipID = "m-bob-next";
  });
  const ack = { roomId: roomID, sessionID: "bob-session", ts: item.createdAt };
  expect((await call("POST", "/queued/member", ack)).status).toBe(400);
  expect((await call("POST", "/queued/member", { ...ack, membershipID: before.membershipID })).status).toBe(409);
  const current = await (await poll("bob-session", "&excludeSelf=1")).json();
  expect(current.membershipID).toBe("m-bob-next");
  expect(current.queuedTs[roomID]).toBe(0);
  expect((await call("POST", "/queued/member", { ...ack, membershipID: current.membershipID })).status).toBe(200);
  expect((await (await poll("bob-session", "&excludeSelf=1")).json()).queuedTs[roomID]).toBe(item.createdAt);
  expect((await (await poll("bob-session", "&excludeSelf=0")).json()).items.some((entry: { id: string }) => entry.id === item.id)).toBe(true);
});
