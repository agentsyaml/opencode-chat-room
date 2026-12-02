import { randomUUID } from "node:crypto";
import { isUser } from "../src/state/roles.ts";
import type { StateDatabase } from "../src/state/sqlite.ts";

export type OperatorRoom = { id: string; name: string; ownerId: string };
export type OperatorRoomDetail = OperatorRoom & { ownerMembershipID: string | null };
export type OperatorCandidate = { name: string; membershipID: string };
export type OperatorAudit = { createdAt: number; previousOwner: string; targetName: string; reason: string };
export type OperatorAuditInput = {
  roomId: string;
  previousOwner: string;
  previousOwnerMembershipID: string | null;
  targetName: string;
  targetMembershipID: string;
  reason: string;
  createdAt: number;
};

export function listOperatorRooms(db: StateDatabase): OperatorRoom[] {
  const rows = db.query("SELECT id,name,owner_id AS ownerId FROM rooms WHERE COALESCE(kind,'group')='group' ORDER BY created_at,id").all() as Array<{ id: string; name: string; ownerId: string }>;
  return rows.map((row) => ({ id: String(row.id), name: String(row.name), ownerId: String(row.ownerId) }));
}

export function getOperatorRoom(db: StateDatabase, roomId: string): OperatorRoomDetail | undefined {
  const row = db.query("SELECT id,name,owner_id AS ownerId,owner_membership_id AS ownerMembershipID,kind FROM rooms WHERE id=?").get(roomId) as {
    id: string; name: string; ownerId: string; ownerMembershipID: string | null; kind: string | null;
  } | null;
  if (!row || (row.kind ?? "group") !== "group") return undefined;
  return {
    id: String(row.id), name: String(row.name), ownerId: String(row.ownerId),
    ownerMembershipID: row.ownerMembershipID ? String(row.ownerMembershipID) : null,
  };
}

// Only server-issued memberships for humans who are still joined. The join on
// participants rejects a registry row left behind by a departure, and isUser
// keeps the human rule identical to the transfer check.
export function listOperatorCandidates(db: StateDatabase, roomId: string): OperatorCandidate[] {
  const rows = db.query(`SELECT g.name AS name,g.membership_id AS membershipID,g.protocol AS protocol,g.host AS host,g.receiver_owner_id AS receiverOwnerID
    FROM registry g JOIN participants p ON p.room_id=g.room_id AND p.id=g.name
    WHERE g.room_id=? AND g.membership_id IS NOT NULL AND g.membership_id<>''
    ORDER BY g.name,g.membership_id`).all(roomId) as Array<{
      name: string; membershipID: string; protocol: string | null; host: string | null; receiverOwnerID: string | null;
    }>;
  return rows
    .filter((row) => isUser({ name: row.name, protocol: row.protocol, host: row.host, receiverOwnerID: row.receiverOwnerID }))
    .map((row) => ({ name: String(row.name), membershipID: String(row.membershipID) }));
}

export function listOperatorAudit(db: StateDatabase, roomId: string): OperatorAudit[] {
  const rows = db.query("SELECT created_at AS createdAt,previous_owner AS previousOwner,target_name AS targetName,reason FROM system_operator_audit WHERE room_id=? ORDER BY created_at DESC,id DESC LIMIT 20").all(roomId) as Array<{ createdAt: number | string; previousOwner: string; targetName: string; reason: string }>;
  return rows.map((row) => ({
    createdAt: Number(row.createdAt),
    previousOwner: String(row.previousOwner),
    targetName: String(row.targetName),
    reason: String(row.reason),
  }));
}

export function insertOperatorAudit(db: StateDatabase, input: OperatorAuditInput): void {
  db.query("INSERT INTO system_operator_audit(id,room_id,actor,previous_owner,previous_owner_membership,target_name,target_membership,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(randomUUID(), input.roomId, "operator", input.previousOwner, input.previousOwnerMembershipID,
      input.targetName, input.targetMembershipID, input.reason, input.createdAt);
}
