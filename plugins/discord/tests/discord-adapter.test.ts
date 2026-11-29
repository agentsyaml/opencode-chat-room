import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const ADAPTER_PATH = path.resolve(import.meta.dir, "../src/discord-adapter.ts");
const TOKEN = "test-bot-token";
const TARGET = { platform: "discord", accountId: "main", roomId: "9001" };
const STATE_DIR = mkdtempSync(path.join(tmpdir(), "discord-adapter-test-"));
const INIT_PARAMS = { protocolVersions: [1], eventSchemas: [1], sessionEpoch: "test", platform: "discord", accounts: ["main"], maxFrameBytes: 1048576 };
const START_PARAMS = { accounts: ["main"], cursors: {} };

interface FakeResponse { status?: number; body?: unknown }
interface RecordedRequest { method: string; url: string; headers: IncomingMessage["headers"]; body: string }
interface FakeMessage { id: string; content: string; author: { id: string; bot: boolean } }

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

class FakeDiscord {
  readonly requests: RecordedRequest[] = [];
  readonly messages: FakeMessage[] = [];
  sendResponses: FakeResponse[] = [];
  readonly #server: Server;
  #port = 0;
  #sendCalls = 0;
  constructor() {
    this.#server = createServer((request, response) => { void this.#handle(request, response); });
  }
  get baseUrl(): string { return `http://127.0.0.1:${this.#port}/api/v10`; }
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
  pushMessage(id: string, content: string, authorId = "42", bot = false): void {
    this.messages.push({ id, content, author: { id: authorId, bot } });
  }
  messageRequests(): RecordedRequest[] {
    return this.requests.filter((request) => request.method === "GET" && request.url.includes("/messages"));
  }
  sendRequests(): RecordedRequest[] {
    return this.requests.filter((request) => request.method === "POST" && request.url.includes("/messages"));
  }
  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = (await readBody(request)).toString("utf8");
    const url = new URL(request.url ?? "/", "http://fake");
    this.requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
    const reply = (status: number, payload: unknown): void => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    };
    const route = url.pathname.startsWith("/api/v10") ? url.pathname.slice("/api/v10".length) : url.pathname;
    if (request.method === "GET" && route === "/users/@me") {
      reply(200, { id: "1", username: "test_bot", bot: true });
      return;
    }
    const channel = /^\/channels\/([^/]+)\/messages$/.exec(route);
    if (!channel) { reply(404, { message: "Unknown route", code: 0 }); return; }
    if (request.method === "GET") {
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      let list = [...this.messages].sort((left, right) => Number(left.id) - Number(right.id));
      if (after) list = list.filter((message) => Number(message.id) > Number(after)).slice(0, limit);
      else list = list.slice(-limit).reverse();
      reply(200, list);
      return;
    }
    if (request.method === "POST") {
      const spec = this.sendResponses[this.#sendCalls++] ?? { body: { id: "9000" } };
      reply(spec.status ?? 200, spec.body ?? {});
      return;
    }
    reply(405, { message: "Method not allowed", code: 0 });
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
  readonly #responses = new Map<string, AdapterFrame>();
  readonly #waiters = new Map<string, Waiter>();
  readonly #stderr: string[] = [];
  #buffer = "";
  #sequence = 0;
  ingestAcks = 0;
  constructor(env: Record<string, string>, binary = process.execPath, script = ADAPTER_PATH) {
    this.child = spawn(binary, [script], {
      env: { ...process.env, CHANNELD_ACCOUNT_ID: "main", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.#ingest(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => this.#stderr.push(chunk));
    this.child.once("exit", () => {
      const error = new Error(`adapter exited; stderr: ${this.stderr}`);
      for (const waiter of this.#waiters.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
      this.#waiters.clear();
    });
  }
  get stderr(): string { return this.#stderr.join(""); }
  ingestFrames(): AdapterFrame[] { return this.requests.filter((frame) => frame.method === "ingest"); }
  #ingest(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) {
        const frame = JSON.parse(line) as AdapterFrame;
        if (frame.method && frame.id !== undefined) this.#answer(frame);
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
    } else this.#responses.set(key, frame);
  }
  #answer(frame: AdapterFrame): void {
    this.requests.push(frame);
    const result = frame.method === "ingest" ? { committed: true } : {};
    if (frame.method === "ingest") this.ingestAcks += 1;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
  }
  #waitFor(id: string, timeoutMs: number): Promise<AdapterFrame> {
    const settled = this.#responses.get(id);
    if (settled) { this.#responses.delete(id); return Promise.resolve(settled); }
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
  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    const exited = new Promise<number | null>((resolve) => this.child.once("exit", (code) => resolve(code)));
    await Promise.race([exited, Bun.sleep(1000)]);
    if (this.child.exitCode === null) this.child.kill();
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!(); });
afterAll(() => { rmSync(STATE_DIR, { recursive: true, force: true }); });
async function startFake(): Promise<FakeDiscord> {
  const fake = new FakeDiscord();
  await fake.start();
  cleanups.push(() => fake.close());
  return fake;
}
function newChild(env: Record<string, string>, binary?: string, script?: string): Child {
  const child = new Child(env, binary, script);
  cleanups.push(() => child.close());
  return child;
}
async function boot(fake: FakeDiscord, env: Record<string, string> = {}): Promise<Child> {
  const child = newChild({ DISCORD_API_BASE: fake.baseUrl, DISCORD_BOT_TOKEN: TOKEN, ...env });
  expect((await child.request("initialize", INIT_PARAMS)).error).toBeUndefined();
  const started = await child.request("start", START_PARAMS);
  if (started.error) throw new Error(`start failed: ${started.error.message}\n${child.stderr}`);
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
  return child.request("send", { deliveryId: "d1", attemptId: "a1", idempotencyKey: "k1", target, payload });
}

describe("discord adapter", () => {
  test("initialize advertises text capabilities without network; start validates /users/@me", async () => {
    const fake = await startFake();
    const child = newChild({ DISCORD_API_BASE: fake.baseUrl, DISCORD_BOT_TOKEN: TOKEN });

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result).toMatchObject({
      version: 1, platform: "discord",
      accounts: { main: { displayName: "Discord", send: { text: true, format: ["text", "markdown"], reply: "native" } } },
    });
    expect(initialized.result.accounts.main.attachments).toBeUndefined();
    expect(initialized.result.accounts.main.send.idempotency).toBeUndefined();
    expect(fake.requests).toHaveLength(0);

    const started = await child.request("start", START_PARAMS);
    expect(started.result).toEqual({ ready: true });
    const me = fake.requests.filter((request) => request.url.endsWith("/users/@me"));
    expect(me).toHaveLength(1);
    expect(me[0]!.headers.authorization).toBe(`Bot ${TOKEN}`);
    expect(child.stderr).not.toContain(TOKEN);
  });

  test("inbound baseline skips history, then emits a new message with the dedup key", async () => {
    const fake = await startFake();
    fake.pushMessage("100", "old history");
    const child = await boot(fake, {
      DISCORD_INBOUND: "1", DISCORD_INBOUND_CHANNELS: "9001", DISCORD_POLL_INTERVAL_MS: "40",
    });

    await waitFor(() => fake.messageRequests().some((request) => request.url.includes("limit=1") && !request.url.includes("after=")));
    await Bun.sleep(120);
    expect(child.ingestFrames()).toHaveLength(0);

    fake.pushMessage("101", "hello from discord");
    const ingest = await child.waitForRequest("ingest");
    expect(ingest.params).toMatchObject({
      kind: "message.created",
      source: { platform: "discord", accountId: "main", roomId: "9001" },
      actor: { platform: "discord", identityNamespace: "discord", nativeUserId: "42" },
      providerEventId: "101",
      sourceDedupKey: "discord:9001:101",
      message: { endpoint: TARGET, nativeMessageId: "101", text: "hello from discord" },
      content: { text: "hello from discord" },
    });
    expect(Number.isNaN(Date.parse(ingest.params.receivedAt))).toBe(false);
    await waitFor(() => child.ingestAcks === 1);

    await Bun.sleep(150);
    expect(child.ingestFrames()).toHaveLength(1);
    expect(fake.messageRequests().some((request) => request.url.includes("after=100"))).toBe(true);
    expect(child.stderr).not.toContain(TOKEN);
  });

  test("send posts content with a native message reference", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ body: { id: "9100" } }];
    const child = await boot(fake);

    const sent = await send(child, { text: "**hello**", parent: { endpoint: TARGET, nativeMessageId: "77" } });
    expect(sent.result).toEqual({ state: "sent", providerMessage: { endpoint: TARGET, nativeMessageId: "9100" } });

    const posts = fake.sendRequests();
    expect(posts).toHaveLength(1);
    expect(new URL(posts[0]!.url, "http://fake").pathname).toBe("/api/v10/channels/9001/messages");
    expect(posts[0]!.headers.authorization).toBe(`Bot ${TOKEN}`);
    expect(posts[0]!.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(posts[0]!.body)).toEqual({
      content: "**hello**", message_reference: { message_id: "77" },
    });
    expect(child.stderr).not.toContain(TOKEN);
  });

  test("send splits at 2000 UTF-16 units without breaking a code point; reply only on the first part", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ body: { id: "9201" } }, { body: { id: "9202" } }];
    const child = await boot(fake);
    const text = `${"a".repeat(2000)}😀`;

    const sent = await send(child, { text, parent: { endpoint: TARGET, nativeMessageId: "77" } });
    expect(sent.result).toEqual({ state: "sent", providerMessage: { endpoint: TARGET, nativeMessageId: "9202" } });

    const bodies = fake.sendRequests().map((request) => JSON.parse(request.body));
    expect(bodies).toEqual([
      { content: "a".repeat(2000), message_reference: { message_id: "77" } },
      { content: "😀" },
    ]);
    expect(bodies.every((body) => body.content.length <= 2000)).toBe(true);
  });

  test("HTTP 429 maps to rate_limited with retry_after seconds", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ status: 429, body: { message: "You are being rate limited.", retry_after: 1.5 } }];
    const child = await boot(fake);

    const sent = await send(child, { text: "slow down" });
    expect(sent.result.state).toBe("rate_limited");
    expect(sent.result.retryAfterMs).toBe(1500);
    expect(sent.result.detail).toContain("rate limited");
    expect(fake.sendRequests()).toHaveLength(1);
  });

  test("attachments are rejected as unsupported without a request", async () => {
    const fake = await startFake();
    const child = await boot(fake);

    const sent = await send(child, {
      text: "with a file", attachments: [{ kind: "image", name: "x.png", path: "/tmp/x.png" }],
    });
    expect(sent.result).toEqual({ state: "unsupported", detail: "discord adapter does not support attachments" });
    expect(fake.sendRequests()).toHaveLength(0);
  });

  test("adapter is standalone and runs from a copied temp path with node", async () => {
    const source = readFileSync(ADAPTER_PATH, "utf8");
    expect(source).not.toMatch(/from\s+["']\.\.?\//);
    for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
      expect(match[1]!.startsWith("node:")).toBe(true);
    }
    const copy = path.join(STATE_DIR, "discord-adapter-copy.ts");
    writeFileSync(copy, source);
    const fake = await startFake();
    const child = newChild({ DISCORD_API_BASE: fake.baseUrl, DISCORD_BOT_TOKEN: TOKEN }, "node", copy);

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.platform).toBe("discord");
    expect((await child.request("ping", {})).result).toEqual({ pong: true });
    expect(fake.requests).toHaveLength(0);
  });
});