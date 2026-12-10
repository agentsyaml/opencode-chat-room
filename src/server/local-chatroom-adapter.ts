// In-process adapter for a local ChatRoom room target. Bytes are staged under
// their destination key first; catalog rows, the message, and the delivery key
// are published together only after the final authorization check.
import { createHash } from "node:crypto";
import { databasePath } from "../state/store.ts";
import { writeSqliteStateWithDatabase } from "../state/sqlite-state.ts";
import type { StateDatabase } from "../state/sqlite.ts";
import { insertResourceRow } from "../state/sqlite-resources.ts";
import { channelIdentity } from "../state/channel-entities.ts";
import { plainMentions } from "../protocol/mention-text.ts";
import { validateUi, type UiDocument } from "../protocol/ui.ts";
import { findResource, maxResourceBytes, openResource, stageResource, type Resource } from "../rooms/resources.ts";
import { resourceStorage } from "../rooms/storage.ts";
import type { AccountConfig, Endpoint } from "../../packages/chat-room-channeld/src/public.ts";
import { platformLabel } from "../../packages/chat-room-channeld/src/public.ts";

type LocalSend = { state: "sent" | "permanent" | "retryable"; detail?: string; providerMessage?: { endpoint: Endpoint; nativeMessageId: string } };
type LocalCheck = { denial?: string; prior?: string };
type Staged = { resource: Resource; key: string };
type MarkerMap = Map<string, string | undefined>;
export type LocalAdapterOptions = { beforePublish?: () => Promise<void> | void };

const RESOURCE_MARKER = /\[\[resource:([0-9a-f-]{36})\]\]/gi;
const UNSUPPORTED = "[attachment unavailable]";
const UI_OMITTED = "[UI card omitted: unsupported document]";

class LocalCopyError extends Error {
  readonly state: "permanent" | "retryable";
  constructor(state: "permanent" | "retryable", message: string) { super(message); this.state = state; }
}

function sourceRoom(payload: unknown): Endpoint | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const raw = (payload as { source?: unknown }).source;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Partial<Endpoint>;
  return typeof source.platform === "string" && typeof source.accountId === "string" && typeof source.roomId === "string"
    ? { platform: source.platform, accountId: source.accountId, roomId: source.roomId }
    : undefined;
}

