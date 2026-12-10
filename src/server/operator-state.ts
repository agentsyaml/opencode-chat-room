import { parseStringList } from "../state/json-parse.ts";
import { randomUUID } from "node:crypto";
import { isUser } from "../state/roles.ts";
import type { StateDatabase } from "../state/sqlite.ts";

export type OperatorRoom = {
  id: string; name: string; ownerId: string; kind: "group";
  memberCount: number; agentCount: number; lastActiveAt: number | null;
};
export type OperatorRoomDetail = OperatorRoom & {
  ownerMembershipID: string | null;
  adminIds: string[];
  admins: string[];
  members: OperatorMember[];
  pendingJoins: number;
};
export type OperatorMember = { name: string; role: "owner" | "admin" | "member"; isAgent: boolean; lastSeenAt: number | null };
export type OperatorCandidate = { name: string; membershipID: string };
export type OperatorAudit = { createdAt: number; previousOwner: string; targetName: string; reason: string };
export type OperatorAction = { createdAt: number; action: string; target: string; detail: string };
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
  const rows = db.query(`SELECT r.id,r.name,r.owner_id AS ownerId,
    (SELECT COUNT(*) FROM participants p WHERE p.room_id=r.id) AS memberCount,
    (SELECT COUNT(*) FROM registry g WHERE g.room_id=r.id AND g.protocol IS NOT NULL) AS agentCount,
    (SELECT MAX(m.created_at) FROM messages m WHERE m.room_id=r.id) AS lastActiveAt
    FROM rooms r WHERE COALESCE(r.kind,'group')='group' ORDER BY r.created_at,r.id`).all() as Array<{
      id: string; name: string; ownerId: string; memberCount: number; agentCount: number; lastActiveAt: number | null;
    }>;
  return rows.map((row) => ({
    id: String(row.id), name: String(row.name), ownerId: String(row.ownerId), kind: "group" as const,
    memberCount: Number(row.memberCount), agentCount: Number(row.agentCount),
    lastActiveAt: row.lastActiveAt === null ? null : Number(row.lastActiveAt),
  }));
}

export function listOperatorMembers(db: StateDatabase, roomId: string): OperatorMember[] {
  const room = db.query("SELECT owner_id AS ownerId,admin_names AS adminNames FROM rooms WHERE id=?").get(roomId) as
    { ownerId: string; admin_names?: string; adminNames: string | null } | null;
  if (!room) return [];
  const admins = new Set<string>(parseStringList(room.adminNames) ?? []);
  const rows = db.query(`SELECT p.name AS name, g.protocol AS protocol, g.last_seen_at AS lastSeenAt
    FROM participants p LEFT JOIN registry g ON g.room_id=p.room_id AND (g.name=p.name OR g.name=p.id)
    WHERE p.room_id=? ORDER BY p.joined_at, p.name`).all(roomId) as Array<{
      name: string; protocol: string | null; lastSeenAt: number | null;
    }>;
  return rows.map((row) => {
    const name = String(row.name);
    return {
      name,
      role: name === String(room.ownerId) ? "owner" as const : admins.has(name) ? "admin" as const : "member" as const,
      isAgent: row.protocol !== null,
      lastSeenAt: row.lastSeenAt === null ? null : Number(row.lastSeenAt),
    };
  });
}

export function listOperatorActions(db: StateDatabase, roomId: string): OperatorAction[] {
  const rows = db.query("SELECT created_at AS createdAt,action,target,detail FROM system_operator_actions WHERE room_id=? ORDER BY created_at DESC,id DESC LIMIT 50").all(roomId) as Array<{
    createdAt: number; action: string; target: string; detail: string;
  }>;
  return rows.map((row) => ({
    createdAt: Number(row.createdAt), action: String(row.action), target: String(row.target), detail: String(row.detail),
  }));
}

export function insertOperatorAction(db: StateDatabase, roomId: string, action: string, target: string, detail: string, actor = "operator"): void {
  db.query("INSERT INTO system_operator_actions(id,room_id,actor,action,target,detail,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(randomUUID(), roomId, actor.slice(0, 128), action, target.slice(0, 200), detail.slice(0, 500), Date.now());
}

export function getOperatorRoom(db: StateDatabase, roomId: string): Omit<OperatorRoomDetail, "members" | "admins" | "pendingJoins"> | undefined {
  const row = db.query(`SELECT r.id,r.name,r.owner_id AS ownerId,r.owner_membership_id AS ownerMembershipID,r.kind,r.admin_names AS adminNames,
    (SELECT COUNT(*) FROM participants p WHERE p.room_id=r.id) AS memberCount,
    (SELECT COUNT(*) FROM registry g WHERE g.room_id=r.id AND g.protocol IS NOT NULL) AS agentCount,
    (SELECT MAX(m.created_at) FROM messages m WHERE m.room_id=r.id) AS lastActiveAt
  FROM rooms r WHERE r.id=?`).get(roomId) as {
    id: string; name: string; ownerId: string; ownerMembershipID: string | null; kind: string | null;
    adminNames: string | null; memberCount: number; agentCount: number; lastActiveAt: number | null;
  } | null;
  if (!row || (row.kind ?? "group") !== "group") return undefined;
  return {
    id: String(row.id), name: String(row.name), ownerMembershipID: row.ownerMembershipID ? String(row.ownerMembershipID) : null,
    ownerId: String(row.ownerId), kind: "group" as const,
    memberCount: Number(row.memberCount), agentCount: Number(row.agentCount),
    lastActiveAt: row.lastActiveAt === null ? null : Number(row.lastActiveAt),
    adminIds: parseStringList(row.adminNames) ?? [],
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
