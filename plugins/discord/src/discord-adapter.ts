import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
const PROTOCOL_VERSION = 1, EVENT_SCHEMA_VERSION = 1, MAX_FRAME_BYTES = 1_048_576;
const RPC_INTERNAL_ERROR = -32603, RPC_METHOD_NOT_FOUND = -32601;
const DEFAULT_API_BASE = "https://discord.com/api/v10";
const DEFAULT_TIMEOUT_MS = 10_000, DEFAULT_POLL_INTERVAL_MS = 3000;
const CONTENT_LIMIT = 2000, INGEST_ACK_TIMEOUT_MS = 5000;
const USER_AGENT = "DiscordBot (https://github.com/agentsyaml/opencode-chat-room, 0.1.0)";
type JsonRpcId = string | number;
type Endpoint = { platform: string; accountId: string; roomId: string };
type MessageRef = { endpoint: Endpoint; nativeMessageId: string; text?: string };
type IngestEvent = { schemaVersion: number; eventId: string; kind: string; source: Endpoint; actor: { platform: string; identityNamespace: string; nativeUserId: string }; providerEventId?: string; sourceDedupKey: string; message?: MessageRef; receivedAt: string; content?: { text?: string } };
interface DiscordConfig { token: string; apiBase: string; timeoutMs: number; pollIntervalMs: number; inbound: boolean; channels: readonly string[] }
type SendState = "sent" | "retryable" | "rate_limited" | "permanent" | "unsupported" | "unknown";
interface SendReceipt { state: SendState; providerMessage?: { endpoint: Endpoint; nativeMessageId: string }; retryAfterMs?: number; detail?: string }
interface SendParams { target?: unknown; payload?: unknown }
interface RawResponse { status: number; body?: unknown }
interface PendingIngest { timer: ReturnType<typeof setTimeout>; settle(result: { error?: string }): void }
interface AdapterState { accountId: string; config?: DiscordConfig; started: boolean; stopped: boolean; pending: Map<string, PendingIngest>; cursors: Map<string, string>; sequence: number; abort?: AbortController }
const rpcRequest = (id: JsonRpcId, method: string, params?: unknown) =>
  params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
function logLine(accountId: string, message: string): void {
  console.error(`discord adapter ${accountId}: ${message}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function configFromEnv(env: NodeJS.ProcessEnv): DiscordConfig | { error: string } {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  if (!token) return { error: "discord adapter requires DISCORD_BOT_TOKEN" };
  const inbound = env.DISCORD_INBOUND === "1";
  const channels = [...new Set((env.DISCORD_INBOUND_CHANNELS ?? "").split(/[,\s]+/).map((item) => item.trim()).filter(Boolean))];
  if (inbound && channels.length === 0) return { error: "DISCORD_INBOUND=1 requires DISCORD_INBOUND_CHANNELS (comma-separated channel ids)" };
  return {
    token, apiBase: (env.DISCORD_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, ""),
    timeoutMs: positiveInt(env.DISCORD_HTTP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    pollIntervalMs: positiveInt(env.DISCORD_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS), inbound, channels,
  };
}
function writeFrame(value: unknown): Promise<void> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("frame must be a JSON object");
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) throw new RangeError("frame exceeds MAX_FRAME_BYTES");
  return new Promise((resolve, reject) => {
    try { process.stdout.write(line, (error?: Error | null) => (error ? reject(error) : resolve())); }
    catch (error) { reject(error); }
  });
}
class DiscordTimeoutError extends Error {
  constructor() { super("discord request timed out"); this.name = "DiscordTimeoutError"; }
}
async function apiRequest(
  config: DiscordConfig, method: string, path: string, body: unknown | undefined, external?: AbortSignal,
): Promise<RawResponse> {
  const signal = external
    ? AbortSignal.any([external, AbortSignal.timeout(config.timeoutMs)])
    : AbortSignal.timeout(config.timeoutMs);
  const headers: Record<string, string> = {
    authorization: `Bot ${config.token}`, accept: "application/json", "user-agent": USER_AGENT,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  try {
    const response = await fetch(`${config.apiBase}${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal,
    });
    const text = await response.text();
    let parsed: unknown;
    if (text.trim()) { try { parsed = JSON.parse(text); } catch { parsed = undefined; } }
    return { status: response.status, body: parsed };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new DiscordTimeoutError();
    throw error;
  }
}
const errorDetail = (body: unknown): string | undefined =>
  isRecord(body) && typeof body.message === "string" && body.message.trim() ? body.message.trim() : undefined;
