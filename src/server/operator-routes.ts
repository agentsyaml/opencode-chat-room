import { promises as fs } from "node:fs";
import path from "node:path";
import { matchesParticipant } from "./participant-identity.ts";
import type { Room } from "../rooms/room-service.ts";
import { isUser } from "../state/roles.ts";
import type { StateDatabase } from "../state/sqlite.ts";
import { withStateTransaction } from "../state/sqlite-state.ts";
import { writeSqliteStateWithDatabase } from "../state/sqlite-state-store.ts";
import { databasePath } from "../state/store.ts";
import { operatorAuthorized } from "./operator-auth.ts";
import { getOperatorRoom, insertOperatorAction, insertOperatorAudit, listOperatorActions, listOperatorAudit, listOperatorCandidates, listOperatorMembers, listOperatorRooms } from "./operator-state.ts";
import { applyOwnerTransfer } from "./room-owner.ts";
import { clearPendingAdmission } from "../center/queue.ts";
import { removeRoomResources } from "../rooms/resources.ts";
import { findJoinRequest, removeJoinRequest } from "../state/sqlite-state.ts";
import { channelIdentity, ensureChannelAccountMember } from "../state/channel-entities.ts";
import { deleteRoomTask } from "../state/sqlite-tasks.ts";
import { joinRoomMember } from "./room-join.ts";

type RoomId = string;
type OperatorOptions = { here: string; token?: string };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});

// No inline script or style: the shell uses only the standalone fixed assets.
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

// Fixed allowlisted assets, served from the panel prefix so an old chat service
// worker cannot claim them. They carry no data or credentials.
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/system/operator.js": { file: "assets/chat/operator.js", type: "text/javascript; charset=utf-8" },
  "/system/operator-api.js": { file: "assets/chat/operator-api.js", type: "text/javascript; charset=utf-8" },
  "/system/operator-i18n.js": { file: "assets/chat/operator-i18n.js", type: "text/javascript; charset=utf-8" },
  "/system/operator-manage.js": { file: "assets/chat/operator-manage.js", type: "text/javascript; charset=utf-8" },
  "/system/operator.css": { file: "operator.css", type: "text/css; charset=utf-8" },
};

const readOnly = <T>(fn: (db: StateDatabase) => T): Promise<T> => withStateTransaction(databasePath(), fn);

async function serveFile(here: string, relative: string, type: string, method: string, extra: Record<string, string> = {}): Promise<Response> {
  const body = await fs.readFile(path.join(here, relative)).catch(() => null);
  if (body === null) return json({ error: "not found" }, 404);
  return new Response(method === "HEAD" ? null : body, {
    headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra },
  });
}

function decodeSegment(value: string): string {
  return decodeURIComponent(value);
}

