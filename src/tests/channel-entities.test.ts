import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

const root = mkdtempSync(path.join(tmpdir(), "chat-room-channel-entities-"));
const previousDirectory = process.env.CHAT_ROOM_STATE_DIR;
process.env.CHAT_ROOM_STATE_DIR = root;

const store = await import("../state/store.ts");
const { writeSqliteStateWithDatabase } = await import("../state/sqlite-state.ts");
const { ensureChannelAccountMember, channelIdentity } = await import("../state/channel-entities.ts");

afterAll(() => {
  if (previousDirectory === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previousDirectory;
  rmSync(root, { recursive: true, force: true });
});

test("an inbound account becomes one stable room member and is reused", async () => {
  const roomId = await store.writeState((service) => service.createRoom("Linked room", "Owner").id);
  const identity = channelIdentity("feishu", "feishu-main");
  expect(identity.channelId).toBe("chan_feishu_feishu-main");
  expect(identity.accountId).toBe("chanacct_feishu_feishu-main");

  const join = () => writeSqliteStateWithDatabase(store.databasePath(), (service, _registry, db) =>
    ensureChannelAccountMember(db, service, { platform: "feishu", account: "feishu-main", roomId }));
  const first = await join();
  const second = await join();
  expect(second).toEqual(first);

  const counts = await writeSqliteStateWithDatabase(store.databasePath(), (service, _registry, db) =>
    ({
      members: service.getRoom(roomId).participants.size,
      memberName: service.getRoom(roomId).participants.get(first.accountId)?.name ?? "missing",
      channels: Number((db.query("SELECT COUNT(*) AS n FROM channels").get() as { n: number }).n),
      accounts: Number((db.query("SELECT COUNT(*) AS n FROM channel_accounts").get() as { n: number }).n),
      links: Number((db.query("SELECT COUNT(*) AS n FROM channel_account_rooms").get() as { n: number }).n),
    }));
  expect(counts).toEqual({
    members: 2,
    memberName: "feishu/feishu-main",
    channels: 1,
    accounts: 1,
    links: 1,
  });
});

test("channel account members are readable for member-type labelling", async () => {
  const rooms = await store.readState((service) => service.listRooms().map((room) => room.id));
  const roomId = rooms[0]!;
  const channels = await store.readChannelMembers(roomId);
  expect(channels).toEqual([{
    id: "chanacct_feishu_feishu-main",
    name: "feishu/feishu-main",
    platform: "feishu",
    account: "feishu-main",
  }]);
  expect(await store.readChannelMembers("no-such-room")).toEqual([]);
});

test("the channel account also gets a registry entry for member lists", async () => {
  const roomId = await store.writeState((service) => service.createRoom("Registry room", "Owner").id);
  const { joinRoomMember } = await import("../../src/server/room-join.ts");
  const identity = channelIdentity("feishu", "feishu-main");
  await writeSqliteStateWithDatabase(store.databasePath(), (service, registry, db) => {
    ensureChannelAccountMember(db, service, { platform: "feishu", account: "feishu-main", roomId });
    joinRoomMember(service, registry, roomId, {
      sessionID: identity.accountId,
      participantId: identity.accountId,
      name: identity.name,
      host: "channeld",
    });
  });
  const registry = await store.loadRegistry();
  const entry = registry[roomId]?.[identity.accountId];
  expect(entry?.name).toBe("feishu/feishu-main");
  expect(entry?.host).toBe("channeld");
  expect((await store.readChannelMembers(roomId)).map((channel) => channel.name)).toEqual(["feishu/feishu-main"]);
});

test("a room bound before the handle changed shows the new name after the next event", async () => {
  const roomId = await store.writeState((service) => service.createRoom("Legacy channel room", "Owner").id);
  const id = "chanacct_feishu_feishu-main";
  await writeSqliteStateWithDatabase(store.databasePath(), (service, _registry, db) => {
    // The shape an earlier release wrote: name and channel row both use a space.
    const room = service.getRoom(roomId);
    room.participants.set(id, { id, name: "feishu feishu-main", joinedAt: Date.now() });
    db.query("INSERT OR IGNORE INTO channels (id, name, created_at) VALUES ('chan_feishu_feishu-main', 'feishu', 1)").run();
    db.query(
      `INSERT OR IGNORE INTO channel_accounts (id, channel_id, platform, account, display_name, created_at)
       VALUES (?, 'chan_feishu_feishu-main', 'feishu', 'feishu-main', 'feishu feishu-main', 1)`,
    ).run(id);
    db.query("UPDATE channel_accounts SET display_name='feishu feishu-main' WHERE id=?").run(id);
    ensureChannelAccountMember(db, service, { platform: "feishu", account: "feishu-main", roomId });
  });
  const room = await store.readState((service) => service.getRoom(roomId));
  expect(room.participants.get(id)?.name).toBe("feishu/feishu-main");
  const channels = await store.readChannelMembers(roomId);
  expect(channels.map((channel) => channel.name)).toContain("feishu/feishu-main");
});