function retryAfterMs(body: unknown): number {
  const seconds = isRecord(body) ? Number(body.retry_after) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : 1000;
}
function mapSendResponse(raw: RawResponse, endpoint: Endpoint): SendReceipt {
  if (raw.status === 429) {
    return { state: "rate_limited", retryAfterMs: retryAfterMs(raw.body), detail: errorDetail(raw.body) ?? "discord rate limited" };
  }
  if (raw.status >= 500) return { state: "retryable", detail: errorDetail(raw.body) ?? `discord http ${raw.status}` };
  if (raw.status >= 400) return { state: "permanent", detail: errorDetail(raw.body) ?? `discord http ${raw.status}` };
  if (raw.status >= 200 && raw.status < 300) {
    const id = isRecord(raw.body) && (typeof raw.body.id === "string" || typeof raw.body.id === "number")
      ? String(raw.body.id) : undefined;
    if (id) return { state: "sent", providerMessage: { endpoint, nativeMessageId: id } };
    return { state: "unknown", detail: "discord response was malformed" };
  }
  return { state: "unknown", detail: `discord http ${raw.status}` };
}
const failureReceipt = (error: unknown): SendReceipt => error instanceof DiscordTimeoutError
  ? { state: "retryable", detail: error.message }
  : { state: "retryable", detail: "discord network error" };
