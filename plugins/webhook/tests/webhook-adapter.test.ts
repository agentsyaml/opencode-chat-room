import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const ADAPTER_SOURCE = path.resolve(import.meta.dir, "../src/webhook-adapter.ts");
const STATE_DIR = mkdtempSync(path.join(tmpdir(), "webhook-adapter-test-"));
const ADAPTER_PATH = path.join(STATE_DIR, "webhook-adapter.ts");
writeFileSync(ADAPTER_PATH, readFileSync(ADAPTER_SOURCE, "utf8"));

const PROFILE_NAMES = ["teams", "googlechat", "wecom", "dingtalk"] as const;
const DISPLAY_NAMES: Record<(typeof PROFILE_NAMES)[number], string> = {
  teams: "Microsoft Teams", googlechat: "Google Chat", wecom: "WeCom", dingtalk: "DingTalk",
};
const TARGET = { platform: "webhook", accountId: "main", roomId: "room" };
const START_PARAMS = { accounts: ["main"], cursors: {} };
const initParams = (platform: string) => ({
  protocolVersions: [1], eventSchemas: [1], sessionEpoch: "test", platform,
  accounts: ["main"], maxFrameBytes: 1048576,
});

interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  text?: string;
  delayMs?: number;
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

class FakeWebhook {
  readonly requests: RecordedRequest[] = [];
  readonly replies: FakeReply[] = [];
  readonly #server: Server;
  #port = 0;
  constructor() {
    this.#server = createServer((request, response) => { void this.#handle(request, response); });
  }
  get baseUrl(): string {
    return `http://127.0.0.1:${this.#port}/hook`;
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
  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = (await readBody(request)).toString("utf8");
    this.requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
    const reply = this.replies.shift() ?? {};
    if (reply.delayMs) await Bun.sleep(reply.delayMs);
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    response.end(reply.text ?? JSON.stringify(reply.body ?? {}));
  }
}

