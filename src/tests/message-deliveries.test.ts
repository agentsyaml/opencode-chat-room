import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { closeStateDatabases, openStateDatabase } from "../state/sqlite-state.ts";

const directory = mkdtempSync(path.join(os.tmpdir(), "message-deliveries-"));
const previousDirectory = process.env.CHAT_ROOM_STATE_DIR;
process.env.CHAT_ROOM_STATE_DIR = directory;
const store = await import("../state/store.ts");
const { memberRoutes } = await import("../../src/server/member-routes.ts");

const OWNER = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_OWNER = "123e4567-e89b-42d3-a456-426614174001";
const MEMBERSHIP = "reader-generation";

type Receipt = { messageID: string; readers: Array<{ sessionID: string }>; deliveredTo?: Array<{ sessionID: string; name: string; deliveredAt: number }> };

async function call(method: string, pathName: string, body?: unknown) {
  const url = new URL(`http://test${pathName}`);
  const response = await memberRoutes(new Request(url, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }), url);
  if (!response) throw new Error(`route not handled: ${method} ${pathName}`);
  return response;
}

const deliver = (roomID: string, body: unknown) => call("POST", `/rooms/${roomID}/deliveries`, body);

async function receipts(roomID: string, messageIDs: string[]) {
  const query = messageIDs.map(encodeURIComponent).join(",");
  return await (await call("GET", `/rooms/${roomID}/receipts?messageIDs=${query}`)).json() as { receipts: Receipt[] };
}

async function fixture() {
  return store.writeState((service, registry) => {
    const room = service.createRoom("Deliveries", "Author");
    service.joinRoom(room.id, { id: "Author", name: "Author" });
    service.joinRoom(room.id, { id: "Reader", name: "Reader" });
    const authorMessage = service.sendMessage(room.id, "Author", "from the author", "author-session");
    const readerMessage = service.sendMessage(room.id, "Reader", "from the reader", "reader-session");
    registry[room.id] = {
      "author-session": { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: OWNER, membershipID: "author-generation", name: "Author", lastReadTs: 11, lastQueuedTs: 12 },
      "reader-session": { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: OWNER, membershipID: MEMBERSHIP, name: "Reader", lastReadTs: 21, lastQueuedTs: 22 },
      "v1-session": { serverUrl: "", apiPrefix: "/api", protocol: "v1", membershipID: "legacy-generation", name: "Legacy", lastReadTs: 31, lastQueuedTs: 32 },
    };
    return { roomID: room.id, authorMessageID: authorMessage.id, readerMessageID: readerMessage.id };
  });
}

