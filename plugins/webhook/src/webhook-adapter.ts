import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const PROTOCOL_VERSION = 1, EVENT_SCHEMA_VERSION = 1, MAX_FRAME_BYTES = 1_048_576;
const RPC_INTERNAL_ERROR = -32603, RPC_METHOD_NOT_FOUND = -32601;
const DEFAULT_TIMEOUT_MS = 10_000, DEFAULT_RETRY_AFTER_MS = 1000, MAX_DETAIL_LENGTH = 200;

type JsonRpcId = string | number;
type ProfileName = "teams" | "googlechat" | "wecom" | "dingtalk";
type SendState = "sent" | "retryable" | "rate_limited" | "permanent" | "unsupported" | "unknown";
interface SendReceipt { state: SendState; retryAfterMs?: number; detail?: string }
interface Profile { displayName: string; maxLength: number; unit: "characters" | "bytes" }
interface WebhookConfig { url: string; timeoutMs: number }
interface AdapterState {
  accountId: string; profile?: ProfileName; config?: WebhookConfig; started: boolean; stopped: boolean;
}

const PROFILES: Record<ProfileName, Profile> = {
  teams: { displayName: "Microsoft Teams", maxLength: 28_000, unit: "characters" },
  googlechat: { displayName: "Google Chat", maxLength: 4096, unit: "characters" },
  wecom: { displayName: "WeCom", maxLength: 2048, unit: "bytes" },
  dingtalk: { displayName: "DingTalk", maxLength: 20_000, unit: "bytes" },
};