function stableResourceID(key: string, index: number): string {
  const hex = createHash("sha256").update(`${key}:${index}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function localCheck(svc: { getRoom(id: string): { kind?: string } }, db: StateDatabase, source: Endpoint, target: Endpoint, accountId: string, idempotencyKey: string): LocalCheck {
  const get = (id: string) => { try { return svc.getRoom(id); } catch { return undefined; } };
  const from = get(source.roomId);
  if (!from || from.kind === "direct") return { denial: "source room cannot forward to a local target" };
  if (source.roomId === target.roomId) return { denial: "source and target rooms are the same" };
  const room = get(target.roomId);
  if (!room) return { denial: "target room is not available" };
  if (room.kind === "direct") return { denial: "direct rooms do not accept channel forward" };
  const tables = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='channel_account_rooms'").get();
  const bound = tables ? db.query("SELECT 1 AS ok FROM channel_account_rooms WHERE channel_account_id=? AND room_id=?").get(accountId, target.roomId) : null;
  if (!bound) return { denial: "target room is not bound to this channel account" };
  const deliveries = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='channel_local_deliveries'").get();
  if (deliveries) {
    const prior = db.query("SELECT message_id FROM channel_local_deliveries WHERE delivery_key=?").get(idempotencyKey) as { message_id: string } | undefined;
    if (prior) return { prior: prior.message_id };
  }
  return {};
}

function collectMarkers(value: unknown, ids: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(RESOURCE_MARKER)) ids.add(match[1]!.toLowerCase());
    return;
  }
  if (Array.isArray(value)) { for (const item of value) collectMarkers(item, ids); return; }
  if (value && typeof value === "object") for (const item of Object.values(value)) collectMarkers(item, ids);
}

function rewrite(value: unknown, markers: MarkerMap): unknown {
  if (typeof value === "string") {
    return value.replace(RESOURCE_MARKER, (_whole, id: string) => {
      const targetID = markers.get(id.toLowerCase());
      return targetID ? `[[resource:${targetID}]]` : UNSUPPORTED;
    });
  }
  if (Array.isArray(value)) return value.map((item) => rewrite(item, markers));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item, markers)]));
  }
  return value;
}

async function cleanupStaged(items: Staged[]): Promise<void> {
  for (const item of items) {
    try { await resourceStorage().delete(item.key); } catch { /* bytes without a catalog row are acceptable */ }
  }
}

async function copyMarkers(text: string, ui: unknown, source: Endpoint, target: Endpoint, attemptKey: string): Promise<{ text: string; staged: Staged[]; markers: MarkerMap }> {
  const ids = new Set<string>();
  collectMarkers(text, ids);
  collectMarkers(ui, ids);
  const markers: MarkerMap = new Map();
  const staged: Staged[] = [];
  try {
    for (const [index, id] of [...ids].entries()) {
      const resource = await findResource(source.roomId, id);
      if (!resource) { markers.set(id, undefined); continue; }
      const targetID = stableResourceID(attemptKey, index);
      const opened = await openResource(resource);
      if (!opened) throw new LocalCopyError("retryable", "source attachment is not readable");
      const item = await stageResource(target.roomId, resource.name, opened.stream, maxResourceBytes(), targetID);
      markers.set(id, item.resource.id);
      staged.push(item);
    }
  } catch (error) {
    await cleanupStaged(staged);
    throw error;
  }
  return { text: String(rewrite(text, markers)), staged, markers };
}

function textFor(payload: unknown): string {
  return payload && typeof payload === "object" && !Array.isArray(payload) && typeof (payload as { text?: unknown }).text === "string"
    ? (payload as { text: string }).text
    : "";
}

export function createLocalChatroomAdapter(account: AccountConfig, options: LocalAdapterOptions = {}) {
  return {
    start: async () => {},
    stop: async () => {},
    send: async (_deliveryId: string, attemptId: string, idempotencyKey: string, target: Endpoint, payload: unknown): Promise<LocalSend> => {
      if (!("native" in account.adapter)) return { state: "permanent", detail: "local adapter requires a native account" };
      if (account.platform !== "chatroom" || target.platform !== account.platform) return { state: "permanent", detail: "local target platform does not match the account" };
      const source = sourceRoom(payload);
      if (!source || source.platform !== "chatroom" || source.accountId !== "center") return { state: "permanent", detail: "local delivery requires a concrete chatroom/center source" };
      return deliver(account, source, target, attemptId, idempotencyKey, payload, options);
    },
  };
}

async function deliver(account: AccountConfig, source: Endpoint, target: Endpoint, attemptId: string, idempotencyKey: string, payload: unknown, options: LocalAdapterOptions): Promise<LocalSend> {
  const identity = channelIdentity(account.platform, account.id);
  let pre: LocalCheck;
  try {
    pre = await writeSqliteStateWithDatabase(databasePath(), (svc, _registry, db) => localCheck(svc, db, source, target, identity.accountId, idempotencyKey));
  } catch {
    return { state: "retryable", detail: "local target is temporarily unavailable" };
  }
  if (pre.denial) return { state: "permanent", detail: pre.denial };
  if (pre.prior) return { state: "sent", providerMessage: { endpoint: target, nativeMessageId: pre.prior } };

  const rawUi = (payload as { ui?: unknown } | undefined)?.ui;
  let sourceUi: UiDocument | undefined;
  if (rawUi !== undefined) {
    const checked = validateUi(rawUi);
    if (checked.ok) sourceUi = checked.ui;
  }
  let copied: { text: string; staged: Staged[]; markers: MarkerMap };
  try {
    copied = await copyMarkers(textFor(payload), sourceUi, source, target, `${idempotencyKey}:${attemptId}`);
  } catch (error) {
    if (error instanceof LocalCopyError) return { state: error.state === "permanent" ? "permanent" : "retryable", detail: error.message };
    return { state: "retryable", detail: "local attachment copy failed" };
  }
  try { await options.beforePublish?.(); } catch { await cleanupStaged(copied.staged); return { state: "retryable", detail: "local target is temporarily unavailable" }; }

  const body = plainMentions(copied.text).trim();
  let ui: UiDocument | undefined;
  let uiNote = "";
  if (sourceUi) {
    const checked = validateUi(rewrite(sourceUi, copied.markers));
    if (checked.ok) ui = checked.ui; else uiNote = UI_OMITTED;
  } else if (rawUi !== undefined) uiNote = UI_OMITTED;
  if (!ui && copied.staged.length === 0 && (body === UNSUPPORTED || body === "")) {
    await cleanupStaged(copied.staged);
    return { state: "permanent", detail: "local target does not support this message" };
  }
  const sourceMessageID = (payload as { sourceMessageId?: unknown } | undefined)?.sourceMessageId;
  // Same envelope as an inbound channel message: one envelope, one reply anchor.
  const anchor = typeof sourceMessageID === "string" && sourceMessageID ? sourceMessageID : idempotencyKey;
  const parts = [`[${platformLabel(source.platform)} ${account.id}] message_id=${anchor} room_id=${source.roomId}:`];
  if (body) parts.push(body);
  if (uiNote) parts.push(uiNote);
  const text = parts.join("\n\n");
  const parent = (payload as { parent?: { nativeMessageId?: unknown } } | undefined)?.parent;
  try {
    const result = await writeSqliteStateWithDatabase(databasePath(), (svc, _registry, db) => {
      const check = localCheck(svc, db, source, target, identity.accountId, idempotencyKey);
      if (check.denial) return { status: "denied" as const, detail: check.denial };
      if (check.prior) return { status: "duplicate" as const, messageId: check.prior };
      for (const item of copied.staged) {
        const inserted = insertResourceRow(db, { ...item.resource, uploaderSessionID: identity.accountId, uploaderName: identity.name });
        if (!inserted) return { status: "denied" as const, detail: "target room is not available" };
      }
      db.exec("CREATE TABLE IF NOT EXISTS channel_local_deliveries (delivery_key TEXT PRIMARY KEY, room_id TEXT NOT NULL, message_id TEXT NOT NULL, created_at INTEGER NOT NULL)");
      svc.joinRoom(target.roomId, { id: identity.accountId, name: identity.name });
      const message = svc.sendMessage(target.roomId, identity.accountId, text, undefined, false, ui);
      if (typeof parent?.nativeMessageId === "string" && svc.getRoom(target.roomId).messages.some((item) => item.id === parent.nativeMessageId)) {
        message.answerToMessageID = parent.nativeMessageId;
      }
      db.exec("CREATE TABLE IF NOT EXISTS channel_local_deliveries (delivery_key TEXT PRIMARY KEY, room_id TEXT NOT NULL, message_id TEXT NOT NULL, created_at INTEGER NOT NULL)");
      db.query("INSERT INTO channel_local_deliveries (delivery_key, room_id, message_id, created_at) VALUES (?, ?, ?, ?)")
        .run(idempotencyKey, target.roomId, message.id, Date.now());
      // Same reply anchor as an inbound relay: a reply addressed to this
      // message routes back to the room it came from.
      db.exec(`CREATE TABLE IF NOT EXISTS channel_inbound_messages (
        room_id TEXT NOT NULL, message_id TEXT NOT NULL, platform TEXT NOT NULL,
        account TEXT NOT NULL, chat_id TEXT NOT NULL, PRIMARY KEY(room_id, message_id))`);
      db.query("INSERT OR REPLACE INTO channel_inbound_messages (room_id, message_id, platform, account, chat_id) VALUES (?, ?, ?, ?, ?)")
        .run(target.roomId, message.id, source.platform, account.id, source.roomId);
      return { status: "sent" as const, messageId: message.id };
    });
    if (result.status === "denied") {
      await cleanupStaged(copied.staged);
      return { state: "permanent", detail: result.detail };
    }
    if (result.status === "duplicate") {
      await cleanupStaged(copied.staged);
      return { state: "sent", providerMessage: { endpoint: target, nativeMessageId: result.messageId } };
    }
    return { state: "sent", providerMessage: { endpoint: target, nativeMessageId: result.messageId } };
  } catch {
    await cleanupStaged(copied.staged);
    return { state: "retryable", detail: "local target is temporarily unavailable" };
  }
}
