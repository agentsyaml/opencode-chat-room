// Forwarding and channel-account routes: what a room client asks the relay to
// do. The host lifecycle lives in channels.ts; this file only reads a runtime.
import { randomUUID } from "node:crypto";

import { channelAccountsFor } from "../protocol/room.ts";
import { plainMentions } from "../protocol/mention-text.ts";
import { databasePath } from "../state/store.ts";
import { openStateDatabase, writeSqliteStateWithDatabase } from "../state/sqlite-state.ts";
import { channelIdentity, ensureChannelAccountMember } from "../state/channel-entities.ts";
import { readChannelAccounts } from "../state/sqlite-channels.ts";
import { isRoomAdmin } from "./room-owner.ts";
import {
  EVENT_SCHEMA_VERSION,
  matchRules,
  readChannelStats,
  targetKey,
  type Endpoint,
  type IngestEvent,
  type RuleTarget,
} from "../../packages/chat-room-channeld/src/public.ts";
import { forwardAttachments } from "./channel-attachments.ts";
import { jsonObject } from "./json-body.ts";
import { channelSendDenial, memberName, readChannelPolicy } from "./channel-policy.ts";
import type { ChannelController, ChannelsRuntime } from "./channels.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_SESSION = 128;
const MAX_REQUEST_ID = 200;

function parseTarget(value: unknown): RuleTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.platform !== "string" || !IDENTIFIER.test(raw.platform)
    || typeof raw.account !== "string" || !IDENTIFIER.test(raw.account)
    || typeof raw.room !== "string" || !IDENTIFIER.test(raw.room)
  ) return undefined;
  return { platform: raw.platform, account: raw.account, room: raw.room };
}

type ForwardableMessage = { text: string; createdAt: number; senderId: string; parentMessageId?: string; ui?: unknown };

/** A malformed percent escape must not become a 500. */
function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** Member + live message check; undefined covers missing, recalled, and non-member. */
/** The chat a relayed room message came from, recorded at relay time. */
async function readInboundOrigin(roomId: string, messageId: string): Promise<{ platform: string; account: string; chatId: string } | undefined> {
  const db = await openStateDatabase(databasePath());
  const exists = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='channel_inbound_messages'").get();
  if (!exists) return undefined;
  const row = db.query("SELECT platform, account, chat_id FROM channel_inbound_messages WHERE room_id = ? AND message_id = ?")
    .get(roomId, messageId) as { platform: string; account: string; chat_id: string } | null;
  return row ? { platform: row.platform, account: row.account, chatId: row.chat_id } : undefined;
}

async function readForwardableMessage(
  roomId: string,
  messageId: string,
  sessionID: string,
): Promise<ForwardableMessage | undefined> {
  if (!await memberName(roomId, sessionID)) return undefined;
  const db = await openStateDatabase(databasePath());
  const row = db.query("SELECT text, created_at, answer_to, recalled_at, ui, sender_id FROM messages WHERE room_id = ? AND id = ?")
    .get(roomId, messageId) as {
      text: string;
      created_at: number;
      answer_to: string | null;
      recalled_at: number | null;
      ui: string | null;
      sender_id: string;
    } | null;
  if (!row || row.recalled_at !== null) return undefined;
  let ui: unknown;
  if (row.ui) {
    try { ui = JSON.parse(row.ui) as unknown; } catch { ui = undefined; }
  }
  return {
    text: row.text,
    createdAt: Number(row.created_at),
    senderId: row.sender_id,
    ...(row.answer_to ? { parentMessageId: row.answer_to } : {}),
    ...(ui ? { ui } : {}),
  };
}

/**
 * A channel message is already in a chat. Sending it out again echoes it back
 * to where it came from, so such messages never take part in outbound delivery:
 * the inbound record covers relayed messages, and the `chanacct_` sender
 * covers rows written before that table existed.
 */
async function isChannelOriginated(roomId: string, messageId: string, senderId: string): Promise<boolean> {
  if (senderId.startsWith("chanacct_")) return true;
  return Boolean(await readInboundOrigin(roomId, messageId));
}

/** Sender of a stored room message; undefined while a draft has no row yet. */
async function readMessageSender(roomId: string, messageId: string): Promise<string | undefined> {
  const db = await openStateDatabase(databasePath());
  const row = db.query("SELECT sender_id FROM messages WHERE room_id = ? AND id = ?").get(roomId, messageId) as
    { sender_id: string } | null;
  return row ? row.sender_id : undefined;
}

async function isRoomMember(roomId: string, sessionID: string): Promise<boolean> {
  return Boolean(await memberName(roomId, sessionID));
}

