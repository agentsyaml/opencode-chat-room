import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const PROTOCOL_VERSION = 1;
const EVENT_SCHEMA_VERSION = 1;
const MAX_FRAME_BYTES = 1_048_576;
const RPC_INTERNAL_ERROR = -32603;
const RPC_METHOD_NOT_FOUND = -32601;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_MS = 2_000;
const INGEST_TIMEOUT_MS = 5_000;
const MAX_PAGE = 200;
const FEATURE_VERSION = "v1";

type JsonRpcId = string | number;
type SendState = "sent" | "retryable" | "rate_limited" | "permanent" | "unsupported" | "unknown";
interface SendReceipt { state: SendState; providerMessage?: { endpoint: Endpoint; nativeMessageId: string }; retryAfterMs?: number; detail?: string }
type Endpoint = { platform: string; accountId: string; roomId: string };

interface ChatroomConfig {
  baseUrl: string;
  token: string;
  roomIds: string[];
  sessionId: string;
  name: string;
  pollMs: number;
  timeoutMs: number;
  inbound: boolean;
}

interface RoomMessage {
  id: string;
  seq: number;
  senderId: string;
  senderName: string;
  senderSessionID?: string;
  text: string;
  createdAt: number;
  recalled?: boolean;
}

interface AdapterState {
  accountId: string;
  sequence: number;
  pending: Map<string, (result: { error?: string }) => void>;
  config?: ChatroomConfig;
  cursors: Map<string, number>;
  started: boolean;
  stopped: boolean;
  polling?: Promise<void>;
}

