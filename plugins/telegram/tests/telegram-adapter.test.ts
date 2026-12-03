import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const ADAPTER_PATH = path.resolve(import.meta.dir, "../src/telegram-adapter.ts");
const TOKEN = "123456:test-token";
const TARGET = { platform: "telegram", accountId: "main", roomId: "-100123" };
const STATE_DIR = mkdtempSync(path.join(tmpdir(), "telegram-adapter-test-"));
const INIT_PARAMS = { protocolVersions: [1], eventSchemas: [1], sessionEpoch: "test", platform: "telegram", accounts: ["main"], maxFrameBytes: 1048576 };
const START_PARAMS = { accounts: ["main"], cursors: {} };

interface FakeResponse {
  status?: number;
  body?: unknown;
  text?: string;
}
interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}
function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}
function updateOffset(body: string): number | undefined {
  try {
    const params = JSON.parse(body) as { offset?: unknown };
    return typeof params.offset === "number" ? params.offset : undefined;
  } catch { return undefined; }
}

class FakeTelegram {
  readonly requests: RecordedRequest[] = [];
  readonly pendingUpdates: unknown[] = [];
  fileBytes = new Uint8Array(Buffer.from("JPEGDATA"));
  getMeResponse: FakeResponse = { body: { ok: true, result: { id: 1, is_bot: true, username: "test_bot" } } };
  sendResponses: FakeResponse[] = [];
  readonly #server: Server;
  #port = 0;
  #sendCalls = 0;
  constructor() {
    this.#server = createServer((request, response) => {
      void this.#handle(request, response);
    });
  }
  get baseUrl(): string {
    return `http://127.0.0.1:${this.#port}`;
  }
  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => resolve());
    });
    this.#port = (this.#server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections();
    });
  }
  pushUpdate(update: unknown): void {
    this.pendingUpdates.push(update);
  }
  pushText(text: string, messageId = 10, chatId = -100123, userId = 42): void {
    this.pushUpdate({ update_id: messageId, message: { message_id: messageId,
      date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: "group" },
      from: { id: userId, is_bot: false, username: "alice" }, text } });
  }
  sendRequests(): RecordedRequest[] {
    return this.requests.filter((request) => /\/send(Message|Photo|Document)$/.test(request.url));
  }
  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = (await readBody(request)).toString("utf8");
    this.requests.push({
      method: request.method ?? "", url: request.url ?? "", headers: request.headers, body,
    });
    const pathname = new URL(request.url ?? "/", "http://fake").pathname;
    const bot = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(pathname);
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(pathname);
    if (file) {
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end(Buffer.from(this.fileBytes));
      return;
    }
    if (!bot) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error_code: 404, description: "not found" }));
      return;
    }
    const method = bot[2];
    let spec: FakeResponse;
    if (method === "getMe") {
      spec = this.getMeResponse;
    } else if (method === "getUpdates") {
      const offset = updateOffset(body);
      if (offset !== undefined) {
        while (this.pendingUpdates.length > 0) {
          const first = this.pendingUpdates[0] as { update_id?: unknown };
          if (typeof first.update_id === "number" && first.update_id < offset) this.pendingUpdates.shift();
          else break;
        }
      }
      if (this.pendingUpdates.length === 0) await Bun.sleep(100);
      spec = { body: { ok: true, result: [...this.pendingUpdates] } };
    } else if (method === "getFile") {
      spec = { body: { ok: true, result: { file_id: "large", file_size: this.fileBytes.length, file_path: "photos/file_1.jpg" } } };
    } else {
      spec = this.sendResponses[this.#sendCalls++] ?? {
        body: { ok: true, result: { message_id: 9000 + this.#sendCalls - 1 } },
      };
    }
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(spec.status ?? 200, { "content-type": "application/json" });
    response.end(spec.text ?? JSON.stringify(spec.body ?? {}));
  }
}

interface AdapterFrame {
  id?: string | number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}
