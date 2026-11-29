import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const ADAPTER_PATH = path.resolve(import.meta.dir, "../src/slack-adapter.ts");
const TOKEN = "xoxb-test-token";
const TARGET = { platform: "slack", accountId: "main", roomId: "C999" };
const CHANNEL = "C123";
const STATE_DIR = mkdtempSync(path.join(tmpdir(), "slack-adapter-test-"));
const INIT_PARAMS = { protocolVersions: [1], eventSchemas: [1], sessionEpoch: "test", platform: "slack", accounts: ["main"], maxFrameBytes: 1048576 };
const START_PARAMS = { accounts: ["main"], cursors: {} };

interface FakeResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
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

class FakeSlack {
  readonly requests: RecordedRequest[] = [];
  readonly channels = new Map<string, Array<Record<string, unknown>>>();
  sendResponses: FakeResponse[] = [];
  readonly #server: Server;
  #port = 0;
  constructor() {
    this.#server = createServer((request, response) => {
      void this.#handle(request, response);
    });
  }
  get baseUrl(): string {
    return `http://127.0.0.1:${this.#port}/api`;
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
  push(channel: string, message: Record<string, unknown>): void {
    const list = this.channels.get(channel) ?? [];
    list.push(message);
    this.channels.set(channel, list);
  }
  posted(): Record<string, unknown>[] {
    return this.requests.filter((request) => request.url.endsWith("/chat.postMessage"))
      .map((request) => JSON.parse(request.body) as Record<string, unknown>);
  }
  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = (await readBody(request)).toString("utf8");
    this.requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
    const url = new URL(request.url ?? "/", "http://fake");
    const method = url.pathname.replace(/^\/api\//, "");
    let spec: FakeResponse;
    if (method === "auth.test") {
      spec = { body: { ok: true, user_id: "UBOT", user: "testbot", team: "T1" } };
    } else if (method === "conversations.history") {
      const channel = url.searchParams.get("channel") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const oldest = url.searchParams.get("oldest");
      const messages = (this.channels.get(channel) ?? [])
        .filter((message) => !oldest || Number(message.ts) > Number(oldest))
        .sort((left, right) => Number(right.ts) - Number(left.ts))
        .slice(0, limit);
      spec = { body: { ok: true, messages } };
    } else if (method === "chat.postMessage") {
      spec = this.sendResponses.shift() ?? { body: { ok: true, ts: "1700000000.000900", channel: "C999" } };
    } else {
      spec = { status: 404, body: { ok: false, error: "unknown_method" } };
    }
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(spec.status ?? 200, { "content-type": "application/json", ...spec.headers });
    response.end(JSON.stringify(spec.body ?? {}));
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
  readonly #stderr: string[] = [];
  readonly #responses = new Map<string, AdapterFrame>();
  readonly #waiters = new Map<string, Waiter>();
  #buffer = "";
  #sequence = 0;
  constructor(env: Record<string, string>, binary = process.execPath, script = ADAPTER_PATH) {
    this.child = spawn(binary, [script], {
      env: { ...process.env, CHANNELD_ACCOUNT_ID: "main", SLACK_BOT_TOKEN: TOKEN, ...env },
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
  ingests(): AdapterFrame[] {
    return this.requests.filter((frame) => frame.method === "ingest");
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
    let result: unknown = {};
    if (frame.method === "ingest") { this.ingestAcks += 1; result = { committed: true }; }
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
  shutdown(): Promise<number | null> {
    const exited = this.exit();
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "shutdown", method: "shutdown" })}\n`);
    return exited;
  }
  exit(): Promise<number | null> {
    if (this.child.exitCode !== null) return Promise.resolve(this.child.exitCode);
    return new Promise((resolve) => this.child.once("exit", (code) => resolve(code)));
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
async function startFake(): Promise<FakeSlack> {
  const fake = new FakeSlack();
  await fake.start();
  cleanups.push(() => fake.close());
  return fake;
}
function newChild(env: Record<string, string>, binary = process.execPath, script = ADAPTER_PATH): Child {
  const child = new Child(env, binary, script);
  cleanups.push(() => child.close());
  return child;
}
async function boot(fake: FakeSlack, env: Record<string, string> = {}): Promise<Child> {
  const child = newChild({ SLACK_API_BASE: fake.baseUrl, ...env });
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
function send(child: Child, payload: unknown, target: unknown = TARGET): Promise<AdapterFrame> {
  return child.request("send", { deliveryId: "d1", attemptId: "a1", idempotencyKey: "k1", target, payload });
}

describe("slack adapter", () => {
  test("initialize advertises Slack capabilities without network and start calls auth.test", async () => {
    const fake = await startFake();
    const child = newChild({ SLACK_API_BASE: fake.baseUrl });

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result).toMatchObject({
      version: 1,
      platform: "slack",
      accounts: { main: { displayName: "Slack", send: { text: true, format: ["text", "markdown"], reply: "native" } } },
    });
    expect(initialized.result.accounts.main.attachments).toBeUndefined();
    expect(fake.requests).toHaveLength(0);

    const started = await child.request("start", START_PARAMS);
    expect(started.result).toEqual({ ready: true });
    const auth = fake.requests.filter((request) => request.url.endsWith("/auth.test"));
    expect(auth).toHaveLength(1);
    expect(auth[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(child.stderr).not.toContain(TOKEN);
  });

  test("initial history sets a baseline and only new non-bot messages are ingested", async () => {
    const fake = await startFake();
    fake.push(CHANNEL, { ts: "1700000000.000100", user: "UOLD", text: "old history" });
    const child = await boot(fake, {
      SLACK_INBOUND: "1", SLACK_INBOUND_CHANNELS: CHANNEL, SLACK_POLL_INTERVAL_MS: "50",
    });

    const baseline = fake.requests.find((request) => request.url.includes("/conversations.history"));
    expect(baseline?.url).toContain("limit=1");
    await Bun.sleep(150);
    expect(child.ingests()).toHaveLength(0);

    fake.push(CHANNEL, { ts: "1700000000.000200", user: "U2", text: "new message" });
    fake.push(CHANNEL, { ts: "1700000000.000201", user: "UB", bot_id: "B1", text: "bot message" });
    fake.push(CHANNEL, { ts: "1700000000.000202", user: "U3", subtype: "channel_join", text: "joined" });
    fake.push(CHANNEL, { ts: "1700000000.000203", user: "U4", subtype: "thread_broadcast", text: "broadcast" });

    await waitFor(() => child.ingests().length === 2);
    const ingests = child.ingests();
    expect(ingests.map((frame) => frame.params.providerEventId)).toEqual(["1700000000.000200", "1700000000.000203"]);
    expect(ingests[0]!.params).toMatchObject({
      kind: "message.created",
      source: { platform: "slack", accountId: "main", roomId: CHANNEL },
      actor: { platform: "slack", nativeUserId: "U2" },
      sourceDedupKey: `slack:${CHANNEL}:1700000000.000200`,
      message: { endpoint: { platform: "slack", accountId: "main", roomId: CHANNEL }, nativeMessageId: "1700000000.000200", text: "new message" },
      content: { text: "new message" },
    });
    expect(typeof ingests[0]!.params.receivedAt).toBe("string");
    expect(ingests[1]!.params.content.text).toBe("broadcast");
    await waitFor(() => child.ingestAcks === 2);
    await waitFor(() => fake.requests.some((request) => request.url.includes("oldest=1700000000.000203")));
  });

  test("send posts text with thread_ts and returns the provider ts", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ body: { ok: true, ts: "1700000000.000500", channel: "C999" } }];
    const child = await boot(fake);

    const sent = await send(child, {
      room: "C999",
      text: "**hello**",
      parent: { endpoint: TARGET, nativeMessageId: "1700000000.000100" },
    });
    expect(sent.result).toEqual({
      state: "sent", providerMessage: { endpoint: TARGET, nativeMessageId: "1700000000.000500" },
    });
    const post = fake.requests.find((request) => request.url.endsWith("/chat.postMessage"));
    expect(post).toBeDefined();
    expect(post!.method).toBe("POST");
    expect(post!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(post!.body)).toEqual({
      channel: "C999", text: "**hello**", thread_ts: "1700000000.000100",
    });
    expect(child.stderr).not.toContain(TOKEN);
  });

  test("HTTP 429 maps to rate_limited with Retry-After seconds", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ status: 429, headers: { "retry-after": "2" }, body: { ok: false, error: "ratelimited" } }];
    const child = await boot(fake);

    const sent = await send(child, { room: "C999", text: "slow down" });
    expect(sent.result.state).toBe("rate_limited");
    expect(sent.result.retryAfterMs).toBe(2000);
  });

  test("attachments are rejected as unsupported without a request", async () => {
    const fake = await startFake();
    const child = await boot(fake);

    const sent = await send(child, {
      room: "C999", text: "with file",
      attachments: [{ kind: "file", name: "a.txt", path: path.join(STATE_DIR, "a.txt") }],
    });
    expect(sent.result.state).toBe("unsupported");
    expect(fake.posted()).toHaveLength(0);
  });

  test("adapter is standalone and runs from a copied temp path", async () => {
    const source = readFileSync(ADAPTER_PATH, "utf8");
    expect(source).not.toMatch(/from\s+["']\.\.?\//);
    const copy = path.join(STATE_DIR, "slack-adapter-copy.ts");
    writeFileSync(copy, source);
    const child = newChild({ SLACK_API_BASE: "http://127.0.0.1:1/api" }, "node", copy);

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.platform).toBe("slack");
    expect((await child.request("ping", {})).result).toEqual({ pong: true });
    expect(await child.shutdown()).toBe(0);
  });
});