export async function operatorRoutes(req: Request, url: URL, options: OperatorOptions): Promise<Response> {
  // A disabled panel looks like any other unknown path, even with a correct token.
  if (!options.token) return json({ error: "not found" }, 404);
  try {
    const p = url.pathname;
    const read = req.method === "GET" || req.method === "HEAD";
    // Shell and static assets load before auth: a browser cannot send a Bearer
    // header on navigation, and these files hold no room data.
    if (p === "/system") {
      if (!read) return json({ error: "method not allowed" }, 405);
      return serveFile(options.here, "system.html", "text/html; charset=utf-8", req.method, {
        "Content-Security-Policy": PAGE_CSP,
        "Referrer-Policy": "no-referrer",
      });
    }
    const asset = STATIC_FILES[p];
    if (asset) {
      if (!read) return json({ error: "method not allowed" }, 405);
      return serveFile(options.here, asset.file, asset.type, req.method);
    }
    // Auth precedes path parsing, file access and every database call.
    if (!operatorAuthorized(req, options.token)) return json({ error: "unauthorized" }, 401);
    if (p === "/system/rooms") {
      if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
      return json({ rooms: await readOnly(listOperatorRooms) });
    }
    const detail = p.match(/^\/system\/rooms\/([^/]+)$/);
    if (detail) {
      const roomId = decodeSegment(detail[1]!);
      if (req.method === "GET") return await roomDetail(roomId);
      if (req.method === "DELETE") return await deleteRoom(req, roomId);
      return json({ error: "method not allowed" }, 405);
    }
    const rename = p.match(/^\/system\/rooms\/([^/]+)\/rename$/);
    if (rename) {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return await renameRoom(req, decodeSegment(rename[1]!));
    }
    const joins = p.match(/^\/system\/rooms\/([^/]+)\/join-requests$/);
    if (joins) {
      if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
      return await listJoins(decodeSegment(joins[1]!));
    }
    const joinAction = p.match(/^\/system\/rooms\/([^/]+)\/join-requests\/([^/]+)\/(approve|deny)$/);
    if (joinAction) {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return await reviewJoin(decodeSegment(joinAction[1]!), decodeSegment(joinAction[2]!), joinAction[3] === "approve");
    }
    const memberRole = p.match(/^\/system\/rooms\/([^/]+)\/members\/role$/);
    if (memberRole) {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return await setMemberRole(req, decodeSegment(memberRole[1]!));
    }
    const memberRemove = p.match(/^\/system\/rooms\/([^/]+)\/members\/remove$/);
    if (memberRemove) {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return await removeMember(req, decodeSegment(memberRemove[1]!));
    }
    const owner = p.match(/^\/system\/rooms\/([^/]+)\/owner$/);
    if (owner) {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return await transferOwner(req, decodeSegment(owner[1]!));
    }
    const channels = p.match(/^\/system\/rooms\/([^/]+)\/channels$/);
    if (channels) {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return await bindChannel(req, decodeSegment(channels[1]!));
    }
    const task = p.match(/^\/system\/rooms\/([^/]+)\/tasks\/([^/]+)$/);
    if (task) {
      if (req.method !== "DELETE") return json({ error: "method not allowed" }, 405);
      return await removeTask(decodeSegment(task[1]!), decodeSegment(task[2]!));
    }
    return json({ error: "not found" }, 404);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof URIError) return json({ error: "invalid request" }, 400);
    return json({ error: "operator request failed" }, 500);
  }
}

async function roomDetail(roomId: string): Promise<Response> {
  if (!roomId || roomId.length > 128) return json({ error: "not found" }, 404);
  const detail = await readOnly((db) => {
    const room = getOperatorRoom(db, roomId);
    if (!room) return undefined;
    const pendingJoins = Number((db.query("SELECT COUNT(*) AS n FROM room_join_requests WHERE room_id=?").get(roomId) as { n: number } | null)?.n ?? 0);
    return {
      room: { ...room, admins: [...(room.adminIds ?? [])], members: listOperatorMembers(db, roomId), pendingJoins },
      candidates: listOperatorCandidates(db, roomId),
      audit: listOperatorAudit(db, roomId),
      actions: listOperatorActions(db, roomId),
    };
  });
  return detail ? json(detail) : json({ error: "not found" }, 404);
}

type TransferResult = { status: 404 } | { status: 409; error: string } | { changed: boolean };

async function transferOwner(req: Request, roomId: string): Promise<Response> {
  if (!roomId || roomId.length > 128) return json({ error: "not found" }, 404);
  let value: unknown;
  try { value = await req.json(); } catch { return json({ error: "invalid request" }, 400); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return json({ error: "invalid request" }, 400);
  const body = value as Record<string, unknown>;
  const membershipID = typeof body.membershipID === "string" ? body.membershipID : "";
  // An ownerless group stores ownerId ""; an empty snapshot is valid, a missing
  // or non-string one is not.
  const expectedOwnerId = body.expectedOwnerId;
  const expectedOwnerMembershipID = body.expectedOwnerMembershipID === null
    ? null
    : typeof body.expectedOwnerMembershipID === "string" ? body.expectedOwnerMembershipID : undefined;
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!membershipID || membershipID.length > 128) return json({ error: "invalid request" }, 400);
  if (typeof expectedOwnerId !== "string" || expectedOwnerId.length > 64) return json({ error: "invalid request" }, 400);
  if (expectedOwnerMembershipID === undefined || (expectedOwnerMembershipID !== null && expectedOwnerMembershipID.length > 128)) {
    return json({ error: "invalid request" }, 400);
  }
  if (!reason || reason.length > 200) return json({ error: "invalid request" }, 400);

  const result = await writeSqliteStateWithDatabase(databasePath(), (svc, registry, db): TransferResult => {
    let room: Room;
    try { room = svc.getRoom(roomId); } catch { return { status: 404 }; }
    if ((room.kind ?? "group") !== "group") return { status: 404 };
    // The caller's view must still match the stored owner, bound membership included.
    if (room.ownerId !== expectedOwnerId || (room.ownerMembershipID ?? null) !== expectedOwnerMembershipID) {
      return { status: 409, error: "stale room state" };
    }
    const target = Object.values(registry[roomId] ?? {}).find((entry) =>
      entry.membershipID === membershipID && isUser(entry) && room.participants.has(entry.name));
    if (!target?.membershipID) return { status: 409, error: "target is not an eligible member" };
    const targetMembershipID = target.membershipID;
    // An exact repeat of the current owner is a no-op: no event, no audit.
    if (target.name === room.ownerId && (room.ownerMembershipID ?? null) === targetMembershipID) {
      return { changed: false };
    }
    const previousOwner = room.ownerId;
    const previousOwnerMembershipID = room.ownerMembershipID ?? null;
    applyOwnerTransfer(room, { name: target.name, membershipID: targetMembershipID });
    svc.addEvent(roomId, `System operator handed the room to ${target.name}`);
    insertOperatorAudit(db, {
      roomId, previousOwner, previousOwnerMembershipID,
      targetName: target.name, targetMembershipID, reason, createdAt: Date.now(),
    });
    return { changed: true };
  });
  if ("status" in result) {
    return result.status === 404 ? json({ error: "not found" }, 404) : json({ error: result.error }, 409);
  }
  return json({ changed: result.changed });
}


