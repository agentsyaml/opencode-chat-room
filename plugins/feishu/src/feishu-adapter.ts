import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cardVersionFromEnv, type CardVersion } from "./feishu-card.ts";
import { parseInboundEvent } from "./feishu-inbound.ts";
import { transcribeAudio } from "./feishu-asr.ts";
import { listChatIds, startInboundSweep } from "./feishu-backfill.ts";
import { FeishuLiveConnection } from "./feishu-live.ts";
import { runOp } from "./feishu-ops.ts";
import {
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  ensureToken,
  FeishuApiError,
  sendMessage,
  startupFailureDetail,
  tokenWithRetry,
  type FeishuConfig,
  type SendParams,
  type SendReceipt,
  type TokenState,
} from "./feishu-send.ts";
import { createFrameReader, writeFrame } from "../../../packages/chat-room-channeld/src/framing.ts";
import {
  EVENT_SCHEMA_VERSION,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  RPC_INTERNAL_ERROR,
  RPC_METHOD_NOT_FOUND,
  adapterRequestId,
  rpcError,
  rpcRequest,
  rpcResult,
  type AttachmentRef,
  type IngestEvent,
} from "../../../packages/chat-room-channeld/src/protocol.ts";

export { deterministicUuid } from "./feishu-send.ts";

const DEFAULT_BASE_URL = "https://open.feishu.cn";
const DEFAULT_TIMEOUT_MS = 10_000;
/** One provider id: no whitespace, comma, or wildcard. */
const PROVIDER_ID = /^[A-Za-z0-9_-]+$/;

interface AdapterState extends TokenState {
  config?: FeishuConfig;
  started: boolean;
  inbound?: FeishuLiveConnection;
  stopSweep?: () => void;
  pending: Map<string, (result: { duplicate?: boolean; error?: string }) => void>;
  sequence: number;
}

function logLine(accountId: string, message: string): void {
  console.error(`feishu adapter ${accountId}: ${message}`);
}