function logLine(accountId: string, message: string): void {
  console.error(`chatroom adapter ${accountId}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function createFrameReader(
  onMessage: (message: Record<string, unknown>) => void,
  onError: (error: Error) => void,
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
          } catch (error) {
            onError(error instanceof Error ? error : new Error(String(error)));
          }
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
  if (writable.destroyed || writable.writableEnded) return Promise.reject(new Error("adapter stream is closed"));
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) return Promise.reject(new RangeError("frame exceeds MAX_FRAME_BYTES"));
  return new Promise((resolve, reject) => {
    try {
      stream.write(line, (error?: Error | null) => (error ? reject(error) : resolve()));
    } catch (error) {
      reject(error);
    }
  });
}

const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcRequest = (id: JsonRpcId, method: string, params: unknown) => ({ jsonrpc: "2.0", id, method, params });

function configFromEnv(env: NodeJS.ProcessEnv): ChatroomConfig | { error: string } {
  const baseUrl = env.CHATROOM_BASE_URL?.trim();
  const token = env.CHATROOM_TOKEN?.trim();
  const rooms = (env.CHATROOM_ROOMS ?? env.CHATROOM_ROOM_ID ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!baseUrl) return { error: "chatroom adapter requires CHATROOM_BASE_URL" };
  if (!token) return { error: "chatroom adapter requires CHATROOM_TOKEN" };
  if (!rooms.length) return { error: "chatroom adapter requires CHATROOM_ROOMS or CHATROOM_ROOM_ID" };
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { error: "CHATROOM_BASE_URL must be an http or https URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "CHATROOM_BASE_URL must be an http or https URL" };
  }
  const accountId = env.CHANNELD_ACCOUNT_ID ?? "chatroom";
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    token,
    roomIds: rooms,
    sessionId: env.CHATROOM_SESSION_ID?.trim() || `ses_channeld_${accountId}`,
    name: env.CHATROOM_NAME?.trim() || "Channel",
    pollMs: Math.max(500, positiveInt(env.CHATROOM_POLL_MS, DEFAULT_POLL_MS)),
    timeoutMs: positiveInt(env.CHATROOM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    inbound: env.CHATROOM_INBOUND !== "0",
  };
}

async function api(config: ChatroomConfig, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${config.baseUrl}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(config.timeoutMs),
  });
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === "string" && body.error.trim()) return body.error.trim();
  } catch {
    // fall through to the status line
  }
  return `http ${response.status}`;
}

async function joinRoom(config: ChatroomConfig, roomId: string): Promise<string | undefined> {
  const response = await api(config, `/rooms/${encodeURIComponent(roomId)}/join`, {
    method: "POST",
    body: JSON.stringify({
      sessionID: config.sessionId,
      participantId: config.name,
      participantName: config.name,
      host: "channeld",
      directory: "",
    }),
  });
  if (!response.ok) return await errorDetail(response);
  const body = await response.json().catch(() => ({})) as { status?: string };
  if (body.status === "pending") return "room join is pending approval";
  return undefined;
}

/** Walk the room once to start from the latest seq so a new link does not replay history. */
async function latestSeq(config: ChatroomConfig, roomId: string): Promise<number> {
  let cursor = 0;
  for (let page = 0; page < 500; page += 1) {
    const url = `/rooms/${encodeURIComponent(roomId)}/catch-up?sessionID=${encodeURIComponent(config.sessionId)}&afterSeq=${cursor}&limit=${MAX_PAGE}`;
    const response = await api(config, url);
    if (!response.ok) throw new Error(await errorDetail(response));
    const body = await response.json() as { nextCursor?: number; hasMore?: boolean };
    const next = typeof body.nextCursor === "number" ? body.nextCursor : cursor;
    if (next <= cursor) return cursor;
    cursor = next;
    if (!body.hasMore) return cursor;
  }
  return cursor;
}

async function pull(config: ChatroomConfig, state: AdapterState, roomId: string): Promise<"ok" | "error"> {
  const cursor = state.cursors.get(roomId) ?? 0;
  const url = `/rooms/${encodeURIComponent(roomId)}/catch-up?sessionID=${encodeURIComponent(config.sessionId)}&afterSeq=${cursor}&limit=${MAX_PAGE}`;
  const response = await api(config, url);
  if (!response.ok) {
    logLine(state.accountId, `catch-up failed: ${await errorDetail(response)}`);
    return "error";
  }
  const body = await response.json() as { messages?: RoomMessage[] };
  for (const message of body.messages ?? []) {
    if (!Number.isSafeInteger(message.seq) || message.seq <= (state.cursors.get(roomId) ?? 0)) continue;
    state.cursors.set(roomId, message.seq);
    if (message.recalled) continue;
    if (!message.text.trim()) continue;
    if (message.senderId === config.sessionId || message.senderName === config.name) continue;
    const delivered = await emitIngest(state, config, roomId, message);
    if (!delivered) return "error";
  }
  return "ok";
}

function emitIngest(state: AdapterState, config: ChatroomConfig, roomId: string, message: RoomMessage): Promise<boolean> {
  const id = `ingest-${++state.sequence}`;
  const endpoint: Endpoint = { platform: "chatroom", accountId: state.accountId, roomId };
  const event = {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: `chatroom-${roomId}-${message.id}`,
    kind: "message",
    source: endpoint,
    actor: { platform: "chatroom", identityNamespace: new URL(config.baseUrl).host, nativeUserId: message.senderId },
    providerEventId: message.id,
    sourceDedupKey: `chatroom:${roomId}:${message.id}`,
    message: { endpoint, nativeMessageId: message.id, text: message.text },
    occurredAt: new Date(message.createdAt).toISOString(),
    receivedAt: new Date().toISOString(),
    content: { text: message.text },
  };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      logLine(state.accountId, "inbound ingest timed out");
      resolve(false);
    }, INGEST_TIMEOUT_MS);
    state.pending.set(id, (result) => {
      clearTimeout(timer);
      if (result.error) logLine(state.accountId, `inbound ingest failed: ${result.error}`);
      resolve(!result.error);
    });
    void writeFrame(process.stdout, rpcRequest(id, "ingest", event)).catch(() => {
      clearTimeout(timer);
      state.pending.delete(id);
      resolve(false);
    });
  });
}

async function startInbound(config: ChatroomConfig, state: AdapterState): Promise<string | undefined> {
  for (const roomId of config.roomIds) {
    const joined = await joinRoom(config, roomId);
    if (joined) return `${roomId}: ${joined}`;
    try {
      state.cursors.set(roomId, await latestSeq(config, roomId));
    } catch (error) {
      return `${roomId}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  void pollLoop(config, state);
  return undefined;
}

async function pollLoop(config: ChatroomConfig, state: AdapterState): Promise<void> {
  while (!state.stopped) {
    await new Promise((resolve) => setTimeout(resolve, config.pollMs));
    if (state.stopped) return;
    try {
      for (const roomId of config.roomIds) {
        if (state.stopped) return;
        await pull(config, state, roomId);
      }
    } catch (error) {
      logLine(state.accountId, `poll failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function sendMessage(params: Record<string, unknown>, state: AdapterState): Promise<SendReceipt> {
  const config = state.config;
  if (!config) return { state: "unknown", detail: "adapter is not started" };
  const payload = isRecord(params.payload) ? params.payload : {};
  const text = typeof payload.text === "string" ? payload.text : undefined;
  if (text === undefined) return { state: "permanent", detail: "send payload.text must be a string" };
  if (!text.trim()) return { state: "permanent", detail: "send payload.text is empty" };
  if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
    return { state: "unsupported", detail: "chatroom adapter currently forwards text only" };
  }
  const target = isRecord(params.target) ? params.target : undefined;
  const roomId = typeof target?.roomId === "string" ? target.roomId : config.roomIds[0]!;
  if (!config.roomIds.includes(roomId)) {
    return { state: "permanent", detail: `room ${roomId} is not configured on this account` };
  }
  const idempotencyKey = typeof params.idempotencyKey === "string" ? params.idempotencyKey : undefined;
  let response: Response;
  try {
    response = await api(config, `/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        sessionID: config.sessionId,
        text,
        ...(idempotencyKey ? { clientMessageID: idempotencyKey } : {}),
      }),
    });
  } catch (error) {
    return {
      state: "retryable",
      detail: error instanceof Error && error.name === "TimeoutError" ? "chatroom request timed out" : "chatroom network error",
    };
  }
  if (response.status === 429) {
    return { state: "rate_limited", retryAfterMs: 1000 };
  }
  if (response.status >= 500) return { state: "retryable", detail: `chatroom ${await errorDetail(response)}` as string };
  if (!response.ok) return { state: "permanent", detail: `chatroom ${await errorDetail(response)}` };
  const body = await response.json().catch(() => ({})) as { id?: string };
  const endpoint: Endpoint = { platform: "chatroom", accountId: state.accountId, roomId };
  return body.id
    ? { state: "sent", providerMessage: { endpoint, nativeMessageId: body.id } }
    : { state: "sent" };
}

