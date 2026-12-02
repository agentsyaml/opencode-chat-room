import { existsSync } from "node:fs";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { QueryStatement, SQLQueryBindings, StateDatabase, Transaction } from "./sqlite.ts";

// Synchronous facade over a PostgreSQL connection. Every call blocks the
// calling thread on a SharedArrayBuffer while a worker thread performs the
// network I/O. The state layer is synchronous by design, so this preserves its
// transaction boundaries without turning 100+ call sites into async code.
//
// Channel D uses PostgreSQL as a single-instance durable backend selected by
// CHAT_ROOM_DATABASE_URL. Writers serialize per transaction with an advisory
// xact lock so a stray second process cannot interleave writes.

type Reply = {
  id: number;
  ok: boolean;
  rows?: unknown[];
  row?: unknown;
  changes?: number;
  lastInsertRowid?: number;
  error?: Record<string, unknown>;
  // The worker's connection is gone; the next top-level call must reconnect.
  broken?: true;
};

type ReadyMessage = { type: "ready" } | { type: "fatal"; error?: Record<string, unknown> };

function workerURL(): URL {
  const candidates = [
    new URL("./worker.mjs", import.meta.url), // dist/pg/database.js
    new URL("../packages/chat-room-channeld/src/pg/worker.mjs", import.meta.url), // bundled dist/cli.js + npm package
    new URL("../packages/chat-room-channeld/dist/pg/worker.mjs", import.meta.url), // container with built dist
    new URL("../../src/pg/worker.mjs", import.meta.url), // package src layout
  ];
  for (const candidate of candidates) if (existsSync(fileURLToPath(candidate))) return candidate;
  return candidates[0]!;
}

function databaseError(error: Record<string, unknown> | undefined): Error {
  const result = new Error(String(error?.message ?? "PostgreSQL query failed"));
  Object.assign(result, error);
  return result;
}

// A lost transport is not a retryable SQL condition: immediate() retries busy
// errors, and replaying a statement with an unknown outcome is unsafe.
function lostError(error: unknown): Error {
  const cause = error instanceof Error ? error : new Error(String(error));
  return Object.assign(new Error(`PostgreSQL connection lost: ${cause.message}`, { cause }), {
    code: "PG_BRIDGE_LOST",
  });
}

export class PgDatabase implements StateDatabase {
  readonly #connectionString: string;
  readonly #timeout: number;
  readonly #lockTimeout: number;
  #worker: Worker | undefined;
  #port: MessagePort | undefined;
  #generation = 0;
  #nextID = 1;
  #depth = 0;
  #savepoints = 0;
  #broken: Error | undefined;
  #closed = false;

  constructor(connectionString: string, options: { timeout?: number } = {}) {
    if (!connectionString) throw new Error("PostgreSQL connection string is empty");
    this.#connectionString = connectionString;
    this.#timeout = options.timeout ?? 5_000;
    this.#lockTimeout = Math.max(1, this.#timeout - 1_000);
    this.#connect();
  }

