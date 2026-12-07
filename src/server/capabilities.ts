// ChatRoom's own platform capabilities. The same versioned feature vocabulary
// adapters declare, so a ChatRoom center can be driven like any other IM.
import type { FeatureDeclaration } from "../../packages/chat-room-channeld/src/protocol.ts";
import { centerAction } from "../center/center-client.ts";
import { isForwardTarget } from "../center/forward-client.ts";
import { readChannelMembers, readState } from "../state/store.ts";

export const CHATROOM_PLATFORM = "chatroom";

// Only features this server actually answers below. Undeclared means unsupported.
export const CHATROOM_FEATURES: Record<string, FeatureDeclaration[]> = {
  "chat.list": [{ version: "v1", direction: "both" }],
  "chat.members": [{ version: "v1", direction: "receive" }],
  "chat.channels": [{ version: "v1", direction: "receive" }],
  "chat.announcement": [{ version: "v1", direction: "receive" }],
  "message.text": [{ version: "v1", direction: "both" }],
  "message.history": [{ version: "v1", direction: "both", limits: { mode: "cursor" } }],
  "message.forward": [{ version: "v1", direction: "both" }],
  "message.forward_targets": [{ version: "v1", direction: "receive" }],
  "skill.read": [{ version: "v1", direction: "receive" }],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type CapabilityParams = Record<string, unknown>;

function textParam(params: CapabilityParams, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberParam(params: CapabilityParams, key: string): number | undefined {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** One declared feature id to the room action that implements it. */
function actionFor(op: string, params: CapabilityParams, sessionID: string): Record<string, unknown> | { error: string } {
  const roomId = textParam(params, "roomId");
  const needRoom = () => (roomId ? undefined : "roomId is required");
  const missing = (key: string) => `${key} is required`;
  switch (op) {
    case "chat.list":
      return { action: "list" };
    case "chat.members":
      return needRoom() ? { error: needRoom()! } : { action: "members", roomId };
    case "chat.announcement":
      return needRoom() ? { error: needRoom()! } : { action: "announcement_list", roomId };
    case "message.text": {
      if (!roomId) return { error: missing("roomId") };
      const text = textParam(params, "text");
      if (!text) return { error: missing("text") };
      return { action: "send", roomId, text };
    }
    case "message.forward_targets":
      return needRoom() ? { error: needRoom()! } : { action: "forward_targets", roomId };
    case "message.forward": {
      if (!roomId) return { error: missing("roomId") };
      const messageId = textParam(params, "messageId");
      if (!messageId) return { error: missing("messageId") };
      const target = params.target;
      if (!isForwardTarget(target)) return { error: "target must be one exact ready target" };
      return { action: "forward", roomId, messageId, target };
    }
    case "message.history":
      return needRoom() ? { error: needRoom()! } : {
        action: "catch_up",
        roomId,
        afterSeq: numberParam(params, "afterSeq") ?? 0,
        limit: Math.min(Math.max(numberParam(params, "limit") ?? 50, 1), 200),
      };
    default:
      return { error: `${op} is not declared` };
  }
}

export async function capabilityRoutes(
  req: Request,
  url: URL,
  opts: { center?: string; token?: string },
): Promise<Response | undefined> {
  if (url.pathname === "/capabilities") {
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    return json({ platform: CHATROOM_PLATFORM, displayName: "ChatRoom", features: CHATROOM_FEATURES });
  }
  if (url.pathname !== "/capabilities/op" || req.method !== "POST") return undefined;
  if (!opts.center) return json({ ok: false, code: "unavailable", detail: "center is not configured" }, 503);
  let body: CapabilityParams;
  try {
    body = (await req.json()) as CapabilityParams;
  } catch {
    return json({ ok: false, code: "bad_request", detail: "body must be JSON" }, 400);
  }
  const op = typeof body.op === "string" ? body.op : "";
  const sessionID = textParam(body, "sessionID");
  const params = (body.params && typeof body.params === "object" ? body.params : {}) as CapabilityParams;
  if (!op) return json({ ok: false, code: "bad_request", detail: "op is required" }, 400);
  if (!sessionID) return json({ ok: false, code: "bad_request", detail: "sessionID is required" }, 400);
  if (op === "chat.channels") {
    const roomId = textParam(params, "roomId");
    if (!roomId) return json({ ok: false, code: "bad_request", detail: "roomId is required" }, 400);
    try {
      const member = await readState((service, registry) => {
        service.getRoom(roomId);
        return Boolean(registry[roomId]?.[sessionID]);
      });
      if (!member) return json({ ok: false, code: "forbidden", detail: "session is not a room member" }, 403);
    } catch {
      return json({ ok: false, code: "not_found", detail: `room not found: ${roomId}` }, 404);
    }
    return json({ ok: true, data: { channels: await readChannelMembers(roomId) } });
  }
  const args = actionFor(op, params, sessionID);
  if ("error" in args) return json({ ok: false, code: "unsupported", detail: args.error }, 400);
  const result = await centerAction({ center: opts.center, token: opts.token ?? "" }, args as never, sessionID);
  if (result.startsWith("error:")) {
    return json({ ok: false, code: "failed", detail: result.slice("error:".length).trim() }, 502);
  }
  let data: unknown = { result };
  try {
    data = JSON.parse(result);
  } catch {
    // Plain confirmations such as "sent message_id=…" stay a string.
  }
  return json({ ok: true, data });
}