async function readJson(req: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = await req.json();
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

async function renameRoom(req: Request, roomId: string): Promise<Response> {
  const body = await readJson(req);
  if (!body) return json({ error: "invalid request" }, 400);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 64) return json({ error: "name must be 1-64 characters" }, 400);
  const result = await writeSqliteStateWithDatabase(databasePath(), (svc, _registry, db) => {
    let room: Room;
    try { room = svc.getRoom(roomId); } catch { return { status: 404 as const }; }
    if ((room.kind ?? "group") !== "group") return { status: 404 as const };
    const previous = room.name;
    if (previous === name) return { changed: false };
    room.name = name;
    svcAddEvent(svc, roomId, `System operator renamed the room from "${previous}" to "${name}"`);
    insertOperatorAction(db, roomId, "rename", name, previous);
    return { changed: true };
  });
  return "status" in result ? json({ error: "not found" }, 404) : json({ changed: result.changed });
}

function svcAddEvent(svc: { addEvent(roomId: string, text: string): unknown }, roomId: string, text: string): void {
  svc.addEvent(roomId, text);
}

async function deleteRoom(req: Request, roomId: string): Promise<Response> {
  const body = await readJson(req);
  if (!body) return json({ error: "invalid request" }, 400);
  const confirmName = typeof body.name === "string" ? body.name.trim() : "";
  if (!confirmName || confirmName.length > 64) return json({ error: "type the room name to confirm" }, 400);
  const result = await writeSqliteStateWithDatabase(databasePath(), (svc, registry, db) => {
    let room: Room;
    try { room = svc.getRoom(roomId); } catch { return { status: 404 as const }; }
    if ((room.kind ?? "group") !== "group") return { status: 404 as const };
    if (room.name !== confirmName) return { status: 409 as const, error: "room name does not match" };
    const sessions = Object.entries(registry[roomId] ?? {}).map(([sid]) => sid);
    svc.deleteRoom(roomId);
    delete registry[roomId];
    insertOperatorAction(db, roomId, "delete", room.name, `${sessions.length} members`);
    return { sessions };
  });
  if ("status" in result) return result.status === 404 ? json({ error: "not found" }, 404) : json({ error: result.error }, 409);
  await removeRoomResources(roomId).catch(() => console.error("failed to clean deleted room resources", roomId));
  for (const sid of result.sessions) clearPendingAdmission(sid, roomId, Number.MAX_SAFE_INTEGER);
  return json({ ok: true });
}

