import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const PROTOCOL_VERSION = 1, EVENT_SCHEMA_VERSION = 1, MAX_FRAME_BYTES = 1_048_576;
const RPC_INTERNAL_ERROR = -32603, RPC_METHOD_NOT_FOUND = -32601;
const CLIENT_API = "/_matrix/client/v3";
const DEFAULT_POLL_TIMEOUT_MS = 30_000, DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const INGEST_ACK_TIMEOUT_MS = 10_000, MAX_BACKOFF_MS = 30_000, DEFAULT_RETRY_AFTER_MS = 1000;

type JsonRpcId = string | number;
type Endpoint = { platform: string; accountId: string; roomId: string };
type MessageRef = { endpoint: Endpoint; nativeMessageId: string; text?: string };
type IngestEvent = {
  schemaVersion: number; eventId: string; kind: string; source: Endpoint;
  actor: { platform: string; identityNamespace: string; nativeUserId: string };
  providerEventId?: string; sourceDedupKey: string; message?: MessageRef;
  receivedAt: string; content?: { text?: string };
};
type SendState = "sent" | "retryable" | "rate_limited" | "permanent" | "unsupported" | "unknown";
interface SendReceipt {
  state: SendState;
  providerMessage?: { endpoint: Endpoint; nativeMessageId: string };
  retryAfterMs?: number;
  detail?: string;
}
interface SendParams { deliveryId?: unknown; idempotencyKey?: unknown; target?: unknown; payload?: unknown }
interface MatrixConfig {
  homeserverUrl: string; accessToken: string; inbound: boolean;
  pollTimeoutMs: number; httpTimeoutMs: number;
}
interface RawResponse { status: number; body?: unknown }
interface PendingIngest { timer: ReturnType<typeof setTimeout>; settle(result: { error?: string }): void }
interface AdapterState {
  accountId: string; config?: MatrixConfig; userId?: string; nextBatch?: string;
  started: boolean; stopped: boolean; pending: Map<string, PendingIngest>;
  sequence: number; abort?: AbortController;
}
interface SyncItem { roomId: string; event: Record<string, unknown> }
interface SyncPage { nextBatch: string; events: SyncItem[] }
type SyncOutcome = { page: SyncPage } | { retry: true; retryAfterMs?: number; detail: string };

function logLine(accountId: string, message: string): void {
  console.error(`matrix adapter ${accountId}: ${message}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const rpcRequest = (id: JsonRpcId, method: string, params?: unknown) =>
  params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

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
            if (!isRecord(value)) throw new Error("frame must be a JSON object");
            onMessage(value);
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
  if (!isRecord(value)) throw new TypeError("frame must be a JSON object");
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
function configFromEnv(env: NodeJS.ProcessEnv): MatrixConfig | { error: string } {
  const homeserverUrl = env.MATRIX_HOMESERVER_URL?.trim().replace(/\/+$/, "");
  if (!homeserverUrl) return { error: "matrix adapter requires MATRIX_HOMESERVER_URL" };
  if (!/^https?:\/\//i.test(homeserverUrl)) return { error: "MATRIX_HOMESERVER_URL must be an http(s) URL" };
  const accessToken = env.MATRIX_ACCESS_TOKEN?.trim();
  if (!accessToken) return { error: "matrix adapter requires MATRIX_ACCESS_TOKEN" };
  return {
    homeserverUrl, accessToken, inbound: (env.MATRIX_INBOUND ?? "1") !== "0",
    pollTimeoutMs: positiveInt(env.MATRIX_POLL_TIMEOUT_MS, DEFAULT_POLL_TIMEOUT_MS),
    httpTimeoutMs: positiveInt(env.MATRIX_HTTP_TIMEOUT_MS, DEFAULT_HTTP_TIMEOUT_MS),
  };
}
function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}
async function requestJson(
  config: MatrixConfig, pathname: string, init: RequestInit, timeoutMs: number, external?: AbortSignal,
): Promise<RawResponse> {
  const signal = external ? AbortSignal.any([external, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${config.accessToken}`);
  const response = await fetch(`${config.homeserverUrl}${pathname}`, { ...init, headers, signal });
  const text = await response.text();
  if (!text.trim()) return { status: response.status };
  try { return { status: response.status, body: JSON.parse(text) }; }
  catch { return { status: response.status }; }
}
const errorBody = (body: unknown): Record<string, unknown> | undefined => isRecord(body) ? body : undefined;
function errorDetail(body: Record<string, unknown> | undefined, status: number): string {
  const error = body && typeof body.error === "string" ? body.error.trim() : "";
  if (error) return error;
  const errcode = body && typeof body.errcode === "string" ? body.errcode : "";
  return errcode || `matrix http ${status}`;
}
function retryAfterMs(body: Record<string, unknown> | undefined): number {
  const value = body ? Number(body.retry_after_ms) : NaN;
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : DEFAULT_RETRY_AFTER_MS;
}

