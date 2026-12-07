// SDK-free ACP v1 JSON-RPC over the agent's stdin/stdout. One instance owns
// one trusted local child and enforces frame, output and lifetime bounds.
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export const MAX_FRAME_CHARS = 8 * 1024 * 1024;
export const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
const EOF_GRACE_MS = 100;
const TERM_GRACE_MS = 1_500;
const KILL_GRACE_MS = 1_500;

export class AcpTimeoutError extends Error {}
export class AcpClosedError extends Error {}
export class AcpProtocolError extends Error {}

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void };
type RpcMessage = {
  jsonrpc?: unknown;
  id?: unknown;
  result?: unknown;
  error?: unknown;
  method?: unknown;
  params?: unknown;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function waitClose(child: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.off("close", onClose);
      resolve(false);
    }, ms);
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("close", onClose);
  });
}

export class AcpConnection {
  private readonly child: ChildProcess;
  private readonly decoder = new StringDecoder("utf8");
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private nextId = 1;
  private closed = false;
  private failing = false;
  private sessionId = "";
  private promptActive = false;
  // ACP v2 keys every message by id and can replace it whole; v1 only appends
  // chunks, so a message without an id accumulates under the empty id.
  private readonly messages = new Map<string, string>();
  private idleWaiters: Array<(update: Record<string, unknown>) => void> = [];
  private idleSeen: Record<string, unknown> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private shutdownPromise: Promise<void> | undefined;