interface Waiter {
  resolve: (frame: AdapterFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
class Child {
  readonly child: ChildProcessWithoutNullStreams;
  readonly requests: AdapterFrame[] = [];
  ingestAcks = 0;
  readonly rejectIngestKeys = new Set<string>();
  readonly #stderr: string[] = [];
  readonly #responses = new Map<string, AdapterFrame>();
  readonly #waiters = new Map<string, Waiter>();
  #buffer = "";
  #sequence = 0;
  constructor(env: Record<string, string>, binary = process.execPath, script = ADAPTER_PATH) {
    this.child = spawn(binary, [script], {
      env: { ...process.env, CHANNELD_ACCOUNT_ID: "main", TMPDIR: STATE_DIR, TELEGRAM_BOT_TOKEN: TOKEN, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.#ingest(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => this.#stderr.push(chunk));
    this.child.once("exit", () => {
      const error = new Error(`adapter exited; stderr: ${this.stderr}`);
      for (const waiter of this.#waiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      this.#waiters.clear();
    });
  }
  get stderr(): string {
    return this.#stderr.join("");
  }
  #ingest(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) {
        const frame = JSON.parse(line) as AdapterFrame;
        if (frame.method && frame.id !== undefined) this.#answerRequest(frame);
        else this.#settle(frame);
      }
      newline = this.#buffer.indexOf("\n");
    }
  }
  #settle(frame: AdapterFrame): void {
    const key = String(frame.id);
    const waiter = this.#waiters.get(key);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.#waiters.delete(key);
      waiter.resolve(frame);
    } else {
      this.#responses.set(key, frame);
    }
  }
  #answerRequest(frame: AdapterFrame): void {
    this.requests.push(frame);
    const dedupKey = frame.method === "ingest" ? frame.params?.sourceDedupKey : undefined;
    if (typeof dedupKey === "string" && this.rejectIngestKeys.delete(dedupKey)) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "host commit failed" } })}\n`);
      return;
    }
    let result: unknown = {};
    if (frame.method === "ingest") { this.ingestAcks += 1; result = { committed: true }; }
    else if (frame.method === "status") result = { ok: true };
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
  }
  #waitFor(id: string, timeoutMs: number): Promise<AdapterFrame> {
    const settled = this.#responses.get(id);
    if (settled) {
      this.#responses.delete(id);
      return Promise.resolve(settled);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(id);
        reject(new Error(`timed out waiting for adapter response; stderr: ${this.stderr}`));
      }, timeoutMs);
      this.#waiters.set(id, { resolve, reject, timer });
    });
  }
  request(method: string, params?: unknown, timeoutMs = 5000): Promise<AdapterFrame> {
    const id = `t-${++this.#sequence}`;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return this.#waitFor(id, timeoutMs);
  }
  async waitForRequest(method: string, timeoutMs = 5000): Promise<AdapterFrame> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const found = this.requests.find((frame) => frame.method === method);
      if (found) return found;
      await Bun.sleep(10);
    }
    throw new Error(`timed out waiting for adapter ${method}; stderr: ${this.stderr}`);
  }
  exit(): Promise<number | null> {
    if (this.child.exitCode !== null) return Promise.resolve(this.child.exitCode);
    return new Promise((resolve) => this.child.once("exit", (code) => resolve(code)));
  }
  shutdown(): Promise<number | null> {
    const exited = this.exit();
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "shutdown", method: "shutdown" })}\n`);
    return exited;
  }
  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    const exited = this.exit();
    await Promise.race([exited, Bun.sleep(1000)]);
    if (this.child.exitCode === null) this.child.kill();
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});
afterAll(() => {
  rmSync(STATE_DIR, { recursive: true, force: true });
});
async function startFake(): Promise<FakeTelegram> {
  const fake = new FakeTelegram();
  await fake.start();
  cleanups.push(() => fake.close());
  return fake;
}
function newChild(env: Record<string, string>): Child {
  const child = new Child(env);
  cleanups.push(() => child.close());
  return child;
}
async function boot(fake: FakeTelegram, env: Record<string, string> = {}): Promise<Child> {
  const child = newChild({ TELEGRAM_BASE_URL: fake.baseUrl, ...env });
  expect((await child.request("initialize", INIT_PARAMS)).error).toBeUndefined();
  const started = await child.request("start", START_PARAMS);
  if (started.error) throw new Error(`start failed: ${started.error.message}\n${child.stderr}`);
  if (!started.result) throw new Error(`start frame: ${JSON.stringify(started)}\n${child.stderr}`);
  expect(started.result).toEqual({ ready: true });
  return child;
}
async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for condition");
}
function send(child: Child, payload: unknown, target = TARGET): Promise<AdapterFrame> {
  return child.request("send", { deliveryId: "d1", attemptId: "a1", idempotencyKey: "ignored", target, payload });
}

describe("telegram adapter", () => {
  test("initialize advertises Telegram capabilities without network", async () => {
    const fake = await startFake();
    const child = newChild({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_BASE_URL: fake.baseUrl });

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.version).toBe(1);
    expect(initialized.result.platform).toBe("telegram");
    expect(initialized.result.accounts.main).toMatchObject({
      displayName: "Telegram",
      attachments: { kinds: ["image", "file"], imageMaxBytes: 10485760, fileMaxBytes: 52428800 },
      send: { text: true, format: ["text"], reply: "native" },
    });
    expect(initialized.result.accounts.main.send.idempotency).toBeUndefined();
    expect(fake.requests).toHaveLength(0);

    const started = await child.request("start", START_PARAMS);
    expect(started.result).toEqual({ ready: true });
    const getMe = fake.requests.filter((request) => request.url.endsWith("/getMe"));
    expect(getMe).toHaveLength(1);
    expect(getMe[0]!.url).toBe(`/bot${TOKEN}/getMe`);
    expect(child.stderr).not.toContain(TOKEN);
  });

  test("inbound text update produces one ingest frame and waits for the ack", async () => {
    const fake = await startFake();
    fake.pushText("hello from telegram");
    const child = await boot(fake, {
      TELEGRAM_INBOUND: "1", TELEGRAM_INBOUND_CHATS: "-100123", TELEGRAM_POLL_TIMEOUT_S: "1",
    });

    const ingest = await child.waitForRequest("ingest");
    expect(ingest.params).toMatchObject({
      kind: "message.created",
      source: { platform: "telegram", accountId: "main", roomId: "-100123" },
      actor: { platform: "telegram", nativeUserId: "42" },
      sourceDedupKey: "telegram:-100123:10",
      providerEventId: "10",
      message: { endpoint: TARGET, nativeMessageId: "10", text: "hello from telegram" },
      content: { text: "hello from telegram" },
    });
    await waitFor(() => child.ingestAcks === 1);
    expect(child.requests.filter((frame) => frame.method === "ingest")).toHaveLength(1);
  });

  test("a rejected ingest keeps the update cursor and retries the same identity", async () => {
    const fake = await startFake();
    const child = newChild({
      TELEGRAM_BASE_URL: fake.baseUrl, TELEGRAM_INBOUND: "1",
      TELEGRAM_INBOUND_CHATS: "-100123", TELEGRAM_POLL_TIMEOUT_S: "1",
    });
    child.rejectIngestKeys.add("telegram:-100123:21");
    fake.pushText("earlier", 20);
    fake.pushText("first", 21);
    fake.pushText("second", 22);
    expect((await child.request("initialize", INIT_PARAMS)).error).toBeUndefined();
    expect((await child.request("start", START_PARAMS)).result).toEqual({ ready: true });

    const ingests = (): AdapterFrame[] => child.requests.filter((frame) => frame.method === "ingest");
    const updates = (): RecordedRequest[] => fake.requests.filter((request) => request.url.endsWith("/getUpdates"));
    await waitFor(() => ingests().length >= 2);
    await waitFor(() => updates().length >= 2);
    expect(updateOffset(updates()[0]!.body)).toBeUndefined();
    expect(updateOffset(updates()[1]!.body)).toBe(21);
    expect(ingests()[0]!.params.sourceDedupKey).toBe("telegram:-100123:20");
    expect(ingests()[1]!.params.sourceDedupKey).toBe("telegram:-100123:21");

    await waitFor(() => ingests().length >= 4);
    expect(ingests()[2]!.params).toMatchObject({
      eventId: ingests()[1]!.params.eventId,
      providerEventId: "21",
      sourceDedupKey: "telegram:-100123:21",
    });
    expect(ingests()[3]!.params.sourceDedupKey).toBe("telegram:-100123:22");
    await waitFor(() => updates().some((request) => updateOffset(request.body) === 23));
  });

  test("inbound photo downloads the largest size and ingests an image attachment", async () => {
    const fake = await startFake();
    fake.fileBytes = new Uint8Array(Buffer.from("PHOTOBYTES"));
    fake.pushUpdate({
      update_id: 11,
      message: {
        message_id: 11,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -100123, type: "group" },
        from: { id: 42, is_bot: false, username: "alice" },
        photo: [
          { file_id: "small", width: 10, height: 10, file_size: 10 },
          { file_id: "large", width: 100, height: 100, file_size: 900 },
        ],
      },
    });
    const child = await boot(fake, { TELEGRAM_INBOUND: "1", TELEGRAM_INBOUND_CHATS: "-100123" });

    const ingest = await child.waitForRequest("ingest");
    const attachment = ingest.params.content.attachments[0];
    expect(attachment.kind).toBe("image");
    expect(attachment.mimeType).toBe("image/jpeg");
    expect(attachment.size).toBe(fake.fileBytes.length);
    expect(attachment.path.startsWith(STATE_DIR)).toBe(true);
    expect(readFileSync(attachment.path)).toEqual(Buffer.from(fake.fileBytes));

    const getFile = fake.requests.find((request) => request.url.endsWith("/getFile"));
    expect(getFile).toBeDefined();
    expect(JSON.parse(getFile!.body)).toEqual({ file_id: "large" });
    const download = fake.requests.find((request) => request.url.startsWith(`/file/bot${TOKEN}/`));
    expect(download?.url).toBe(`/file/bot${TOKEN}/photos/file_1.jpg`);
    await waitFor(() => child.ingestAcks === 1);
  });

  test("sendMessage posts plain text with a native reply", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ body: { ok: true, result: { message_id: 9001 } } }];
    const child = await boot(fake);

    const sent = await send(child, {
      text: "**hello**",
      parent: { endpoint: TARGET, nativeMessageId: "77" },
    });
    expect(sent.result).toEqual({
      state: "sent", providerMessage: { endpoint: TARGET, nativeMessageId: "9001" },
    });

    const requests = fake.sendRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(requests[0]!.body)).toEqual({
      chat_id: "-100123", text: "**hello**", reply_to_message_id: 77,
    });
    expect(child.stderr).not.toContain(TOKEN);
    expect(child.stderr).not.toContain("**hello**");
  });

  test("sendMessage splits text over 4096 characters without breaking code points", async () => {
    const fake = await startFake();
    fake.sendResponses = [
      { body: { ok: true, result: { message_id: 9011 } } },
      { body: { ok: true, result: { message_id: 9012 } } },
    ];
    const child = await boot(fake);
    const text = `${"a".repeat(4095)}😀${"b".repeat(10)}`;

    const sent = await send(child, {
      text,
      parent: { endpoint: TARGET, nativeMessageId: "77" },
    });
    expect(sent.result.providerMessage?.nativeMessageId).toBe("9012");

    const requests = fake.sendRequests().map((request) => JSON.parse(request.body));
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({ chat_id: "-100123", text: "a".repeat(4095), reply_to_message_id: 77 });
    expect(requests[1]).toEqual({ chat_id: "-100123", text: `😀${"b".repeat(10)}` });
  });

  test("sendPhoto multipart carries chat_id and the photo", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ body: { ok: true, result: { message_id: 9002 } } }];
    const child = await boot(fake);
    const file = path.join(STATE_DIR, "outbound.png");
    writeFileSync(file, Buffer.from("PNGDATA"));

    const sent = await send(child, {
      text: "caption text",
      attachments: [{ kind: "image", name: "outbound.png", mimeType: "image/png", path: file }],
    });
    expect(sent.result.state).toBe("sent");
    expect(sent.result.providerMessage.nativeMessageId).toBe("9002");

    const photo = fake.requests.find((request) => request.url.endsWith("/sendPhoto"));
    expect(photo).toBeDefined();
    expect(photo!.body).toContain('name="chat_id"');
    expect(photo!.body).toContain("-100123");
    expect(photo!.body).toContain('name="photo"');
    expect(photo!.body).toContain('filename="outbound.png"');
    expect(photo!.body).toContain("caption text");
    expect(fake.requests.some((request) => request.url.endsWith("/sendMessage"))).toBe(false);
  });

  test("HTTP 429 maps to rate_limited with retry_after", async () => {
    const fake = await startFake();
    fake.sendResponses = [{
      status: 429,
      body: { ok: false, error_code: 429, description: "Too Many Requests: retry after 3",
        parameters: { retry_after: 3 } },
    }];
    const child = await boot(fake);

    const sent = await send(child, { text: "slow down" });
    expect(sent.result.state).toBe("rate_limited");
    expect(sent.result.retryAfterMs).toBe(3000);
    expect(sent.result.detail).toContain("retry after 3");
  });

  test("shutdown aborts polling, clears temp files and exits 0", async () => {
    const fake = await startFake();
    fake.pushText("before shutdown", 12);
    const child = await boot(fake, { TELEGRAM_INBOUND: "1", TELEGRAM_INBOUND_CHATS: "-100123" });
    await child.waitForRequest("ingest");

    const code = await child.shutdown();
    expect(code).toBe(0);
    const leftovers = readdirSync(STATE_DIR).filter((name) => name.startsWith("chat-room-channeld-telegram-"));
    expect(leftovers).toEqual([]);
  });

  test("missing bot token fails start with a clear message", async () => {
    const child = newChild({ TELEGRAM_BOT_TOKEN: "" });
    expect((await child.request("initialize", INIT_PARAMS)).result.platform).toBe("telegram");
    const started = await child.request("start", START_PARAMS);
    expect(started.result).toBeUndefined();
    expect(started.error?.message).toContain("TELEGRAM_BOT_TOKEN");
  });

  test("adapter is standalone and runs from a copied temp path", async () => {
    const source = readFileSync(ADAPTER_PATH, "utf8");
    expect(source).not.toMatch(/from\s+["']\.\.?\//);
    const copy = path.join(STATE_DIR, "telegram-adapter-copy.ts");
    writeFileSync(copy, source);
    const fake = await startFake();
    const child = new Child({ TELEGRAM_BASE_URL: fake.baseUrl }, "node", copy);
    cleanups.push(() => child.close());

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.platform).toBe("telegram");
    const pong = await child.request("ping", {});
    expect(pong.result).toEqual({ pong: true });
    expect(fake.requests).toHaveLength(0);
  });

  test("retry resumes after a partial multi-chunk text send", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ body: { ok: true, result: { message_id: 7001 } } }, { status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } } }, { body: { ok: true, result: { message_id: 7002 } } }];
    const child = await boot(fake);
    const params = {
      deliveryId: "retry-1", attemptId: "a1", idempotencyKey: "key-1", target: TARGET,
      payload: { text: `${"a".repeat(4096)}${"b".repeat(10)}` },
    };
    const first = await child.request("send", params);
    expect(first.result.state).toBe("rate_limited");
    const textCalls = (): number => fake.requests.filter((request) => request.url.endsWith("/sendMessage")).length;
    expect(textCalls()).toBe(2);
    const before = fake.requests.length;
    const retry = await child.request("send", { ...params, attemptId: "a2" });
    expect(retry.result).toEqual({ state: "sent", providerMessage: { endpoint: TARGET, nativeMessageId: "7002" } });
    expect(textCalls()).toBe(3);
    expect(fake.requests.filter((request) => request.url.endsWith("/sendMessage") && JSON.parse(request.body).text === "a".repeat(4096))).toHaveLength(1);
    const resent = fake.requests.slice(before).filter((request) => request.url.endsWith("/sendMessage"));
    expect(resent).toHaveLength(1);
    expect(JSON.parse(resent[0]!.body).text).toBe("b".repeat(10));
    const settled = fake.requests.length;
    const again = await child.request("send", { ...params, attemptId: "a3" });
    expect(again.result).toEqual({ state: "sent", providerMessage: { endpoint: TARGET, nativeMessageId: "7002" } });
    expect(fake.requests.length).toBe(settled);
  });
});
