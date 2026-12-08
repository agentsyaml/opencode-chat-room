import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { closeStateDatabases } from "../state/sqlite-state.ts";

const directory = mkdtempSync(path.join(os.tmpdir(), "owner-claim-"));
const previousDirectory = process.env.CHAT_ROOM_STATE_DIR;
process.env.CHAT_ROOM_STATE_DIR = directory;
const store = await import("../state/store.ts");
const inbox = await import("../center/center-inbox.ts");

afterAll(() => {
  closeStateDatabases();
  if (previousDirectory === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
});

const OWNER = "123e4567-e89b-42d3-a456-426614174000";

async function ownerlessRoom(sessionID: string) {
  return store.writeState((service, registry) => {
    const room = service.createRoom("Ownerless", "Alex");
    service.joinRoom(room.id, { id: "Alex", name: "Alex" });
    service.joinRoom(room.id, { id: sessionID, name: "sigma" });
    service.sendMessage(room.id, "Alex", "relayed in", "alex-session");
    // The reception agent answers a relay at once; pacing would only defer it.
    service.getRoom(room.id).receptionAgent = "sigma";
    // The join that failed to record an owner: exactly the broken row.
    registry[room.id] = { ...(registry[room.id] ?? {}), [sessionID]: { serverUrl: "", apiPrefix: "/api", protocol: "v2", name: "sigma", membershipID: "member-sigma" } };
    return room.id;
  });
}

test("a v2 receiver claims a membership that joined without an owner", async () => {
  const roomId = await ownerlessRoom("sigma-session");
  expect(await store.claimReceiverOwner(roomId, "sigma-session", OWNER)).toBe(true);
  const entry = await store.readState((_service, registry) => registry[roomId]?.["sigma-session"]);
  expect(entry?.receiverOwnerID).toBe(OWNER);
  // A claimed row keeps its owner: a second receiver cannot take it over.
  expect(await store.claimReceiverOwner(roomId, "sigma-session", "123e4567-e89b-42d3-a456-426614174001")).toBe(false);
  expect((await store.readState((_service, registry) => registry[roomId]?.["sigma-session"]))?.receiverOwnerID).toBe(OWNER);
  // Humans and v1 members are never claimed by the receiver path.
  expect(await store.claimReceiverOwner(roomId, "alex-session", OWNER)).toBe(false);
});

test("delivery claims an ownerless v2 member instead of skipping it", async () => {
  const roomId = await ownerlessRoom("sigma-session");
  const delivered: string[] = [];
  const transport = {
    protocol: "v2" as const,
    receiverOwnerID: OWNER,
    promptQueue: async (targetSession: string, id: string, prompt: string, delivery: "queue" | "steer") => {
      delivered.push(prompt);
      return { id, sessionID: targetSession, delivery };
    },
  };
  const previousFetch = globalThis.fetch;
  // The delivery path reads the registry from the center, so the stub reflects
  // what the claim just wrote.
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/registry")) {
      const entry = await store.readState((_service, registry) => registry[roomId]?.["sigma-session"]);
      return Response.json({ "sigma-session": { name: "sigma", protocol: "v2", membershipID: "member-sigma", roomKind: "group", ...(entry?.receiverOwnerID ? { receiverOwnerID: entry.receiverOwnerID } : {}) } });
    }
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  const item = { id: "m1", roomId, roomName: "Ownerless", roomKind: "group" as const, senderId: "system", text: "relayed in", createdAt: 10, receptionAgent: "sigma" };
  const result = await inbox.pushItemsToSession({ center: "", token: "" }, "sigma-session", [item], transport);
  expect(result).toBe("delivered");
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toContain("relayed in");
  expect((await store.readState((_service, registry) => registry[roomId]?.["sigma-session"]))?.receiverOwnerID).toBe(OWNER);
  globalThis.fetch = previousFetch;
});