function configFromEnv(env: NodeJS.ProcessEnv): FeishuConfig | { error: string } {
  const appId = env.FEISHU_APP_ID;
  const appSecret = env.FEISHU_APP_SECRET;
  const missing: string[] = [];
  if (!appId) missing.push("FEISHU_APP_ID");
  if (!appSecret) missing.push("FEISHU_APP_SECRET");
  if (!appId || !appSecret) {
    return { error: `feishu adapter requires ${missing.join(" and ")}` };
  }
  const timeout = Number(env.FEISHU_HTTP_TIMEOUT_MS);
  const timeoutMs = Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  const baseUrl = (env.FEISHU_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  let cardVersion: CardVersion;
  try {
    cardVersion = cardVersionFromEnv(env.FEISHU_CARD_VERSION);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const inbound = env.FEISHU_INBOUND === "1";
  const inboundChats = new Set(
    (env.FEISHU_INBOUND_CHATS ?? "").split(/[,\s]+/).map((item) => item.trim()).filter(Boolean),
  );
  const dmChat = (env.FEISHU_INBOUND_DM_CHAT ?? "").trim();
  const dmOpenId = (env.FEISHU_INBOUND_DM_OPEN_ID ?? "").trim();
  if (dmChat || dmOpenId) {
    if (!dmChat || !dmOpenId) {
      return {
        error: "FEISHU_INBOUND_DM_CHAT and FEISHU_INBOUND_DM_OPEN_ID must be set together",
      };
    }
    if (!PROVIDER_ID.test(dmChat) || !PROVIDER_ID.test(dmOpenId)) {
      return {
        error: "FEISHU_INBOUND_DM_CHAT and FEISHU_INBOUND_DM_OPEN_ID each take one provider id",
      };
    }
    if (!inbound) return { error: "FEISHU_INBOUND_DM_CHAT requires FEISHU_INBOUND=1" };
  }
  if (inbound && inboundChats.size === 0 && !dmChat) {
    return {
      error: "FEISHU_INBOUND=1 requires FEISHU_INBOUND_CHATS (comma-separated group chat ids) or the FEISHU_INBOUND_DM_CHAT/FEISHU_INBOUND_DM_OPEN_ID pair",
    };
  }
  const inboundDm = dmChat ? { chatId: dmChat, openId: dmOpenId } : undefined;
  const cursorFile = (env.FEISHU_CURSOR_FILE ?? "").trim() || undefined;
  const asr = env.FEISHU_ASR === "1"
    ? { ffmpeg: (env.FEISHU_ASR_FFMPEG ?? "/data/integrations/bin/ffmpeg").trim(), engine: (env.FEISHU_ASR_ENGINE ?? "16k_auto").trim() }
    : undefined;
  return { appId, appSecret, baseUrl, timeoutMs, cardVersion, inbound, inboundChats, inboundDm, ...(cursorFile ? { cursorFile } : {}), ...(asr ? { asr } : {}) };
}


const INGEST_TIMEOUT_MS = 5000;

function imageExtension(mimeType: string | undefined): string {
  return ({ "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" } as Record<string, string>)[mimeType ?? ""] ?? ".bin";
}

/**
 * Feishu stores inbound media behind a resource endpoint, not in the event
 * body. Download into the host's shared temp prefix and let the center import
 * the file into the room. A failure is reported in the room instead of making
 * the whole message disappear.
 */
async function downloadAttachments(
  config: FeishuConfig,
  state: AdapterState,
  event: IngestEvent,
): Promise<{ event: IngestEvent; cleanup: () => Promise<void> }> {
  const messageId = event.message?.nativeMessageId;
  const attachments = event.content?.attachments ?? [];
  if (!messageId || attachments.length === 0) return { event, cleanup: async () => {} };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "chat-room-channeld-"));
  const resolved: AttachmentRef[] = [];
  for (const attachment of attachments) {
    if (!attachment.sourceId) {
      resolved.push({ ...attachment, error: "attachment key is missing" });
      continue;
    }
    try {
      const type = attachment.kind === "image" ? "image" : "file";
      const url = `${config.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(attachment.sourceId)}?type=${type}`;
      const request = async (token: string) => fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(Math.max(config.timeoutMs, 120_000)),
      });
      let response = await request(await ensureToken(config, state));
      if (response.status === 401 || response.status === 403) {
        response = await request(await ensureToken(config, state, true));
      }
      if (!response.ok) throw new Error(`feishu http ${response.status}`);
      const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const limit = type === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
      if (bytes.length > limit) throw new Error(`attachment exceeds ${type === "image" ? "10 MiB" : "30 MiB"}`);
      const name = type === "image" ? `image${imageExtension(mimeType)}` : attachment.name;
      const extension = path.extname(name).toLowerCase();
      const file = path.join(directory, `${randomUUID()}${/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ".bin"}`);
      await fs.writeFile(file, bytes, { mode: 0o600 });
      resolved.push({ ...attachment, name, mimeType, size: bytes.length, path: file });
    } catch (error) {
      resolved.push({ ...attachment, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    event: { ...event, content: { ...event.content, attachments: resolved } },
    cleanup: () => fs.rm(directory, { recursive: true, force: true }),
  };
}

/** Identifiers of a dropped inbound event: without them a DM cannot be configured. */
function inboundIdentity(payload: string): string {
  let root: unknown;
  try {
    root = JSON.parse(payload);
  } catch {
    return "";
  }
  const event = root && typeof root === "object" ? (root as { event?: unknown }).event : undefined;
  const message = event && typeof event === "object" ? (event as { message?: unknown }).message : undefined;
  const sender = event && typeof event === "object" ? (event as { sender?: unknown }).sender : undefined;
  if (!message || typeof message !== "object") return "";
  const chatId = (message as { chat_id?: unknown }).chat_id;
  if (typeof chatId !== "string") return "";
  const chatType = (message as { chat_type?: unknown }).chat_type;
  const senderId = sender && typeof sender === "object" ? (sender as { sender_id?: unknown }).sender_id : undefined;
  const openId = senderId && typeof senderId === "object" ? (senderId as { open_id?: unknown }).open_id : undefined;
  return ` chat_id=${chatId} chat_type=${typeof chatType === "string" ? chatType : "-"} open_id=${typeof openId === "string" ? openId : "-"}`;
}

/** Emit one ingest request and wait for the host commit; false means no ack. */
function emitIngest(state: AdapterState, event: IngestEvent): Promise<boolean> {
  const id = adapterRequestId(++state.sequence);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      logLine(state.accountId, "inbound ingest timed out");
      resolve(false);
      // Importing an attachment uploads its bytes into the room, possibly to S3.
      // A 30 MB file needs far longer than the text-only ack window.
    }, event.content?.attachments?.length ? 60_000 : INGEST_TIMEOUT_MS);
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