async function whoami(config: MatrixConfig): Promise<string> {
  const raw = await requestJson(config, `${CLIENT_API}/account/whoami`, { method: "GET" }, config.httpTimeoutMs);
  const body = errorBody(raw.body);
  if (raw.status < 200 || raw.status >= 300) throw new Error(`matrix whoami failed: ${errorDetail(body, raw.status)}`);
  const userId = body && typeof body.user_id === "string" ? body.user_id : "";
  if (!userId) throw new Error("matrix whoami response was malformed");
  return userId;
}
function timelineEvents(body: Record<string, unknown> | undefined): SyncItem[] {
  const rooms = body && isRecord(body.rooms) ? body.rooms : undefined;
  const joined = rooms && isRecord(rooms.join) ? rooms.join : undefined;
  if (!joined) return [];
  const events: SyncItem[] = [];
  for (const [roomId, room] of Object.entries(joined)) {
    const timeline = isRecord(room) && isRecord(room.timeline) ? room.timeline : undefined;
    if (!timeline || !Array.isArray(timeline.events)) continue;
    for (const event of timeline.events) if (isRecord(event)) events.push({ roomId, event });
  }
  return events;
}
async function syncOnce(
  config: MatrixConfig, since: string | undefined, timeoutMs: number, signal?: AbortSignal,
): Promise<SyncOutcome> {
  const query = new URLSearchParams();
  if (since !== undefined) query.set("since", since);
  query.set("timeout", String(timeoutMs));
  let raw: RawResponse;
  try {
    raw = await requestJson(config, `${CLIENT_API}/sync?${query.toString()}`, { method: "GET" },
      timeoutMs + config.httpTimeoutMs, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return { retry: true, detail: isTimeoutError(error) ? "matrix sync timed out" : "matrix sync network error" };
  }
  const body = errorBody(raw.body);
  if (raw.status === 429) return { retry: true, retryAfterMs: retryAfterMs(body), detail: errorDetail(body, raw.status) };
  if (raw.status < 200 || raw.status >= 300) return { retry: true, detail: errorDetail(body, raw.status) };
  const nextBatch = body && typeof body.next_batch === "string" ? body.next_batch : "";
  if (!nextBatch) return { retry: true, detail: "matrix sync response was malformed" };
  return { page: { nextBatch, events: timelineEvents(body) } };
}

function emitIngest(state: AdapterState, event: IngestEvent): Promise<boolean> {
  const id = `adapter-${++state.sequence}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      logLine(state.accountId, "inbound ingest timed out");
      resolve(false);
    }, INGEST_ACK_TIMEOUT_MS);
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
/** Returns true when the event is settled (ignored or committed) and the batch may continue. */
async function handleSyncEvent(state: AdapterState, item: SyncItem): Promise<boolean> {
  const { roomId, event } = item;
  if (event.type !== "m.room.message") return true;
  const content = isRecord(event.content) ? event.content : undefined;
  const sender = typeof event.sender === "string" ? event.sender : undefined;
  const eventId = typeof event.event_id === "string" ? event.event_id : undefined;
  const text = content && typeof content.body === "string" ? content.body : "";
  if (content?.msgtype !== "m.text" || !sender || !eventId || !text.trim()) return true;
  if (sender === state.userId) return true;
  const source: Endpoint = { platform: "matrix", accountId: state.accountId, roomId };
  return emitIngest(state, {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: `matrix-${state.accountId}-${roomId}-${eventId}`,
    kind: "message.created",
    source,
    actor: { platform: "matrix", identityNamespace: "matrix", nativeUserId: sender },
    providerEventId: eventId,
    sourceDedupKey: `matrix:${roomId}:${eventId}`,
    message: { endpoint: source, nativeMessageId: eventId, text },
    receivedAt: new Date().toISOString(),
    content: { text },
  });
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function pollLoop(config: MatrixConfig, state: AdapterState): Promise<void> {
  const signal = state.abort?.signal;
  let since = state.nextBatch;
  let backoff = 1000;
  while (!state.stopped) {
    let outcome: SyncOutcome;
    try { outcome = await syncOnce(config, since, config.pollTimeoutMs, signal); }
    catch (error) {
      if (state.stopped) return;
      logLine(state.accountId, `sync failed: ${error instanceof Error ? error.message : String(error)}`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      continue;
    }
    if ("retry" in outcome) {
      logLine(state.accountId, `sync error: ${outcome.detail}`);
      await sleep(outcome.retryAfterMs ?? backoff);
      if (outcome.retryAfterMs === undefined) backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      continue;
    }
    let committed = true;
    for (const item of outcome.page.events) {
      if (state.stopped) return;
      if (!(await handleSyncEvent(state, item))) { committed = false; break; }
    }
    if (committed) {
      since = outcome.page.nextBatch;
      state.nextBatch = since;
      backoff = 1000;
    } else {
      // Hold next_batch so the page replays; the host dedup absorbs re-sent events.
      await sleep(backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
}

function transactionId(params: SendParams): string {
  const key = [params.deliveryId, params.idempotencyKey]
    .find((value): value is string => typeof value === "string" && value.length > 0);
  return key ? `chatroom-${createHash("sha256").update(key).digest("hex").slice(0, 32)}` : `chatroom-${randomUUID()}`;
}
function mapSendResponse(raw: RawResponse, endpoint: Endpoint): SendReceipt {
  const body = errorBody(raw.body);
  if (raw.status >= 200 && raw.status < 300) {
    const eventId = body && typeof body.event_id === "string" && body.event_id ? body.event_id : undefined;
    return eventId ? { state: "sent", providerMessage: { endpoint, nativeMessageId: eventId } }
      : { state: "unknown", detail: "matrix send response was malformed" };
  }
  if (raw.status === 429) {
    return { state: "rate_limited", retryAfterMs: retryAfterMs(body), detail: errorDetail(body, raw.status) };
  }
  if (raw.status >= 500) return { state: "retryable", detail: errorDetail(body, raw.status) };
  if (raw.status >= 400) return { state: "permanent", detail: errorDetail(body, raw.status) };
  return { state: "retryable", detail: `matrix http ${raw.status}` };
}
async function sendMessage(config: MatrixConfig, state: AdapterState, params: SendParams): Promise<SendReceipt> {
  const target = isRecord(params.target) ? params.target : undefined;
  const room = typeof target?.roomId === "string" && target.roomId ? target.roomId
    : typeof target?.room === "string" && target.room ? target.room : undefined;
  if (!room) return { state: "permanent", detail: "send target requires a room" };
  const payload = isRecord(params.payload) ? params.payload : undefined;
  const attachments = payload && Array.isArray(payload.attachments) ? payload.attachments : [];
  if (attachments.length > 0) return { state: "unsupported", detail: "matrix adapter does not support attachments" };
  const text = payload && typeof payload.text === "string" ? payload.text : undefined;
  if (text === undefined) return { state: "permanent", detail: "send payload.text must be a string" };
  if (!text.trim()) return { state: "permanent", detail: "send payload.text is empty" };
  const endpoint: Endpoint = { platform: "matrix", accountId: state.accountId, roomId: room };
  const pathname = `${CLIENT_API}/rooms/${encodeURIComponent(room)}/send/m.room.message/${transactionId(params)}`;
  let raw: RawResponse;
  try {
    raw = await requestJson(config, pathname, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ msgtype: "m.text", body: text }),
    }, config.httpTimeoutMs);
  } catch (error) {
    return { state: "retryable", detail: isTimeoutError(error) ? "matrix request timed out" : "matrix network error" };
  }
  return mapSendResponse(raw, endpoint);
}

async function startInbound(config: MatrixConfig, state: AdapterState): Promise<void> {
  state.abort = new AbortController();
  const initial = await syncOnce(config, undefined, 0, state.abort.signal);
  if ("retry" in initial) throw new Error(initial.detail);
  state.nextBatch = initial.page.nextBatch;
  void pollLoop(config, state).catch((error: unknown) => {
    logLine(state.accountId, `polling stopped: ${error instanceof Error ? error.message : String(error)}`);
  });
}
function stopPolling(state: AdapterState): void {
  state.stopped = true;
  state.abort?.abort();
  for (const pending of state.pending.values()) {
    clearTimeout(pending.timer);
    pending.settle({ error: "adapter stopping" });
  }
  state.pending.clear();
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
    await writeFrame(process.stdout, rpcResult(id, {
      version: PROTOCOL_VERSION, eventSchema: EVENT_SCHEMA_VERSION, platform: "matrix",
      maxFrameBytes: MAX_FRAME_BYTES,
      accounts: { [state.accountId]: {
        displayName: "Matrix",
        send: { text: true, format: ["text"], reply: "none" },
        features: {
          "message.text": [{ version: "v1", direction: "both" }],
        },
      } },
    }));
    return;
  }
  if (method === "start") {
    if (state.started) {
      await writeFrame(process.stdout, rpcResult(id, { ready: true }));
      return;
    }
    const config = state.config ?? configFromEnv(process.env);
    if ("error" in config) {
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, config.error));
      return;
    }
    state.config = config;
    try {
      state.userId ??= await whoami(config);
      if (config.inbound) await startInbound(config, state);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "matrix start failed";
      logLine(state.accountId, `start failed: ${detail}`);
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, detail));
      return;
    }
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
    stopPolling(state);
    await writeFrame(process.stdout, rpcResult(id, {})).catch(() => undefined);
    process.exit(0);
  }
  await writeFrame(process.stdout, rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`));
}
export function runMatrixAdapter(): void {
  const state: AdapterState = {
    accountId: process.env.CHANNELD_ACCOUNT_ID ?? "matrix",
    started: false, stopped: false, pending: new Map(), sequence: 0,
  };
  const read = createFrameReader(
    (message) => { void handleRequest(message, state).catch((error: unknown) => logLine(
      state.accountId, `handler failed: ${error instanceof Error ? error.message : String(error)}`)); },
    (error) => logLine(state.accountId, `frame error: ${error.message}`),
  );
  process.stdin.on("data", (chunk: Buffer) => read(chunk));
  for (const event of ["end", "close"] as const) process.stdin.once(event, () => stopPolling(state));
}
try { if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) runMatrixAdapter(); }
catch { /* Not a direct run. */ }