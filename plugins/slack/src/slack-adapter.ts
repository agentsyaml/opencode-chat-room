import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const PROTOCOL_VERSION = 1, EVENT_SCHEMA_VERSION = 1, MAX_FRAME_BYTES = 1_048_576;
const RPC_INTERNAL_ERROR = -32603, RPC_METHOD_NOT_FOUND = -32601;
const DEFAULT_API_BASE = "https://slack.com/api";
const DEFAULT_TIMEOUT_MS = 10_000, DEFAULT_POLL_INTERVAL_MS = 3000, INGEST_ACK_TIMEOUT_MS = 5000;
const RETRYABLE_ERRORS = new Set(["fatal_error", "internal_error", "request_timeout", "service_unavailable"]);
type JsonRpcId = string | number;
type Endpoint = { platform: string; accountId: string; roomId: string };
type MessageRef = { endpoint: Endpoint; nativeMessageId: string; text?: string };
type IngestEvent = { schemaVersion: number; eventId: string; kind: string; source: Endpoint; actor: { platform: string; identityNamespace: string; nativeUserId: string }; providerEventId?: string; sourceDedupKey: string; message?: MessageRef; receivedAt: string; content?: { text?: string } };
interface SlackConfig { token: string; apiBase: string; timeoutMs: number; inbound: boolean; inboundChannels: string[]; pollIntervalMs: number }
type SendState = "sent" | "retryable" | "rate_limited" | "permanent" | "unsupported" | "unknown";
interface SendReceipt { state: SendState; providerMessage?: { endpoint: Endpoint; nativeMessageId: string }; retryAfterMs?: number; detail?: string }
interface SendParams { target?: unknown; payload?: unknown }
interface RawResponse { status: number; body?: unknown; retryAfter?: string }
interface InboundMessage { ts: string; userId: string; text: string }
interface PendingIngest { timer: ReturnType<typeof setTimeout>; settle(result: { error?: string }): void }
interface AdapterState { accountId: string; config?: SlackConfig; started: boolean; stopped: boolean; pending: Map<string, PendingIngest>; sequence: number; abort?: AbortController; cursors: Map<string, string> }
function logLine(accountId: string, message: string): void {
  console.error(`slack adapter ${accountId}: ${message}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
function configFromEnv(env: NodeJS.ProcessEnv): SlackConfig | { error: string } {
  const token = env.SLACK_BOT_TOKEN?.trim();
  if (!token) return { error: "slack adapter requires SLACK_BOT_TOKEN" };
  const inbound = env.SLACK_INBOUND === "1";
  const inboundChannels = [...new Set((env.SLACK_INBOUND_CHANNELS ?? "").split(",").map((item) => item.trim()).filter(Boolean))];
  if (inbound && inboundChannels.length === 0) return { error: "SLACK_INBOUND=1 requires SLACK_INBOUND_CHANNELS (comma-separated channel ids)" };
  return {
    token, apiBase: (env.SLACK_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, ""),
    timeoutMs: positiveInt(env.SLACK_HTTP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    inbound, inboundChannels, pollIntervalMs: positiveInt(env.SLACK_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS),
  };
}
class SlackTimeoutError extends Error {
  constructor() { super("slack request timed out"); this.name = "SlackTimeoutError"; }
}
async function apiRequest(config: SlackConfig, method: string, init: RequestInit, external?: AbortSignal): Promise<RawResponse> {
  const signal = external ? AbortSignal.any([external, AbortSignal.timeout(config.timeoutMs)]) : AbortSignal.timeout(config.timeoutMs);
  try {
    const response = await fetch(`${config.apiBase}/${method}`, {
      ...init,
      headers: { authorization: `Bearer ${config.token}`, ...(init.headers as Record<string, string> | undefined) },
      signal,
    });
    const text = await response.text();
    let body: unknown;
    if (text.trim()) { try { body = JSON.parse(text); } catch { body = undefined; } }
    return { status: response.status, body, retryAfter: response.headers.get("retry-after") ?? undefined };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new SlackTimeoutError();
    throw error;
  }
}
function postJson(config: SlackConfig, method: string, body: unknown): Promise<RawResponse> {
  return apiRequest(config, method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
const apiBody = (raw: RawResponse): Record<string, unknown> | undefined => isRecord(raw.body) ? raw.body : undefined;
const apiError = (body: Record<string, unknown> | undefined): string | undefined => body && typeof body.error === "string" && body.error.trim() ? body.error.trim() : undefined;
function retryAfterMs(raw: RawResponse): number {
  const seconds = Number(raw.retryAfter);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : 1000;
}
function mapSendResponse(raw: RawResponse, endpoint: Endpoint): SendReceipt {
  const body = apiBody(raw);
  if (raw.status === 429) {
    return { state: "rate_limited", retryAfterMs: retryAfterMs(raw), detail: apiError(body) ?? "slack rate limited" };
  }
  if (raw.status >= 500) return { state: "retryable", detail: apiError(body) ?? `slack http ${raw.status}` };
  const ok = body && typeof body.ok === "boolean" ? body.ok : undefined;
  if (ok === true) {
    const ts = body?.ts;
    if (raw.status >= 200 && raw.status < 300 && typeof ts === "string" && ts) {
      return { state: "sent", providerMessage: { endpoint, nativeMessageId: ts } };
    }
    return { state: "unknown", detail: "slack response was malformed" };
  }
  if (ok === false) {
    const error = apiError(body) ?? `slack http ${raw.status}`;
    if (error === "ratelimited" || error === "rate_limited") {
      return { state: "rate_limited", retryAfterMs: retryAfterMs(raw), detail: error };
    }
    return RETRYABLE_ERRORS.has(error) ? { state: "retryable", detail: error } : { state: "permanent", detail: error };
  }
  if (raw.status < 200 || raw.status >= 300) return { state: "permanent", detail: `slack http ${raw.status}` };
  return { state: "unknown", detail: "slack response was malformed" };
}
const failureReceipt = (error: unknown): SendReceipt =>
  error instanceof SlackTimeoutError ? { state: "retryable", detail: error.message } : { state: "retryable", detail: "slack network error" };
async function validateToken(config: SlackConfig): Promise<void> {
  const raw = await apiRequest(config, "auth.test", { method: "GET" });
  const body = apiBody(raw);
  if (!body || typeof body.ok !== "boolean") throw new Error(`slack auth.test response was malformed (http ${raw.status})`);
  if (!body.ok || raw.status < 200 || raw.status >= 300) throw new Error(`slack auth.test failed: ${apiError(body) ?? `http ${raw.status}`}`);
}
async function sendMessage(config: SlackConfig, state: AdapterState, params: SendParams): Promise<SendReceipt> {
  const target = isRecord(params.target) ? params.target : undefined;
  const payload = isRecord(params.payload) ? params.payload : undefined;
  const channel = (typeof payload?.room === "string" && payload.room)
    || (typeof target?.room === "string" && target.room)
    || (typeof target?.roomId === "string" && target.roomId) || undefined;
  if (!channel) return { state: "permanent", detail: "send target requires a room" };
  const endpoint: Endpoint = { platform: "slack", accountId: state.accountId, roomId: channel };
  if (payload && Array.isArray(payload.attachments) && payload.attachments.length > 0) {
    return { state: "unsupported", detail: "slack adapter supports text only" };
  }
  const text = payload && typeof payload.text === "string" ? payload.text : undefined;
  if (text === undefined) return { state: "permanent", detail: "send payload.text must be a string" };
  if (!text.trim()) return { state: "permanent", detail: "send payload.text is empty" };
  const body: Record<string, unknown> = { channel, text };
  const parent = payload && isRecord(payload.parent) ? payload.parent : undefined;
  if (parent && typeof parent.nativeMessageId === "string" && parent.nativeMessageId) body.thread_ts = parent.nativeMessageId;
  try {
    return mapSendResponse(await postJson(config, "chat.postMessage", body), endpoint);
  } catch (error) {
    return failureReceipt(error);
  }
}
async function latestTs(config: SlackConfig, channel: string, signal: AbortSignal): Promise<string> {
  const query = new URLSearchParams({ channel, limit: "1" });
  const raw = await apiRequest(config, `conversations.history?${query.toString()}`, { method: "GET" }, signal);
  const body = apiBody(raw);
  if (raw.status < 200 || raw.status >= 300 || !body || body.ok !== true) {
    throw new Error(`slack conversations.history failed for ${channel}: ${apiError(body) ?? `http ${raw.status}`}`);
  }
  const messages = Array.isArray(body.messages) ? body.messages.filter(isRecord) : [];
  const ts = messages[0]?.ts;
  return typeof ts === "string" && ts ? ts : (Date.now() / 1000).toFixed(6);
}
function inboundMessage(message: Record<string, unknown>): InboundMessage | undefined {
  if (message.bot_id != null) return undefined;
  const subtype = message.subtype;
  if (subtype != null && subtype !== "thread_broadcast") return undefined;
  const { ts, user, text } = message;
  if (typeof ts !== "string" || !ts || typeof user !== "string" || !user) return undefined;
  if (typeof text !== "string" || !text.trim()) return undefined;
  return { ts, userId: user, text: text.trim() };
}
function ingestEvent(state: AdapterState, channel: string, message: InboundMessage): IngestEvent {
  const source: Endpoint = { platform: "slack", accountId: state.accountId, roomId: channel };
  return {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: `slack-${state.accountId}-${channel}-${message.ts}`,
    kind: "message.created",
    source,
    actor: { platform: "slack", identityNamespace: "slack", nativeUserId: message.userId },
    providerEventId: message.ts,
    sourceDedupKey: `slack:${channel}:${message.ts}`,
    message: { endpoint: source, nativeMessageId: message.ts, text: message.text },
    receivedAt: new Date().toISOString(),
    content: { text: message.text },
  };
}
/** Emit one ingest request and wait for the host commit; false means no ack. */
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
    void writeFrame(process.stdout, { jsonrpc: "2.0", id, method: "ingest", params: event }).catch(() => {
      clearTimeout(timer);
      state.pending.delete(id);
      resolve(false);
    });
  });
}
async function pollChannel(config: SlackConfig, state: AdapterState, channel: string): Promise<void> {
  const signal = state.abort?.signal;
  if (!signal) return;
  const query = new URLSearchParams({ channel, inclusive: "false", limit: "50" });
  const oldest = state.cursors.get(channel);
  if (oldest) query.set("oldest", oldest);
  const raw = await apiRequest(config, `conversations.history?${query.toString()}`, { method: "GET" }, signal);
  if (state.stopped) return;
  const body = apiBody(raw);
  if (raw.status < 200 || raw.status >= 300 || !body || body.ok !== true) {
    logLine(state.accountId, `history poll failed for ${channel}: ${apiError(body) ?? `http ${raw.status}`}`);
    return;
  }
  const messages = (Array.isArray(body.messages) ? body.messages : [])
    .filter(isRecord)
    .map(inboundMessage)
    .filter((message): message is InboundMessage => message !== undefined)
    .sort((left, right) => Number(left.ts) - Number(right.ts));
  for (const message of messages) {
    if (state.stopped) return;
    if (!(await emitIngest(state, ingestEvent(state, channel, message)))) return;
    state.cursors.set(channel, message.ts);
  }
}
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
async function pollLoop(config: SlackConfig, state: AdapterState): Promise<void> {
  const signal = state.abort?.signal;
  while (!state.stopped) {
    await sleep(config.pollIntervalMs, signal);
    if (state.stopped) return;
    for (const channel of config.inboundChannels) {
      if (state.stopped) return;
      try { await pollChannel(config, state, channel); }
      catch (error) {
        if (state.stopped) return;
        logLine(state.accountId, `history poll failed for ${channel}: ${errorMessage(error)}`);
      }
    }
  }
}
async function startInbound(config: SlackConfig, state: AdapterState): Promise<void> {
  state.abort = new AbortController();
  for (const channel of config.inboundChannels) {
    state.cursors.set(channel, await latestTs(config, channel, state.abort.signal));
  }
  void pollLoop(config, state).catch((error: unknown) => {
    logLine(state.accountId, `polling stopped: ${errorMessage(error)}`);
  });
  logLine(state.accountId, `inbound polling started for ${config.inboundChannels.join(",")}`);
}
async function stop(state: AdapterState): Promise<void> {
  state.stopped = true;
  state.abort?.abort();
  for (const pending of state.pending.values()) {
    clearTimeout(pending.timer);
    pending.settle({ error: "adapter stopping" });
  }
  state.pending.clear();
  state.cursors.clear();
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
    await writeFrame(process.stdout, { jsonrpc: "2.0", id, result: {
      version: PROTOCOL_VERSION, eventSchema: EVENT_SCHEMA_VERSION, platform: "slack",
      maxFrameBytes: MAX_FRAME_BYTES,
      accounts: { [state.accountId]: {
        displayName: "Slack",
        send: { text: true, format: ["text", "markdown"], reply: "native" },
        features: {
          "message.text": [{ version: "v1", direction: "both" }],
          "message.markdown": [{ version: "v1", direction: "send" }],
        },
      } },
    } });
    return;
  }
  if (method === "start") {
    if (!state.config) {
      const config = configFromEnv(process.env);
      if ("error" in config) {
        await writeFrame(process.stdout, { jsonrpc: "2.0", id, error: { code: RPC_INTERNAL_ERROR, message: config.error } });
        return;
      }
      state.config = config;
    }
    try {
      await validateToken(state.config);
      if (state.config.inbound) await startInbound(state.config, state);
    } catch (error) {
      const detail = error instanceof SlackTimeoutError ? "slack request timed out"
        : error instanceof Error && error.message.startsWith("slack ") ? error.message
        : "slack start failed";
      logLine(state.accountId, `start failed: ${detail}`);
      await writeFrame(process.stdout, { jsonrpc: "2.0", id, error: { code: RPC_INTERNAL_ERROR, message: detail } });
      return;
    }
    state.started = true;
    await writeFrame(process.stdout, { jsonrpc: "2.0", id, result: { ready: true } });
    return;
  }
  if (method === "ping") {
    await writeFrame(process.stdout, { jsonrpc: "2.0", id, result: { pong: true } });
    return;
  }
  if (method === "send") {
    const receipt = state.started && state.config
      ? await sendMessage(state.config, state, (message.params ?? {}) as SendParams)
      : { state: "unknown" as const, detail: "adapter is not started" };
    await writeFrame(process.stdout, { jsonrpc: "2.0", id, result: receipt });
    return;
  }
  if (method === "shutdown" || method === "stop") {
    await stop(state);
    await writeFrame(process.stdout, { jsonrpc: "2.0", id, result: {} }).catch(() => undefined);
    process.exit(0);
  }
  await writeFrame(process.stdout, { jsonrpc: "2.0", id, error: { code: RPC_METHOD_NOT_FOUND, message: `method not found: ${method}` } });
}
export function runSlackAdapter(): void {
  const state: AdapterState = {
    accountId: process.env.CHANNELD_ACCOUNT_ID ?? "slack",
    started: false, stopped: false, pending: new Map(), sequence: 0, cursors: new Map(),
  };
  const read = createFrameReader(
    (message) => { void handleRequest(message, state).catch((error: unknown) => logLine(state.accountId, `handler failed: ${errorMessage(error)}`)); },
    (error) => logLine(state.accountId, `frame error: ${error.message}`),
  );
  process.stdin.on("data", (chunk: Buffer) => read(chunk));
  for (const event of ["end", "close"] as const) process.stdin.once(event, () => { void stop(state); });
}
try { if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) runSlackAdapter(); }
catch { /* Not a direct run. */ }