import { parseStringList } from "./json-parse.ts";
import { presenceOwnerMatches, receiptOwnerMatches } from "./member-state.ts";
import { isRoomAdmin, type RoleEntry } from "./roles.ts";
import type { DeliveryIdentity, MessageDelivery, MessageReceipt, PresenceReport, ReceiptEvidence, ReceiptIdentity, ReceiptWriteResult, RegistryEntry } from "./store.ts";
import { type StateDatabase } from "./sqlite.ts";
import { openStateDatabase } from "./sqlite-database.ts";
import { immediate } from "./sqlite-transaction.ts";

// --- Pending join requests for approval-protected rooms -------------------
export type JoinRequest = {
  roomID: string;
  sessionID: string;
  participantId: string;
  name: string;
  isAgent: boolean;
  createdAt: number;
  protocol?: "v2";
  receiverOwnerID?: string;
  directory?: string;
  host?: string;
};

type JoinRequestRow = {
  sessionID: string; participantId: string; name: string; protocol: string | null;
  receiverOwnerID: string | null; directory: string | null; host: string | null;
  isAgent: number; createdAt: number;
};

const JOIN_REQUEST_COLUMNS = "session_id AS sessionID,participant_id AS participantId,name,protocol,receiver_owner_id AS receiverOwnerID,directory,host,is_agent AS isAgent,created_at AS createdAt";

function mapJoinRequest(row: JoinRequestRow, roomID: string): JoinRequest {
  return { roomID, sessionID: row.sessionID, participantId: row.participantId, name: row.name,
    isAgent: Boolean(row.isAgent), createdAt: row.createdAt,
    ...(row.protocol === "v2" ? { protocol: "v2" as const } : {}),
    ...(row.receiverOwnerID ? { receiverOwnerID: row.receiverOwnerID } : {}),
    ...(row.directory ? { directory: row.directory } : {}),
    ...(row.host ? { host: row.host } : {}) };
}

export async function readJoinRequest(file: string, roomID: string, sessionID: string): Promise<JoinRequest | undefined> {
  const db = await openStateDatabase(file);
  return findJoinRequest(db, roomID, sessionID);
}

export async function listJoinRequests(file: string, roomID: string, agentOnly = false): Promise<JoinRequest[]> {
  const db = await openStateDatabase(file);
  const rows = db.query(`SELECT ${JOIN_REQUEST_COLUMNS} FROM room_join_requests WHERE room_id=?${agentOnly ? " AND is_agent=1" : ""} ORDER BY created_at,session_id`).all(roomID) as JoinRequestRow[];
  return rows.map((row) => mapJoinRequest(row, roomID));
}

export async function pendingJoinRequestRoomIDs(file: string, sessionID: string): Promise<string[]> {
  const db = await openStateDatabase(file);
  const rows = db.query(`SELECT r.id,r.owner_id,r.owner_membership_id,r.admin_names,r.admin_membership_ids,
      g.name,g.protocol,g.host,g.receiver_owner_id AS receiverOwnerID,g.membership_id AS membershipID
    FROM registry g JOIN rooms r ON r.id=g.room_id
    WHERE g.session_id=? AND r.join_policy='approval'
      AND EXISTS (SELECT 1 FROM room_join_requests p WHERE p.room_id=r.id)
    ORDER BY r.id`).all(sessionID) as (RoleEntry & {
    id: string; owner_id: string; owner_membership_id: string | null;
    admin_names: string | null; admin_membership_ids: string | null;
  })[];
  return rows.filter((row) => isRoomAdmin({
    ownerId: row.owner_id,
    ownerMembershipID: row.owner_membership_id ?? undefined,
    adminIds: row.admin_names ? parseStringList(row.admin_names) : undefined,
    adminMembershipIDs: row.admin_membership_ids ? parseStringList(row.admin_membership_ids) : undefined,
  }, row)).map((row) => row.id);
}

