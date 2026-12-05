import { readFile } from "node:fs/promises";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

const PROTOCOL_VERSION = 1, EVENT_SCHEMA_VERSION = 1, MAX_FRAME_BYTES = 1_048_576;
const RPC_INTERNAL_ERROR = -32603, RPC_METHOD_NOT_FOUND = -32601;
const DEFAULT_SMTP_PORT = 587, DEFAULT_TIMEOUT_MS = 15_000, DEFAULT_SUBJECT_PREFIX = "[Chat room]";
const MAX_IMAGE_BYTES = 10 * 1024 * 1024, MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024, MAX_REPLY_LINES = 100, DETAIL_LIMIT = 200;
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const RESOURCE_MARKER = /\s*\[\[resource:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\]\]\s*/gi;
const EHLO_NAME = "chatroom.local";
type JsonRpcId = string | number;
type SendState = "sent" | "retryable" | "rate_limited" | "permanent" | "unsupported" | "unknown";
interface SendReceipt { state: SendState; detail?: string }
interface SendParams { deliveryId?: unknown; idempotencyKey?: unknown; target?: unknown; payload?: unknown }
interface EmailConfig { host: string; port: number; secure: boolean; allowPlaintext: boolean; user?: string; pass?: string; from: string; fromAddress: string; fromDomain: string; timeoutMs: number; subjectPrefix: string }
interface AdapterState { accountId: string; config?: EmailConfig; started: boolean }
interface OutFile { name: string; mimeType: string; bytes: Buffer }
interface SmtpReply { code: number; text: string }
type LineWaiter = { resolve: (line: string) => void; reject: (error: Error) => void };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const logLine = (accountId: string, message: string): void => { console.error(`email adapter ${accountId}: ${message}`); };
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

function createFrameReader(
  onMessage: (message: Record<string, unknown>) => void, onError: (error: Error) => void,
): (chunk: Buffer) => void {
  let buffer = Buffer.alloc(0);
  let discarding = false;
  return (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk]);
    let index = buffer.indexOf(10);
    while (index !== -1) {
      const line = buffer.subarray(0, index).toString("utf8").trim();
      buffer = buffer.subarray(index + 1);
      if (!discarding && line) {
        if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) onError(new Error("frame exceeds MAX_FRAME_BYTES"));
        else {
          try {
            const value: unknown = JSON.parse(line);
            if (!isRecord(value)) throw new Error("frame must be a JSON object");
            onMessage(value);
          } catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
        }
      }
      discarding = false;
      index = buffer.indexOf(10);
    }
    if (!discarding && buffer.length > MAX_FRAME_BYTES) {
      discarding = true;
      buffer = Buffer.alloc(0);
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
    catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
  });
}

function parseAddress(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const address = (/<([^<>]+)>/.exec(trimmed)?.[1] ?? trimmed).trim();
  return EMAIL_RE.test(address) ? address : undefined;
}

function configFromEnv(env: NodeJS.ProcessEnv): EmailConfig | { error: string } {
  const host = env.EMAIL_SMTP_HOST?.trim();
  if (!host) return { error: "email adapter requires EMAIL_SMTP_HOST" };
  const from = env.EMAIL_FROM?.trim();
  if (!from) return { error: "email adapter requires EMAIL_FROM" };
  const fromAddress = parseAddress(from);
  if (!fromAddress) return { error: "EMAIL_FROM must contain an email address" };
  const port = Number(env.EMAIL_SMTP_PORT ?? DEFAULT_SMTP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "EMAIL_SMTP_PORT must be an integer between 1 and 65535" };
  const user = env.EMAIL_SMTP_USER?.trim() || undefined;
  const pass = env.EMAIL_SMTP_PASS || undefined;
  if (Boolean(user) !== Boolean(pass)) return { error: "EMAIL_SMTP_USER and EMAIL_SMTP_PASS must be set together" };
  const timeout = Number(env.EMAIL_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return {
    host, port, secure: env.EMAIL_SMTP_SECURE === "1", allowPlaintext: env.EMAIL_SMTP_ALLOW_PLAINTEXT === "1",
    ...(user && pass ? { user, pass } : {}),
    from: from.replace(/[\r\n]+/g, " ").trim(),
    fromAddress, fromDomain: fromAddress.slice(fromAddress.lastIndexOf("@") + 1),
    timeoutMs: Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    subjectPrefix: (env.EMAIL_SUBJECT_PREFIX ?? DEFAULT_SUBJECT_PREFIX).replace(/[\r\n]+/g, " ").trim(),
  };
}

class SmtpTimeoutError extends Error {
  constructor() { super("smtp operation timed out"); this.name = "SmtpTimeoutError"; }
}

function openSocket(config: EmailConfig): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket: Socket = config.secure
      ? tlsConnect({ host: config.host, port: config.port, ...(isIP(config.host) ? {} : { servername: config.host }) })
      : netConnect({ host: config.host, port: config.port });
    const fail = (error: Error): void => { clearTimeout(timer); socket.destroy(); reject(error); };
    const timer = setTimeout(() => fail(new SmtpTimeoutError()), config.timeoutMs);
    const ready = (): void => { clearTimeout(timer); socket.off("error", fail); socket.setTimeout(0); resolve(socket); };
    socket.once("error", fail);
    if (config.secure) (socket as TLSSocket).once("secureConnect", ready);
    else socket.once("connect", ready);
  });
}