const ACCOUNT_SCHEMA = [
  { key: "CHATROOM_BASE_URL", label: "Center URL", type: "string", required: true, description: "Base URL of the remote ChatRoom center, e.g. https://chatroom.example.com" },
  { key: "CHATROOM_TOKEN", label: "Server token", type: "secret", required: true, description: "Server token for the remote center; stored on the server, never in the browser" },
  { key: "CHATROOM_ROOMS", label: "Remote rooms", type: "string", description: "Comma-separated room ids on the remote center; a single id also works" },
  { key: "CHATROOM_NAME", label: "Display name", type: "string", description: "Participant name shown in the remote room" },
  { key: "CHATROOM_SESSION_ID", label: "Session id", type: "string", description: "Stable session id used to join the remote room" },
  { key: "CHATROOM_POLL_MS", label: "Poll interval (ms)", type: "number", default: "2000" },
];

const ACCOUNT_ENV = [
  { key: "CHATROOM_INBOUND", label: "Read inbound", type: "boolean", default: "true" },
  { key: "CHATROOM_TIMEOUT_MS", label: "Request timeout (ms)", type: "number", default: "15000" },
];

async function runOp(config: ChatroomConfig, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (params.op !== "chat.list") return { ok: false, code: "unsupported", detail: `unsupported op: ${String(params.op)}` };
  try {
    const response = await api(config, "/rooms/summary");
    if (!response.ok) return { ok: false, code: `http_${response.status}`, detail: await errorDetail(response) };
    const body = await response.json() as Array<{ id?: unknown; name?: unknown; kind?: unknown }>;
    const rooms = body.filter((room) => typeof room.id === "string" && typeof room.name === "string")
      .map((room) => ({ id: room.id, name: room.name, kind: room.kind ?? "group" }));
    return { ok: true, data: { rooms } };
  } catch (cause) {
    return { ok: false, code: "request_failed", detail: cause instanceof Error ? cause.message : "request failed" };
  }
}

