// Channel account membership lookups. Tables appear only after the first
// relayed inbound, so every reader tolerates their absence.
import { openStateDatabase } from "./sqlite-database.ts";

export type ChannelMember = { id: string; name: string; platform: string; account: string };

export async function readChannelAccounts(file: string, roomID: string): Promise<ChannelMember[]> {
  const db = await openStateDatabase(file);
  const table = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_account_rooms'").get();
  if (!table) return [];
  return db.query(
    "SELECT a.id, a.display_name AS name, a.platform, a.account FROM channel_account_rooms r JOIN channel_accounts a ON a.id=r.channel_account_id WHERE r.room_id=? ORDER BY a.display_name",
  ).all(roomID) as ChannelMember[];
}

export async function readChannelAccountNames(file: string, roomID: string): Promise<Set<string>> {
  return new Set((await readChannelAccounts(file, roomID)).map((row) => row.name));
}