  // A worker owns one pg.Client. After a timeout or a lost connection the old
  // worker is disposed instead of reused; the next independent call builds a
  // fresh generation. Work that was already sent is never replayed.
  #connect(): void {
    // Generations hide events from a worker that was already discarded, so a
    // late error or exit cannot mark the replacement connection dead.
    const generation = ++this.#generation;
    const ready = new SharedArrayBuffer(4);
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(workerURL());
    worker.unref();
    port1.unref();
    // A dying worker must not surface as an uncaught 'error' event. Break the
    // bridge so the next top-level call reconnects.
    worker.on("error", (error: Error) => this.#lose(generation, error));
    worker.on("exit", (code: number) => this.#lose(generation, new Error(`PostgreSQL worker exited with code ${code}`)));
    this.#worker = worker;
    this.#port = port1;
    try {
      // No workerData: some Bun versions break `pg` when a worker starts with
      // any workerData. The default worker channel carries one init message
      // and transfers the request port.
      worker.postMessage({
        type: "init",
        connectionString: this.#connectionString,
        ready,
        statementTimeout: Math.max(1, this.#timeout - 500),
        port: port2,
      }, [port2]);
    } catch (error) {
      this.#dispose();
      throw error;
    }
    const status = Atomics.wait(new Int32Array(ready), 0, 0, this.#timeout);
    if (status === "timed-out") {
      this.#dispose();
      throw new Error(`PostgreSQL bridge did not become ready within ${this.#timeout}ms`);
    }
    const message = receiveMessageOnPort(port1)?.message as ReadyMessage | undefined;
    // Only an explicit "ready" makes the bridge healthy; a silent exit between
    // signalReady and this read must not be reported as a usable connection.
    if (message?.type !== "ready") {
      this.#dispose();
      throw message?.type === "fatal"
        ? databaseError(message.error)
        : new Error("PostgreSQL bridge closed before signaling ready");
    }
    this.#broken = undefined;
  }

  #dispose(): void {
    const port = this.#port;
    const worker = this.#worker;
    this.#port = undefined;
    this.#worker = undefined;
    try { port?.close(); } catch { /* already closed */ }
    void worker?.terminate();
  }

  #lose(generation: number, error: Error): void {
    if (generation !== this.#generation || this.#broken || this.#closed) return;
    this.#broken = lostError(error);
    this.#dispose();
  }

  // Fails fast inside a transaction: the old transaction is already lost, so
  // reopening here would run its remaining statements outside that transaction.
  // A closed handle never reopens, even when it is also marked lost.
  #ensureOpen(): void {
    if (this.#closed) throw new Error("PostgreSQL database is closed");
    if (!this.#broken) return;
    if (this.#depth > 0) throw this.#broken;
    this.#dispose();
    try {
      this.#connect();
    } catch (error) {
      this.#broken = lostError(error);
      throw this.#broken;
    }
  }

  query(sql: string): QueryStatement {
    return {
      all: (...params: SQLQueryBindings[]) => this.#request("all", sql, params).rows as unknown[],
      get: (...params: SQLQueryBindings[]) => this.#request("get", sql, params).row as unknown,
      run: (...params: SQLQueryBindings[]) => {
        const result = this.#request("run", sql, params);
        return { changes: result.changes ?? 0, lastInsertRowid: result.lastInsertRowid ?? 0 };
      },
    };
  }

  prepare(sql: string): QueryStatement { return this.query(sql); }

  exec(sql: string): void { this.#request("exec", sql, []); }

  transaction<T>(fn: () => T): Transaction<T> {
    const run = (immediate: boolean) => this.#run(fn, immediate);
    return Object.assign(() => run(false), {
      deferred: () => run(false),
      immediate: () => run(true),
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const port = this.#port;
    if (port && !this.#broken) {
      const signal = new SharedArrayBuffer(4);
      try {
        port.postMessage({ type: "close", signal });
        // Give client.end() time to flush before a caller opens the next
        // connection (migration and restart tests rely on it).
        Atomics.wait(new Int32Array(signal), 0, 0, 2_000);
      } catch { /* worker already gone */ }
    }
    this.#dispose();
  }

  #run<T>(fn: () => T, immediate: boolean): T {
    // A new transaction may reconnect, but once its depth is pinned every
    // BEGIN, lock, COMMIT and ROLLBACK runs against the same connection
    // generation. A lost transaction therefore fails on the old bridge instead
    // of continuing on a fresh one.
    this.#ensureOpen();
    const nested = this.#depth > 0;
    const savepoint = `chat_room_savepoint_${this.#savepoints++}`;
    this.#depth++;
    try {
      if (nested) {
        this.exec(`SAVEPOINT ${savepoint}`);
      } else {
        // Deferred reads need one stable snapshot; immediate writers are
        // serialized by the transaction-level advisory lock.
        this.exec(immediate ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ");
        if (immediate) {
          this.exec(`SET LOCAL lock_timeout = '${this.#lockTimeout}ms'; SELECT pg_advisory_xact_lock(hashtext('channeld-state')); SET LOCAL lock_timeout = 0`);
        }
      }
      const result = fn();
      this.exec(nested ? `RELEASE ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      try {
        this.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
      } catch { /* keep the original error */ }
      throw error;
    } finally {
      this.#depth--;
    }
  }

  #request(mode: "all" | "get" | "run" | "exec", sql: string, params: SQLQueryBindings[]): Reply {
    this.#ensureOpen();
    const port = this.#port as MessagePort;
    const id = this.#nextID++;
    const signal = new SharedArrayBuffer(4);
    try {
      port.postMessage({ id, mode, sql, params, signal });
    } catch (error) {
      const failure = lostError(error);
      this.#fail(failure);
      throw this.#broken ?? failure;
    }
    const status = Atomics.wait(new Int32Array(signal), 0, 0, this.#timeout);
    if (status === "timed-out") {
      // The worker may still be inside the statement, so its outcome is unknown.
      // Terminating the worker aborts its transaction; the statement is never
      // replayed and a later independent call reconnects.
      const error = Object.assign(
        new Error(`PostgreSQL bridge timed out after ${this.#timeout}ms; the connection reopens on the next operation`),
        { code: "PG_BRIDGE_TIMEOUT" },
      );
      this.#fail(error);
      throw error;
    }
    const message = receiveMessageOnPort(port)?.message as Reply | undefined;
    if (!message || message.id !== id) {
      const error = this.#broken ??
        Object.assign(new Error("PostgreSQL bridge reply out of sequence"), { code: "PG_BRIDGE_SEQUENCE" });
      this.#fail(error);
      throw error;
    }
    if (!message.ok) {
      const error = databaseError(message.error);
      if (message.broken) {
        // A normal SQL error keeps the connection; a lost one cannot be
        // repaired in place, so close it and let the next call reconnect.
        const lost = lostError(error);
        this.#fail(lost);
        throw lost;
      }
      throw error;
    }
    return message;
  }

  #fail(error: Error): void {
    if (this.#broken) return;
    this.#broken = error;
    this.#dispose();
  }
}