async function setMemberRole(req: Request, roomId: RoomId): Promise<Response> {
  const body = await readJson(req);
  if (!body) return json({ error: "invalid request" }, 400);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const role = body.role === "admin" || body.role === "member" ? body.role : undefined;
  if (!name || name.length > 64 || !role) return json({ error: "name and role are required" }, 400);
  const result = await writeSqliteStateWithDatabase(databasePath(), (svc, registry, db) => {
    let room: Room;
    try { room = svc.getRoom(roomId); } catch { return { status: 404 as const }; }
    const entry = Object.values(registry[roomId] ?? {}).find((candidate) => candidate.name === name && isUser(candidate));
    if (!entry) return { status: 409 as const, error: "target is not a joined human member" };
    if (name === room.ownerId) return { status: 409 as const, error: "the owner is already an administrator" };
    const admins = new Set(room.adminIds ?? []);
    if (role === "admin") admins.add(name); else admins.delete(name);
    room.adminIds = [...adminsCheck(admins)];
    const ids = new Set(room.adminMembershipIDs ?? []);
    if (role === "admin" && entry.membershipID) ids.add(entry.membershipID);
    if (role === "member" && entry.membershipID) ids.delete(entry.membershipID);
    if (ids.size) room.adminMembershipIDs = [...ids]; else delete room.adminMembershipIDs;
    insertOperatorAction(db, roomId, role === "admin" ? "grant-admin" : "revoke-admin", name, "");
    return { changed: true };
  });
  return "status" in result ? json({ error: result.error }, result.status) : json({ changed: result.changed });
}

function adminsCheck(names: Set<string>): Set<string> { return names; }

async function removeMember(req: Request, roomId: string): Promise<Response> {
  const body = await readJson(req);
  if (!body) return json({ error: "invalid request" }, 400);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 64) return json({ error: "name is required" }, 400);
  const result = await writeSqliteStateWithDatabase(databasePath(), (svc, registry, db) => {
    let room: Room;
    try { room = svc.getRoom(roomId); } catch { return { status: 404 as const }; }
    if (name === room.ownerId) return { status: 409 as const, error: "the owner cannot be removed; transfer the room first" };
    const sessions = Object.entries(registry[roomId] ?? {}).filter(([, entry]) => entry.name === name).map(([sid]) => sid);
    // A stale participant has no registry entry at all (`Qwen Omni` was stored
    // as the slug `qwen-omni` by an older version). Returning 404 on "no
    // session" is why such a row could never be removed.
    const participantIDs = [...room.participants.entries()]
      .filter(([id, participant]) => participant.name === name || matchesParticipant(id, name))
      .map(([id]) => id);
    if (!sessions.length && !participantIDs.length) return { status: 404 as const };
    for (const sid of sessions) delete registry[roomId]![sid];
    for (const id of participantIDs) svc.leaveRoom(roomId, id);
    if (room.adminIds) { room.adminIds = room.adminIds.filter((admin) => admin !== name); if (!room.adminIds.length) delete room.adminIds; }
    insertOperatorAction(db, roomId, "remove-member", name, `${sessions.length} sessions`);
    return { sessions };
  });
  if ("status" in result) return result.status === 404 ? json({ error: "not found" }, 404) : json({ error: result.error }, 409);
  for (const sid of result.sessions) clearPendingAdmission(sid, roomId, Number.MAX_SAFE_INTEGER);
  return json({ ok: true });
}


async function listJoins(roomId: string): Promise<Response> {
  if (!roomId || roomId.length > 128) return json({ error: "not found" }, 404);
  const rows = await readOnly((db) => db.query(
    "SELECT session_id AS sessionID,participant_id AS participantId,name,is_agent AS isAgent,created_at AS createdAt FROM room_join_requests WHERE room_id=? ORDER BY created_at"
  ).all(roomId) as Array<{ sessionID: string; participantId: string; name: string; isAgent: number; createdAt: number }>);
  return json({ requests: rows.map((row) => ({
    sessionID: String(row.sessionID), participantId: String(row.participantId), name: String(row.name),
    isAgent: Number(row.isAgent) === 1, createdAt: Number(row.createdAt),
  })) });
}