interface AdapterFrame {
  id?: string | number;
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
  readonly #stderr: string[] = [];
  readonly #responses = new Map<string, AdapterFrame>();
  readonly #waiters = new Map<string, Waiter>();
  #buffer = "";
  #sequence = 0;
  constructor(env: Record<string, string>, binary = process.execPath) {
    this.child = spawn(binary, [ADAPTER_PATH], {
      env: {
        ...process.env, CHANNELD_ACCOUNT_ID: "main", CHANNELD_PLATFORM: "",
        WEBHOOK_URL: "", WEBHOOK_TIMEOUT_MS: "", ...env,
      },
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
      if (line) this.#settle(JSON.parse(line) as AdapterFrame);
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
async function startFake(): Promise<FakeWebhook> {
  const fake = new FakeWebhook();
  await fake.start();
  cleanups.push(() => fake.close());
  return fake;
}
function newChild(env: Record<string, string>, binary?: string): Child {
  const child = new Child(env, binary);
  cleanups.push(() => child.close());
  return child;
}
async function boot(platform: string, url: string, env: Record<string, string> = {}): Promise<Child> {
  const child = newChild({ WEBHOOK_URL: url, CHANNELD_PLATFORM: platform, ...env });
  const initialized = await child.request("initialize", initParams(platform));
  expect(initialized.error).toBeUndefined();
  const started = await child.request("start", START_PARAMS);
  if (started.error) throw new Error(`start failed: ${started.error.message}\n${child.stderr}`);
  expect(started.result).toEqual({ ready: true });
  return child;
}
function send(child: Child, payload: unknown): Promise<AdapterFrame> {
  return child.request("send", { deliveryId: "d1", attemptId: "a1", idempotencyKey: "k1", target: TARGET, payload });
}
function lastBody(fake: FakeWebhook): unknown {
  return JSON.parse(fake.requests.at(-1)!.body);
}

describe("webhook adapter", () => {
  test("initialize advertises all four profiles without network", async () => {
    const fake = await startFake();
    for (const platform of PROFILE_NAMES) {
      const child = newChild({ WEBHOOK_URL: fake.baseUrl, CHANNELD_PLATFORM: platform });
      const initialized = await child.request("initialize", initParams(platform));
      expect(initialized.error).toBeUndefined();
      expect(initialized.result.platform).toBe(platform);
      expect(initialized.result.maxFrameBytes).toBe(1048576);
      expect(initialized.result.accounts.main).toMatchObject({
        displayName: DISPLAY_NAMES[platform],
        attachments: { kinds: [] },
        send: { text: true, format: ["text", "markdown"], reply: "none" },
      });
    }
    expect(fake.requests).toHaveLength(0);

    const fallback = newChild({ WEBHOOK_URL: fake.baseUrl, CHANNELD_PLATFORM: "wecom" });
    const fallbackInit = await fallback.request("initialize", initParams("custom-webhook"));
    expect(fallbackInit.result.platform).toBe("wecom");
    expect(fallbackInit.result.accounts.main.displayName).toBe("WeCom");
    const preferred = await fallback.request("initialize", initParams("teams"));
    expect(preferred.result.platform).toBe("teams");
  });

  test("start rejects a missing or non-http WEBHOOK_URL", async () => {
    const missing = newChild({ WEBHOOK_URL: "" });
    expect((await missing.request("initialize", initParams("teams"))).error).toBeUndefined();
    const missingStart = await missing.request("start", START_PARAMS);
    expect(missingStart.result).toBeUndefined();
    expect(missingStart.error?.message).toContain("WEBHOOK_URL");

    const invalid = newChild({ WEBHOOK_URL: "ftp://webhook.example/hook" });
    expect((await invalid.request("initialize", initParams("teams"))).error).toBeUndefined();
    const invalidStart = await invalid.request("start", START_PARAMS);
    expect(invalidStart.result).toBeUndefined();
    expect(invalidStart.error?.message).toContain("http or https");
  });

  test("send posts one platform-specific payload per profile", async () => {
    const fake = await startFake();
    const text = "**hello** from the room";
    const cases = [
      { platform: "teams", body: { text } },
      { platform: "googlechat", body: { text } },
      { platform: "wecom", body: { msgtype: "markdown", markdown: { content: text } } },
      { platform: "dingtalk", body: { msgtype: "markdown", markdown: { title: "Chat room", text } } },
    ] as const;

    for (const item of cases) {
      const child = await boot(item.platform, fake.baseUrl);
      const sent = await send(child, { text });
      expect(sent.error).toBeUndefined();
      expect(sent.result).toEqual({ state: "sent" });
      expect(fake.requests).toHaveLength(cases.indexOf(item) + 1);
      const request = fake.requests.at(-1)!;
      expect(request.method).toBe("POST");
      expect(request.url).toBe("/hook");
      expect(request.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(request.body)).toEqual(item.body);
      expect(child.stderr).not.toContain(fake.baseUrl);
    }
  });

  test("payload.format text selects the plain text message shape", async () => {
    const fake = await startFake();
    for (const platform of ["wecom", "dingtalk"] as const) {
      const child = await boot(platform, fake.baseUrl);
      const sent = await send(child, { text: "plain body", format: "text" });
      expect(sent.result).toEqual({ state: "sent" });
      expect(lastBody(fake)).toEqual({ msgtype: "text", text: { content: "plain body" } });
    }
  });

  test("HTTP 429 maps to rate_limited from Retry-After or JSON", async () => {
    const fake = await startFake();
    fake.replies.push(
      { status: 429, headers: { "retry-after": "2" }, body: { errmsg: "too many requests" } },
      { status: 429, body: { retry_after: 3 } },
    );
    const child = await boot("teams", fake.baseUrl);

    expect(await send(child, { text: "first" }).then((frame) => frame.result)).toMatchObject({
      state: "rate_limited", retryAfterMs: 2000,
    });
    expect(await send(child, { text: "second" }).then((frame) => frame.result)).toMatchObject({
      state: "rate_limited", retryAfterMs: 3000,
    });
    expect(fake.requests).toHaveLength(2);
  });

  test("HTTP 500 maps to retryable and other 4xx to permanent", async () => {
    const fake = await startFake();
    fake.replies.push(
      { status: 500, body: { message: "upstream exploded" } },
      { status: 400, body: { message: "bad payload" } },
    );
    const child = await boot("googlechat", fake.baseUrl);

    const retried = await send(child, { text: "retry me" });
    expect(retried.result).toMatchObject({ state: "retryable", detail: "webhook http 500" });
    const rejected = await send(child, { text: "bad" });
    expect(rejected.result).toEqual({ state: "permanent", detail: "webhook http 400: bad payload" });
    expect(fake.requests).toHaveLength(2);
  });

  test("HTTP 200 with a non-zero provider errcode is permanent", async () => {
    const fake = await startFake();
    fake.replies.push({ status: 200, body: { errcode: 93000, errmsg: "invalid webhook" } });
    const child = await boot("wecom", fake.baseUrl);

    const rejected = await send(child, { text: "rejected by provider" });
    expect(rejected.result).toEqual({ state: "permanent", detail: "webhook errcode 93000: invalid webhook" });
    expect(fake.requests).toHaveLength(1);
  });

  test("unknown platform profile is permanent without a request", async () => {
    const fake = await startFake();
    const child = await boot("custom-webhook", fake.baseUrl, { CHANNELD_PLATFORM: "" });

    const sent = await send(child, { text: "hello" });
    expect(sent.result.state).toBe("permanent");
    expect(sent.result.detail).toContain("platform profile");
    expect(fake.requests).toHaveLength(0);
  });

  test("attachments are rejected as unsupported without a request", async () => {
    const fake = await startFake();
    const child = await boot("teams", fake.baseUrl);

    const sent = await send(child, {
      text: "see attached",
      attachments: [{ kind: "image", name: "photo.png", resourceId: "resource-1" }],
    });
    expect(sent.result.state).toBe("unsupported");
    expect(sent.result.detail).toContain("attachments");
    expect(fake.requests).toHaveLength(0);
  });

  test("missing or empty text is permanent without a request", async () => {
    const fake = await startFake();
    const child = await boot("dingtalk", fake.baseUrl);

    const missing = await send(child, {});
    expect(missing.result.state).toBe("permanent");
    expect(missing.result.detail).toContain("payload.text");
    const empty = await send(child, { text: "   " });
    expect(empty.result.state).toBe("permanent");
    expect(empty.result.detail).toContain("empty");
    expect(fake.requests).toHaveLength(0);
  });

  test("text over the profile limit is permanent without splitting", async () => {
    const fake = await startFake();
    const wecom = await boot("wecom", fake.baseUrl);
    const wecomOver = await send(wecom, { text: "é".repeat(1025) });
    expect(wecomOver.result.state).toBe("permanent");
    expect(wecomOver.result.detail).toContain("2048 bytes");

    const googlechat = await boot("googlechat", fake.baseUrl);
    const googleOver = await send(googlechat, { text: "a".repeat(4097) });
    expect(googleOver.result.state).toBe("permanent");
    expect(googleOver.result.detail).toContain("4096 characters");
    expect(fake.requests).toHaveLength(0);
  });

  test("a timed-out request maps to retryable", async () => {
    const fake = await startFake();
    fake.replies.push({ delayMs: 500, body: {} });
    const child = await boot("teams", fake.baseUrl, { WEBHOOK_TIMEOUT_MS: "50" });

    const sent = await send(child, { text: "slow" });
    expect(sent.result).toMatchObject({ state: "retryable", detail: "webhook request timed out" });
  });

  test("adapter is standalone and runs the copied file under node", async () => {
    const source = readFileSync(ADAPTER_PATH, "utf8");
    expect(source).not.toMatch(/from\s+["']\.\.?\//);
    expect(source).not.toMatch(/import\(\s*["']\.\.?\//);
    expect(source).not.toMatch(/require\(\s*["']\.\.?\//);

    const fake = await startFake();
    const child = newChild({ WEBHOOK_URL: fake.baseUrl, CHANNELD_PLATFORM: "teams" }, "node");
    const initialized = await child.request("initialize", initParams("teams"));
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.platform).toBe("teams");
    expect((await child.request("ping", {})).result).toEqual({ pong: true });
    expect(fake.requests).toHaveLength(0);
    expect(child.stderr).toBe("");
  });
});