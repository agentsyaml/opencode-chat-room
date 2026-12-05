import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOM = "!room:test";
const OWN_USER = "@bot:test";
const TOKEN = "test-access-token-123";
const TARGET = { platform: "matrix", accountId: "main", roomId: ROOM };
const STATE_DIR = mkdtempSync(path.join(tmpdir(), "matrix-adapter-test-"));
const ADAPTER_SOURCE = path.resolve(import.meta.dir, "../src/matrix-adapter.ts");
const ADAPTER_PATH = path.join(STATE_DIR, "matrix-adapter.ts");
writeFileSync(ADAPTER_PATH, readFileSync(ADAPTER_SOURCE, "utf8"));
const INIT_PARAMS = { protocolVersions: [1], eventSchemas: [1], sessionEpoch: "test", platform: "matrix", accounts: ["main"], maxFrameBytes: 1048576 };
const START_PARAMS = { accounts: ["main"], cursors: {} };

interface FakeResponse {
  status?: number;
  body?: unknown;
}
interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
  room?: string;
  txnId?: string;
}
function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}
function messageEvent(eventId: string, sender: string, content: Record<string, unknown>) {
  return { type: "m.room.message", event_id: eventId, sender, content };
}

class FakeMatrix {
  readonly requests: RecordedRequest[] = [];
  readonly pending: Array<{ roomId: string; event: Record<string, unknown> }> = [];
  whoamiResponse: FakeResponse = { body: { user_id: OWN_USER } };
  sendResponses: FakeResponse[] = [];
  initialTimeline: unknown[] = [];
  readonly #server: Server;
  #port = 0;
  #sendCalls = 0;
  constructor() {
    this.#server = createServer((request, response) => { void this.#handle(request, response); });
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
  pushText(eventId: string, text: string, sender = "@alice:test", roomId = ROOM): void {
    this.pending.push({ roomId, event: messageEvent(eventId, sender, { msgtype: "m.text", body: text }) });
  }
  pushEvent(event: Record<string, unknown>): void {
    this.pending.push({ roomId: ROOM, event });
  }
  #respond(response: ServerResponse, spec: FakeResponse): void {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(spec.status ?? 200, { "content-type": "application/json" });
    response.end(JSON.stringify(spec.body ?? {}));
  }
  async #sync(url: URL, response: ServerResponse): Promise<void> {
    if (url.searchParams.get("since") === null) {
      const rooms = this.initialTimeline.length
        ? { join: { [ROOM]: { timeline: { events: this.initialTimeline } } } } : {};
      this.#respond(response, { body: { next_batch: "s0", rooms } });
      return;
    }
    const cursor = /^s(\d+)$/.exec(url.searchParams.get("since") ?? "");
    const confirmed = cursor ? Number(cursor[1]) : 0;
    const waitMs = Math.min(Number(url.searchParams.get("timeout") ?? 0), 2000);
    const deadline = Date.now() + waitMs;
    while (this.pending.length <= confirmed && Date.now() < deadline && !response.destroyed) await Bun.sleep(10);
    // Unconfirmed events replay on every sync, like a real next_batch cursor.
    const events = this.pending.slice(confirmed);
    const join: Record<string, { timeline: { events: unknown[] } }> = {};
    for (const item of events) {
      join[item.roomId] ??= { timeline: { events: [] } };
      join[item.roomId]!.timeline.events.push(item.event);
    }
    this.#respond(response, {
      body: { next_batch: `s${this.pending.length}`, rooms: events.length ? { join } : {} },
    });
  }
  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = (await readBody(request)).toString("utf8");
    const url = new URL(request.url ?? "/", "http://fake");
    this.requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
    if (url.pathname === "/_matrix/client/v3/account/whoami") {
      this.#respond(response, this.whoamiResponse);
      return;
    }
    if (url.pathname === "/_matrix/client/v3/sync") {
      await this.#sync(url, response);
      return;
    }
    const send = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/send\/m\.room\.message\/([^/]+)$/.exec(url.pathname);
    if (send) {
      const recorded = this.requests[this.requests.length - 1]!;
      recorded.room = decodeURIComponent(send[1]!);
      recorded.txnId = send[2]!;
      this.#respond(response, this.sendResponses[this.#sendCalls++]
        ?? { body: { event_id: `$evt-${this.#sendCalls}` } });
      return;
    }
    this.#respond(response, { status: 404, body: { errcode: "M_NOT_FOUND", error: "not found" } });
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
  rejectIngests = 0;
  readonly #stderr: string[] = [];
  readonly #responses = new Map<string, AdapterFrame>();
  readonly #waiters = new Map<string, Waiter>();
  #buffer = "";
  #sequence = 0;
  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [ADAPTER_PATH], {
      env: {
        ...process.env, CHANNELD_ACCOUNT_ID: "main",
        MATRIX_HOMESERVER_URL: env.MATRIX_HOMESERVER_URL!, MATRIX_ACCESS_TOKEN: TOKEN, ...env,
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
    if (frame.method === "ingest" && this.rejectIngests > 0) {
      this.rejectIngests -= 1;
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "host commit failed" } })}\n`);
      return;
    }
    const result = frame.method === "ingest" ? { committed: true } : { ok: true };
    if (frame.method === "ingest") this.ingestAcks += 1;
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
async function startFake(): Promise<FakeMatrix> {
  const fake = new FakeMatrix();
  await fake.start();
  cleanups.push(() => fake.close());
  return fake;
}
function newChild(env: Record<string, string>, fake: FakeMatrix): Child {
  const child = new Child({ MATRIX_HOMESERVER_URL: fake.baseUrl, ...env });
  cleanups.push(() => child.close());
  return child;
}
async function boot(fake: FakeMatrix, env: Record<string, string> = {}): Promise<Child> {
  const child = newChild(env, fake);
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
function send(child: Child, payload: unknown, deliveryId?: string, idempotencyKey?: string): Promise<AdapterFrame> {
  return child.request("send", {
    ...(deliveryId ? { deliveryId } : {}), attemptId: "a1",
    ...(idempotencyKey ? { idempotencyKey } : {}),
    target: TARGET, payload,
  });
}

describe("matrix adapter", () => {
  test("initialize advertises Matrix text-only capabilities without network", async () => {
    const fake = await startFake();
    const child = newChild({ MATRIX_INBOUND: "0" }, fake);

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.version).toBe(1);
    expect(initialized.result.platform).toBe("matrix");
    expect(initialized.result.accounts.main).toEqual({
      displayName: "Matrix",
      send: { text: true, format: ["text"], reply: "none" },
      features: { "message.text": [{ version: "v1", direction: "both" }] },
    });
    expect(fake.requests).toHaveLength(0);

    const started = await child.request("start", START_PARAMS);
    expect(started.result).toEqual({ ready: true });
    const whoamiRequests = fake.requests.filter((request) => request.url === "/_matrix/client/v3/account/whoami");
    expect(whoamiRequests).toHaveLength(1);
    expect(whoamiRequests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fake.requests.some((request) => request.url.startsWith("/_matrix/client/v3/sync"))).toBe(false);
    expect(child.stderr).not.toContain(TOKEN);
  });

  test("start rejects a bad token and a malformed whoami response", async () => {
    const fake = await startFake();
    fake.whoamiResponse = { status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "Invalid access token" } };
    const child = newChild({ MATRIX_INBOUND: "0" }, fake);
    expect((await child.request("initialize", INIT_PARAMS)).error).toBeUndefined();
    const rejected = await child.request("start", START_PARAMS);
    expect(rejected.result).toBeUndefined();
    expect(rejected.error?.message).toContain("whoami");
    expect(rejected.error?.message).toContain("Invalid access token");
    expect(child.stderr).not.toContain(TOKEN);

    fake.whoamiResponse = { body: { user_id: "" } };
    const malformedChild = newChild({ MATRIX_INBOUND: "0" }, fake);
    expect((await malformedChild.request("initialize", INIT_PARAMS)).error).toBeUndefined();
    const malformed = await malformedChild.request("start", START_PARAMS);
    expect(malformed.error?.message).toContain("whoami response was malformed");
  });

  test("missing credentials fail start with a clear message", async () => {
    const fake = await startFake();
    const child = newChild({ MATRIX_INBOUND: "0", MATRIX_ACCESS_TOKEN: "" }, fake);
    expect((await child.request("initialize", INIT_PARAMS)).error).toBeUndefined();
    const started = await child.request("start", START_PARAMS);
    expect(started.error?.message).toContain("MATRIX_ACCESS_TOKEN");
    expect(fake.requests).toHaveLength(0);
  });

  test("initial sync history is skipped and new text events are ingested once", async () => {
    const fake = await startFake();
    fake.initialTimeline = [messageEvent("$old1", "@alice:test", { msgtype: "m.text", body: "history text" })];
    const child = await boot(fake, { MATRIX_INBOUND: "1", MATRIX_POLL_TIMEOUT_MS: "500" });

    expect(child.requests.filter((frame) => frame.method === "ingest")).toHaveLength(0);
    fake.pushText("$new1", "hello matrix");
    const ingest = await child.waitForRequest("ingest");
    expect(ingest.params).toMatchObject({
      schemaVersion: 1,
      kind: "message.created",
      source: { platform: "matrix", accountId: "main", roomId: ROOM },
      actor: { platform: "matrix", identityNamespace: "matrix", nativeUserId: "@alice:test" },
      providerEventId: "$new1",
      sourceDedupKey: `matrix:${ROOM}:$new1`,
      message: { endpoint: TARGET, nativeMessageId: "$new1", text: "hello matrix" },
      content: { text: "hello matrix" },
    });
    expect(new Date(ingest.params.receivedAt).toISOString()).toBe(ingest.params.receivedAt);
    await waitFor(() => child.ingestAcks === 1);
    expect(child.requests.filter((frame) => frame.method === "ingest")).toHaveLength(1);
    expect(JSON.stringify(child.requests)).not.toContain("$old1");

    const syncs = fake.requests.filter((request) => request.url.startsWith("/_matrix/client/v3/sync"));
    expect(syncs[0]!.url).toBe("/_matrix/client/v3/sync?timeout=0");
    expect(syncs[1]!.url).toBe("/_matrix/client/v3/sync?since=s0&timeout=500");
  });

  test("a rejected ingest keeps the sync cursor and retries the same event", async () => {
    const fake = await startFake();
    const child = newChild({ MATRIX_INBOUND: "1", MATRIX_POLL_TIMEOUT_MS: "300" }, fake);
    child.rejectIngests = 1;
    expect((await child.request("initialize", INIT_PARAMS)).error).toBeUndefined();
    expect((await child.request("start", START_PARAMS)).result).toEqual({ ready: true });
    fake.pushText("$r1", "first");
    fake.pushText("$r2", "second");

    await waitFor(() => child.requests.filter((frame) => frame.method === "ingest").length >= 1);
    const syncs = (): RecordedRequest[] =>
      fake.requests.filter((request) => request.url.startsWith("/_matrix/client/v3/sync?since="));
    expect(syncs().some((request) => request.url.includes("since=s2"))).toBe(false);
    await waitFor(() => syncs().filter((request) => request.url.includes("since=s0")).length >= 2);

    await waitFor(() => child.requests.filter((frame) => frame.method === "ingest").length >= 3);
    const ingests = child.requests.filter((frame) => frame.method === "ingest");
    expect(ingests[0]!.params.sourceDedupKey).toBe(`matrix:${ROOM}:$r1`);
    expect(ingests[1]!.params).toMatchObject({
      eventId: ingests[0]!.params.eventId,
      providerEventId: "$r1",
      sourceDedupKey: `matrix:${ROOM}:$r1`,
    });
    expect(ingests[2]!.params.sourceDedupKey).toBe(`matrix:${ROOM}:$r2`);
    await waitFor(() => syncs().some((request) => request.url.includes("since=s2")));
  });

  test("own and non-text messages are ignored", async () => {
    const fake = await startFake();
    const child = await boot(fake, { MATRIX_INBOUND: "1", MATRIX_POLL_TIMEOUT_MS: "300" });
    fake.pushText("$own", "echo", OWN_USER);
    fake.pushEvent(messageEvent("$img", "@alice:test", { msgtype: "m.image", body: "x.png" }));
    fake.pushEvent({ type: "m.room.member", event_id: "$member", sender: "@alice:test", content: {} });
    fake.pushText("$real", "visible");

    const ingest = await child.waitForRequest("ingest");
    expect(ingest.params.providerEventId).toBe("$real");
    await waitFor(() => child.ingestAcks === 1);
    await Bun.sleep(100);
    expect(child.requests.filter((frame) => frame.method === "ingest")).toHaveLength(1);
  });

  test("send uses a deterministic PUT txn id and returns the event id", async () => {
    const fake = await startFake();
    fake.sendResponses = [{ body: { event_id: "$sent1" } }, { body: { event_id: "$sent2" } }];
    const child = await boot(fake, { MATRIX_INBOUND: "0" });

    const sent = await send(child, { text: "**hello**" }, "delivery-1");
    expect(sent.result).toEqual({ state: "sent", providerMessage: { endpoint: TARGET, nativeMessageId: "$sent1" } });
    const first = fake.requests.find((request) => request.method === "PUT")!;
    expect(first.url).toBe(`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.message/${first.txnId}`);
    expect(first.url).not.toContain(TOKEN);
    expect(first.txnId).toMatch(/^chatroom-[0-9a-f]{32}$/);
    expect(JSON.parse(first.body)).toEqual({ msgtype: "m.text", body: "**hello**" });
    expect(first.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(first.headers["content-type"]).toBe("application/json");

    const retried = await send(child, { text: "**hello**" }, "delivery-1");
    expect(retried.result.providerMessage.nativeMessageId).toBe("$sent2");
    const second = fake.requests.filter((request) => request.method === "PUT")[1]!;
    expect(second.txnId).toBe(first.txnId);

    expect((await send(child, { text: "keyed" }, undefined, "idem-9")).result.state).toBe("sent");
    expect((await send(child, { text: "keyed" }, undefined, "idem-9")).result.state).toBe("sent");
    const keyed = fake.requests.filter((request) => request.method === "PUT");
    expect(keyed[2]!.txnId).toBe(keyed[3]!.txnId);
    expect(keyed[2]!.txnId).toMatch(/^chatroom-[0-9a-f]{32}$/);
  });

  test("HTTP 429 maps to rate_limited with retry_after_ms", async () => {
    const fake = await startFake();
    fake.sendResponses = [{
      status: 429,
      body: { errcode: "M_LIMIT_EXCEEDED", error: "Too many requests", retry_after_ms: 1500 },
    }];
    const child = await boot(fake, { MATRIX_INBOUND: "0" });

    const sent = await send(child, { text: "slow down" }, "d-429");
    expect(sent.result).toEqual({ state: "rate_limited", retryAfterMs: 1500, detail: "Too many requests" });
    expect(fake.requests.filter((request) => request.method === "PUT")).toHaveLength(1);
  });

  test("attachments are rejected as unsupported without network", async () => {
    const fake = await startFake();
    const child = await boot(fake, { MATRIX_INBOUND: "0" });
    const before = fake.requests.length;

    const sent = await send(child, {
      text: "file",
      attachments: [{ kind: "file", name: "a.txt", mimeType: "text/plain", path: path.join(STATE_DIR, "a.txt") }],
    }, "d-attachment");
    expect(sent.result.state).toBe("unsupported");
    expect(sent.result.detail).toContain("attachments");
    expect(fake.requests.length).toBe(before);
  });

  test("adapter stays standalone with node builtins only", () => {
    expect(ADAPTER_PATH.startsWith(STATE_DIR)).toBe(true);
    const source = readFileSync(ADAPTER_SOURCE, "utf8");
    expect(source).not.toMatch(/(?:from|import)\s*\(?\s*["']\.\.?\//);
    const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]!);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier.startsWith("node:")).toBe(true);
  });
});