function logLine(accountId: string, message: string): void {
  console.error(`webhook adapter ${accountId}: ${message}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asProfile(value: unknown): ProfileName | undefined {
  return typeof value === "string" && Object.hasOwn(PROFILES, value) ? value as ProfileName : undefined;
}
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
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
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

function configFromEnv(): WebhookConfig | { error: string } {
  const raw = process.env.WEBHOOK_URL?.trim();
  if (!raw) return { error: "webhook adapter requires WEBHOOK_URL" };
  let url: URL;
  try { url = new URL(raw); }
  catch { return { error: "WEBHOOK_URL must be an http or https URL" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "WEBHOOK_URL must be an http or https URL" };
  }
  return { url: raw, timeoutMs: positiveInt(process.env.WEBHOOK_TIMEOUT_MS, DEFAULT_TIMEOUT_MS) };
}

async function readReply(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await response.text();
    if (!text.trim()) return undefined;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}
function retryAfterMs(headers: Headers, reply: Record<string, unknown> | undefined): number {
  const headerValue = headers.get("retry-after");
  const header = headerValue === null ? NaN : Number(headerValue);
  if (Number.isFinite(header) && header >= 0) return Math.round(header * 1000);
  const milliseconds = Number(reply?.retryAfterMs);
  if (Number.isFinite(milliseconds) && milliseconds >= 0) return Math.round(milliseconds);
  const seconds = Number(reply?.retry_after ?? reply?.retryAfter);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : DEFAULT_RETRY_AFTER_MS;
}
function replyText(reply: Record<string, unknown> | undefined): string | undefined {
  for (const key of ["errmsg", "message", "error", "detail"]) {
    const value = reply?.[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, MAX_DETAIL_LENGTH);
  }
  return undefined;
}
async function postWebhook(config: WebhookConfig, body: unknown): Promise<SendReceipt> {
  let response: Response;
  try {
    response = await fetch(config.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    return { state: "retryable", detail: error instanceof Error && error.name === "TimeoutError"
      ? "webhook request timed out" : "webhook network error" };
  }
  const status = response.status;
  if (status >= 200 && status < 300) {
    const reply = await readReply(response);
    const errcode = Number(reply?.errcode);
    if (Number.isFinite(errcode) && errcode !== 0) {
      const message = replyText(reply);
      return { state: "permanent", detail: `webhook errcode ${errcode}${message ? `: ${message}` : ""}` };
    }
    return { state: "sent" };
  }
  const reply = await readReply(response);
  if (status === 429) return { state: "rate_limited", retryAfterMs: retryAfterMs(response.headers, reply) };
  if (status >= 500) return { state: "retryable", detail: `webhook http ${status}` };
  const message = replyText(reply);
  return { state: "permanent", detail: `webhook http ${status}${message ? `: ${message}` : ""}` };
}
function messageBody(profile: ProfileName, text: string, format: unknown): Record<string, unknown> {
  const markdown = format !== "text";
  switch (profile) {
    case "wecom":
      return markdown
        ? { msgtype: "markdown", markdown: { content: text } }
        : { msgtype: "text", text: { content: text } };
    case "dingtalk":
      return markdown
        ? { msgtype: "markdown", markdown: { title: "Chat room", text } }
        : { msgtype: "text", text: { content: text } };
    default:
      return { text };
  }
}
async function sendMessage(params: Record<string, unknown>, state: AdapterState): Promise<SendReceipt> {
  const payload = isRecord(params.payload) ? params.payload : undefined;
  if (Array.isArray(payload?.attachments) && payload.attachments.length > 0) {
    return { state: "unsupported", detail: "webhook profiles do not support attachments" };
  }
  const text = payload && typeof payload.text === "string" ? payload.text : undefined;
  if (text === undefined) return { state: "permanent", detail: "send payload.text must be a string" };
  if (!text.trim()) return { state: "permanent", detail: "send payload.text is empty" };
  const profileName = state.profile;
  if (!profileName) return { state: "permanent", detail: "unknown webhook platform profile" };
  const profile = PROFILES[profileName];
  const size = profile.unit === "bytes" ? Buffer.byteLength(text, "utf8") : [...text].length;
  if (size > profile.maxLength) {
    return { state: "permanent", detail: `webhook text exceeds ${profile.displayName} limit of ${profile.maxLength} ${profile.unit}` };
  }
  if (!state.config) return { state: "unknown", detail: "adapter is not started" };
  return postWebhook(state.config, messageBody(profileName, text, payload?.format));
}

async function handleRequest(message: Record<string, unknown>, state: AdapterState): Promise<void> {
  const id = message.id;
  if (typeof id !== "string" && typeof id !== "number") return;
  const method = message.method;
  if (typeof method !== "string") return;
  if (method === "initialize") {
    const params = isRecord(message.params) ? message.params : undefined;
    // CHANNELD_PLATFORM is the fallback when the host's platform name is not a webhook profile.
    state.profile = asProfile(params?.platform) ?? asProfile(process.env.CHANNELD_PLATFORM);
    const profile = state.profile;
    await writeFrame(process.stdout, rpcResult(id, {
      version: PROTOCOL_VERSION, eventSchema: EVENT_SCHEMA_VERSION, platform: profile ?? "webhook",
      maxFrameBytes: MAX_FRAME_BYTES,
      accounts: { [state.accountId]: {
        displayName: profile ? PROFILES[profile].displayName : "Webhook",
        attachments: { kinds: [] },
        send: { text: true, format: ["text", "markdown"], reply: "none" },
        features: {
          "message.text": [{ version: "v1", direction: "both" }],
          "message.markdown": [{ version: "v1", direction: "send" }],
        },
      } },
    }));
    return;
  }
  if (method === "start") {
    if (!state.profile) state.profile = asProfile(process.env.CHANNELD_PLATFORM);
    const config = configFromEnv();
    if ("error" in config) {
      logLine(state.accountId, `start failed: ${config.error}`);
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, config.error));
      return;
    }
    if (!state.profile) logLine(state.accountId, "no webhook platform profile; sends will be permanent");
    state.config = config;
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
  if (method === "shutdown" || method === "stop") {
    state.stopped = true;
    await writeFrame(process.stdout, rpcResult(id, {})).catch(() => undefined);
    process.exit(0);
  }
  await writeFrame(process.stdout, rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`));
}
export function runWebhookAdapter(): void {
  const state: AdapterState = {
    accountId: process.env.CHANNELD_ACCOUNT_ID ?? "webhook", started: false, stopped: false,
  };
  const read = createFrameReader(
    (message) => { void handleRequest(message, state).catch((error: unknown) => logLine(
      state.accountId, `handler failed: ${error instanceof Error ? error.message : String(error)}`)); },
    (error) => logLine(state.accountId, `frame error: ${error.message}`),
  );
  process.stdin.on("data", (chunk: Buffer) => read(chunk));
  for (const event of ["end", "close"] as const) process.stdin.once(event, () => { state.stopped = true; });
}
try { if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) runWebhookAdapter(); }
catch { /* Not a direct run. */ }