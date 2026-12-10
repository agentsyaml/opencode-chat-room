import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

const root = mkdtempSync(path.join(tmpdir(), "chat-room-capabilities-channels-"));
const previous = process.env.CHAT_ROOM_STATE_DIR;
process.env.CHAT_ROOM_STATE_DIR = root;

const { capabilityRoutes } = await import("../../src/server/capabilities.ts");
const store = await import("../state/store.ts");
const { writeSqliteStateWithDatabase } = await import("../state/sqlite-state.ts");
const { ensureChannelAccountMember } = await import("../state/channel-entities.ts");
const { joinRoomMember } = await import("../../src/server/room-join.ts");

afterAll(() => {
  if (previous === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

async function op(body: unknown): Promise<{ status: number; body: { ok: boolean; data?: unknown; code?: string } }> {
  const response = (await capabilityRoutes(
    new Request("http://chat.invalid/capabilities/op", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    new URL("http://chat.invalid/capabilities/op"),
    { center: "http://center.invalid" },
  ))!;
  return { status: response.status, body: await response.json() as { ok: boolean; data?: unknown; code?: string } };
}

test("chat.channels lists the room's Channel accounts and nothing else", async () => {
  const roomId = await store.writeState((service) => service.createRoom("Channels room", "Owner").id);
  await store.writeState((service, registry) =>
    joinRoomMember(service, registry, roomId, { sessionID: "s1", participantId: "s1", name: "s1" }));
  await writeSqliteStateWithDatabase(store.databasePath(), (service, _registry, db) =>
    ensureChannelAccountMember(db, service, { platform: "feishu", account: "feishu-main", roomId }));

  const listed = await op({ op: "chat.channels", sessionID: "s1", params: { roomId } });
  expect(listed.status).toBe(200);
  expect(listed.body).toEqual({
    ok: true,
    data: { channels: [{ id: "chanacct_feishu_feishu-main", name: "feishu/feishu-main", platform: "feishu", account: "feishu-main" }] },
  });

  const missing = await op({ op: "chat.channels", sessionID: "s1", params: { roomId: "no-such-room" } });
  expect(missing.status).toBe(404);
  expect(missing.body.code).toBe("not_found");
});
