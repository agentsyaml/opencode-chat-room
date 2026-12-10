import type RoomService from "../rooms/room-service.ts";
import type { StateDatabase } from "./sqlite.ts";

/**
 * Channel entity model (0.9): a Channel owns accounts, and an account is a real
 * room member once any of its inbound routes delivers into that room.
 * Account ids are derived from platform+account so restarts reuse the same
 * identity instead of creating a new member on every connect.
 */
export type ChannelIdentity = {
  channelId: string;
  accountId: string;
  name: string;
};

export function channelIdentity(platform: string, account: string): ChannelIdentity {
  return {
    channelId: `chan_${platform}_${account}`,
    accountId: `chanacct_${platform}_${account}`,
    name: `${platform}/${account}`,
  };
}

export function ensureChannelAccountMember(
  db: StateDatabase,
  svc: RoomService,
  input: { platform: string; account: string; roomId: string },
): ChannelIdentity {
  const identity = channelIdentity(input.platform, input.account);
  const now = Date.now();
  db.exec(
    `CREATE TABLE IF NOT EXISTS channels (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       created_at INTEGER NOT NULL
     );
     CREATE TABLE IF NOT EXISTS channel_accounts (
       id TEXT PRIMARY KEY,
       channel_id TEXT NOT NULL,
       platform TEXT NOT NULL,
       account TEXT NOT NULL,
       display_name TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       UNIQUE(platform, account)
     );
     CREATE TABLE IF NOT EXISTS channel_account_rooms (
       channel_account_id TEXT NOT NULL,
       room_id TEXT NOT NULL,
       joined_at INTEGER NOT NULL,
       PRIMARY KEY (channel_account_id, room_id)
     );`,
  );
  db.query("INSERT OR IGNORE INTO channels (id, name, created_at) VALUES (?, ?, ?)")
    .run(identity.channelId, input.platform, now);
  db.query(
    `INSERT OR IGNORE INTO channel_accounts (id, channel_id, platform, account, display_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(identity.accountId, identity.channelId, input.platform, input.account, identity.name, now);
  // Rows written before the handle format changed keep their display name; the
  // edit-room list reads this column, so it heals with the participant above.
  db.query("UPDATE channel_accounts SET display_name=? WHERE id=? AND display_name<>?")
    .run(identity.name, identity.accountId, identity.name);
  db.query(
    "INSERT OR IGNORE INTO channel_account_rooms (channel_account_id, room_id, joined_at) VALUES (?, ?, ?)",
  ).run(identity.accountId, input.roomId, now);
  const member = svc.joinRoom(input.roomId, { id: identity.accountId, name: identity.name });
  // Rooms joined before the handle changed still carry the old display name;
  // the next event heals them instead of showing two formats side by side.
  if (member.name !== identity.name) member.name = identity.name;
  return identity;
}
