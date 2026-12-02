import { randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PgDatabase } from "../state/pg-database.ts";

// One disposable loopback PostgreSQL per run. A separate proxy process holds
// replies back so a bridge timeout and a lost backend are deterministic.
const dockerReady = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 &&
  spawnSync("docker", ["image", "inspect", "postgres:16-alpine"], { stdio: "ignore" }).status === 0;
const proxyPath = fileURLToPath(new URL("./pg-proxy.ts", import.meta.url));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let container = "";
let url = "";
let proxy: { child: ChildProcess; port: number } | undefined;
let proxyURL = "";

function control(command: "reset"): void {
  proxy?.child.stdin?.write(`${command}\n`);
}

// Requests and control lines reach the proxy on different channels, so the
// answer decides when the proxy state is actually in effect.
async function proxyLine(command: "connections" | "arm-begin"): Promise<number> {
  const child = proxy?.child;
  const stdout = child?.stdout;
  const stdin = child?.stdin;
  if (!stdout || !stdin) throw new Error("proxy is not running");
  const prefix = command === "arm-begin" ? "armed " : "connections ";
  return await new Promise<number>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      stdout.off("data", onData);
      reject(new Error(`proxy did not answer ${command}`));
    }, 5_000);
    const onData = (chunk: Buffer) => {
      buffer += String(chunk);
      const line = buffer.split("\n").find((entry) => entry.startsWith(prefix));
      if (!line) return;
      clearTimeout(timer);
      stdout.off("data", onData);
      resolve(Number(line.slice(prefix.length)));
    };
    stdout.on("data", onData);
    stdin.write(`${command}\n`);
  });
}

async function startProxy(targetPort: number): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, [proxyPath, String(targetPort)], { stdio: ["pipe", "pipe", "pipe"] });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("proxy did not report a port")), 10_000);
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += String(chunk);
      const line = buffer.split("\n").find((entry) => entry.startsWith("port "));
      if (!line) return;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      resolve(Number(line.slice(5)));
    };
    child.stdout?.on("data", onData);
    child.once("exit", () => reject(new Error("proxy exited early")));
  });
  return { child, port };
}

function count(id: string): number {
  const direct = new PgDatabase(url);
  try {
    return Number((direct.query("SELECT COUNT(*) AS count FROM recovery_probe WHERE id = ?").get(id) as { count: number }).count);
  } finally {
    direct.close();
  }
}

const skip = dockerReady ? describe : describe.skip;