afterAll(async () => {
  await closeStateDatabases();
  if (previousDirectory === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
});

test("records one delivery for an owner-bound v2 membership without touching readers or watermarks", async () => {
  const { roomID, authorMessageID } = await fixture();
  const body = { sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [authorMessageID] };
  const created = await deliver(roomID, body);
  expect(created.status).toBe(200);
  expect(await created.json()).toEqual({ acceptedIDs: [authorMessageID] });
  const first = (await receipts(roomID, [authorMessageID])).receipts[0]!;
  expect(first.readers).toEqual([]);
  expect(first.deliveredTo).toHaveLength(1);
  expect(first.deliveredTo![0]).toMatchObject({ sessionID: "reader-session", name: "Reader" });
  const registry = (await store.loadRegistry())[roomID]!["reader-session"]!;
  expect(registry.lastReadTs).toBe(21);
  expect(registry.lastQueuedTs).toBe(22);
  await new Promise((resolve) => setTimeout(resolve, 8));
  expect((await deliver(roomID, body)).status).toBe(200);
  expect((await receipts(roomID, [authorMessageID])).receipts[0]!.deliveredTo![0]!.deliveredAt).toBe(first.deliveredTo![0]!.deliveredAt);
});

test("deduplicates IDs and suppresses the author's own delivery", async () => {
  const { roomID, authorMessageID, readerMessageID } = await fixture();
  const response = await deliver(roomID, {
    sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER,
    messageIDs: [authorMessageID, readerMessageID, authorMessageID],
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ acceptedIDs: [authorMessageID, readerMessageID] });
  const result = await receipts(roomID, [authorMessageID, readerMessageID]);
  expect(result.receipts[0]!.deliveredTo).toHaveLength(1);
  expect(result.receipts[1]!.deliveredTo).toBeUndefined();
  const db = await openStateDatabase(store.databasePath());
  const count = db.query("SELECT COUNT(*) AS count FROM message_deliveries WHERE room_id=? AND message_id=?").get(roomID, readerMessageID) as { count: number };
  expect(Number(count.count)).toBe(0);
});

test("rejects stale generations, wrong owners, foreign IDs and malformed requests", async () => {
  const { roomID, authorMessageID } = await fixture();
  const body = { sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [authorMessageID] };
  expect((await deliver(roomID, { ...body, membershipID: "stale-generation" })).status).toBe(409);
  expect((await deliver(roomID, { ...body, receiverOwnerID: OTHER_OWNER })).status).toBe(409);
  expect((await deliver(roomID, { sessionID: "v1-session", membershipID: "legacy-generation", receiverOwnerID: OWNER, messageIDs: [authorMessageID] })).status).toBe(409);
  expect((await deliver(roomID, { ...body, receiverOwnerID: undefined })).status).toBe(400);
  expect((await deliver(roomID, { ...body, receiverOwnerID: "not-a-uuid" })).status).toBe(400);
  expect((await deliver(roomID, { ...body, messageIDs: ["foreign-message"] })).status).toBe(400);
  expect((await deliver(roomID, { ...body, messageIDs: [] })).status).toBe(400);
  expect((await deliver(roomID, { ...body, sessionID: "x".repeat(129) })).status).toBe(400);
  expect((await deliver(roomID, { ...body, messageIDs: Array.from({ length: 501 }, (_, index) => `message-${index}`) })).status).toBe(400);
  expect((await receipts(roomID, [authorMessageID])).receipts[0]!.deliveredTo).toBeUndefined();
});

test("keeps the first timestamp per generation, replaces a stale row, and preserves readers", async () => {
  const { roomID, authorMessageID } = await fixture();
  const body = { sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [authorMessageID] };
  expect((await store.recordMessageReceipts(roomID, "reader-session", [authorMessageID], "displayed", { membershipID: MEMBERSHIP, receiverOwnerID: OWNER })).status).toBe("ok");
  expect((await deliver(roomID, body).then((response) => response.status))).toBe(200);
  const first = (await receipts(roomID, [authorMessageID])).receipts[0]!;
  expect(first.readers.map((reader) => reader.sessionID)).toEqual(["reader-session"]);
  expect(first.deliveredTo).toHaveLength(1);
  const firstAt = first.deliveredTo![0]!.deliveredAt;
  await store.writeState((_service, registry) => {
    registry[roomID]!["reader-session"]!.membershipID = "next-generation";
  });
  expect((await deliver(roomID, body)).status).toBe(409);
  await new Promise((resolve) => setTimeout(resolve, 8));
  expect((await deliver(roomID, { ...body, membershipID: "next-generation" })).status).toBe(200);
  const next = (await receipts(roomID, [authorMessageID])).receipts[0]!;
  expect(next.readers.map((reader) => reader.sessionID)).toEqual(["reader-session"]);
  expect(next.deliveredTo).toHaveLength(1);
  expect(next.deliveredTo![0]!.deliveredAt).toBeGreaterThan(firstAt);
});

test("hides a stored delivery once the live owner binding no longer matches", async () => {
  const { roomID, authorMessageID } = await fixture();
  const body = { sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [authorMessageID] };
  expect((await deliver(roomID, body)).status).toBe(200);
  expect((await receipts(roomID, [authorMessageID])).receipts[0]!.deliveredTo).toHaveLength(1);
  await store.writeState((_service, registry) => {
    registry[roomID]!["reader-session"]!.receiverOwnerID = OTHER_OWNER;
  });
  expect((await receipts(roomID, [authorMessageID])).receipts[0]!.deliveredTo).toBeUndefined();
});

test("a displayed receipt also advances the reader's watermark", async () => {
  const { roomID, authorMessageID, readerMessageID } = await fixture();
  const note = (await receipts(roomID, [authorMessageID])).receipts[0]!;
  expect(note.readers).toEqual([]);
  const response = await call("POST", `/rooms/${roomID}/receipts`, {
    sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [authorMessageID, readerMessageID], evidence: "displayed",
  });
  expect(response.status).toBe(200);
  const registry = (await store.loadRegistry())[roomID]!["reader-session"]!;
  // The newest displayed message moves the room-list unread watermark with it.
  const db = await openStateDatabase(store.databasePath());
  const newest = db.query("SELECT max(created_at) AS t FROM messages WHERE room_id=? AND id IN (?,?)")
    .get(roomID, authorMessageID, readerMessageID) as { t: number };
  expect(registry.lastReadTs).toBe(Math.max(21, Number(newest.t)));
});

test("a gap between two acknowledged messages still holds the watermark", async () => {
  const { roomID, authorMessageID, readerMessageID } = await fixture();
  const db = await openStateDatabase(store.databasePath());
  const older = db.query("SELECT created_at AS t, seq AS s FROM messages WHERE room_id=? AND id=?").get(roomID, authorMessageID) as { t: number; s: number };
  // An unacknowledged row arrives between the two rows this reader saw.
  const middle = await store.appendRoomMessage(roomID, "author-session", "never rendered", false);
  const middleAt = (await openStateDatabase(store.databasePath()))
    .query("SELECT created_at AS t FROM messages WHERE room_id=? AND text=?").get(roomID, "never rendered") as { t: number };
  const response = await call("POST", `/rooms/${roomID}/receipts`, {
    sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [authorMessageID, readerMessageID], evidence: "displayed",
  });
  expect(response.status).toBe(200);
  const registry = (await store.loadRegistry())[roomID]!["reader-session"]!;
  // The acked rows straddle the unseen one, so the watermark stops before it.
  expect(Number(registry.lastReadTs)).toBeLessThan(Number(middleAt.t));
  expect(Number(registry.lastReadTs)).toBeGreaterThanOrEqual(Number(older.t));
});

test("a message older than every acknowledged row does not hold the watermark", async () => {
  const { roomID, authorMessageID, readerMessageID } = await fixture();
  // Only the newest row is acknowledged: the older one was never on screen and
  // must not freeze the badge (this is the "re-enter until it clears" report).
  const response = await call("POST", `/rooms/${roomID}/receipts`, {
    sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [readerMessageID], evidence: "displayed",
  });
  expect(response.status).toBe(200);
  const registry = (await store.loadRegistry())[roomID]!["reader-session"]!;
  const db = await openStateDatabase(store.databasePath());
  const newest = db.query("SELECT created_at AS t FROM messages WHERE room_id=? AND id=?").get(roomID, readerMessageID) as { t: number };
  expect(Number(registry.lastReadTs)).toBeGreaterThanOrEqual(Number(newest.t));
  expect(authorMessageID).toBeTruthy();
});

test("your own message is not a gap in the read watermark", async () => {
  const { roomID, laterID, middleID } = await store.writeState((service, registry) => {
    const room = service.createRoom("OwnGap", "Author");
    service.joinRoom(room.id, { id: "Author", name: "Author" });
    service.joinRoom(room.id, { id: "Reader", name: "Reader" });
    service.sendMessage(room.id, "Reader", "reader says hi", "reader-session");
    const later = service.sendMessage(room.id, "Author", "later from the author", "author-session");
    const middle = service.sendMessage(room.id, "Author", "middle from the author", "author-session");
    registry[room.id] = {
      "author-session": { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: OWNER, membershipID: "author-generation", name: "Author" },
      "reader-session": { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: OWNER, membershipID: MEMBERSHIP, name: "Reader" },
    };
    return { roomID: room.id, laterID: later.id, middleID: middle.id };
  });
  const response = await call("POST", `/rooms/${roomID}/receipts`, {
    sessionID: "reader-session", membershipID: MEMBERSHIP, receiverOwnerID: OWNER, messageIDs: [middleID, laterID], evidence: "displayed",
  });
  expect(response.status).toBe(200);
  const registry = (await store.loadRegistry())[roomID]!["reader-session"]!;
  const db = await openStateDatabase(store.databasePath());
  const later = db.query("SELECT created_at AS t FROM messages WHERE room_id=? AND id=?").get(roomID, laterID) as { t: number };
  expect(Number(registry.lastReadTs)).toBeGreaterThanOrEqual(Number(later.t));
});