async function handleInbound(config: FeishuConfig, state: AdapterState, payload: string): Promise<boolean> {
  const parsed = parseInboundEvent(payload, {
    accountId: state.accountId,
    appId: config.appId,
    chats: config.inboundChats,
    ...(config.inboundDm ? { dm: config.inboundDm } : {}),
  });
  if (!parsed.event) {
    if (parsed.ignored) logLine(state.accountId, `inbound ignored: ${parsed.ignored}${inboundIdentity(payload)}`);
    return true;
  }
  const prepared = await downloadAttachments(config, state, parsed.event);
  const event = config.asr ? await withTranscript(config, state, prepared.event) : prepared.event;
  try {
    return await emitIngest(state, event);
  } finally {
    await prepared.cleanup().catch(() => undefined);
  }
}

/** Append a best-effort transcript to a voice message; failures keep the audio file only. */
async function withTranscript(config: FeishuConfig, state: AdapterState, event: IngestEvent): Promise<IngestEvent> {
  const asr = config.asr;
  if (!asr) return event;
  const voice = event.content?.attachments?.find((item) => item.path && item.name?.startsWith("voice-"));
  if (!voice?.path) return event;
  const result = await transcribeAudio(config, state, voice.path, asr);
  if (!result.ok) {
    logLine(state.accountId, `asr failed: ${result.error}`);
    return event;
  }
  const text = `${event.content?.text ?? ""}\n[transcript] ${result.text}`.trim();
  return { ...event, content: { ...event.content, text } };
}

async function startInbound(config: FeishuConfig, state: AdapterState): Promise<void> {
  const live = new FeishuLiveConnection({
    appId: config.appId,
    appSecret: config.appSecret,
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    log: (message) => logLine(state.accountId, message),
    onEvent: (payload) => handleInbound(config, state, payload),
  });
  await live.start();
  state.inbound = live;
  await notifyInbound(state, "ready");
  logLine(state.accountId, `restart backfill ${config.cursorFile ? "enabled" : "disabled"}`);
  if (config.cursorFile) {
    const chats = await listChatIds(
      config, state, [...config.inboundChats], config.inboundDm?.chatId, (message) => logLine(state.accountId, message),
    );
    logLine(state.accountId, `restart backfill chats=${chats.length}`);
    state.stopSweep = startInboundSweep({
      config,
      state,
      file: config.cursorFile,
      chats,
      options: {
        accountId: state.accountId,
        appId: config.appId,
        chats: config.inboundChats,
        ...(config.inboundDm ? { dm: config.inboundDm } : {}),
      },
      handle: (payload) => handleInbound(config, state, payload),
      log: (message) => logLine(state.accountId, message),
    });
  }
}

/** Report inbound health without blocking the adapter's outbound path. */
async function notifyInbound(state: AdapterState, inbound: "ready" | "failed", detail?: string): Promise<void> {
  const id = adapterRequestId(++state.sequence);
  const params = detail === undefined ? { inbound } : { inbound, detail };
  try {
    await writeFrame(process.stdout, rpcRequest(id, "status", params));
  } catch {
    // A status frame must never fail the adapter.
  }
}

const ACCOUNT_SCHEMA = [
  {
    key: "FEISHU_APP_ID",
    label: "App ID",
    type: "string",
    required: true,
    description: "Feishu app ID for this bot account.",
  },
  {
    key: "FEISHU_APP_SECRET",
    label: "App Secret",
    type: "secret",
    required: true,
    description: "Feishu app secret; stored only in the account environment.",
  },
];