class SmtpConnection {
  socket: Socket;
  #host: string;
  #timeoutMs: number;
  #buffer = "";
  #lines: string[] = [];
  #waiters: LineWaiter[] = [];
  #failure: Error | undefined;
  #closed = false;

  constructor(socket: Socket, host: string, timeoutMs: number) {
    this.socket = socket;
    this.#host = host;
    this.#timeoutMs = timeoutMs;
    this.#attach();
  }

  static async open(config: EmailConfig): Promise<SmtpConnection> {
    return new SmtpConnection(await openSocket(config), config.host, config.timeoutMs);
  }

  #attach(): void {
    this.socket.setTimeout(this.#timeoutMs, this.#onTimeout);
    this.socket.on("data", this.#onData);
    this.socket.on("error", this.#onError);
    this.socket.on("close", this.#onClose);
  }

  #detach(): void {
    this.socket.setTimeout(0);
    this.socket.off("data", this.#onData);
    this.socket.off("error", this.#onError);
    this.socket.off("timeout", this.#onTimeout);
    this.socket.off("close", this.#onClose);
  }

  #onData = (chunk: Buffer): void => {
    this.#buffer += chunk.toString("utf8");
    let index = this.#buffer.indexOf("\n");
    while (index !== -1) {
      this.#lines.push(this.#buffer.slice(0, index).replace(/\r$/, ""));
      this.#buffer = this.#buffer.slice(index + 1);
      index = this.#buffer.indexOf("\n");
    }
    this.#flush();
  };

  #onError = (error: Error): void => this.#fail(error);
  #onTimeout = (): void => this.#fail(new SmtpTimeoutError());
  #onClose = (): void => this.#fail(new Error("smtp connection closed"));

  #fail(error: Error): void {
    if (this.#failure) return;
    this.#failure = error;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  #flush(): void {
    while (this.#waiters.length > 0) {
      const line = this.#lines.shift();
      if (line === undefined) return;
      this.#waiters.shift()?.resolve(line);
    }
  }

  #readLine(): Promise<string> {
    const line = this.#lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#closed) return Promise.reject(new Error("smtp connection closed"));
    return new Promise((resolve, reject) => { this.#waiters.push({ resolve, reject }); });
  }

  async readReply(): Promise<SmtpReply> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.#readLine();
      lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) {
        return { code: Number(line.slice(0, 3)), text: lines.map((item) => item.slice(4)).join(" ").replace(/\s+/g, " ").trim() };
      }
      if (lines.length > MAX_REPLY_LINES) throw new Error("smtp reply has too many lines");
    }
  }

  write(data: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#failure) { reject(this.#failure); return; }
      if (this.#closed) { reject(new Error("smtp connection closed")); return; }
      try { this.socket.write(data, (error?: Error | null) => (error ? reject(error) : resolve())); }
      catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  async command(line: string): Promise<SmtpReply> {
    await this.write(`${line}\r\n`);
    return this.readReply();
  }

  async startTls(): Promise<void> {
    this.#detach();
    const secure = tlsConnect({ socket: this.socket, ...(isIP(this.#host) ? {} : { servername: this.#host }) });
    this.socket = secure;
    this.#buffer = "";
    this.#lines = [];
    this.#failure = undefined;
    this.#closed = false;
    const timer = setTimeout(() => secure.destroy(new SmtpTimeoutError()), this.#timeoutMs);
    try {
      await new Promise<void>((resolve, reject) => {
        secure.once("secureConnect", resolve);
        secure.once("error", reject);
      });
    } catch (error) {
      secure.destroy();
      throw error;
    } finally { clearTimeout(timer); }
    this.#attach();
  }

  destroy(): void {
    this.#detach();
    this.socket.destroy();
  }
}

const isOk = (reply: SmtpReply): boolean => reply.code >= 200 && reply.code < 300;
const sanitizeDetail = (value: string): string => value.replace(/\s+/g, " ").trim().slice(0, DETAIL_LIMIT) || "smtp request failed";
const replyReceipt = (reply: SmtpReply): SendReceipt => ({
  state: reply.code >= 500 ? "permanent" : "retryable",
  detail: sanitizeDetail(`${reply.code} ${reply.text}`),
});
const supportsStartTls = (reply: SmtpReply): boolean => reply.text.toUpperCase().split(/\s+/).includes("STARTTLS");

function dotStuff(message: string): string {
  const normalized = message.endsWith("\r\n") ? message : `${message}\r\n`;
  return normalized.split("\r\n").map((line) => (line.startsWith(".") ? `.${line}` : line)).join("\r\n");
}

function stableId(seed: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < seed.length; index++) {
    const code = seed.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return `${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}

const base64Body = (bytes: Buffer): string => (bytes.toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
const encodeHeader = (value: string): string => /^[\x20-\x7e]*$/.test(value)
  ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
const safeFileName = (name: string): string => name.replace(/[\r\n"\\]/g, "_").trim().slice(0, 180) || "attachment";
const attachmentMime = (value: unknown): string => typeof value === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(value)
  ? value : "application/octet-stream";

function buildMessage(config: EmailConfig, to: string, text: string, files: OutFile[], id: string): string {
  const firstLine = (text.split(/\r?\n/)[0] ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const subject = [config.subjectPrefix, firstLine].filter(Boolean).join(" ") || "(no subject)";
  const headers = [
    `From: ${config.from.replace(/[\r\n]+/g, " ").trim()}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    `Message-ID: <email-${id}@${config.fromDomain}>`,
  ];
  const body = base64Body(Buffer.from(text, "utf8"));
  if (files.length === 0) {
    return [...headers, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", body].join("\r\n") + "\r\n";
  }
  const boundary = `----=_chat_room_${id}`;
  const parts = [`--${boundary}`, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", body];
  for (const file of files) {
    const name = safeFileName(file.name);
    parts.push(
      `--${boundary}`,
      `Content-Type: ${file.mimeType}; name="${name}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${name}"`,
      "",
      base64Body(file.bytes),
    );
  }
  parts.push(`--${boundary}--`, "");
  return [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", ...parts].join("\r\n");
}

async function deliver(config: EmailConfig, to: string, message: string): Promise<SendReceipt> {
  let connection: SmtpConnection | undefined;
  let mayHaveAccepted = false;
  let encrypted = config.secure;
  try {
    connection = await SmtpConnection.open(config);
    let reply = await connection.readReply();
    if (reply.code !== 220) return replyReceipt(reply);
    reply = await connection.command(`EHLO ${EHLO_NAME}`);
    if (!isOk(reply)) return replyReceipt(reply);
    if (!config.secure && supportsStartTls(reply)) {
      reply = await connection.command("STARTTLS");
      if (reply.code !== 220) return replyReceipt(reply);
      await connection.startTls();
      encrypted = true;
      reply = await connection.command(`EHLO ${EHLO_NAME}`);
      if (!isOk(reply)) return replyReceipt(reply);
    }
    if (!encrypted && !config.allowPlaintext) {
      return { state: "permanent", detail: "SMTP server does not support STARTTLS; set EMAIL_SMTP_ALLOW_PLAINTEXT=1 only for a trusted local relay" };
    }
    if (config.user && config.pass) {
      reply = await connection.command("AUTH LOGIN");
      if (reply.code !== 334) return replyReceipt(reply);
      reply = await connection.command(Buffer.from(config.user, "utf8").toString("base64"));
      if (reply.code !== 334) return replyReceipt(reply);
      reply = await connection.command(Buffer.from(config.pass, "utf8").toString("base64"));
      if (reply.code !== 235) return replyReceipt(reply);
    }
    reply = await connection.command(`MAIL FROM:<${config.fromAddress}>`);
    if (!isOk(reply)) return replyReceipt(reply);
    reply = await connection.command(`RCPT TO:<${to}>`);
    if (!isOk(reply)) return replyReceipt(reply);
    reply = await connection.command("DATA");
    if (reply.code !== 354) return replyReceipt(reply);
    await connection.write(dotStuff(message));
    // The server may accept the message once the terminator reaches the wire.
    mayHaveAccepted = true;
    await connection.write(".\r\n");
    reply = await connection.readReply();
    if (!isOk(reply)) return replyReceipt(reply);
    await connection.command("QUIT").catch(() => undefined);
    return { state: "sent" };
  } catch (error) {
    const detail = error instanceof SmtpTimeoutError ? "smtp operation timed out"
      : error instanceof Error ? sanitizeDetail(error.message) : "smtp connection failed";
    return { state: mayHaveAccepted ? "unknown" : "retryable", detail };
  } finally { connection?.destroy(); }
}

async function sendEmail(config: EmailConfig, params: SendParams): Promise<SendReceipt> {
  const target = isRecord(params.target) ? params.target : undefined;
  const room = typeof target?.room === "string" ? target.room.trim() : "";
  if (!EMAIL_RE.test(room)) return { state: "permanent", detail: "send target.room must be an email address" };
  const payload = isRecord(params.payload) ? params.payload : undefined;
  const rawText = payload && typeof payload.text === "string" ? payload.text : "";
  const attachments = payload && Array.isArray(payload.attachments) ? payload.attachments.filter(isRecord) : [];
  if (!rawText.trim() && attachments.length === 0) return { state: "permanent", detail: "send payload.text is empty" };
  const files: OutFile[] = [];
  let total = 0;
  for (const item of attachments) {
    const kind = item.kind;
    const label = typeof item.name === "string" && item.name ? item.name : "attachment";
    if (kind !== "image" && kind !== "file") return { state: "unsupported", detail: `unsupported attachment kind ${String(kind)}` };
    if (typeof item.path !== "string" || !item.path) return { state: "permanent", detail: `attachment ${label} has no local file` };
    let bytes: Buffer;
    try { bytes = await readFile(item.path); }
    catch { return { state: "permanent", detail: `attachment ${label} could not be read` }; }
    if (bytes.length > (kind === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) {
      return { state: "permanent", detail: `attachment ${label} exceeds its size limit` };
    }
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) return { state: "permanent", detail: "attachments exceed 25 MiB" };
    files.push({ name: label, mimeType: attachmentMime(item.mimeType), bytes });
  }
  const text = rawText.replace(RESOURCE_MARKER, " ");
  const deliveryId = typeof params.deliveryId === "string" ? params.deliveryId : "";
  const idempotencyKey = typeof params.idempotencyKey === "string" ? params.idempotencyKey : "";
  const message = buildMessage(config, room, text, files, stableId(deliveryId || idempotencyKey || `${room}:${Date.now()}`));
  return deliver(config, room, message);
}

async function handleRequest(message: Record<string, unknown>, state: AdapterState): Promise<void> {
  const id = message.id;
  if (typeof id !== "string" && typeof id !== "number") return;
  const method = message.method;
  if (typeof method !== "string") return;
  if (method === "initialize") {
    const config = configFromEnv(process.env);
    if (!("error" in config)) state.config = config;
    await writeFrame(process.stdout, rpcResult(id, {
      version: PROTOCOL_VERSION, eventSchema: EVENT_SCHEMA_VERSION, platform: "email", maxFrameBytes: MAX_FRAME_BYTES,
      accounts: { [state.accountId]: {
        displayName: "Email",
        attachments: { kinds: ["image", "file"], imageMaxBytes: MAX_IMAGE_BYTES, fileMaxBytes: MAX_FILE_BYTES },
        send: { text: true, format: ["text"], reply: "none" },
        features: {
          "message.text": [{ version: "v1", direction: "both" }],
          "message.image": [{ version: "v1", direction: "send", limits: { maxBytes: MAX_IMAGE_BYTES } }],
          "message.file": [{ version: "v1", direction: "send", limits: { maxBytes: MAX_FILE_BYTES } }],
        },
      } },
    }));
    return;
  }
  if (method === "start") {
    const config = state.config ?? configFromEnv(process.env);
    if ("error" in config) {
      await writeFrame(process.stdout, rpcError(id, RPC_INTERNAL_ERROR, config.error));
      return;
    }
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
    const receipt = state.started && state.config
      ? await sendEmail(state.config, (message.params ?? {}) as SendParams)
      : { state: "unknown" as const, detail: "adapter is not started" };
    await writeFrame(process.stdout, rpcResult(id, receipt));
    return;
  }
  if (method === "shutdown" || method === "stop") {
    await writeFrame(process.stdout, rpcResult(id, {})).catch(() => undefined);
    process.exit(0);
  }
  await writeFrame(process.stdout, rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`));
}

export function runEmailAdapter(): void {
  const state: AdapterState = { accountId: process.env.CHANNELD_ACCOUNT_ID ?? "email", started: false };
  const read = createFrameReader(
    (message) => {
      void handleRequest(message, state).catch((error: unknown) => logLine(
        state.accountId, `handler failed: ${error instanceof Error ? error.message : String(error)}`,
      ));
    },
    (error) => logLine(state.accountId, `frame error: ${error.message}`),
  );
  process.stdin.on("data", (chunk: Buffer) => read(chunk));
  for (const event of ["end", "close"] as const) process.stdin.once(event, () => process.exit(0));
}

const meta = import.meta as ImportMeta & { main?: boolean; filename?: string };
if (meta.main ?? process.argv[1] === meta.filename) runEmailAdapter();