export function findJoinRequest(db: StateDatabase, roomID: string, sessionID: string): JoinRequest | undefined {
  const row = db.query(`SELECT ${JOIN_REQUEST_COLUMNS} FROM room_join_requests WHERE room_id=? AND session_id=?`).get(roomID, sessionID) as JoinRequestRow | null;
  return row ? mapJoinRequest(row, roomID) : undefined;
}

export function removeJoinRequest(db: StateDatabase, roomID: string, sessionID: string): boolean {
  return db.query("DELETE FROM room_join_requests WHERE room_id=? AND session_id=?").run(roomID, sessionID).changes > 0;
}

export function saveJoinRequest(db: StateDatabase, request: JoinRequest): void {
  db.query(`INSERT INTO room_join_requests(room_id,session_id,participant_id,name,protocol,receiver_owner_id,directory,host,is_agent,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(room_id,session_id) DO UPDATE SET participant_id=excluded.participant_id,name=excluded.name,protocol=excluded.protocol,receiver_owner_id=excluded.receiver_owner_id,directory=excluded.directory,host=excluded.host,is_agent=excluded.is_agent,created_at=excluded.created_at`)
    .run(request.roomID, request.sessionID, request.participantId, request.name, request.protocol ?? null, request.receiverOwnerID ?? null, request.directory ?? null, request.host ?? null, request.isAgent ? 1 : 0, request.createdAt);
}

export async function readMessageReceipts(file: string, roomID: string, messageIDs?: string[]): Promise<MessageReceipt[] | undefined> {
  const db = await openStateDatabase(file);
  return db.transaction(() => {
    if (messageIDs && (!messageIDs.length || messageIDs.length > 500 || messageIDs.some((id) => !id))) return undefined;
    const requested = messageIDs ? [...new Set(messageIDs)] : undefined;
    const selected = requested
      ? db.query(`SELECT id FROM messages WHERE room_id=? AND id IN (${requested.map(() => "?").join(",")}) ORDER BY seq`).all(roomID, ...requested) as Array<{ id: string }>
      : db.query("SELECT id FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT 500").all(roomID) as Array<{ id: string }>;
    if (requested && selected.length !== requested.length) return undefined;
    const ids = (requested ? selected : selected.reverse()).map((row) => row.id);
    const rows = ids.length ? db.query(`SELECT message_id,session_id,name,evidence,read_at FROM message_receipts WHERE room_id=? AND message_id IN (${ids.map(() => "?").join(",")}) ORDER BY read_at,session_id`).all(roomID, ...ids) as Array<Record<string, string | number>> : [];
    const deliveries = ids.length ? db.query(`SELECT d.message_id,d.session_id,r.name,d.delivered_at FROM message_deliveries d JOIN registry r ON r.room_id=d.room_id AND r.session_id=d.session_id AND r.membership_id=d.membership_id AND r.receiver_owner_id=d.receiver_owner_id AND r.protocol='v2' WHERE d.room_id=? AND d.message_id IN (${ids.map(() => "?").join(",")}) ORDER BY d.delivered_at,d.session_id`).all(roomID, ...ids) as Array<Record<string, string | number>> : [];
    const grouped = new Map<string, MessageReceipt["readers"]>(ids.map((id) => [id, []]));
    for (const row of rows) grouped.get(String(row.message_id))?.push({ sessionID: String(row.session_id), name: String(row.name), evidence: String(row.evidence) as ReceiptEvidence, readAt: Number(row.read_at) });
    const delivered = new Map<string, MessageDelivery[]>(ids.map((id) => [id, []]));
    for (const row of deliveries) delivered.get(String(row.message_id))?.push({ sessionID: String(row.session_id), name: String(row.name), deliveredAt: Number(row.delivered_at) });
    return ids.map((messageID) => ({ messageID, readers: grouped.get(messageID)!, ...(delivered.get(messageID)!.length ? { deliveredTo: delivered.get(messageID) } : {}) }));
  }).deferred();
}