const ACCOUNT_ENV = [
  {
    key: "FEISHU_INBOUND",
    label: "Inbound events",
    type: "boolean",
    default: "0",
    description: "Relay allowlisted group or configured direct messages into the room.",
  },
  {
    key: "FEISHU_ASR",
    label: "Transcribe voice messages",
    kind: "boolean",
    required: false,
    help: "1 = convert voice notes with ffmpeg and call Feishu speech_to_text; audio is kept when it fails.",
  },
  {
    key: "FEISHU_ASR_FFMPEG",
    label: "ffmpeg path",
    kind: "string",
    required: false,
    help: "Static ffmpeg binary visible to the adapter; defaults to /data/integrations/bin/ffmpeg.",
  },
  {
    key: "FEISHU_ASR_ENGINE",
    label: "ASR engine",
    kind: "string",
    required: false,
    help: "Feishu recognizer engine; 16k_auto by default.",
  },
  {
    key: "FEISHU_CURSOR_FILE",
    label: "Backfill cursor file",
    type: "string",
    required: false,
    description: "Enables restart backfill: per-chat cursors live in this file and a 5-minute sweep replays missed messages once.",
  },
  {
    key: "FEISHU_INBOUND_CHATS",
    label: "Inbound chat ids",
    type: "string",
    description: "Comma-separated group chat ids allowed to relay messages; a direct chat pair may be added alongside them.",
  },
  {
    key: "FEISHU_INBOUND_DM_CHAT",
    label: "Direct chat id",
    type: "string",
    description: "One p2p chat id; set together with the direct sender open id to relay DMs only.",
  },
  {
    key: "FEISHU_INBOUND_DM_OPEN_ID",
    label: "Direct sender open id",
    type: "string",
    description: "The only open_id allowed to relay direct messages.",
  },
  {
    key: "FEISHU_BASE_URL",
    label: "API base URL",
    type: "string",
    default: "https://open.feishu.cn",
  },
  {
    key: "FEISHU_HTTP_TIMEOUT_MS",
    label: "HTTP timeout (ms)",
    type: "number",
    default: "10000",
  },
  {
    key: "FEISHU_CARD_VERSION",
    label: "Card version",
    type: "select",
    default: "2.0",
    options: [{ value: "1.0" }, { value: "2.0" }],
  },
];