function textChunks(text: string): string[] {
  const chunks: string[] = []; let chunk = "";
  for (const char of text) {
    if (chunk.length + char.length > CONTENT_LIMIT) { chunks.push(chunk); chunk = ""; }
    chunk += char;
  }
  return chunk ? [...chunks, chunk] : chunks;
}
async function sendMessage(config: DiscordConfig, state: AdapterState, params: SendParams): Promise<SendReceipt> {
  const target = isRecord(params.target) ? params.target : undefined;
  const roomId = typeof target?.roomId === "string" && target.roomId ? target.roomId
    : typeof target?.room === "string" && target.room ? target.room : undefined;
  if (!roomId) return { state: "permanent", detail: "send target requires a room" };
  const payload = isRecord(params.payload) ? params.payload : undefined;
  if (payload && Array.isArray(payload.attachments) && payload.attachments.length > 0) {
    return { state: "unsupported", detail: "discord adapter does not support attachments" };
  }
  const text = payload && typeof payload.text === "string" ? payload.text : undefined;
  if (text === undefined) return { state: "permanent", detail: "send payload.text must be a string" };
  if (!text.trim()) return { state: "permanent", detail: "send payload.text is empty" };
  const parent = payload && isRecord(payload.parent) ? payload.parent.nativeMessageId : undefined;
  const replyId = typeof parent === "string" || typeof parent === "number" ? String(parent) : undefined;
  const endpoint: Endpoint = { platform: "discord", accountId: state.accountId, roomId };
  let receipt: SendReceipt = { state: "unknown", detail: "discord send produced no message" };
  try {
    for (const [index, chunk] of textChunks(text).entries()) {
      const body: Record<string, unknown> = { content: chunk };
      if (replyId && index === 0) body.message_reference = { message_id: replyId };
      receipt = mapSendResponse(
        await apiRequest(config, "POST", `/channels/${encodeURIComponent(roomId)}/messages`, body), endpoint,
      );
      if (receipt.state !== "sent") return receipt;
    }
    return receipt;
  } catch (error) {
    return failureReceipt(error);
  }
}
function messageId(message: Record<string, unknown>): string | undefined {
  const id = message.id;
  return typeof id === "string" ? id : typeof id === "number" ? String(id) : undefined;
}
function compareIds(left: string, right: string): number {
  try {
    const a = BigInt(left), b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  } catch { return left < right ? -1 : left > right ? 1 : 0; }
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
    void writeFrame(rpcRequest(id, "ingest", event)).catch(() => {
      clearTimeout(timer);
      state.pending.delete(id);
      resolve(false);
    });
  });
}
async function ingestMessage(state: AdapterState, channelId: string, message: Record<string, unknown>, id: string): Promise<boolean> {
  const author = isRecord(message.author) ? message.author : undefined;
  const userId = author && (typeof author.id === "string" || typeof author.id === "number")
    ? String(author.id) : undefined;
  const text = typeof message.content === "string" ? message.content : "";
  const source: Endpoint = { platform: "discord", accountId: state.accountId, roomId: channelId };
  if (!userId || !text.trim()) return true;
  return emitIngest(state, {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: `discord-${state.accountId}-${channelId}-${id}`,
    kind: "message.created",
    source,
    actor: { platform: "discord", identityNamespace: "discord", nativeUserId: userId },
    providerEventId: id,
    sourceDedupKey: `discord:${channelId}:${id}`,
    message: { endpoint: source, nativeMessageId: id, text },
    receivedAt: new Date().toISOString(),
    content: { text },
  });
}
async function fetchLatestId(config: DiscordConfig, channelId: string, signal: AbortSignal): Promise<string | undefined> {
  const raw = await apiRequest(config, "GET", `/channels/${encodeURIComponent(channelId)}/messages?limit=1`, undefined, signal);
  if (raw.status < 200 || raw.status >= 300 || !Array.isArray(raw.body)) {
    throw new Error(`discord channel ${channelId} initial fetch failed: ${errorDetail(raw.body) ?? `http ${raw.status}`}`);
  }
  const newest = raw.body.find(isRecord);
  return newest ? messageId(newest) : undefined;
}
async function pollChannel(
  config: DiscordConfig, state: AdapterState, channelId: string, signal: AbortSignal,
): Promise<void> {
  const lastId = state.cursors.get(channelId);
  const query = lastId ? `?after=${encodeURIComponent(lastId)}&limit=50` : "?limit=1";
  const raw = await apiRequest(config, "GET", `/channels/${encodeURIComponent(channelId)}/messages${query}`, undefined, signal);
  if (raw.status < 200 || raw.status >= 300 || !Array.isArray(raw.body)) {
    logLine(state.accountId, `channel ${channelId} poll failed: ${errorDetail(raw.body) ?? `http ${raw.status}`}`);
    return;
  }
  const messages = raw.body.filter(isRecord)
    .filter((message) => messageId(message) !== undefined)
    .sort((a, b) => compareIds(messageId(a)!, messageId(b)!));
  let cursor = lastId;
  for (const message of messages) {
    if (state.stopped) return;
    const id = messageId(message)!;
    if (cursor && compareIds(id, cursor) <= 0) continue;
    // A channel with no baseline yet skips its first snapshot; only later messages are new.
    if (!cursor) { cursor = id; continue; }
    const author = isRecord(message.author) ? message.author : undefined;
    const text = typeof message.content === "string" ? message.content : "";
    if (author?.bot === true || !text.trim()) { cursor = id; continue; }
    if (!(await ingestMessage(state, channelId, message, id))) return;
    cursor = id;
    state.cursors.set(channelId, cursor);
  }
  if (cursor) state.cursors.set(channelId, cursor);
}
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const finish = (): void => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}
async function pollLoop(config: DiscordConfig, state: AdapterState, signal: AbortSignal): Promise<void> {
  while (!state.stopped) {
    for (const channel of config.channels) {
      if (state.stopped) return;
      try { await pollChannel(config, state, channel, signal); }
      catch (error) {
        if (state.stopped) return;
        logLine(state.accountId, `channel ${channel} poll failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await sleep(config.pollIntervalMs, signal);
  }
}
async function startInbound(config: DiscordConfig, state: AdapterState): Promise<void> {
  state.abort = new AbortController();
  for (const channel of config.channels) {
    try {
      const id = await fetchLatestId(config, channel, state.abort.signal);
      if (id) state.cursors.set(channel, id);
    } catch (error) {
      if (state.stopped) return;
      logLine(state.accountId, `channel ${channel} baseline skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (state.stopped) return;
  void pollLoop(config, state, state.abort.signal).catch((error: unknown) => {
    logLine(state.accountId, `polling stopped: ${error instanceof Error ? error.message : String(error)}`);
  });
  logLine(state.accountId, `inbound polling started for ${config.channels.length} channel(s)`);
}
async function validateToken(config: DiscordConfig): Promise<void> {
  const raw = await apiRequest(config, "GET", "/users/@me", undefined);
  if (raw.status < 200 || raw.status >= 300) {
    throw new Error(`discord /users/@me failed: ${errorDetail(raw.body) ?? `http ${raw.status}`}`);
  }
}
function stop(state: AdapterState): void {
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
    await writeFrame(rpcResult(id, {
      version: PROTOCOL_VERSION, eventSchema: EVENT_SCHEMA_VERSION, platform: "discord",
      maxFrameBytes: MAX_FRAME_BYTES,
      accounts: { [state.accountId]: {
        displayName: "Discord",
        send: { text: true, format: ["text", "markdown"], reply: "native" },
        features: {
          "message.text": [{ version: "v1", direction: "both" }],
          "message.markdown": [{ version: "v1", direction: "send" }],
        },
      } },
    }));
    return;
  }
  if (method === "start") {
    if (!state.config) {
      const config = configFromEnv(process.env);
      if ("error" in config) {
        await writeFrame(rpcError(id, RPC_INTERNAL_ERROR, config.error));
        return;
      }
      state.config = config;
    }
    try {
      await validateToken(state.config);
    } catch (error) {
      const detail = error instanceof DiscordTimeoutError ? "discord /users/@me request timed out"
        : error instanceof Error && error.message.startsWith("discord /users/@me") ? error.message
        : "discord /users/@me request failed";
      logLine(state.accountId, `start failed: ${detail}`);
      await writeFrame(rpcError(id, RPC_INTERNAL_ERROR, detail));
      return;
    }
    if (state.config.inbound) await startInbound(state.config, state);
    state.started = true;
    await writeFrame(rpcResult(id, { ready: true }));
    return;
  }
  if (method === "ping") {
    await writeFrame(rpcResult(id, { pong: true }));
    return;
  }
  if (method === "send") {
    const receipt = state.started && state.config
      ? await sendMessage(state.config, state, (message.params ?? {}) as SendParams)
      : { state: "unknown" as const, detail: "adapter is not started" };
    await writeFrame(rpcResult(id, receipt));
    return;
  }
  if (method === "shutdown" || method === "stop") {
    stop(state);
    await writeFrame(rpcResult(id, {})).catch(() => undefined);
    process.exit(0);
  }
  await writeFrame(rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`));
}
async function handleLine(line: string, state: AdapterState): Promise<void> {
  const text = line.trim();
  if (!text) return;
  if (Buffer.byteLength(text, "utf8") > MAX_FRAME_BYTES) {
    logLine(state.accountId, "frame exceeds MAX_FRAME_BYTES");
    return;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { logLine(state.accountId, "frame is not valid JSON"); return; }
  if (!isRecord(parsed)) { logLine(state.accountId, "frame must be a JSON object"); return; }
  await handleRequest(parsed, state);
}
export function runDiscordAdapter(): void {
  const state: AdapterState = {
    accountId: process.env.CHANNELD_ACCOUNT_ID ?? "discord",
    started: false, stopped: false, pending: new Map(), cursors: new Map(), sequence: 0,
  };
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue: Promise<void> = Promise.resolve();
  lines.on("line", (line: string) => {
    queue = queue.then(() => handleLine(line, state)).catch((error: unknown) => {
      logLine(state.accountId, `handler failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  lines.on("close", () => { stop(state); process.exit(0); });
}
try { if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) runDiscordAdapter(); }
catch { /* Not a direct run. */ }