async function handleRequest(message: Record<string, unknown>, state: AdapterState): Promise<void> {
  const rawId = message.id;
  if (rawId === undefined) return;
  if (typeof rawId !== "string" && typeof rawId !== "number") return;
  const id = rawId;
  const method = message.method;
  if (typeof method !== "string") {
    const resolver = state.pending.get(String(id));
    if (resolver) {
      state.pending.delete(String(id));
      const failure = message.error as { message?: string } | undefined;
      resolver(failure ? { error: failure.message ?? "host ingest failed" } : {});
    }
    return;
  }

  if (method === "initialize") {
    const config = configFromEnv(process.env);
    if (!("error" in config)) state.config = config;
    await writeFrame(process.stdout, rpcResult(id, {
      version: PROTOCOL_VERSION,
      eventSchema: EVENT_SCHEMA_VERSION,
      platform: "chatroom",
      maxFrameBytes: MAX_FRAME_BYTES,
      accounts: {
        [state.accountId]: {
          displayName: "ChatRoom",
          account: { schema: ACCOUNT_SCHEMA, env: ACCOUNT_ENV },
          attachments: { kinds: [] },
          send: { text: true, format: ["text", "markdown"], reply: "none", idempotency: "client_message_id" },
          features: {
            "chat.list": [{ version: FEATURE_VERSION, direction: "both" }],
            "message.text": [{ version: FEATURE_VERSION, direction: "both" }],
          },
        },
      },
    }));
    return;
  }

  if (method === "start") {
    const config = state.config ?? configFromEnv(process.env);
    if ("error" in config) {
      logLine(state.accountId, `start failed: ${config.error}`);
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, config.error));
      return;
    }
    state.config = config;
    let failure: string | undefined;
    if (config.inbound) {
      failure = await startInbound(config, state);
    } else {
      for (const roomId of config.roomIds) {
        const joined = await joinRoom(config, roomId);
        if (joined) { failure = `${roomId}: ${joined}`; break; }
      }
    }
    if (failure) {
      logLine(state.accountId, `start failed: ${failure}`);
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, failure));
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
    const receipt = state.started
      ? await sendMessage(isRecord(message.params) ? message.params : {}, state)
      : { state: "unknown" as const, detail: "adapter is not started" };
    await writeFrame(process.stdout, rpcResult(id, receipt));
    return;
  }

  if (method === "op") {
    const params = isRecord(message.params) ? message.params : {};
    const config = state.config ?? configFromEnv(process.env);
    if ("error" in config) {
      await writeFrame(process.stdout, rpcResult(id, { ok: false, detail: config.error }));
      return;
    }
    const result = await runOp(config, params);
    await writeFrame(process.stdout, rpcResult(id, result));
    return;
  }

  if (method === "shutdown" || method === "stop") {
    state.stopped = true;
    await writeFrame(process.stdout, rpcResult(id, {})).catch(() => undefined);
    process.exit(0);
  }

  await writeFrame(process.stdout, rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`));
}

export function runChatroomAdapter(): void {
  const state: AdapterState = {
    accountId: process.env.CHANNELD_ACCOUNT_ID ?? "chatroom",
    sequence: 0,
    pending: new Map(),
    cursors: new Map(),
    started: false,
    stopped: false,
  };
  const read = createFrameReader(
    (message) => {
      void handleRequest(message, state).catch((error: unknown) => {
        logLine(state.accountId, `handler failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
    (error) => logLine(state.accountId, `frame error: ${error.message}`),
  );
  process.stdin.on("data", (chunk: Buffer) => read(chunk));
  for (const event of ["end", "close"] as const) {
    process.stdin.once(event, () => { state.stopped = true; });
  }
}

try {
  if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) runChatroomAdapter();
} catch {
  // Running under a bundler entry point without a real path is not a direct launch.
}
