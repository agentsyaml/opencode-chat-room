import { memberActivity, type WorkState } from "../state/member-state.ts";
import { acknowledgeRead, acknowledgeReadWithReceipts, readChannelMembers, readReceipts, readState, recordMessageDeliveries, recordMessageReceipts, reportPresence, type ReceiptEvidence, type ReceiptIdentity } from "../state/store.ts";
import { isReceiverOwnerID } from "../state/receiver-owner.ts";
import { clearPendingAdmission } from "../center/queue.ts";
import { touchActive } from "./wake.ts";
import { announcementRoutes } from "./announcement-routes.ts";
import { jsonObject } from "./json-body.ts";
import { taskRoutes } from "./task-routes.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });
const states = new Set<WorkState>(["working", "idle", "waiting", "unknown"]);
type Report = { sessionID: string; receiverOwnerID?: string; state: WorkState };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function memberRoutes(req: Request, url: URL): Promise<Response | undefined> {
  const tasks = await taskRoutes(req, url);
  if (tasks) return tasks;
  const announcements = await announcementRoutes(req, url);
  if (announcements) return announcements;
  if (req.method === "POST" && url.pathname === "/read") {
    const body = await jsonObject<Record<string, unknown>>(req);
    if (!body) return json({ error: "JSON object body is required" }, 400);
    const ts = body.ts;
    const roomId = String(body.roomId ?? "");
    const sessionID = String(body.sessionID ?? "");
    const messageIDs = body.messageIDs;
    const hasReceipts = messageIDs !== undefined;
    if (
      body.ts === undefined ||
      body.ts === null ||
      !roomId ||
      !sessionID ||
      typeof ts !== "number" || !Number.isSafeInteger(ts) || ts <= 0 ||
      (hasReceipts && (!Array.isArray(messageIDs) || !messageIDs.length || messageIDs.length > 500 || messageIDs.some((id) => typeof id !== "string" || !id || id.length > 128) ||
        typeof body.membershipID !== "string" || !body.membershipID || body.membershipID.length > 128 ||
        typeof body.evidence !== "string" || !["displayed", "tool", "context"].includes(body.evidence) ||
        (body.receiverOwnerID !== undefined && !isReceiverOwnerID(body.receiverOwnerID))))
    ) {
      return json({ error: "invalid read acknowledgement" }, 400);
    }
    if (hasReceipts) {
      const result = await acknowledgeReadWithReceipts(roomId, sessionID, ts, messageIDs as string[], body.evidence as ReceiptEvidence, {
        membershipID: body.membershipID as string,
        ...(typeof body.receiverOwnerID === "string" ? { receiverOwnerID: body.receiverOwnerID } : {}),
      });
      if (result.status === "membership") return json({ error: "membership generation mismatch" }, 409);
      if (result.status === "messageIDs") return json({ error: "message IDs do not belong to this room" }, 400);
      if (result.status !== "ok") return json({ error: "read acknowledgement rejected" }, 400);
      clearPendingAdmission(sessionID, roomId, result.readThroughTs ?? 0);
      touchActive(sessionID);
      return json({ ok: true, acceptedIDs: result.acceptedIDs });
    }
    // Read watermark is the hottest write path; update the registry row directly
    // instead of rewriting every room and message.
    const actualTs = await acknowledgeRead(roomId, sessionID, ts);
    if (actualTs === null) return json({ error: "registry entry not found" }, 404);
    clearPendingAdmission(sessionID, roomId, actualTs);
    touchActive(sessionID);
    // Echo the clamped timestamp: the client stores what the server accepted
    // instead of its own clock, which may run ahead of the room's messages.
    return json({ ok: true, ts: actualTs });
  }
  const receiptRoute = url.pathname.match(/^\/rooms\/([^/]+)\/receipts$/);
  if (req.method === "POST" && receiptRoute) {
    const body: unknown = await req.json();
    if (!object(body)) return json({ error: "JSON object body is required" }, 400);
    const sessionID = body.sessionID, membershipID = body.membershipID, evidence = body.evidence;
    const ids = body.messageIDs;
    const ownerID = body.receiverOwnerID;
    if (typeof sessionID !== "string" || !sessionID || sessionID.length > 128 ||
      typeof membershipID !== "string" || !membershipID || membershipID.length > 128 ||
      !Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some((id) => typeof id !== "string" || !id || id.length > 128) ||
      typeof evidence !== "string" || !["displayed", "tool", "context"].includes(evidence) ||
      (ownerID !== undefined && !isReceiverOwnerID(ownerID))) return json({ error: "invalid message receipt" }, 400);
    const identity: ReceiptIdentity = { membershipID, ...(typeof ownerID === "string" ? { receiverOwnerID: ownerID } : {}) };
    const result = await recordMessageReceipts(decodeURIComponent(receiptRoute[1]!), sessionID, ids as string[], evidence as ReceiptEvidence, identity);
    if (result.status === "membership") return json({ error: "membership generation mismatch" }, 409);
    if (result.status === "messageIDs") return json({ error: "message IDs do not belong to this room" }, 400);
    return json({ acceptedIDs: result.acceptedIDs });
  }
  const deliveryRoute = url.pathname.match(/^\/rooms\/([^/]+)\/deliveries$/);
  if (req.method === "POST" && deliveryRoute) {
    const body: unknown = await req.json();
    if (!object(body)) return json({ error: "JSON object body is required" }, 400);
    const sessionID = body.sessionID, membershipID = body.membershipID, ownerID = body.receiverOwnerID, ids = body.messageIDs;
    if (typeof sessionID !== "string" || !sessionID || sessionID.length > 128 ||
      typeof membershipID !== "string" || !membershipID || membershipID.length > 128 ||
      !Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some((id) => typeof id !== "string" || !id || id.length > 128) ||
      !isReceiverOwnerID(ownerID)) return json({ error: "invalid message delivery" }, 400);
    const result = await recordMessageDeliveries(decodeURIComponent(deliveryRoute[1]!), sessionID, ids as string[], { membershipID, receiverOwnerID: ownerID });
    if (result.status === "membership") return json({ error: "membership generation mismatch" }, 409);
    if (result.status === "messageIDs") return json({ error: "message IDs do not belong to this room" }, 400);
    return json({ acceptedIDs: result.acceptedIDs });
  }
  const match = url.pathname.match(/^\/rooms\/([^/]+)\/(members|receipts|channels)$/);
  if (req.method === "GET" && match) {
    const roomID = decodeURIComponent(match[1]!);
    if (match[2] === "channels") return json({ channels: await readChannelMembers(roomID) });
    if (match[2] === "members") {
      const channels = await readChannelMembers(roomID);
      const channelNames = new Set(channels.map((channel) => channel.name));
      return json(await readState((svc, registry) => {
        const participants = new Set(svc.getParticipants(roomID).map((participant) => participant.id));
        const members = Object.entries(registry[roomID] ?? {}).map(([sessionID, entry]) => ({
          sessionID, membershipID: entry.membershipID!, name: entry.name, ...(entry.protocol ? { protocol: entry.protocol } : {}),
          ...(entry.host ? { host: entry.host } : {}),
          type: channelNames.has(entry.name) ? "channel" : entry.protocol === "v1" || entry.protocol === "v2" || Boolean(entry.host) ? "agent" : "human",
          activity: memberActivity(entry),
        }));
        // A bound channel account is a real member with a participant row but no
        // registry session, so the list has to add it from its account id; other-
        // wise the panel shows a room empty of the very account relaying into it.
        const seen = new Set(members.map((member) => member.name));
        for (const channel of channels) {
          if (seen.has(channel.name) || !participants.has(channel.id)) continue;
          members.push({
            sessionID: channel.id, membershipID: channel.id, name: channel.name,
            type: "channel", activity: { state: "unknown", observedAt: null },
          });
        }
        return members;
      }));
    }
    const registry = await readState((svc, entries) => { svc.getRoom(roomID); return entries[roomID] ?? {}; });
    const filter = url.searchParams.get("messageIDs");
    const ids = filter === null ? undefined : filter.split(",");
    if (ids && (!ids.length || ids.length > 500 || ids.some((id) => !id || id.length > 128))) return json({ error: "invalid message IDs" }, 400);
    const receipts = await readReceipts(roomID, ids);
    if (!receipts) return json({ error: "message IDs do not belong to this room" }, 400);
    return json({ receipts: receipts.map((item) => ({ messageID: item.messageID, readers: item.readers.map((reader) => ({ ...reader, currentMember: Boolean(registry[reader.sessionID]) })), ...(item.deliveredTo?.length ? { deliveredTo: item.deliveredTo } : {}) })), semantics: "per-message" });
  }
  if (req.method !== "POST" || url.pathname !== "/presence") return undefined;
  const body: unknown = await req.json();
  if (!object(body) || !Array.isArray(body.sessions) || body.sessions.length > 200) return json({ error: "sessions must be an array of at most 200 reports" }, 400);
  const ownerID = body.ownerID;
  const sequence = body.sequence;
  if ((ownerID !== undefined && !isReceiverOwnerID(ownerID)) ||
    (ownerID === undefined && sequence !== undefined) ||
    (ownerID !== undefined && (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0))) return json({ error: "invalid owner sequence" }, 400);
  const reports = new Map<string, Report>();
  for (const item of body.sessions) {
    if (!object(item) || typeof item.sessionID !== "string" || !item.sessionID || item.sessionID.length > 128 ||
      typeof item.state !== "string" || !states.has(item.state as WorkState) ||
      (item.receiverOwnerID !== undefined && (!isReceiverOwnerID(item.receiverOwnerID) || item.receiverOwnerID !== ownerID)) ||
      (ownerID === undefined && item.receiverOwnerID !== undefined)) return json({ error: "invalid presence report" }, 400);
    reports.set(item.sessionID, { sessionID: item.sessionID, state: item.state as WorkState,
      ...(typeof ownerID === "string" ? { receiverOwnerID: ownerID } : {}) });
  }
  const result = await reportPresence([...reports.values()], ownerID as string | undefined, sequence as number | undefined);
  return json({ updatedSessionIDs: result.stale ? [] : result.updatedSessionIDs });
}