  constructor(child: ChildProcess, timeoutMs?: number) {
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => this.read(chunk));
    child.stdin?.on("error", () => this.fail(new AcpClosedError("agent write failed")));
    child.stdout?.on("error", () => this.fail(new AcpClosedError("agent stream failed")));
    child.once("error", () => this.fail(new AcpClosedError("cannot start agent")));
    child.once("close", () => this.fail(new AcpClosedError("agent exited")));
    if (timeoutMs !== undefined) this.armTimeout(timeoutMs);
  }

  get output(): string {
    return [...this.messages.values()].join("");
  }

  get isClosed(): boolean {
    return this.closed;
  }

  resetOutput(): void {
    this.messages.clear();
  }

  /** Resolves on the next idle state update; a closed connection ends the wait. */
  waitForIdle(): Promise<Record<string, unknown>> {
    if (this.idleSeen) {
      const seen = this.idleSeen;
      this.idleSeen = null;
      return Promise.resolve(seen);
    }
    return new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  private settleIdle(update: Record<string, unknown>): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    if (!waiters.length) {
      this.idleSeen = update;
      return;
    }
    for (const resolve of waiters) resolve(update);
  }

  private appendText(id: string, text: string): void {
    const next = (this.messages.get(id) ?? "") + text;
    if (this.output.length - (this.messages.get(id)?.length ?? 0) + next.length > MAX_OUTPUT_CHARS) {
      this.fail(new AcpProtocolError("agent output exceeded limit"));
      return;
    }
    this.messages.set(id, next);
  }

  armTimeout(timeoutMs: number): void {
    if (this.closed) return;
    this.disarmTimeout();
    this.timer = setTimeout(() => this.fail(new AcpTimeoutError("timed out")), timeoutMs);
  }

  disarmTimeout(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  markPromptActive(): void {
    this.promptActive = true;
  }

  markPromptDone(): void {
    this.promptActive = false;
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new AcpClosedError("connection closed"));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private read(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer += this.decoder.write(chunk);
    if (this.buffer.length > MAX_FRAME_CHARS) {
      this.fail(new AcpProtocolError("agent frame exceeded limit"));
      return;
    }
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.handleLine(line);
      if (this.closed) return;
      index = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.fail(new AcpProtocolError("agent sent invalid protocol data"));
      return;
    }
    const message = record(parsed);
    if (!message) {
      this.fail(new AcpProtocolError("agent sent invalid protocol data"));
      return;
    }
    const rpc = message as RpcMessage;
    if (rpc.jsonrpc !== "2.0") {
      this.fail(new AcpProtocolError("agent sent invalid protocol data"));
      return;
    }
    if (rpc.method !== undefined) {
      if (typeof rpc.method !== "string") {
        this.fail(new AcpProtocolError("agent sent invalid protocol data"));
        return;
      }
      if (rpc.id === undefined) {
        this.handleNotification(rpc.method, rpc.params);
        return;
      }
      if (typeof rpc.id !== "number" && typeof rpc.id !== "string") {
        this.fail(new AcpProtocolError("agent sent invalid protocol data"));
        return;
      }
      this.handleRequest(rpc.id, rpc.method, rpc.params);
      return;
    }
    if (typeof rpc.id !== "number" || !Number.isFinite(rpc.id)) {
      this.fail(new AcpProtocolError("agent sent invalid protocol data"));
      return;
    }
    const hasResult = Object.hasOwn(rpc, "result");
    const hasError = Object.hasOwn(rpc, "error");
    if (hasResult === hasError) {
      this.fail(new AcpProtocolError("agent sent invalid protocol data"));
      return;
    }
    const pending = this.pending.get(rpc.id);
    if (!pending) {
      this.fail(new AcpProtocolError("agent sent invalid protocol data"));
      return;
    }
    if (hasError) {
      const error = record(rpc.error);
      if (!error || typeof error.code !== "number") {
        this.fail(new AcpProtocolError("agent sent invalid protocol data"));
        return;
      }
      this.pending.delete(rpc.id);
      pending.reject(new Error(`agent returned JSON-RPC error ${error.code}`));
      return;
    }
    this.pending.delete(rpc.id);
    pending.resolve(rpc.result);
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const input = record(params);
    if (!input || input.sessionId !== this.sessionId) return;
    const update = record(input.update);
    if (!update) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = record(update.content);
      if (content?.type !== "text" || typeof content.text !== "string") return;
      this.appendText(typeof update.messageId === "string" ? update.messageId : "", content.text);
      return;
    }
    if (update.sessionUpdate === "agent_message") {
      // A whole-message upsert replaces what earlier chunks built for that id.
      if (!Array.isArray(update.content)) return;
      const text = update.content.flatMap((block) => {
        const entry = record(block);
        return entry?.type === "text" && typeof entry.text === "string" ? [entry.text] : [];
      }).join("");
      this.messages.set(typeof update.messageId === "string" ? update.messageId : "", text);
      return;
    }
    if (update.sessionUpdate === "state_update" && update.state === "idle") {
      this.settleIdle(update);
    }
  }

  private handleRequest(id: number | string, method: string, params: unknown): void {
    if (method === "session/request_permission") {
      const options = record(params)?.options;
      const option = Array.isArray(options) ? options.find((entry) => {
        const kind = record(entry)?.kind;
        return kind === "reject_once" || kind === "reject_always";
      }) : undefined;
      const optionId = record(option)?.optionId;
      this.respond(id, typeof optionId === "string"
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } });
      return;
    }
    this.respondError(id, -32601);
  }

  private respond(id: unknown, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  private respondError(id: unknown, code: number): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message: "Method not found" } });
  }

  private send(message: unknown): void {
    if (this.closed) return;
    try {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      this.fail(new AcpClosedError("agent write failed"));
    }
  }

  private fail(reason: Error): void {
    if (this.closed || this.failing) return;
    this.failing = true;
    if (this.promptActive && this.sessionId) {
      this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
    }
    this.closed = true;
    this.settleIdle({ state: "idle", closed: true });
    this.rejectAll(reason);
    void this.finishChild();
  }

  private rejectAll(reason: Error): void {
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
  }

  async shutdown(): Promise<void> {
    return this.finishChild();
  }

  private finishChild(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.terminate();
    return this.shutdownPromise;
  }

  private async terminate(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.closed) {
      if (this.promptActive && this.sessionId) {
        this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
      }
      this.closed = true;
      this.rejectAll(new AcpClosedError("connection closed"));
    }
    const stdin = this.child.stdin;
    if (stdin && !stdin.destroyed) stdin.end();
    if (!(await waitClose(this.child, EOF_GRACE_MS))) {
      this.child.kill("SIGTERM");
      if (!(await waitClose(this.child, TERM_GRACE_MS))) {
        this.child.kill("SIGKILL");
        await waitClose(this.child, KILL_GRACE_MS);
      }
    }
    stdin?.destroy();
    this.child.stdout?.destroy();
    this.child.removeAllListeners();
  }
}

