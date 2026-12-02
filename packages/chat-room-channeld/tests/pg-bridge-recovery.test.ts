import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { PgDatabase } from "../src/pg/database.ts";

// A PostgreSQL connection that times out or dies must not poison the instance:
// the failed call fails, its work is never replayed, and a later independent
// call reconnects on a fresh worker and connection.

const dockerReady = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 &&
  spawnSync("docker", ["image", "inspect", "postgres:16-alpine"], { stdio: "ignore" }).status === 0;
if (!dockerReady) {
  console.warn("PostgreSQL bridge recovery test skipped: docker or the postgres:16-alpine image is unavailable");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let container = "";
let url = "";

function pid(db: PgDatabase): number {
  return Number((db.query("SELECT pg_backend_pid() AS value").get() as { value: number }).value);
}

function caught(fn: () => void): Record<string, unknown> {
  try {
    fn();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("expected the call to throw");
}

const postgresSuite = dockerReady ? describe : describe.skip;

postgresSuite("PostgreSQL bridge recovery", () => {
  beforeAll(async () => {
    const name = `channeld-pg-bridge-${process.pid}-${Date.now()}`;
    const password = randomBytes(16).toString("hex");
    const database = `channeld_${randomBytes(4).toString("hex")}`;
    const created = spawnSync("docker", [
      "run", "-d", "--rm", "--name", name,
      "-e", `POSTGRES_PASSWORD=${password}`,
      "-e", `POSTGRES_DB=${database}`,
      "-p", "127.0.0.1::5432", "postgres:16-alpine",
    ], { encoding: "utf8" });
    if (created.status !== 0) throw new Error(`could not start PostgreSQL test container: ${created.stderr}`);
    container = name;
    let ready = false;
    for (let index = 0; index < 120; index++) {
      const probe = spawnSync("docker", ["exec", name, "psql", "-U", "postgres", "-d", database, "-tAc", "select 1"], { stdio: "ignore" });
      if (probe.status === 0) { ready = true; break; }
      await sleep(250);
    }
    if (!ready) throw new Error("PostgreSQL test container did not become ready");
    const portText = spawnSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).stdout;
    const port = Number(portText.trim().match(/:(\d+)\s*$/m)?.[1] ?? 0);
    if (!port) throw new Error("could not determine the PostgreSQL test container port");
    url = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}`;
  }, 60_000);

  afterAll(() => {
    if (container) spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  });

  test("a bridge timeout fails once, never replays, and a later call reconnects", () => {
    const db = new PgDatabase(url, { timeout: 800 });
    try {
      db.exec("CREATE SEQUENCE bridge_seq");
      // Disable the server-side statement timeout so only the bridge clock fires.
      db.exec("SET statement_timeout = 0");
      const before = pid(db);
      const error = caught(() => db.exec("SELECT nextval('bridge_seq'); SELECT pg_sleep(2)"));
      expect(error.code).toBe("PG_BRIDGE_TIMEOUT");

      // A fresh worker answers immediately even while the abandoned query is
      // still running on the old backend, and the sequence advanced once only.
      const sequence = db.query("SELECT last_value, is_called FROM bridge_seq").get() as
        { last_value: number; is_called: boolean };
      expect(Number(sequence.last_value)).toBe(1);
      expect(sequence.is_called).toBe(true);
      expect(pid(db)).not.toBe(before);
    } finally {
      db.close();
    }
  }, 15_000);

  test("keeps a normal statement timeout (57014) on the same connection", () => {
    const db = new PgDatabase(url, { timeout: 1_500 });
    try {
      const before = pid(db);
      const error = caught(() => db.query("SELECT pg_sleep(5)").all());
      expect(error.code).toBe("57014");
      expect(pid(db)).toBe(before);
      expect(db.query("SELECT 1 AS value").get()).toEqual({ value: 1 });
    } finally {
      db.close();
    }
  }, 15_000);

  test("does not reconnect while a timed-out transaction unwinds", () => {
    const db = new PgDatabase(url, { timeout: 800 });
    try {
      db.exec("CREATE TABLE bridge_tx_probe (id BIGINT)");
      db.exec("SET statement_timeout = 0");
      const before = pid(db);
      let entered = false;
      let inserted = 0;
      let first: Record<string, unknown> | undefined;
      const writer = db.transaction(() => {
        entered = true;
        inserted = db.query("INSERT INTO bridge_tx_probe (id) VALUES (?)").run(1).changes;
        const timeout = caught(() => db.query("SELECT pg_sleep(2)").all());
        first = timeout;
        expect(timeout.code).toBe("PG_BRIDGE_TIMEOUT");
        // Still inside the lost transaction: no statement may run on a new
        // connection, so it must fail with the same recovery error.
        const repeated = caught(() => db.query("SELECT 1 AS value").get());
        expect(repeated).toBe(timeout);
      });
      // The callback swallowed the timeout, so COMMIT is attempted on the lost
      // transaction; it must fail too instead of committing on a new one.
      const commitFailure = caught(() => writer.immediate());
      expect(first).toBeDefined();
      if (!first) throw new Error("transaction callback did not record the timeout");
      expect(commitFailure).toBe(first);
      expect(entered).toBe(true);
      expect(inserted).toBe(1);

      // The uncommitted insert is gone, and only now does a new call reconnect.
      expect((db.query("SELECT COUNT(*) AS value FROM bridge_tx_probe").get() as { value: number }).value).toBe(0);
      expect(pid(db)).not.toBe(before);
      expect(db.query("SELECT 1 AS value").get()).toEqual({ value: 1 });
    } finally {
      db.close();
    }
  }, 15_000);

  test("a captured transaction cannot reopen a closed, lost handle", async () => {
    const db = new PgDatabase(url, { timeout: 800 });
    const writer = db.transaction(() => {});
    try {
      db.exec("SET statement_timeout = 0");
      expect(caught(() => db.exec("SELECT pg_sleep(2)")).code).toBe("PG_BRIDGE_TIMEOUT");
      db.close();

      const admin = new PgDatabase(url, { timeout: 1_000 });
      const openWorkers = () => Number((admin.query(
        "SELECT COUNT(*) AS value FROM pg_stat_activity WHERE application_name = ? AND pid <> pg_backend_pid()",
      ).get("chat-room-channeld") as { value: number }).value);
      try {
        // Let the timed-out backend exit before counting replacement workers.
        for (let index = 0; index < 50 && openWorkers() > 0; index++) await sleep(100);
        expect(openWorkers()).toBe(0);

        expect(caught(() => writer.immediate()).message).toBe("PostgreSQL database is closed");
        // A reconnect here would have left a live pg connection under this
        // application name, even though the call itself still throws closed.
        expect(openWorkers()).toBe(0);
      } finally {
        admin.close();
      }
    } finally {
      db.close();
    }
  }, 15_000);

  test("recovers after the backend connection is terminated", async () => {
    const db = new PgDatabase(url, { timeout: 1_000 });
    const admin = new PgDatabase(url, { timeout: 1_000 });
    try {
      const before = pid(db);
      admin.query("SELECT pg_terminate_backend(?) AS ended").get(before);
      admin.close();
      // Let the worker observe the socket loss before the next call.
      await sleep(250);

      let after = 0;
      for (let attempt = 0; attempt < 5 && after === 0; attempt++) {
        try {
          after = pid(db);
        } catch {
          await sleep(100);
        }
      }
      expect(after).not.toBe(0);
      expect(after).not.toBe(before);
      expect(db.query("SELECT 1 AS value").get()).toEqual({ value: 1 });
    } finally {
      db.close();
    }
  }, 20_000);
});