export async function acknowledgeQueued(file: string, roomID: string, sessionID: string, ts: number, membershipID?: string): Promise<number | null> {
  const db = await openStateDatabase(file);
  return immediate(db, () => {
    const member = db.query("SELECT membership_id FROM registry WHERE room_id=? AND session_id=?")
      .get(roomID, sessionID) as { membership_id: string | null } | null;
    if (!member || (membershipID !== undefined && member.membership_id !== membershipID)) return null;
    const tail = db.query("SELECT created_at FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT 1").get(roomID) as { created_at: number } | null;
    const capped = Math.min(ts, tail?.created_at ?? 0);
    db.query("UPDATE registry SET last_queued_ts=max(coalesce(last_queued_ts,0),?) WHERE room_id=? AND session_id=?").run(capped, roomID, sessionID);
    return capped;
  });
}

// A v2 member that joined before its host had an owner keeps an empty owner
// row, which its own receiver can never find again (the membership lookup is
// keyed by that owner). The receiver claims it once, on its first delivery.
export async function claimReceiverOwner(file: string, roomID: string, sessionID: string, ownerID: string): Promise<boolean> {
  if (!ownerID) return false;
  const db = await openStateDatabase(file);
  return immediate(db, () => {
    const row = db.query("SELECT receiver_owner_id,protocol FROM registry WHERE room_id=? AND session_id=?")
      .get(roomID, sessionID) as { receiver_owner_id: string | null; protocol: string | null } | null;
    if (!row || row.protocol !== "v2" || row.receiver_owner_id) return false;
    db.query("UPDATE registry SET receiver_owner_id=? WHERE room_id=? AND session_id=? AND (receiver_owner_id IS NULL OR receiver_owner_id='')")
      .run(ownerID, roomID, sessionID);
    return true;
  });
}

export async function acknowledgeRead(file: string, roomID: string, sessionID: string, ts: number): Promise<number | null> {
  const db = await openStateDatabase(file);
  return immediate(db, () => {
    if (!db.query("SELECT 1 FROM registry WHERE room_id=? AND session_id=?").get(roomID, sessionID)) return null;
    const tail = db.query("SELECT created_at FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT 1").get(roomID) as { created_at: number } | null;
    const actualTs = Math.min(ts, tail?.created_at ?? 0);
    if (actualTs > 0) db.query("UPDATE registry SET last_read_ts=max(coalesce(last_read_ts,0),?) WHERE room_id=? AND session_id=?").run(actualTs, roomID, sessionID);
    return actualTs;
  });
}

