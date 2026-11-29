import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = mkdtempSync(path.join(tmpdir(), "email-adapter-test-"));
const SOURCE = path.resolve(import.meta.dir, "../src/email-adapter.ts");
const ADAPTER = path.join(ROOT, "email-adapter.ts");
copyFileSync(SOURCE, ADAPTER);
const FROM = "room@example.test";
const TARGET = { platform: "email", accountId: "main", room: "bob@example.com" };
const INIT_PARAMS = { protocolVersions: [1], eventSchemas: [1], sessionEpoch: "test", platform: "email", accounts: ["main"], maxFrameBytes: 1048576 };
const START_PARAMS = { accounts: ["main"], cursors: {} };

interface Session { commands: string[]; data: string }
class FakeSmtp {
  readonly sessions: Session[] = [];
  rcptReply = "250 2.1.5 OK";
  dataReply = "250 2.0.0 queued as ABC123";
  advertiseAuth = false;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  #port = 0;
  constructor() {
    this.#server = createServer((socket) => this.#handle(socket));
    this.#server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
  }
  get port(): number { return this.#port; }
  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => resolve());
    });
    this.#port = (this.#server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
  #handle(socket: Socket): void {
    const session: Session = { commands: [], data: "" };
    this.sessions.push(session);
    let buffer = "";
    let inData = false;
    let authStep = 0;
    socket.write("220 fake ESMTP\r\n");
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          session.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write(`${this.dataReply}\r\n`);
          continue;
        }
        const newline = buffer.indexOf("\r\n");
        if (newline === -1) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        session.commands.push(line);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) {
          socket.write(`250-fake\r\n${this.advertiseAuth ? "250-AUTH LOGIN\r\n" : ""}250 SIZE 104857600\r\n`);
        } else if (upper.startsWith("MAIL FROM:")) {
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          socket.write(`${this.rcptReply}\r\n`);
        } else if (upper === "DATA") {
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          inData = true;
        } else if (upper === "AUTH LOGIN") {
          authStep = 1;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (authStep === 1) {
          authStep = 2;
          socket.write("334 UGFzc3dvcmQ6\r\n");
        } else if (authStep === 2) {
          authStep = 0;
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("500 5.5.1 Unknown command\r\n");
        }
      }
    });
  }
}