async function handleRequest(message: Record<string, unknown>, state: AdapterState): Promise<void> {
  const rawId = message.id;
  if (rawId === undefined) {
    const failure = message.error as { message?: string } | undefined;
    if (failure) logLine(state.accountId, `request failed: ${failure.message ?? "error"}`);
    return;
  }
  if (typeof rawId !== "string" && typeof rawId !== "number") {
    logLine(state.accountId, "request id must be a string or number");
    return;
  }
  const id = rawId;
  const method = message.method;
  if (typeof method !== "string") {
    // Response to an adapter-initiated ingest request.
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
    // A probe uploads an adapter before any account exists, so initialize must
    // describe the account schema without requiring credentials.
    if (!("error" in config)) state.config = config;
    await writeFrame(
      process.stdout,
      rpcResult(id, {
        version: PROTOCOL_VERSION,
        eventSchema: EVENT_SCHEMA_VERSION,
        platform: "feishu",
        maxFrameBytes: MAX_FRAME_BYTES,
        accounts: {
          [state.accountId]: {
            displayName: "Feishu",
            account: { schema: ACCOUNT_SCHEMA, env: ACCOUNT_ENV },
            attachments: {
              kinds: ["image", "file"],
              imageMaxBytes: MAX_IMAGE_BYTES,
              fileMaxBytes: MAX_FILE_BYTES,
            },
            send: {
              text: true,
              format: ["text", "markdown"],
              reply: "native",
              idempotency: "persistent_delivery_key",
              card: ["1.0", "2.0"],
            },
            features: {
              "chat.list": [{ version: "v1", direction: "both" }],
              "chat.members": [{ version: "v1", direction: "both", limits: { write: true } }],
              "chat.announcement": [{ version: "v1", direction: "both", limits: { write: true } }],
              "message.text": [{ version: "v1", direction: "both" }],
              "message.post": [{ version: "v1", direction: "both" }],
              "message.mention": [{ version: "v1", direction: "both", limits: { send: true, receive: true } }],
              "message.markdown": [{ version: "v1", direction: "send", limits: { via: "card" } }],
              "message.card": [{ version: "v1", direction: "send", limits: { update: true } }],
              "message.stream": [{ version: "v1", direction: "send", limits: { updateWindowSeconds: 600 } }],
              "message.image": [{ version: "v1", direction: "both" }],
              "message.file": [{ version: "v1", direction: "both" }],
              "message.audio": [{ version: "v1", direction: "receive" }],
              "message.history": [{ version: "v1", direction: "receive", limits: { windowDays: 7 } }],
              "message.read_receipt": [{ version: "v1", direction: "send", limits: { windowDays: 7 } }],
              "message.edit": [{ version: "v1", direction: "send", limits: { maxEdits: 20 } }],
              "message.recall": [{ version: "v1", direction: "send" }],
            },
            ...(!("error" in config) && config.inbound ? { ingress: "durable_outbox" } : {}),
          },
        },
      }),
    );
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
      await tokenWithRetry(
        () => ensureToken(state.config!, state),
        (attempt, delayMs, error) => logLine(
          state.accountId,
          `token attempt ${attempt} failed: ${startupFailureDetail(error)}; retrying in ${delayMs}ms`,
        ),
      );
    } catch (error) {
      const detail = startupFailureDetail(error);
      logLine(state.accountId, `token validation failed: ${detail}`);
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, detail));
      return;
    }
    if (state.config.inbound) {
      try {
        await startInbound(state.config, state);
      } catch (error) {
        // Inbound is opt-in but must never take the working outbound path down.
        const detail = error instanceof FeishuApiError
          ? startupFailureDetail(error)
          : error instanceof Error ? error.message : String(error);
        const hint = `${detail} (requires long-connection event subscription for im.message.receive_v1 and the bot in an allowlisted group or the configured direct chat)`;
        logLine(state.accountId, `inbound disabled; outbound stays active: ${hint}`);
        await notifyInbound(state, "failed", detail);
      }
    }
    state.started = true;
    await writeFrame(process.stdout, rpcResult(id, { ready: true }));
    logLine(state.accountId, "ready (tenant token validated)");
    return;
  }

  if (method === "send") {
    if (!state.started || !state.config) {
      await writeFrame(
        process.stdout,
        rpcResult(id, { state: "unknown", detail: "adapter is not started" } satisfies SendReceipt),
      );
      return;
    }
    const receipt = await sendMessage(state.config, state, (message.params ?? {}) as SendParams);
    if (receipt.state === "sent" && receipt.providerMessage) {
      logLine(state.accountId, `send succeeded native=${receipt.providerMessage.nativeMessageId}`);
    } else {
      logLine(state.accountId, `send ${receipt.state}${receipt.detail ? `: ${receipt.detail}` : ""}`);
    }
    await writeFrame(process.stdout, rpcResult(id, receipt));
    return;
  }

  if (method === "op") {
    if (!state.started || !state.config) {
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, "adapter is not started"));
      return;
    }
    const params = (message.params ?? {}) as Record<string, unknown>;
    const op = typeof params.op === "string" ? params.op : "";
    const run = runOp(state.config, state, op, params);
    if (!run) {
      await writeFrame(process.stdout, rpcError(id, RPC_METHOD_NOT_FOUND, `unknown op: ${op}`));
      return;
    }
    const result = await run;
    if (!result.ok) logLine(state.accountId, `op ${op} failed: ${result.detail}`);
    await writeFrame(process.stdout, rpcResult(id, result));
    return;
  }

  if (method === "ping") {
    await writeFrame(process.stdout, rpcResult(id, { pong: true }));
    return;
  }

  if (method === "shutdown") {
    state.stopSweep?.();
    await state.inbound?.stop();
    await writeFrame(process.stdout, rpcResult(id, {}));
    process.exit(0);
  }

  await writeFrame(process.stdout, rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`));
}

export function runFeishuAdapter(): Promise<void> {
  const state: AdapterState = {
    accountId: process.env.CHANNELD_ACCOUNT_ID ?? "feishu",
    tokenExpiresAt: 0,
    started: false,
    pending: new Map(),
    sequence: 0,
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
  logLine(state.accountId, "ready on stdio");
  const finish = (): void => {
    void state.inbound?.stop();
  };
  process.stdin.once("end", finish);
  process.stdin.once("close", finish);
  return new Promise((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  runFeishuAdapter().catch((error: unknown) => {
    console.error(`feishu adapter failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}