/** Targets of rules whose source is this room's forward requests and whose account is ready. */
async function forwardTargets(runtime: ChannelsRuntime, roomId: string, staticOnly = false): Promise<RuleTarget[]> {
  const probe: IngestEvent = {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: "forward-targets",
    kind: "message.forward_requested",
    source: { platform: "chatroom", accountId: "center", roomId },
    actor: { platform: "chatroom", identityNamespace: "session", nativeUserId: "" },
    sourceDedupKey: "forward-targets",
    receivedAt: new Date(0).toISOString(),
  };
  const config = runtime.config;
  const seen = new Set<string>();
  const targets: RuleTarget[] = [];
  for (const rule of matchRules(config, probe)) {
    for (const target of rule.to) {
      if (target.room === "*") continue;
      if (runtime.host.targetStatus(target.platform, target.account) !== "ready") continue;
      const key = `${target.platform}/${target.account}/${target.room}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(target);
    }
  }
  // Dynamic targets: only rooms whose rules declare a wildcard target may send
  // a reply back to a chat that wrote to them; the server records the chat.
  const wildcards = matchRules(config, probe)
    .flatMap((rule) => rule.to)
    .filter((target) => target.room === "*");
  if (wildcards.length && !staticOnly) {
    const db = await openStateDatabase(databasePath());
    const exists = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='channel_inbound_sources'").get();
    if (!exists) return targets;
    const rows = db.query(
      "SELECT platform, account, chat_id FROM channel_inbound_sources WHERE room_id = ? ORDER BY last_at DESC LIMIT 20",
    ).all(roomId) as Array<{ platform: string; account: "string"; chat_id: string }>;
    for (const row of rows) {
      const matched = wildcards.find((target) => target.platform === row.platform && target.account === row.account);
      if (!matched || seen.has(`${row.platform}/${row.account}/${row.chat_id}`)) continue;
      if (runtime.host.targetStatus(row.platform, row.account) !== "ready") continue;
      seen.add(`${row.platform}/${row.account}/${row.chat_id}`);
      targets.push({ platform: row.platform, account: row.account, room: row.chat_id });
    }
  }
  return targets;
}

/** Messages already shown as a live card, per linked chat. */
const streamed = new Set<string>();
const streamedKey = (roomId: string, messageId: string, target: RuleTarget) =>
  `${roomId}:${messageId}:${target.platform}/${target.account}/${target.room}`;

/** Push one text update to every ready linked target that supports message.stream. */
export async function publishStream(
  runtime: ChannelsRuntime,
  args: { roomId: string; messageId: string; sessionID: string; text: string; done: boolean },
): Promise<void> {
  // A channel message must not reappear in a chat as a live card either.
  const senderId = await readMessageSender(args.roomId, args.messageId);
  if (senderId !== undefined && await isChannelOriginated(args.roomId, args.messageId, senderId)) return;
  // Streaming goes to concrete rule targets only: a wildcard expansion is a
  // guess about which chat a message belongs to, and wildcards are for replies.
  const policy = await readChannelPolicy(args.roomId);
  const sender = policy?.policy === "reception" ? await memberName(args.roomId, args.sessionID) : undefined;
  const allowed = policy?.policy === "reception"
    ? new Set(channelAccountsFor({ channelAgentAccounts: policy.accounts }, sender ?? ""))
    : undefined;
  const targets = (await forwardTargets(runtime, args.roomId, true))
    .filter((target) => !allowed || allowed.has(`${target.platform}/${target.account}`));
  for (const target of targets) {
    try {
      const result = await runtime.host.runOp(target.account, "message.stream", {
        chatId: target.room,
        streamId: args.messageId,
        text: plainMentions(args.text),
        done: args.done,
      });
      const ok = !(result && typeof result === "object" && "ok" in result && (result as { ok?: unknown }).ok === false);
      if (!ok) continue;
      streamed.add(streamedKey(args.roomId, args.messageId, target));
      if (streamed.size > 500) {
        const oldest = streamed.values().next().value;
        if (oldest) streamed.delete(oldest);
      }
    } catch {
      // accounts without message.stream keep the normal whole-message forward
    }
  }
}

/**
 * POST /rooms/:roomId/forward and GET /rooms/:roomId/forward-targets.
 * No runtime means the feature is off: the route stays absent.
 */
export type ChannelRuntimeSource = ChannelsRuntime | ChannelController | undefined;

export async function channelRoutes(
  req: Request,
  url: URL,
  source: ChannelRuntimeSource,
): Promise<Response | undefined> {
  // A controller keeps its own swappable runtime; plain runtimes stay supported
  // for callers and tests that manage one host directly.
  if (source && "handle" in source) return source.handle(req, url);
  const runtime = source;
  if (!runtime) return undefined;

  if (url.pathname === "/channeld/status") {
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    try {
      return json(readChannelStats(runtime.config.stateFile, Date.now(), runtime.host.accountRuntimeStates));
    } catch {
      return json({ error: "channel state unavailable" }, 503);
    }
  }

  const forward = url.pathname.match(/^\/rooms\/([^/]+)\/forward$/);
  if (forward) {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const roomId = decodeSegment(forward[1]!);
    if (!roomId) return json({ error: "message not found" }, 404);
    const body = await jsonObject<Record<string, unknown>>(req);
    if (!body) return json({ error: "JSON object body is required" }, 400);
    const sessionID = typeof body.sessionID === "string" ? body.sessionID.trim() : "";
    const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
    if (!sessionID || sessionID.length > MAX_SESSION || !messageId || messageId.length > MAX_SESSION) {
      return json({ error: "sessionID and messageId are required" }, 400);
    }
    const requested = parseTarget(body.target);
    const originMessageId = typeof body.origin === "string" ? body.origin.trim() : "";
    if (!requested && !originMessageId) return json({ error: "target or origin is required" }, 400);
    if (!requested && originMessageId.length > MAX_SESSION) return json({ error: "origin is not a message id" }, 400);
    const requestId = body.requestId === undefined
      ? undefined
      : typeof body.requestId === "string" && body.requestId.trim() && body.requestId.trim().length <= MAX_REQUEST_ID
        ? body.requestId.trim()
        : null;
    if (requestId === null) return json({ error: `requestId must be a non-empty string (max ${MAX_REQUEST_ID})` }, 400);

    const message = await readForwardableMessage(roomId, messageId, sessionID);
    if (!message) return json({ error: "message not found" }, 404);
    if (await isChannelOriginated(roomId, messageId, message.senderId)) {
      return json({ error: "channel-originated messages are not forwarded" }, 403);
    }
    // A reply names the relayed message it answers; its recorded origin picks
    // the destination, so the caller never assembles platform, account and room.
    let target = requested;
    if (!target) {
      const origin = await readInboundOrigin(roomId, originMessageId);
      if (!origin) return json({ error: "origin is not a relayed message" }, 409);
      const match = (await forwardTargets(runtime, roomId)).find((candidate) =>
        candidate.platform === origin.platform && candidate.account === origin.account && candidate.room === origin.chatId);
      if (!match) return json({ error: "forward target is unavailable" }, 409);
      target = { platform: match.platform, account: match.account, room: match.room };
    }
    // The live card already reached this chat; forwarding again would duplicate it.
    // Other targets that never received a card may still be forwarded.
    if (streamed.has(streamedKey(roomId, messageId, target))) {
      return json({ status: "streamed", eventId: `streamed-${messageId}` }, 202);
    }
    if (!(await forwardTargets(runtime, roomId)).some((candidate) =>
      candidate.platform === target.platform && candidate.account === target.account && candidate.room === target.room)) {
      return json({ error: "forward target is unavailable" }, 409);
    }

    const denial = await channelSendDenial(roomId, sessionID, target);
    if (denial) return json(denial, 403);

    const attachments = await forwardAttachments(roomId, message.text);

    const source: Endpoint = { platform: "chatroom", accountId: "center", roomId };
    const requestedTarget: Endpoint = { platform: target.platform, accountId: target.account, roomId: target.room };
    // A room reply quotes its parent only when that parent already went to the
    // same external endpoint; the native id comes from channel_echoes.
    const parent = message.parentMessageId
      ? runtime.host.findProviderMessage(requestedTarget, message.parentMessageId)
      : undefined;
    const event: IngestEvent = {
      schemaVersion: EVENT_SCHEMA_VERSION,
      eventId: `fwd-${randomUUID()}`,
      kind: "message.forward_requested",
      source,
      actor: { platform: "chatroom", identityNamespace: "session", nativeUserId: sessionID },
      ...(requestId ? { providerEventId: requestId } : {}),
      // The same message and target always reuse this key, so a retry is one event.
      sourceDedupKey: `forward:${messageId}:${targetKey(requestedTarget)}`,
      selectedMessage: { endpoint: source, nativeMessageId: messageId, text: plainMentions(message.text) },
      requestedTarget,
      ...(parent ? { parent } : {}),
      occurredAt: new Date(message.createdAt).toISOString(),
      receivedAt: new Date().toISOString(),
      content: {
        text: plainMentions(message.text),
        ...(attachments.length ? { attachments } : {}),
        ...(message.ui ? { ui: message.ui } : {}),
      },
    };
    const result = await runtime.host.ingest(event);
    return json({ eventId: result.eventId ?? event.eventId }, 202);
  }

  // The room settings panel lists the accounts a reception agent may pick from.
  // A room owner or administrator binds and unbinds them here; the operator's
  // channel configuration stays the only place an account can be created.
  const accounts = url.pathname.match(/^\/rooms\/([^/]+)\/channel-accounts$/);
  if (accounts) {
    const roomId = decodeSegment(accounts[1]!);
    if (!roomId) return json({ error: "room not found" }, 404);
    if (req.method === "GET") {
      const sessionID = (url.searchParams.get("sessionID") ?? "").trim();
      if (!sessionID || sessionID.length > MAX_SESSION) return json({ error: "sessionID is required" }, 400);
      if (!await isRoomMember(roomId, sessionID)) return json({ error: "room not found" }, 404);
      const bound = await readChannelAccounts(databasePath(), roomId);
      const taken = new Set(bound.map((row) => `${row.platform}/${row.account}`));
      // Only what the operator already serves can be offered for binding.
      const available = runtime.config.accounts
        .map((item) => ({ platform: item.platform, account: item.id }))
        .filter((item) => !taken.has(`${item.platform}/${item.account}`));
      return json({ accounts: bound, available, canManage: true });
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const body = await jsonObject<Record<string, unknown>>(req);
    if (!body) return json({ error: "JSON object body is required" }, 400);
    const sessionID = typeof body.sessionID === "string" ? body.sessionID.trim() : "";
    const platform = typeof body.platform === "string" ? body.platform.trim() : "";
    const account = typeof body.account === "string" ? body.account.trim() : "";
    const action = body.action === "remove" ? "remove" : body.action === "add" ? "add" : "";
    if (!sessionID || sessionID.length > MAX_SESSION) return json({ error: "sessionID is required" }, 400);
    if (!platform || !account || !action) return json({ error: "platform, account and action are required" }, 400);
    const authorized = runtime.config.accounts.some((item) => item.platform === platform && item.id === account);
    const result = await writeSqliteStateWithDatabase(databasePath(), (svc, registry, db) => {
      const room = svc.getRoom(roomId);
      const actor = registry[roomId]?.[sessionID];
      if (!actor) return { status: 409 as const, error: "actor is not a room member" };
      const isOwner = actor.name === room.ownerId && (!room.ownerMembershipID || actor.membershipID === room.ownerMembershipID);
      if (!isOwner && !isRoomAdmin(room, actor)) {
        return { status: 403 as const, error: "only the room owner or an administrator can manage channel accounts" };
      }
      const identity = channelIdentity(platform, account);
      if (action === "add") {
        if (!authorized) {
          return { status: 403 as const, error: `${platform}/${account} is not an account this deployment serves` };
        }
        ensureChannelAccountMember(db, svc, { platform, account, roomId });
        svc.addEvent(roomId, `${identity.name} joined the room`);
        return { status: 200 as const };
      }
      db.query("DELETE FROM channel_account_rooms WHERE channel_account_id=? AND room_id=?").run(identity.accountId, roomId);
      // A channel account joins under its derived id, not its display name.
      if (svc.containsParticipant(roomId, identity.accountId)) svc.leaveRoom(roomId, identity.accountId);
      const key = `${platform}/${account}`;
      if (room.channelAgentAccounts) {
        const next = Object.fromEntries(Object.entries(room.channelAgentAccounts)
          .map(([name, list]) => [name, list.filter((entry) => entry !== key)] as const)
          .filter(([, list]) => list.length));
        if (Object.keys(next).length) room.channelAgentAccounts = next; else delete room.channelAgentAccounts;
      }
      svc.addEvent(roomId, `${identity.name} left the room`);
      return { status: 200 as const };
    });
    if ("error" in result) return json({ error: result.error }, result.status);
    return json({ accounts: await readChannelAccounts(databasePath(), roomId) });
  }

  const targets = url.pathname.match(/^\/rooms\/([^/]+)\/forward-targets$/);
  if (!targets) return undefined;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const roomId = decodeSegment(targets[1]!);
  if (!roomId) return json({ error: "room not found" }, 404);
  const sessionID = (url.searchParams.get("sessionID") ?? "").trim();
  if (!sessionID || sessionID.length > MAX_SESSION) return json({ error: "sessionID is required" }, 400);
  if (!await isRoomMember(roomId, sessionID)) return json({ error: "room not found" }, 404);
  return json({ targets: await forwardTargets(runtime, roomId) });
}