interface Frame { id?: string | number; result?: any; error?: { code: number; message: string } }
interface Waiter { resolve: (frame: Frame) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
class Child {
  readonly child: ChildProcessWithoutNullStreams;
  readonly #stderr: string[] = [];
  readonly #waiters = new Map<string, Waiter>();
  #buffer = "";
  #sequence = 0;
  constructor(env: Record<string, string>) {
    this.child = spawn("node", [ADAPTER], {
      env: { ...process.env, CHANNELD_ACCOUNT_ID: "main", EMAIL_SMTP_HOST: "127.0.0.1", EMAIL_SMTP_ALLOW_PLAINTEXT: "1", ...env },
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
  #ingest(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) {
        const frame = JSON.parse(line) as Frame;
        const waiter = this.#waiters.get(String(frame.id));
        if (waiter) { clearTimeout(waiter.timer); this.#waiters.delete(String(frame.id)); waiter.resolve(frame); }
      }
      newline = this.#buffer.indexOf("\n");
    }
  }
  request(method: string, params?: unknown, timeoutMs = 5000): Promise<Frame> {
    const id = `t-${++this.#sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#waiters.delete(id); reject(new Error(`timed out waiting for ${method}; stderr: ${this.stderr}`)); }, timeoutMs);
      this.#waiters.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    const exited = new Promise<number | null>((resolve) => this.child.once("exit", (code) => resolve(code)));
    this.child.stdin.end();
    await Promise.race([exited, Bun.sleep(1000)]);
    if (this.child.exitCode === null) this.child.kill();
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!(); });
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
async function startFake(): Promise<FakeSmtp> {
  const fake = new FakeSmtp();
  await fake.start();
  cleanups.push(() => fake.close());
  return fake;
}
function newChild(env: Record<string, string>): Child {
  const child = new Child({ EMAIL_FROM: FROM, ...env });
  cleanups.push(() => child.close());
  return child;
}
async function boot(fake: FakeSmtp, env: Record<string, string> = {}): Promise<Child> {
  const child = newChild({ EMAIL_SMTP_PORT: String(fake.port), ...env });
  expect((await child.request("initialize", INIT_PARAMS)).error).toBeUndefined();
  const started = await child.request("start", START_PARAMS);
  if (started.error) throw new Error(`start failed: ${started.error.message}\n${child.stderr}`);
  expect(started.result).toEqual({ ready: true });
  return child;
}
function send(child: Child, payload: unknown, target: unknown = TARGET): Promise<Frame> {
  return child.request("send", { deliveryId: "delivery-1", attemptId: "a1", idempotencyKey: "key-1", target, payload }, 10_000);
}
function header(message: string, name: string): string | undefined {
  return new RegExp(`^${name}: (.*)$`, "m").exec(message)?.[1]?.replace(/\r$/, "");
}
function decodeTextBody(message: string): string {
  return Buffer.from(message.slice(message.indexOf("\r\n\r\n") + 4).replace(/\r\n/g, ""), "base64").toString("utf8");
}

describe("email adapter", () => {
  test("initialize advertises Email capabilities without network", async () => {
    const fake = await startFake();
    const child = newChild({ EMAIL_SMTP_PORT: String(fake.port) });

    const initialized = await child.request("initialize", INIT_PARAMS);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result).toMatchObject({
      version: 1, platform: "email",
      accounts: { main: {
        displayName: "Email",
        attachments: { kinds: ["image", "file"], imageMaxBytes: 10485760, fileMaxBytes: 26214400 },
        send: { text: true, format: ["text"], reply: "none" },
      } },
    });
    expect(fake.sessions).toHaveLength(0);

    expect((await child.request("start", START_PARAMS)).result).toEqual({ ready: true });
    expect(fake.sessions).toHaveLength(0);
  });

  test("send text uses MAIL FROM, RCPT TO, DATA and a base64 body", async () => {
    const fake = await startFake();
    const child = await boot(fake);

    const sent = await send(child, { text: "hello\nworld" });
    expect(sent.result).toEqual({ state: "sent" });
    expect(fake.sessions).toHaveLength(1);
    const session = fake.sessions[0]!;
    expect(session.commands).toContain(`MAIL FROM:<${FROM}>`);
    expect(session.commands).toContain("RCPT TO:<bob@example.com>");
    expect(session.commands).toContain("DATA");
    expect(session.commands).toContain("QUIT");
    expect(header(session.data, "From")).toBe(FROM);
    expect(header(session.data, "To")).toBe("bob@example.com");
    expect(header(session.data, "Subject")).toBe("[Chat room] hello");
    expect(header(session.data, "MIME-Version")).toBe("1.0");
    expect(header(session.data, "Message-ID")).toMatch(/^<email-[0-9a-f]{16}@example\.test>$/);
    expect(header(session.data, "Content-Type")).toBe("text/plain; charset=utf-8");
    expect(decodeTextBody(session.data)).toBe("hello\nworld");
    expect(child.stderr).not.toContain("hello");
  });

  test("a repeated delivery id keeps the same Message-ID", async () => {
    const fake = await startFake();
    const child = await boot(fake);

    await send(child, { text: "first" });
    await send(child, { text: "second" });
    expect(fake.sessions).toHaveLength(2);
    expect(header(fake.sessions[0]!.data, "Message-ID")).toBe(header(fake.sessions[1]!.data, "Message-ID"));
  });

  test("send attachment builds multipart/mixed with base64 file parts", async () => {
    const fake = await startFake();
    const child = await boot(fake);
    const note = path.join(ROOT, "note.txt");
    const blob = path.join(ROOT, "blob.bin");
    writeFileSync(note, "file-content");
    writeFileSync(blob, "blob-content");

    const sent = await send(child, {
      text: "see attached",
      attachments: [
        { kind: "file", name: "note.txt", mimeType: "text/plain", path: note },
        { kind: "image", name: "blob.bin", path: blob },
      ],
    });
    expect(sent.result).toEqual({ state: "sent" });
    const data = fake.sessions[0]!.data;
    expect(header(data, "Content-Type")).toMatch(/^multipart\/mixed; boundary=".+"/);
    expect(data).toContain('Content-Type: text/plain; name="note.txt"');
    expect(data).toContain('Content-Disposition: attachment; filename="note.txt"');
    expect(data).toContain('Content-Type: application/octet-stream; name="blob.bin"');
    expect(data).toContain(Buffer.from("see attached").toString("base64"));
    expect(data).toContain(Buffer.from("file-content").toString("base64"));
    expect(data).toContain(Buffer.from("blob-content").toString("base64"));
  });

  test("SMTP 550 maps to permanent with a sanitized server response", async () => {
    const fake = await startFake();
    fake.rcptReply = "550 5.1.1 No such user";
    const child = await boot(fake);

    const sent = await send(child, { text: "hello" });
    expect(sent.result.state).toBe("permanent");
    expect(sent.result.detail).toContain("550");
    expect(sent.result.detail).toContain("No such user");
  });

  test("SMTP 451 maps to retryable", async () => {
    const fake = await startFake();
    fake.rcptReply = "451 4.3.0 Try again later";
    const child = await boot(fake);

    const sent = await send(child, { text: "hello" });
    expect(sent.result.state).toBe("retryable");
    expect(sent.result.detail).toContain("451");
  });

  test("invalid target is permanent and opens no connection", async () => {
    const fake = await startFake();
    const child = await boot(fake);

    const sent = await send(child, { text: "hello" }, { platform: "email", accountId: "main", room: "not-an-email" });
    expect(sent.result.state).toBe("permanent");
    expect(sent.result.detail).toContain("email address");
    expect(fake.sessions).toHaveLength(0);
  });

  test("missing attachment is permanent and opens no connection", async () => {
    const fake = await startFake();
    const child = await boot(fake);

    const sent = await send(child, {
      text: "hello",
      attachments: [{ kind: "file", name: "missing.txt", path: path.join(ROOT, "missing.txt") }],
    });
    expect(sent.result.state).toBe("permanent");
    expect(sent.result.detail).toContain("could not be read");
    expect(fake.sessions).toHaveLength(0);
  });

  test("refuses plaintext SMTP unless explicitly allowed", async () => {
    const fake = await startFake();
    const child = await boot(fake, { EMAIL_SMTP_ALLOW_PLAINTEXT: "0" });

    const sent = await send(child, { text: "plain" });
    expect(sent.result.state).toBe("permanent");
    expect(sent.result.detail).toContain("STARTTLS");
    expect(fake.sessions).toHaveLength(1);
    expect(fake.sessions[0]!.commands).not.toContain(`MAIL FROM:<${FROM}>`);
  });

  test("AUTH LOGIN uses the configured credentials without logging them", async () => {
    const fake = await startFake();
    fake.advertiseAuth = true;
    const user = "smtp-user";
    const pass = "smtp-secret";
    const child = await boot(fake, { EMAIL_SMTP_USER: user, EMAIL_SMTP_PASS: pass });

    expect((await send(child, { text: "auth" })).result).toEqual({ state: "sent" });
    const commands = fake.sessions[0]!.commands;
    expect(commands).toContain("AUTH LOGIN");
    expect(commands).toContain(Buffer.from(user).toString("base64"));
    expect(commands).toContain(Buffer.from(pass).toString("base64"));
    expect(child.stderr).not.toContain(user);
    expect(child.stderr).not.toContain(pass);
  });

  test("start rejects missing host, missing from, and half credentials", async () => {
    const noHost = newChild({ EMAIL_SMTP_HOST: "" });
    await noHost.request("initialize", INIT_PARAMS);
    expect((await noHost.request("start", START_PARAMS)).error?.message).toContain("EMAIL_SMTP_HOST");

    const noFrom = newChild({ EMAIL_SMTP_HOST: "127.0.0.1", EMAIL_FROM: "" });
    await noFrom.request("initialize", INIT_PARAMS);
    expect((await noFrom.request("start", START_PARAMS)).error?.message).toContain("EMAIL_FROM");

    const halfAuth = newChild({ EMAIL_SMTP_HOST: "127.0.0.1", EMAIL_SMTP_USER: "user" });
    await halfAuth.request("initialize", INIT_PARAMS);
    expect((await halfAuth.request("start", START_PARAMS)).error?.message).toContain("EMAIL_SMTP_USER");
  });

  test("adapter is standalone and runs from a copied temp file", async () => {
    const source = readFileSync(SOURCE, "utf8");
    expect(source).not.toMatch(/from\s+["']\.\.?\//);
    const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]!);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((specifier) => specifier.startsWith("node:"))).toBe(true);

    const fake = await startFake();
    const child = newChild({ EMAIL_SMTP_PORT: String(fake.port) });
    expect((await child.request("initialize", INIT_PARAMS)).result.platform).toBe("email");
    expect((await child.request("ping", {})).result).toEqual({ pong: true });
    expect(fake.sessions).toHaveLength(0);
  });
});