async function reviewJoin(roomId: string, requestSessionID: string, approve: boolean): Promise<Response> {
  if (!roomId || roomId.length > 128 || !requestSessionID || requestSessionID.length > 128) return json({ error: "not found" }, 404);
  const result = await writeSqliteStateWithDatabase(databasePath(), (svc, registry, db) => {
    let room: Room;
    try { room = svc.getRoom(roomId); } catch { return { status: 404 as const }; }
    const request = findJoinRequest(db, roomId, requestSessionID);
    if (!request) return { status: 404 as const, error: "join request not found" };
    if (!approve) {
      removeJoinRequest(db, roomId, requestSessionID);
      insertOperatorAction(db, roomId, "deny-join", request.name, "");
      return { ok: true as const };
    }
    if (registry[roomId]?.[request.sessionID]) {
      removeJoinRequest(db, roomId, requestSessionID);
      return { status: 409 as const, error: "requester already joined the room" };
    }
    if (svc.containsParticipant(roomId, request.participantId)) {
      removeJoinRequest(db, roomId, requestSessionID);
      return { status: 409 as const, error: "participant name is already in use in this room" };
    }
    removeJoinRequest(db, roomId, requestSessionID);
    joinRoomMember(svc, registry, roomId, {
      sessionID: request.sessionID,
      participantId: request.participantId,
      name: request.name,
      ...(request.protocol ? { protocol: request.protocol } : {}),
      ...(request.receiverOwnerID ? { receiverOwnerID: request.receiverOwnerID } : {}),
      ...(request.directory ? { directory: request.directory } : {}),
      ...(request.host ? { host: request.host } : {}),
      notify: true,
    });
    insertOperatorAction(db, roomId, "approve-join", request.name, "");
    return { ok: true as const };
  });
  return "ok" in result ? json({ ok: true }) : json({ error: result.error }, result.status);
}

/** A name that can be stored as platform or account: no separator of its own. */
function accountPart(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && !/[\s/]/.test(value) ? value : undefined;
}

/**
 * Bind or unbind a channel account without the room-owner click: this is the
 * operator's copy of the owner-only room route, and it writes through the same
 * member id, participant row and event so the member list stays truthful.
 */
async function bindChannel(req: Request, roomId: string): Promise<Response> {
  const body = await readJson(req);
  if (!body) return json({ error: "invalid request" }, 400);
  const platform = accountPart(body.platform);
  const account = accountPart(body.account);
  const action = body.action !== "add" && body.action !== "remove" ? undefined : body.action;
  if (!accountPart(roomId) || !platform || !account || !action) {
    return json({ error: "platform, account and action are required" }, 400);
  }
  const result = await writeSqliteStateWithDatabase(databasePath(), (svc, _registry, db) => {
    let room: Room;
    try { room = svc.getRoom(roomId); } catch { return { status: 404 as const, error: "not found" }; }
    if ((room.kind ?? "group") !== "group") return { status: 409 as const, error: "channel accounts bind to group rooms" };
    const identity = channelIdentity(platform, account);
    if (action === "add") {
      const existed = svc.containsParticipant(roomId, identity.accountId);
      ensureChannelAccountMember(db, svc, { platform, account, roomId });
      // ensureChannelAccountMember silently drops a room that vanished between
      // the bind check and the write; report it instead of claiming success.
      if (!svc.containsParticipant(roomId, identity.accountId)) return { status: 409 as const, error: "room is not writable" };
      if (!existed) svc.addEvent(roomId, `${identity.name} joined the room`);
      insertOperatorAction(db, roomId, "bind-channel", identity.name, existed ? "already bound" : "");
      return { changed: !existed };
    }
    const tables = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='channel_account_rooms'").get();
    if (tables) db.query("DELETE FROM channel_account_rooms WHERE channel_account_id=? AND room_id=?").run(identity.accountId, roomId);
    if (svc.containsParticipant(roomId, identity.accountId)) svc.leaveRoom(roomId, identity.accountId);
    const key = `${platform}/${account}`;
    if (room.channelAgentAccounts) {
      const next = Object.fromEntries(Object.entries(room.channelAgentAccounts)
        .map(([name, list]) => [name, list.filter((entry) => entry !== key)] as const)
        .filter(([, list]) => list.length));
      if (Object.keys(next).length) room.channelAgentAccounts = next; else delete room.channelAgentAccounts;
    }
    svcAddEvent(svc, roomId, `${identity.name} left the room`);
    insertOperatorAction(db, roomId, "unbind-channel", identity.name, "");
    return { changed: true };
  });
  if ("status" in result) return json({ error: result.error }, result.status);
  return json({ changed: result.changed });
}

/** Operator task delete: the room task limit is the reason this exists. */
async function removeTask(roomId: string, taskId: string): Promise<Response> {
  if (!accountPart(roomId) || !accountPart(taskId)) return json({ error: "not found" }, 404);
  const removed = await writeSqliteStateWithDatabase(databasePath(), (_svc, _registry, db) => {
    const gone = deleteRoomTask(db, roomId, taskId);
    if (gone) insertOperatorAction(db, roomId, "delete-task", taskId, "");
    return gone;
  });
  return removed ? json({ ok: true }) : json({ error: "task not found" }, 404);
}
