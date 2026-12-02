import { promises as fs } from "node:fs";
import path from "node:path";
import type { Room } from "../src/rooms/room-service.ts";
import { isUser } from "../src/state/roles.ts";
import type { StateDatabase } from "../src/state/sqlite.ts";
import { withStateTransaction } from "../src/state/sqlite-state.ts";
import { writeSqliteStateWithDatabase } from "../src/state/sqlite-state-store.ts";
import { databasePath } from "../src/state/store.ts";
import { operatorAuthorized } from "./operator-auth.ts";
import { getOperatorRoom, insertOperatorAudit, listOperatorAudit, listOperatorCandidates, listOperatorRooms } from "./operator-state.ts";
import { applyOwnerTransfer } from "./room-owner.ts";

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
      if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
      return await roomDetail(decodeSegment(detail[1]!));
    }
    const owner = p.match(/^\/system\/rooms\/([^/]+)\/owner$/);
    if (owner) {
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return await transferOwner(req, decodeSegment(owner[1]!));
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
    return { room, candidates: listOperatorCandidates(db, roomId), audit: listOperatorAudit(db, roomId) };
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