export async function writeMessageReceipts(file: string, roomID: string, sessionID: string, messageIDs: string[], evidence: ReceiptEvidence, identity: ReceiptIdentity, readAt: number, readThroughTs?: number): Promise<ReceiptWriteResult> {
  if (!messageIDs.length || messageIDs.length > 500 || messageIDs.some((id) => typeof id !== "string" || !id || id.length > 128) || !["displayed", "tool", "context"].includes(evidence)) return { status: "messageIDs", acceptedIDs: [] };
  const ids = [...new Set(messageIDs)];
  const db = await openStateDatabase(file);
  return immediate(db, () => {
    const member = db.query("SELECT membership_id,server_url,api_prefix,protocol,name,receiver_owner_id,host FROM registry WHERE room_id=? AND session_id=?").get(roomID, sessionID) as Record<string, string | null> | null;
    if (!member || member.membership_id !== identity.membershipID || !receiptOwnerMatches({
      serverUrl: String(member.server_url), apiPrefix: String(member.api_prefix), name: String(member.name),
      ...(member.protocol ? { protocol: member.protocol as "v1" | "v2" } : {}),
      ...(member.receiver_owner_id ? { receiverOwnerID: member.receiver_owner_id } : {}),
      ...(member.host ? { host: member.host } : {}),
    }, identity.receiverOwnerID)) return { status: "membership", acceptedIDs: [] };
    const found = db.query(`SELECT id FROM messages WHERE room_id=? AND id IN (${ids.map(() => "?").join(",")})`).all(roomID, ...ids) as Array<{ id: string }>;
    if (found.length !== ids.length) return { status: "messageIDs", acceptedIDs: [] };
    // A displayed receipt means the reader saw that message, so the room list
    // unread count must follow it. Without this the badge only clears for a
    // reader parked at the bottom, which is not how people read a room.
    let readThrough = readThroughTs;
    if (readThrough === undefined && evidence === "displayed") {
      const newest = db.query(`SELECT max(created_at) AS t FROM messages WHERE room_id=? AND id IN (${ids.map(() => "?").join(",")})`)
        .get(roomID, ...ids) as { t: number | null } | null;
      readThrough = newest?.t ?? undefined;
    }
    const insert = db.query(`INSERT INTO message_receipts VALUES(?,?,?,?,?,?) ON CONFLICT(room_id,message_id,session_id) DO UPDATE SET
      name=excluded.name,evidence=CASE WHEN message_receipts.evidence='displayed' OR excluded.evidence='displayed' THEN 'displayed' WHEN message_receipts.evidence='tool' OR excluded.evidence='tool' THEN 'tool' ELSE 'context' END,
      read_at=max(message_receipts.read_at,excluded.read_at)`);
    for (const messageID of ids) insert.run(roomID, messageID, sessionID, String(member.name), evidence, readAt);
    let actualReadThrough: number | undefined;
    if (readThrough !== undefined) {
      const tail = db.query("SELECT created_at FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT 1").get(roomID) as { created_at: number } | null;
      const current = db.query("SELECT last_read_ts FROM registry WHERE room_id=? AND session_id=?").get(roomID, sessionID) as { last_read_ts: number | null } | null;
      const from = current?.last_read_ts ?? 0;
      let target = Math.min(readThrough, tail?.created_at ?? 0);
      // Displayed receipts arrive per rendered row, so the newest one can sit
      // above a message that never rendered. Never step the watermark over a
      // gap: stop before the first message this reader has seen no evidence for.
      if (evidence === "displayed" && target > from) {
        // A gap only matters between messages this reader just proved it saw:
        // anything older than the oldest acked row was never on screen, and
        // blocking on it froze the watermark so a visit only ever shrank the
        // badge by one window (the "enter and leave until it clears" report). Your
        // own messages and system lines never need a receipt and are not gaps.
        const lowest = db.query(`SELECT min(created_at) AS t FROM messages WHERE room_id=? AND id IN (${ids.map(() => "?").join(",")})`)
          .get(roomID, ...ids) as { t: number | null } | null;
        const floor = Math.max(from, Number(lowest?.t ?? 0));
        const gap = db.query(`SELECT min(m.created_at) AS t FROM messages m
          WHERE m.room_id=? AND m.created_at>? AND m.created_at<=? AND m.sender_id!='system'
            AND (m.sender_session_id IS NULL OR m.sender_session_id!=?)
            AND m.sender_id!=?
            AND m.id NOT IN (SELECT message_id FROM message_receipts WHERE room_id=? AND session_id=?)`)
          .get(roomID, floor, target, sessionID, String(member.name), roomID, sessionID) as { t: number | null } | null;
        if (gap?.t !== null && gap?.t !== undefined) target = Math.max(from, Number(gap.t) - 1);
      }
      actualReadThrough = target;
      if (actualReadThrough > 0) db.query("UPDATE registry SET last_read_ts=max(coalesce(last_read_ts,0),?) WHERE room_id=? AND session_id=?").run(actualReadThrough, roomID, sessionID);
    }
    return { status: "ok", acceptedIDs: ids, ...(actualReadThrough !== undefined ? { readThroughTs: actualReadThrough } : {}) };
  });
}

