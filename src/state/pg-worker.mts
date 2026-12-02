import { parentPort, type MessagePort } from "node:worker_threads";
import pg from "pg";
import { hasSql, translate } from "./pg-sql.mjs";

// One pg.Client per worker: transactions and their advisory locks belong to a
// single session, so a pool would be incorrect here.
//
// The worker deliberately starts with no workerData. Some Bun versions fail to
// load `pg` in a worker that received any workerData at startup. The main
// thread sends one init message over the default worker channel instead; that
// message also transfers the request MessagePort and the ready SharedArrayBuffer.

type Request = {
  id: number;
  mode: "all" | "get" | "run" | "exec";
  sql: string;
  params?: unknown[];
  signal: SharedArrayBuffer;
};

type PortMessage = Request | { type: "close"; signal?: SharedArrayBuffer };

type InitMessage = {
  type: "init";
  connectionString: string;
  ready: SharedArrayBuffer;
  statementTimeout?: number;
  port: MessagePort;
};

type SerializedError = { message: string; [field: string]: string | number | undefined };

const ERROR_FIELDS = [
  "name", "code", "detail", "hint", "severity",
  "position", "constraint", "table", "column", "dataType",
] as const;

let client: pg.Client | undefined;
let port: MessagePort | undefined;
let readyFlag: Int32Array | undefined;
let statementTimeout = 4_500;
let connected = false;
let lost: Error | undefined;
let draining = false;
let closing = false;
const queue: Request[] = [];

// SQLite returns all integers as JS numbers; int8 is a string in node-postgres
// by default and COUNT(*) / BIGINT columns must stay numbers.
pg.types.setTypeParser(20, (value) => Number(value));
pg.types.setTypeParser(1700, (value) => Number(value));

function normalize(params: unknown[]): unknown[] {
  return params.map((value) =>
    value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : value);
}

function serialize(error: unknown): SerializedError {
  const source = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  const result: SerializedError = {
    message: typeof source.message === "string" ? source.message : String(error),
  };
  for (const key of ERROR_FIELDS) {
    const value = source[key];
    if (typeof value === "string" || typeof value === "number") result[key] = value;
  }
  return result;
}

function signalReady(): void {
  if (!readyFlag) return;
  Atomics.store(readyFlag, 0, 1);
  Atomics.notify(readyFlag, 0);
}

function reply(request: Request, payload: Record<string, unknown>): void {
  try { port?.postMessage({ id: request.id, ...payload }); } catch { /* port already retired */ }
  const flag = new Int32Array(request.signal);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
}

function markLost(error: unknown): Error {
  if (!lost) lost = error instanceof Error ? error : new Error(String(error));
  connected = false;
  return lost;
}

// Session-level failures (backend termination, server shutdown, socket error)
// leave the client unusable. Ordinary statement errors such as 57014 keep it.
function unusable(error: unknown): boolean {
  if (lost) return true;
  const source = (error ?? {}) as { severity?: unknown; code?: unknown };
  if (source.severity === "FATAL" || source.severity === "PANIC") return true;
  // SQLSTATE class 08 is a connection exception, not a statement failure.
  return typeof source.code === "string" && source.code.startsWith("08");
}

// pg emits "error" on the client when the socket dies without an active query
// (idle connection). Without this listener the event is uncaught and the worker
// dies, which used to take the whole server process with it.
function clientLost(error: unknown): void {
  if (closing) return;
  markLost(error);
  if (queue.length && !draining) void drain();
}

async function handle(request: Request): Promise<void> {
  const db = client;
  if (!db || lost) {
    const error = lost ?? new Error("PostgreSQL worker is not connected");
    return reply(request, { ok: false, error: serialize(error), broken: true });
  }
  try {
    const text = translate(request.sql);
    if (!hasSql(text)) return reply(request, { ok: true, rows: [], row: null, changes: 0 });
    const params = normalize(request.params ?? []);
    // exec without params uses the simple-query protocol so multi-statement
    // schema scripts (and BEGIN/COMMIT) run in one round trip.
    const result = request.mode === "exec" && params.length === 0
      ? await db.query(text)
      : await db.query({ text, values: params });
    if (request.mode === "get") return reply(request, { ok: true, row: result.rows?.[0] ?? null });
    if (request.mode === "all") return reply(request, { ok: true, rows: result.rows ?? [] });
    const last = Array.isArray(result) ? result.at(-1) : result;
    // Identity columns are never read through Database.run in the state layer;
    // keep the API shape without pretending to know an insert id.
    return reply(request, { ok: true, changes: last?.rowCount ?? 0, lastInsertRowid: 0 });
  } catch (error) {
    if (!unusable(error)) return reply(request, { ok: false, error: serialize(error) });
    markLost(error);
    return reply(request, { ok: false, error: serialize(error), broken: true });
  }
}

async function drain(): Promise<void> {
  draining = true;
  while (queue.length && !closing) {
    const request = queue.shift();
    if (request) await handle(request);
  }
  draining = false;
}

async function shutdown(signal?: SharedArrayBuffer): Promise<void> {
  closing = true;
  try { await client?.end(); } catch { /* connection already gone */ }
  try { port?.close(); } catch { /* already closed */ }
  if (signal) {
    const flag = new Int32Array(signal);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  }
}

function handlePortMessage(message: PortMessage): void {
  if (!("id" in message)) {
    void shutdown(message.signal);
    return;
  }
  queue.push(message);
  // After a loss the queue is still served, but every reply is marked broken so
  // the main thread reopens immediately instead of waiting for its timeout.
  if (!draining && (connected || lost)) void drain();
}

async function startup(connectionString: string, ready: SharedArrayBuffer, timeout: number): Promise<void> {
  readyFlag = new Int32Array(ready);
  statementTimeout = timeout;
  try {
    const db = new pg.Client({
      connectionString,
      application_name: "opencode-chat-room",
      statement_timeout: statementTimeout,
    });
    db.on("error", clientLost);
    // pg normally emits "error" before "end"; "end" alone still means the
    // connection is gone, and the first failure keeps its message.
    db.on("end", () => clientLost(new Error("PostgreSQL connection ended")));
    client = db;
    await db.connect();
    connected = true;
    port?.postMessage({ type: "ready" });
    signalReady();
    if (queue.length && !draining) void drain();
  } catch (error) {
    port?.postMessage({ type: "fatal", error: serialize(error) });
    signalReady();
  }
}

const parent = parentPort;
if (parent) {
  parent.on("message", (message: InitMessage) => {
    if (message?.type !== "init" || client) return;
    port = message.port;
    port.on("message", handlePortMessage);
    parent.close();
    void startup(message.connectionString, message.ready, message.statementTimeout ?? 4_500);
  });
}
