import { createHash, randomUUID } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
const PROTOCOL_VERSION = 1, EVENT_SCHEMA_VERSION = 1, MAX_FRAME_BYTES = 1_048_576;
const RPC_INTERNAL_ERROR = -32603, RPC_METHOD_NOT_FOUND = -32601;
const DEFAULT_BASE_URL = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 10_000, DEFAULT_POLL_TIMEOUT_S = 25;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024, MAX_FILE_BYTES = 50 * 1024 * 1024, CAPTION_LIMIT = 1024;
const TEXT_ACK_TIMEOUT_MS = 5000, MEDIA_ACK_TIMEOUT_MS = 60_000, SEND_CACHE_LIMIT = 64;
const MAX_BACKOFF_MS = 30_000;
const RESOURCE_MARKER = /\s*\[\[resource:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\]\]\s*/gi;
const UNSUPPORTED_MEDIA = ["animation", "audio", "contact", "dice", "game", "giveaway", "invoice", "location", "paid_media", "passport_data", "poll", "sticker", "story", "successful_payment", "venue", "video", "video_note", "voice"];
type JsonRpcId = string | number;
type Endpoint = { platform: string; accountId: string; roomId: string };
type MessageRef = { endpoint: Endpoint; nativeMessageId: string; text?: string };
type AttachmentRef = { kind: "image" | "file"; name: string; mimeType?: string; size?: number; resourceId?: string; roomId?: string; path?: string; sourceId?: string; error?: string };
type IngestEvent = { schemaVersion: number; eventId: string; kind: string; source: Endpoint; actor: { platform: string; identityNamespace: string; nativeUserId: string }; providerEventId?: string; sourceDedupKey: string; message?: MessageRef; receivedAt: string; content?: { text?: string; attachments?: AttachmentRef[] } };
const adapterRequestId = (sequence: number): string => `adapter-${sequence}`;
function rpcRequest(id: JsonRpcId, method: string, params?: unknown) {
  return params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
}
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
interface TelegramConfig { token: string; baseUrl: string; timeoutMs: number; pollTimeoutS: number; inbound: boolean; inboundChats: ReadonlySet<string> }
type SendState = "sent" | "retryable" | "rate_limited" | "permanent" | "unsupported" | "unknown";
interface SendReceipt { state: SendState; providerMessage?: { endpoint: Endpoint; nativeMessageId: string }; retryAfterMs?: number; detail?: string }
interface SendParams { deliveryId?: unknown; idempotencyKey?: unknown; target?: unknown; payload?: unknown }
interface SendProgress { signature: string; next: number; lastId: string }
interface RawResponse { status: number; bytes: Uint8Array<ArrayBuffer>; body?: unknown }
interface PendingIngest { timer: ReturnType<typeof setTimeout>; settle(result: { duplicate?: boolean; error?: string }): void }
interface AdapterState { accountId: string; config?: TelegramConfig; started: boolean; stopped: boolean; pending: Map<string, PendingIngest>; sends: Map<string, SendProgress>; sequence: number; abort?: AbortController; tempDir?: string }
function logLine(accountId: string, message: string): void {
  console.error(`telegram adapter ${accountId}: ${message}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function createFrameReader(
  onMessage: (message: Record<string, unknown>) => void, onError: (error: Error) => void,
): (chunk: Buffer) => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let discarding = false;
  return (chunk: Buffer): void => {
    buffer += decoder.write(chunk);
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!discarding && line) {
        if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) onError(new Error("frame exceeds MAX_FRAME_BYTES"));
        else {
          try {
            const value = JSON.parse(line);
            if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("frame must be a JSON object");
            onMessage(value as Record<string, unknown>);
          } catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
        }
      }
      discarding = false;
      index = buffer.indexOf("\n");
    }
    if (!discarding && Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES) {
      discarding = true;
      buffer = "";
      onError(new Error("frame exceeds MAX_FRAME_BYTES"));
    }
  };
}
function writeFrame(stream: NodeJS.WritableStream, value: unknown): Promise<void> {
  const writable = stream as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("frame must be a JSON object");
  if (writable.destroyed || writable.writableEnded) throw new Error("adapter stream is closed");
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) throw new RangeError("frame exceeds MAX_FRAME_BYTES");
  return new Promise((resolve, reject) => {
    try { stream.write(line, (error?: Error | null) => (error ? reject(error) : resolve())); }
    catch (error) { reject(error); }
  });
}
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function configFromEnv(env: NodeJS.ProcessEnv): TelegramConfig | { error: string } {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return { error: "telegram adapter requires TELEGRAM_BOT_TOKEN" };
  const inbound = env.TELEGRAM_INBOUND === "1";
  const inboundChats = new Set((env.TELEGRAM_INBOUND_CHATS ?? "").split(/[,\s]+/).map((item) => item.trim()).filter(Boolean));
  if (inbound && inboundChats.size === 0) return { error: "TELEGRAM_INBOUND=1 requires TELEGRAM_INBOUND_CHATS (comma-separated chat ids)" };
  return {
    token, baseUrl: (env.TELEGRAM_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ""),
    timeoutMs: positiveInt(env.TELEGRAM_HTTP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    pollTimeoutS: positiveInt(env.TELEGRAM_POLL_TIMEOUT_S, DEFAULT_POLL_TIMEOUT_S), inbound, inboundChats,
  };
}
class TelegramTimeoutError extends Error {
  constructor() { super("telegram request timed out"); this.name = "TelegramTimeoutError"; }
}
function apiUrl(config: TelegramConfig, method: string): string {
  return `${config.baseUrl}/bot${config.token}/${method}`;
}
function fileUrl(config: TelegramConfig, filePath: string): string {
  return `${config.baseUrl}/file/bot${config.token}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}
async function request(url: string, init: RequestInit, timeoutMs: number, external?: AbortSignal): Promise<RawResponse> {
  const signal = external ? AbortSignal.any([external, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal });
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new TelegramTimeoutError();
    throw error;
  }
}
async function requestApi(config: TelegramConfig, method: string, init: RequestInit, timeoutMs: number, external?: AbortSignal): Promise<RawResponse> {
  const raw = await request(apiUrl(config, method), init, timeoutMs, external);
  const text = new TextDecoder().decode(raw.bytes);
  if (text.trim()) { try { raw.body = JSON.parse(text); } catch { raw.body = undefined; } }
  return raw;
}
function postJson(config: TelegramConfig, method: string, body: unknown, timeoutMs: number) {
  return requestApi(config, method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, timeoutMs);
}
const apiBody = (raw: RawResponse): Record<string, unknown> | undefined => isRecord(raw.body) ? raw.body : undefined;
const apiDescription = (body: Record<string, unknown> | undefined): string | undefined => body && typeof body.description === "string" && body.description.trim() ? body.description.trim() : undefined;
function retryAfterMs(body: Record<string, unknown> | undefined): number {
  const seconds = body && isRecord(body.parameters) ? Number(body.parameters.retry_after) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : 1000;
}
function mapSendResponse(raw: RawResponse, endpoint: Endpoint): SendReceipt {
  const body = apiBody(raw);
  const code = body && typeof body.error_code === "number" ? body.error_code : undefined;
  if (raw.status === 429 || code === 429) return { state: "rate_limited", retryAfterMs: retryAfterMs(body), detail: apiDescription(body) ?? "telegram rate limited" };
  if (raw.status >= 500 || (code !== undefined && code >= 500)) return { state: "retryable", detail: apiDescription(body) ?? `telegram http ${raw.status}` };
  if (!body || typeof body.ok !== "boolean") return { state: "unknown", detail: "telegram response was malformed" };
  if (body.ok) {
    const result = isRecord(body.result) ? body.result : undefined;
    const messageId = result?.message_id;
    if (raw.status >= 200 && raw.status < 300 && (typeof messageId === "number" || typeof messageId === "string")) {
      return { state: "sent", providerMessage: { endpoint, nativeMessageId: String(messageId) } };
    }
    return { state: "unknown", detail: "telegram response was malformed" };
  }
  return { state: "permanent", detail: apiDescription(body) ?? `telegram http ${raw.status}` };
}
const failureReceipt = (error: unknown): SendReceipt => error instanceof TelegramTimeoutError ? { state: "unknown", detail: error.message } : { state: "retryable", detail: "telegram network error" };
async function validateToken(config: TelegramConfig): Promise<void> {
  const raw = await requestApi(config, "getMe", { method: "GET" }, config.timeoutMs);
  const body = apiBody(raw);
  if (!body || typeof body.ok !== "boolean") throw new Error(`telegram getMe response was malformed (http ${raw.status})`);
  if (!body.ok || raw.status < 200 || raw.status >= 300) throw new Error(`telegram getMe failed: ${apiDescription(body) ?? `http ${raw.status}`}`);
}
function replyToId(payload: Record<string, unknown> | undefined): string | undefined {
  const id = payload && isRecord(payload.parent) ? payload.parent.nativeMessageId : undefined;
  return typeof id === "string" && /^\d+$/.test(id) ? id : undefined;
}
function textChunks(text: string): string[] {
  const chunks: string[] = []; let chunk = "";
  for (const char of text) { if (chunk.length + char.length > 4096) { chunks.push(chunk); chunk = ""; } chunk += char; }
  return chunk ? [...chunks, chunk] : chunks;
}
async function sendText(config: TelegramConfig, chatId: string, endpoint: Endpoint, text: string, replyId: string | undefined): Promise<SendReceipt> {
  try {
    let receipt: SendReceipt = { state: "unknown", detail: "telegram send produced no message" };
    for (const [index, chunk] of textChunks(text).entries()) {
      const body: Record<string, unknown> = { chat_id: chatId, text: chunk };
      if (replyId && index === 0) body.reply_to_message_id = Number(replyId);
      receipt = mapSendResponse(await postJson(config, "sendMessage", body, config.timeoutMs), endpoint);
      if (receipt.state !== "sent") return receipt;
    }
    return receipt;
  } catch (error) {
    return failureReceipt(error);
  }
}
async function sendAttachment(config: TelegramConfig, chatId: string, endpoint: Endpoint, attachment: AttachmentRef, caption: string | undefined, replyId: string | undefined): Promise<SendReceipt> {
  if (attachment.error) return { state: "permanent", detail: attachment.error };
  if (attachment.kind !== "image" && attachment.kind !== "file") return { state: "unsupported", detail: `unsupported attachment kind ${attachment.kind}` };
  if (!attachment.path) return { state: "permanent", detail: `attachment ${attachment.name} has no local file` };
  const image = attachment.kind === "image";
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = new Uint8Array(await fs.readFile(attachment.path)); }
  catch { return { state: "permanent", detail: `attachment ${attachment.name} could not be read` }; }
  if (bytes.length > (image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) {
    return { state: "permanent", detail: `attachment ${attachment.name} exceeds ${image ? "10 MiB" : "50 MiB"}` };
  }
  const form = new FormData();
  form.set("chat_id", chatId);
  if (caption) form.set("caption", caption);
  if (replyId) form.set("reply_to_message_id", replyId);
  form.set(image ? "photo" : "document",
    new Blob([bytes], { type: attachment.mimeType ?? "application/octet-stream" }),
    attachment.name || path.basename(attachment.path));
  try {
    const raw = await requestApi(config, image ? "sendPhoto" : "sendDocument",
      { method: "POST", body: form }, config.timeoutMs);
    return mapSendResponse(raw, endpoint);
  } catch (error) {
    return failureReceipt(error);
  }
}
function rememberProgress(state: AdapterState, key: string, progress: SendProgress): void {
  // Completed entries stay so a duplicate retry is a no-op; 64 caps memory.
  state.sends.delete(key);
  state.sends.set(key, progress);
  if (state.sends.size > SEND_CACHE_LIMIT) state.sends.delete(state.sends.keys().next().value as string);
}
async function sendMessage(config: TelegramConfig, state: AdapterState, params: SendParams): Promise<SendReceipt> {
  const target = isRecord(params.target) ? params.target : undefined;
  const chatId = typeof target?.roomId === "string" && target.roomId ? target.roomId
    : typeof target?.room === "string" && target.room ? target.room : undefined;
  if (!chatId) return { state: "permanent", detail: "send target requires a room" };
  const payload = isRecord(params.payload) ? params.payload : undefined;
  const rawText = payload && typeof payload.text === "string" ? payload.text : undefined;
  const attachments = payload && Array.isArray(payload.attachments)
    ? payload.attachments.filter((item): item is AttachmentRef => isRecord(item)
      && typeof item.kind === "string" && typeof item.name === "string") : [];
  if (rawText === undefined && attachments.length === 0) return { state: "permanent", detail: "send payload.text must be a string" };
  const text = (rawText ?? "").replace(RESOURCE_MARKER, " ").trim();
  if (attachments.length === 0 && !text) return { state: "permanent", detail: "send payload.text is empty" };
  const replyId = replyToId(payload);
  const chunks: Array<{ text: string; attachment?: AttachmentRef; reply?: string }> = [];
  const parts = attachments.length === 0 || text.length > CAPTION_LIMIT ? textChunks(text) : [];
  parts.forEach((part, index) => chunks.push({ text: part, ...(index === 0 && replyId ? { reply: replyId } : {}) }));
  if (attachments.length > 0) attachments.forEach((attachment, index) => chunks.push({
    text: index === 0 && text.length <= CAPTION_LIMIT ? text : "", attachment, ...(replyId && chunks.length === 0 && index === 0 ? { reply: replyId } : {}),
  }));
  const endpoint: Endpoint = { platform: "telegram", accountId: state.accountId, roomId: chatId };
  const key = (typeof params.deliveryId === "string" && params.deliveryId)
    || (typeof params.idempotencyKey === "string" && params.idempotencyKey) || undefined;
  const signature = createHash("sha256").update(JSON.stringify({ chatId, chunks })).digest("hex");
  let progress = key ? state.sends.get(key) : undefined;
  if (!progress || progress.signature !== signature) progress = { signature, next: 0, lastId: "" };
  if (progress.next >= chunks.length) return { state: "sent", providerMessage: { endpoint, nativeMessageId: progress.lastId } };
  for (let index = progress.next; index < chunks.length; index++) {
    const chunk = chunks[index]!;
    const receipt = chunk.attachment
      ? await sendAttachment(config, chatId, endpoint, chunk.attachment, chunk.text || undefined, chunk.reply)
      : await sendText(config, chatId, endpoint, chunk.text, chunk.reply);
    if (receipt.state !== "sent" || !receipt.providerMessage) return receipt;
    progress = { signature, next: index + 1, lastId: receipt.providerMessage.nativeMessageId };
    if (key) rememberProgress(state, key, progress);
  }
  return { state: "sent", providerMessage: { endpoint, nativeMessageId: progress.lastId } };
}
async function fetchFile(config: TelegramConfig, fileId: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; filePath: string }> {
  const raw = await postJson(config, "getFile", { file_id: fileId }, config.timeoutMs);
  const body = apiBody(raw);
  const result = body && isRecord(body.result) ? body.result : undefined;
  const filePath = result && typeof result.file_path === "string" ? result.file_path : undefined;
  if (!body || body.ok !== true || !filePath) {
    throw new Error(`telegram getFile failed: ${apiDescription(body) ?? `http ${raw.status}`}`);
  }
  const file = await request(fileUrl(config, filePath), { method: "GET" }, Math.max(config.timeoutMs, 120_000));
  if (file.status < 200 || file.status >= 300) {
    throw new Error(`telegram file download failed: http ${file.status}`);
  }
  return { bytes: file.bytes, filePath };
}
async function saveTempFile(state: AdapterState, kind: "image" | "file", name: string, mimeType: string | undefined, bytes: Uint8Array<ArrayBuffer>): Promise<AttachmentRef> {
  if (!state.tempDir) throw new Error("inbound temp directory is unavailable");
  const limit = kind === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (bytes.length > limit) throw new Error(`attachment exceeds ${kind === "image" ? "10 MiB" : "50 MiB"}`);
  const extension = path.extname(name).toLowerCase();
  const suffix = /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ".bin";
  const file = path.join(state.tempDir, `${randomUUID()}${suffix}`);
  await fs.writeFile(file, bytes, { mode: 0o600 });
  return { kind, name, ...(mimeType ? { mimeType } : {}), size: bytes.length, path: file };
}
async function downloadAttachment(config: TelegramConfig, state: AdapterState, message: Record<string, unknown>, kind: "image" | "file"): Promise<AttachmentRef | undefined> {
  let name: string = kind;
  try {
    if (kind === "image") {
      const sizes = Array.isArray(message.photo) ? message.photo.filter(isRecord) : [];
      const largest = sizes.reduce<Record<string, unknown> | undefined>((best, item) =>
        !best || (Number(item.width) || 0) * (Number(item.height) || 0)
          >= (Number(best.width) || 0) * (Number(best.height) || 0) ? item : best, undefined);
      const fileId = typeof largest?.file_id === "string" ? largest.file_id : undefined;
      if (!fileId) return { kind, name, error: "photo file id is missing" };
      const file = await fetchFile(config, fileId);
      return await saveTempFile(state, "image", "image.jpg", "image/jpeg", file.bytes);
    }
    const document = isRecord(message.document) ? message.document : undefined;
    const fileId = document && typeof document.file_id === "string" ? document.file_id : undefined;
    if (!fileId) return { kind, name, error: "document file id is missing" };
    const file = await fetchFile(config, fileId);
    name = document && typeof document.file_name === "string" && document.file_name
      ? document.file_name : path.basename(file.filePath) || "file";
    const mimeType = document && typeof document.mime_type === "string" ? document.mime_type : undefined;
    return await saveTempFile(state, "file", name, mimeType, file.bytes);
  } catch (error) {
    return { kind, name, error: error instanceof Error ? error.message : String(error) };
  }
}
/** Emit one ingest request and wait for the host commit; false means no ack. */
function emitIngest(state: AdapterState, event: IngestEvent): Promise<boolean> {
  const id = adapterRequestId(++state.sequence);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      logLine(state.accountId, "inbound ingest timed out");
      resolve(false);
    }, event.content?.attachments?.length ? MEDIA_ACK_TIMEOUT_MS : TEXT_ACK_TIMEOUT_MS);
    state.pending.set(id, {
      timer,
      settle: (result) => {
        clearTimeout(timer);
        if (result.error) logLine(state.accountId, `inbound ingest failed: ${result.error}`);
        resolve(!result.error);
      },
    });
    void writeFrame(process.stdout, rpcRequest(id, "ingest", event)).catch(() => {
      clearTimeout(timer);
      state.pending.delete(id);
      resolve(false);
    });
  });
}
/** Returns true when the update is settled (ignored or committed) and the cursor may advance. */
async function handleUpdate(
  config: TelegramConfig, state: AdapterState, update: Record<string, unknown>,
): Promise<boolean> {
  const message = isRecord(update.message) ? update.message : undefined;
  if (!message) return true;
  const chat = isRecord(message.chat) ? message.chat : undefined;
  const chatId = chat && (typeof chat.id === "number" || typeof chat.id === "string")
    ? String(chat.id) : undefined;
  if (!chatId || !config.inboundChats.has(chatId)) return true;
  const messageId = typeof message.message_id === "number" ? message.message_id : undefined;
  const from = isRecord(message.from) ? message.from : undefined;
  if (messageId === undefined || !from || from.is_bot === true) return true;
  const userId = typeof from.id === "number" || typeof from.id === "string" ? String(from.id) : undefined;
  if (!userId) return true;
  let text = typeof message.text === "string" && message.text.trim() ? message.text.trim()
    : typeof message.caption === "string" && message.caption.trim() ? message.caption.trim() : undefined;
  const attachments: AttachmentRef[] = [];
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const attachment = await downloadAttachment(config, state, message, "image");
    if (attachment) attachments.push(attachment);
  } else if (isRecord(message.document)) {
    const attachment = await downloadAttachment(config, state, message, "file");
    if (attachment) attachments.push(attachment);
  } else if (!text && UNSUPPORTED_MEDIA.some((key) => key in message)) {
    text = "[unsupported Telegram attachment]";
  }
  if (!text && attachments.length === 0) return true;
  const source: Endpoint = { platform: "telegram", accountId: state.accountId, roomId: chatId };
  return emitIngest(state, {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: `telegram-${state.accountId}-${chatId}-${messageId}`,
    kind: "message.created",
    source,
    actor: { platform: "telegram", identityNamespace: "telegram", nativeUserId: userId },
    providerEventId: typeof update.update_id === "number" ? String(update.update_id) : String(messageId),
    sourceDedupKey: `telegram:${chatId}:${messageId}`,
    message: { endpoint: source, nativeMessageId: String(messageId), ...(text ? { text } : {}) },
    receivedAt: new Date().toISOString(),
    content: { ...(text ? { text } : {}), ...(attachments.length ? { attachments } : {}) },
  });
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function pollLoop(config: TelegramConfig, state: AdapterState): Promise<void> {
  const signal = state.abort?.signal;
  let offset: number | undefined;
  let backoff = 1000;
  while (!state.stopped) {
    try {
      const params: Record<string, unknown> = { timeout: config.pollTimeoutS, allowed_updates: ["message"] };
      if (offset !== undefined) params.offset = offset;
      const raw = await requestApi(config, "getUpdates", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params),
      }, Math.max(config.timeoutMs, (config.pollTimeoutS + 10) * 1000), signal);
      if (state.stopped) return;
      const body = apiBody(raw);
      if (!body || body.ok !== true) {
        logLine(state.accountId, `getUpdates error: ${apiDescription(body) ?? `http ${raw.status}`}`);
        await sleep(raw.status === 429 ? retryAfterMs(body) : 1000);
        continue;
      }
      const updates = Array.isArray(body.result) ? body.result : [];
      for (const item of updates) {
        if (!isRecord(item)) continue;
        if (state.stopped) return;
        if (await handleUpdate(config, state, item)) {
          if (typeof item.update_id === "number") offset = item.update_id + 1;
          backoff = 1000;
        } else {
          // Keep the offset before this update so Telegram replays it; host dedup absorbs re-sent peers.
          await sleep(backoff);
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
          break;
        }
      }
    } catch (error) {
      if (state.stopped) return;
      logLine(state.accountId, `getUpdates failed: ${error instanceof Error ? error.message : String(error)}`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
}
async function startInbound(config: TelegramConfig, state: AdapterState): Promise<void> {
  state.tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-room-channeld-telegram-"));
  state.abort = new AbortController();
  void pollLoop(config, state).catch((error: unknown) => {
    logLine(state.accountId, `polling stopped: ${error instanceof Error ? error.message : String(error)}`);
  });
  logLine(state.accountId, "inbound long-polling started");
}
async function stop(state: AdapterState): Promise<void> {
  state.stopped = true;
  state.abort?.abort();
  for (const pending of state.pending.values()) {
    clearTimeout(pending.timer);
    pending.settle({ error: "adapter stopping" });
  }
  state.pending.clear();
  if (state.tempDir) await fs.rm(state.tempDir, { recursive: true, force: true }).catch(() => undefined);
  state.tempDir = undefined;
}
async function handleRequest(message: Record<string, unknown>, state: AdapterState): Promise<void> {
  const id = message.id;
  if (typeof id !== "string" && typeof id !== "number") return;
  const method = message.method;
  if (typeof method !== "string") {
    const pending = state.pending.get(String(id));
    if (pending) {
      state.pending.delete(String(id));
      const failure = message.error as { message?: string } | undefined;
      pending.settle(failure ? { error: failure.message ?? "host ingest failed" } : {});
    }
    return;
  }
  if (method === "initialize") {
    const config = configFromEnv(process.env);
    if (!("error" in config)) state.config = config;
    const ingress = !("error" in config) && config.inbound ? { ingress: "durable_outbox" } : {};
    await writeFrame(process.stdout, rpcResult(id, {
      version: PROTOCOL_VERSION, eventSchema: EVENT_SCHEMA_VERSION, platform: "telegram",
      maxFrameBytes: MAX_FRAME_BYTES,
      accounts: { [state.accountId]: {
        displayName: "Telegram", ...ingress,
        attachments: { kinds: ["image", "file"], imageMaxBytes: MAX_IMAGE_BYTES, fileMaxBytes: MAX_FILE_BYTES },
        send: { text: true, format: ["text"], reply: "native" },
        features: {
          "message.text": [{ version: "v1", direction: "both" }],
          "message.image": [{ version: "v1", direction: "both", limits: { maxBytes: MAX_IMAGE_BYTES } }],
          "message.file": [{ version: "v1", direction: "both", limits: { maxBytes: MAX_FILE_BYTES } }],
        },
      } },
    }));
    return;
  }
  if (method === "start") {
    if (!state.config) {
      const config = configFromEnv(process.env);
      if ("error" in config) {
        await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, config.error));
        return;
      }
      state.config = config;
    }
    try {
      await validateToken(state.config);
    } catch (error) {
      const detail = error instanceof TelegramTimeoutError ? "telegram getMe request timed out"
        : error instanceof Error && error.message.startsWith("telegram getMe") ? error.message
        : "telegram getMe request failed";
      logLine(state.accountId, `start failed: ${detail}`);
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, detail));
      return;
    }
    if (state.config.inbound) await startInbound(state.config, state).catch((error: unknown) => {
      logLine(state.accountId, `inbound disabled: ${error instanceof Error ? error.message : String(error)}`);
    });
    state.started = true;
    await writeFrame(process.stdout, rpcResult(id, { ready: true }));
    return;
  }
  if (method === "ping") {
    await writeFrame(process.stdout, rpcResult(id, { pong: true }));
    return;
  }
  if (method === "send") {
    const receipt = state.started && state.config
      ? await sendMessage(state.config, state, (message.params ?? {}) as SendParams)
      : { state: "unknown" as const, detail: "adapter is not started" };
    await writeFrame(process.stdout, rpcResult(id, receipt));
    return;
  }
  if (method === "shutdown" || method === "stop") {
    await stop(state);
    await writeFrame(process.stdout, rpcResult(id, {})).catch(() => undefined);
    process.exit(0);
  }
  await writeFrame(process.stdout, rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`));
}
export function runTelegramAdapter(): void {
  const state: AdapterState = { accountId: process.env.CHANNELD_ACCOUNT_ID ?? "telegram",
    started: false, stopped: false, pending: new Map(), sends: new Map(), sequence: 0 };
  const read = createFrameReader(
    (message) => { void handleRequest(message, state).catch((error: unknown) => logLine(
      state.accountId, `handler failed: ${error instanceof Error ? error.message : String(error)}`)); },
    (error) => logLine(state.accountId, `frame error: ${error.message}`),
  );
  process.stdin.on("data", (chunk: Buffer) => read(chunk));
  for (const event of ["end", "close"] as const) process.stdin.once(event, () => { void stop(state); });
}
try { if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) runTelegramAdapter(); }
catch { /* Not a direct run. */ }
