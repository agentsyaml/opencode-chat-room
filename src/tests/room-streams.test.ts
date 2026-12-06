import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

const root = mkdtempSync(path.join(tmpdir(), "chat-room-streams-"));
const previousDirectory = process.env.CHAT_ROOM_STATE_DIR;
process.env.CHAT_ROOM_STATE_DIR = path.join(root, "initial");
const store = await import("../state/store.ts");
const { streamRoutes } = await import("../../src/server/routes/streams.ts");

afterAll(() => {
  if (previousDirectory === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previousDirectory;
  rmSync(root, { recursive: true, force: true });
});

async function makeRoom(): Promise<string> {
  const directory = path.join(root, "room");
  mkdirSync(directory, { recursive: true });
  process.env.CHAT_ROOM_STATE_DIR = directory;
  return store.writeState((service, registry) => {
    const room = service.createRoom("Stream room", "Alice");
    service.joinRoom(room.id, { id: "Alice", name: "Alice" });
    registry[room.id] = {
      "session-alice": { serverUrl: "", apiPrefix: "/api", name: "Alice", membershipID: "membership-alice" },
    };
    return room.id;
  });
}

async function postP(roomID: string, body: Record<string, unknown>, publish?: (args: { roomId: string; messageId: string; sessionID: string; text: string; done: boolean }) => void) {
  const request = new Request(`http://center/rooms/${roomID}/streams`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await streamRoutes(request, new URL(request.url), "http://127.0.0.1:9/", publish);
  if (!response) throw new Error("route did not answer");
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function post(roomID: string, body: Record<string, unknown>) {
  const request = new Request(`http://center/rooms/${roomID}/streams`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await streamRoutes(request, new URL(request.url), "http://127.0.0.1:9/");
  if (!response) throw new Error("route did not answer");
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("one stream creates one message and rewrites it in place", async () => {
  const roomID = await makeRoom();
  const first = await post(roomID, { sessionID: "session-alice", streamId: "reply-1", text: "Hel" });
  expect(first.status).toBe(201);
  const messageID = String(first.body.messageId);

  const second = await post(roomID, { sessionID: "session-alice", streamId: "reply-1", text: "Hello stream" });
  expect(second.status).toBe(200);
  expect(second.body.messageId).toBe(messageID);
  expect((await store.readMessage(roomID, messageID))?.text).toBe("Hello stream");

  const final = await post(roomID, { sessionID: "session-alice", streamId: "reply-1", text: "Hello stream.", done: true });
  expect(final.status).toBe(200);
  expect(final.body.done).toBe(true);
  const history = await store.readHistory(roomID, undefined, 10);
  expect(history.messages.filter((message) => message.id === messageID)).toHaveLength(1);
});

test("a non-member cannot stream, and stream ids are bound to their session", async () => {
  const roomID = await makeRoom();
  const denied = await post(roomID, { sessionID: "session-eve", streamId: "reply-2", text: "hi" });
  expect(denied.status).toBe(409);

  await post(roomID, { sessionID: "session-alice", streamId: "reply-2", text: "mine" });
  const stolen = await post(roomID, { sessionID: "session-other", streamId: "reply-2", text: "not mine" });
  expect(stolen.status).toBe(409);
  expect(String(stolen.body.error)).toContain("another session");
});

test("a publisher sees the first text, throttles appends, and the final text", async () => {
  const roomID = await makeRoom();
  const seen: Array<{ text: string; done: boolean }> = [];
  const publish = (args: { text: string; done: boolean }) => seen.push({ text: args.text, done: args.done });
  await postP(roomID, { sessionID: "session-alice", streamId: "live-1", text: "Hel" }, publish);
  await postP(roomID, { sessionID: "session-alice", streamId: "live-1", text: "Hello" }, publish);
  await postP(roomID, { sessionID: "session-alice", streamId: "live-1", text: "Hello there", done: true }, publish);
  expect(seen).toEqual([
    { text: "Hel", done: false },
    { text: "Hello there", done: true },
  ]);
});
