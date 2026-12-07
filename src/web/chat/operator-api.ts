// Data access and response parsing for the operator panel.
import type { ActionEntry, ManagedDetail, Member } from "./operator-manage.js";

export type RoomSummary = { id: string; name: string; ownerId: string; kind: string; memberCount: number; agentCount: number; lastActiveAt: number };
export type Candidate = { name: string; membershipID: string };
export type AuditEntry = { createdAt: number; previousOwner: string; targetName: string; reason: string };
export type RoomDetail = ManagedDetail & {
  room: { id: string; name: string; ownerId: string; ownerMembershipID: string | null; admins: string[]; members: Member[]; pendingJoins: number };
  candidates: Candidate[];
  audit: AuditEntry[];
  actions: ActionEntry[];
};
export type Pending = {
  roomId: string;
  membershipID: string;
  expectedOwnerId: string;
  expectedOwnerMembershipID: string | null;
  reason: string;
};

export type Api = { request: (path: string, init?: RequestInit) => Promise<Response>; readJson: (response: Response) => Promise<unknown> };

export function createApi(token: () => string): Api {
  return {
    async request(path, init = {}) {
      const headers = new Headers(init.headers);
      const key = token();
      if (key) headers.set("Authorization", `Bearer ${key}`);
      if (init.body) headers.set("Content-Type", "application/json");
      return fetch(path, {
        ...init,
        headers,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
    },
    async readJson(response) {
      try { return await response.json(); } catch { return null; }
    },
  };
}

export function parseRooms(value: unknown): RoomSummary[] | null {
  if (!value || typeof value !== "object") return null;
  const list = (value as { rooms?: unknown }).rooms;
  if (!Array.isArray(list)) return null;
  const result: RoomSummary[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const room = item as Record<string, unknown>;
    if (typeof room.id !== "string" || typeof room.name !== "string") continue;
    result.push({
      id: room.id,
      name: room.name,
      ownerId: typeof room.ownerId === "string" ? room.ownerId : "",
      kind: typeof room.kind === "string" ? room.kind : "group",
      memberCount: typeof room.memberCount === "number" ? room.memberCount : 0,
      agentCount: typeof room.agentCount === "number" ? room.agentCount : 0,
      lastActiveAt: typeof room.lastActiveAt === "number" ? room.lastActiveAt : 0,
    });
  }
  return result;
}

export function parseDetail(value: unknown, roomId: string): RoomDetail | null {
  if (!value || typeof value !== "object") return null;
  const root = value as Record<string, unknown>;
  const raw = root.room;
  if (!raw || typeof raw !== "object") return null;
  const room = raw as Record<string, unknown>;
  if (typeof room.id !== "string" || typeof room.name !== "string" || room.id !== roomId) return null;
  const candidates: Candidate[] = [];
  if (Array.isArray(root.candidates)) for (const item of root.candidates) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.name === "string" && typeof candidate.membershipID === "string" && candidate.membershipID) {
      candidates.push({ name: candidate.name, membershipID: candidate.membershipID });
    }
  }
  const audit: AuditEntry[] = [];
  if (Array.isArray(root.audit)) for (const item of root.audit) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    audit.push({
      createdAt: typeof entry.createdAt === "number" ? entry.createdAt : 0,
      previousOwner: typeof entry.previousOwner === "string" ? entry.previousOwner : "",
      targetName: typeof entry.targetName === "string" ? entry.targetName : "",
      reason: typeof entry.reason === "string" ? entry.reason : "",
    });
  }
  const admins = Array.isArray(room.admins) ? room.admins.filter((name): name is string => typeof name === "string") : [];
  const members: Member[] = [];
  if (Array.isArray(room.members)) for (const item of room.members) {
    if (!item || typeof item !== "object") continue;
    const member = item as Record<string, unknown>;
    if (typeof member.name !== "string") continue;
    const role = member.role === "owner" || member.role === "admin" ? member.role : "member";
    members.push({
      name: member.name,
      role,
      isAgent: member.isAgent === true,
      lastSeenAt: typeof member.lastSeenAt === "number" ? member.lastSeenAt : 0,
    });
  }
  const actions: ActionEntry[] = [];
  if (Array.isArray(root.actions)) for (const item of root.actions) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    actions.push({
      createdAt: typeof entry.createdAt === "number" ? entry.createdAt : 0,
      action: typeof entry.action === "string" ? entry.action : "",
      target: typeof entry.target === "string" ? entry.target : "",
      detail: typeof entry.detail === "string" ? entry.detail : "",
    });
  }
  return {
    room: {
      id: room.id,
      name: room.name,
      ownerId: typeof room.ownerId === "string" ? room.ownerId : "",
      ownerMembershipID: typeof room.ownerMembershipID === "string" ? room.ownerMembershipID : null,
      admins,
      members,
      pendingJoins: typeof room.pendingJoins === "number" ? room.pendingJoins : 0,
    },
    candidates,
    audit,
    actions,
  };
}