skip("PostgreSQL bridge recovery", () => {
  beforeAll(async () => {
    const name = `chatroom-pg-recovery-${process.pid}-${Date.now()}`;
    const password = randomBytes(16).toString("hex");
    const created = spawnSync("docker", [
      "run", "-d", "--rm", "--name", name,
      "-e", `POSTGRES_PASSWORD=${password}`,
      "-e", "POSTGRES_DB=chatroom",
      "-p", "127.0.0.1::5432", "postgres:16-alpine",
    ], { encoding: "utf8" });
    if (created.status !== 0) throw new Error(`could not start PostgreSQL: ${created.stderr}`);
    container = name;
    for (let index = 0; index < 120; index++) {
      const ready = spawnSync("docker", ["exec", name, "psql", "-U", "postgres", "-d", "chatroom", "-tAc", "select 1"], { stdio: "ignore" });
      if (ready.status === 0) break;
      await sleep(250);
    }
    const portText = spawnSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).stdout;
    const port = Number(portText.trim().match(/:(\d+)\s*$/m)?.[1] ?? 0);
    if (!port) throw new Error("could not determine the PostgreSQL port");
    url = `postgresql://postgres:${password}@127.0.0.1:${port}/chatroom`;
    const schema = new PgDatabase(url);
    schema.exec("CREATE TABLE recovery_probe(id TEXT PRIMARY KEY)");
    schema.close();
    proxy = await startProxy(port);
    proxyURL = url.replace(`:${port}/`, `:${proxy.port}/`);
  }, 60_000);

  afterAll(async () => {
    proxy?.child.kill("SIGKILL");
    if (container) spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  });

  test("reopens the cached handle after a bridge timeout without replaying the statement", async () => {
    const db = new PgDatabase(proxyURL, { timeout: 1_500 });
    try {
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
      const before = (db.query("SELECT pg_backend_pid() AS pid").get() as { pid: number }).pid;

      // The proxy holds this reply back: PostgreSQL commits the INSERT, this
      // process times out and cannot know whether the write happened.
      const error = (() => {
        try { db.query("INSERT INTO recovery_probe(id) VALUES(?) /*bridge-stall*/").run("timed-out"); }
        catch (caught) { return caught as Error; }
      })();
      expect((error as { code?: string }).code).toBe("PG_BRIDGE_TIMEOUT");
      control("reset");
      await sleep(100);

      // Unknown outcome, never replayed: the row exists exactly once.
      expect(count("timed-out")).toBe(1);
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
      const after = (db.query("SELECT pg_backend_pid() AS pid").get() as { pid: number }).pid;
      expect(after).not.toBe(before);
      db.query("INSERT INTO recovery_probe(id) VALUES(?)").run("after-recovery");
      expect(count("after-recovery")).toBe(1);
      expect(count("timed-out")).toBe(1);
    } finally {
      db.close();
    }
  }, 30_000);

  test("aborts an uncommitted transaction after its body reached the server", async () => {
    const db = new PgDatabase(proxyURL, { timeout: 1_500 });
    const probe = new PgDatabase(url);
    try {
      let entered = 0;
      const error = (() => {
        try {
          db.transaction(() => {
            entered++;
            db.query("INSERT INTO recovery_probe(id) VALUES(?)").run("partial");
            // The INSERT reply already arrived inside the transaction; only
            // this statement's reply is held back, so the body did run.
            db.exec("SELECT 1 /*bridge-stall*/");
          }).immediate();
        } catch (caught) { return caught as Error; }
      })();
      expect(entered).toBe(1);
      expect((error as { code?: string }).code).toBe("PG_BRIDGE_TIMEOUT");
      await sleep(300);
      // The abandoned transaction held the writer lock; the connection that
      // carried it is gone, so a new session takes the lock immediately.
      probe.exec("BEGIN");
      probe.exec("SET LOCAL lock_timeout = '1s'");
      probe.exec("SELECT pg_advisory_xact_lock(hashtext('chat-room-state'))");
      probe.exec("ROLLBACK");
      expect(count("partial")).toBe(0);
      control("reset");
      await sleep(100);
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
      expect(count("partial")).toBe(0);
    } finally {
      probe.close();
      db.close();
    }
  }, 30_000);

  test("never reconnects mid-unwind when the lock setup loses the connection", async () => {
    const db = new PgDatabase(proxyURL, { timeout: 1_500 });
    try {
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
      const before = await proxyLine("connections");
      await proxyLine("arm-begin");
      let entered = 0;
      const error = (() => {
        try { db.transaction(() => { entered++; }).immediate(); }
        catch (caught) { return caught as Error; }
      })();
      expect(entered).toBe(0);
      expect((error as { code?: string }).code).toBe("PG_BRIDGE_TIMEOUT");
      // While the transaction unwound, no replacement session was opened.
      expect(await proxyLine("connections")).toBe(before);
      control("reset");
      await sleep(100);
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
      expect(await proxyLine("connections")).toBe(before + 1);
    } finally {
      db.close();
    }
  }, 30_000);

  test("a closed handle never reopens, even after a loss", async () => {
    const db = new PgDatabase(proxyURL, { timeout: 1_500 });
    expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
    const before = await proxyLine("connections");
    try { db.query("INSERT INTO recovery_probe(id) VALUES(?) /*bridge-stall*/").run("closed-lost"); } catch { /* expected timeout */ }
    db.close();
    control("reset");
    await sleep(100);
    // Both entry points must refuse before any worker or connection starts.
    expect(() => db.query("SELECT 1 AS one").get()).toThrow(/closed/);
    expect(() => db.transaction(() => 1).immediate()).toThrow(/closed/);
    expect(await proxyLine("connections")).toBe(before);
  }, 30_000);

  test("keeps a statement timeout as 57014 and the same connection", () => {
    const db = new PgDatabase(url, { timeout: 3_000 });
    try {
      const before = (db.query("SELECT pg_backend_pid() AS pid").get() as { pid: number }).pid;
      const error = (() => { try { db.exec("SELECT pg_sleep(10)"); } catch (caught) { return caught as Error; } })();
      expect((error as { code?: string }).code).toBe("57014");
      const after = (db.query("SELECT pg_backend_pid() AS pid").get() as { pid: number }).pid;
      expect(after).toBe(before);
      try {
        db.transaction(() => {
          db.query("INSERT INTO recovery_probe(id) VALUES(?)").run("after-57014");
          throw new Error("roll back");
        }).immediate();
      } catch { /* expected */ }
      expect(count("after-57014")).toBe(0);
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
    } finally {
      db.close();
    }
  }, 30_000);

  test("survives a terminated backend and recovers in the same process", async () => {
    const db = new PgDatabase(url, { timeout: 2_000 });
    const killer = new PgDatabase(url);
    try {
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
      killer.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'opencode-chat-room' AND pid <> pg_backend_pid()").all();
      await sleep(400);
      let failures = 0;
      let recovered = false;
      for (let attempt = 0; attempt < 3 && !recovered; attempt++) {
        try { recovered = (db.query("SELECT 1 AS one").get() as { one: number }).one === 1; }
        catch { failures++; }
      }
      expect(recovered).toBe(true);
      expect(failures).toBeLessThanOrEqual(1);
    } finally {
      killer.close();
      db.close();
    }
  }, 30_000);
});