export async function writeMessageDeliveries(file: string, roomID: string, sessionID: string, messageIDs: string[], identity: DeliveryIdentity, deliveredAt: number): Promise<ReceiptWriteResult> {
  if (!messageIDs.length || messageIDs.length > 500 || messageIDs.some((id) => typeof id !== "string" || !id || id.length > 128)) return { status: "messageIDs", acceptedIDs: [] };
  const ids = [...new Set(messageIDs)];
  const db = await openStateDatabase(file);
  return immediate(db, () => {
    const member = db.query("SELECT membership_id,protocol,receiver_owner_id FROM registry WHERE room_id=? AND session_id=?").get(roomID, sessionID) as Record<string, string | null> | null;
    if (!member || member.protocol !== "v2" || member.membership_id !== identity.membershipID || member.receiver_owner_id !== identity.receiverOwnerID) return { status: "membership", acceptedIDs: [] };
    const found = db.query(`SELECT id,sender_session_id FROM messages WHERE room_id=? AND id IN (${ids.map(() => "?").join(",")})`).all(roomID, ...ids) as Array<{ id: string; sender_session_id: string | null }>;
    if (found.length !== ids.length) return { status: "messageIDs", acceptedIDs: [] };
    const own = new Set(found.filter((row) => row.sender_session_id === sessionID).map((row) => row.id));
    const insert = db.query(`INSERT INTO message_deliveries(room_id,message_id,session_id,membership_id,receiver_owner_id,delivered_at) VALUES(?,?,?,?,?,?) ON CONFLICT(room_id,message_id,session_id) DO UPDATE SET
      delivered_at=CASE WHEN message_deliveries.membership_id=excluded.membership_id AND message_deliveries.receiver_owner_id=excluded.receiver_owner_id THEN message_deliveries.delivered_at ELSE excluded.delivered_at END,
      membership_id=excluded.membership_id,
      receiver_owner_id=excluded.receiver_owner_id`);
    for (const messageID of ids) if (!own.has(messageID)) insert.run(roomID, messageID, sessionID, identity.membershipID, identity.receiverOwnerID, deliveredAt);
    return { status: "ok", acceptedIDs: ids };
  });
}

export async function writePresenceState(file: string, reports: PresenceReport[], ownerID: string | undefined, sequence: number | undefined, now: number): Promise<{ stale: boolean; updatedSessionIDs: string[] }> {
  const db = await openStateDatabase(file);
  return immediate(db, () => {
    if (ownerID && sequence !== undefined) {
      const current = db.query("SELECT last_sequence FROM presence_sequences WHERE owner_id=?").get(ownerID) as { last_sequence: number } | null;
      if (current && sequence <= current.last_sequence) return { stale: true, updatedSessionIDs: [] };
      db.query("INSERT INTO presence_sequences VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET last_sequence=excluded.last_sequence").run(ownerID, sequence);
    }
    const entries = db.query("SELECT room_id,protocol,receiver_owner_id,server_url,api_prefix,name,host FROM registry WHERE session_id=?");
    const update = db.query("UPDATE registry SET work_state=?,last_seen_at=? WHERE room_id=? AND session_id=?");
    const updatedSessionIDs: string[] = [];
    for (const report of reports) {
      let matched = false;
      for (const entry of entries.all(report.sessionID) as Array<Record<string, string | null>>) {
        const value: RegistryEntry = { serverUrl: String(entry.server_url), apiPrefix: String(entry.api_prefix), name: String(entry.name),
          ...(entry.protocol ? { protocol: entry.protocol as "v1" | "v2" } : {}), ...(entry.receiver_owner_id ? { receiverOwnerID: entry.receiver_owner_id } : {}), ...(entry.host ? { host: entry.host } : {}) };
        if (!presenceOwnerMatches(value, ownerID)) continue;
        update.run(report.state, now, String(entry.room_id), report.sessionID);
        matched = true;
      }
      if (matched) updatedSessionIDs.push(report.sessionID);
    }
    return { stale: false, updatedSessionIDs };
  });
}
