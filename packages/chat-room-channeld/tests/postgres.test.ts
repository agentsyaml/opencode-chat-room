import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { RuleConfig, RuleTarget } from "../src/config.ts";
import { PgDatabase } from "../src/pg/database.ts";
import { migrateToPostgres } from "../src/pg/migrate.ts";
import type { IngestEvent } from "../src/protocol.ts";
import {
  createChannelState,
  openState,
  readChannelStats,
  readChannelStatsFromPostgres,
  type ChannelState,
} from "../src/state.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const dockerReady = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 &&
  spawnSync("docker", ["image", "inspect", "postgres:16-alpine"], { stdio: "ignore" }).status === 0;
if (!dockerReady) {
  console.warn("PostgreSQL state test skipped: docker or the postgres:16-alpine image is unavailable");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let root = "";
let container = "";
let url = "";
let password = "";

function tempFile(name: string): string {
  return path.join(root, name);
}

function event(eventId = "evt-1", sourceDedupKey = "dedup-1"): IngestEvent {
  return {
    schemaVersion: 1,
    eventId,
    kind: "message.created",
    source: { platform: "mock", accountId: "a", roomId: "in" },
    actor: { platform: "mock", identityNamespace: "mock", nativeUserId: "u1" },
    sourceDedupKey,
    receivedAt: "2026-01-01T00:00:00.000Z",
    content: { text: "hello" },
  };
}

const RULE: RuleConfig = {
  id: "relay",
  version: 1,
  from: { platform: "mock", account: "a", room: "in" },
  transforms: [],
  to: [{ platform: "mock", account: "b", room: "out" }],
  onMissingParent: "quote_or_unthreaded",
  onUnsupported: "text_with_notice",
};

const target = (account: string): RuleTarget => ({ platform: "mock", account, room: "out" });

function resetSchema(): void {
  const db = new PgDatabase(url);
  try {
    db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  } finally {
    db.close();
  }
}

function runScenario(state: ChannelState): Record<string, unknown> {
  const first = state.commitIngest(event());
  const duplicate = state.commitIngest(event("evt-2", "dedup-1"));
  const created = state.enqueueDeliveries("evt-1", RULE, [target("b")], ["payload"]);
  const repeated = state.enqueueDeliveries("evt-1", RULE, [target("b")], ["payload"]);
  const pending = state.nextPendingDelivery("mock/b", Date.now() + 60_000);
  const deliveryId = created[0]!.deliveryId;
  state.markDelivery(deliveryId, "in_flight", { attemptCount: 1 });
  const recovered = state.recoverInFlightDeliveries(["mock/b"]);
  state.recordSent({
    deliveryId,
    attemptId: "attempt-1",
    providerMessage: "native-1",
    observedAt: 1_000,
    echo: { endpoint: "mock", nativeMessageId: "native-1", logicalMessageId: "logical-1" },
  });
  state.markDelivery(deliveryId, "sent", { attemptCount: 1, providerMessage: "native-1" });
  const delivery = state.getDelivery(deliveryId)!;
  const receipts = state.listReceipts(deliveryId);
  state.recordPublishedResult(delivery, receipts[0]);
  state.recordEcho("mock", "native-2", "logical-1", deliveryId);
  const queued = state.enqueueDeliveries("evt-1", RULE, [target("c")], ["payload"])[0]!;
  state.markDelivery(queued.deliveryId, "retryable", { attemptCount: 1, nextAttemptAt: Date.now() + 60_000 });
  const published = state.getPublishedResult(deliveryId);
  return {
    first: first.duplicate ? null : first.ingressSeq,
    duplicate,
    created: created.length,
    repeated: repeated.length,
    pending: pending?.target,
    recovered,
    receipts: receipts.length,
    echo: state.findEcho("mock", "native-1"),
    provider: state.findProviderMessage("mock", "logical-1"),
    published: published?.kind,
    events: state.countEvents(),
    deliveries: state.listDeliveries().length,
    queueDepth: state.nextPendingDelivery("mock/c", Date.now() + 120_000) ? 1 : 0,
  };
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: PACKAGE_ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
}

async function runCrashFixture(statePath: string): Promise<{ eventId: string; deliveryId: string; signal: string | null }> {
  const fixture = fileURLToPath(new URL("./fixtures/crash-once.ts", import.meta.url));
  const child = spawn(process.execPath, [fixture, statePath], {
    cwd: PACKAGE_ROOT,
    env: { ...process.env, CHAT_ROOM_DATABASE_URL: url },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => { stdout += chunk; });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  const signal = await new Promise<string | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (_code, exitSignal) => resolve(exitSignal));
  });
  if (signal !== "SIGKILL") throw new Error(`crash fixture did not SIGKILL itself: ${stderr || stdout}`);
  return { ...(JSON.parse(stdout.trim()) as { eventId: string; deliveryId: string }), signal };
}

const postgresSuite = dockerReady ? describe : describe.skip;

postgresSuite("PostgreSQL channel state", () => {
  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), "channeld-pg-test-"));
    const name = `channeld-pg-test-${process.pid}-${Date.now()}`;
    password = randomBytes(16).toString("hex");
    const database = `channeld_${randomBytes(4).toString("hex")}`;
    const created = spawnSync("docker", [
      "run", "-d", "--rm", "--name", name,
      "-e", `POSTGRES_PASSWORD=${password}`,
      "-e", `POSTGRES_DB=${database}`,
      "-p", "127.0.0.1::5432", "postgres:16-alpine",
    ], { encoding: "utf8" });
    if (created.status !== 0) throw new Error(`could not start PostgreSQL test container: ${created.stderr}`);
    container = name;
    for (let index = 0; index < 120; index++) {
      const ready = spawnSync("docker", ["exec", name, "psql", "-U", "postgres", "-d", database, "-tAc", "select 1"], { stdio: "ignore" });
      if (ready.status === 0) break;
      await sleep(250);
    }
    const portText = spawnSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).stdout;
    const port = Number(portText.trim().match(/:(\d+)\s*$/m)?.[1] ?? 0);
    if (!port) throw new Error("could not determine the PostgreSQL test container port");
    url = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}`;
  }, 60_000);

  afterAll(() => {
    if (container) spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("runs the same scenario on SQLite and PostgreSQL and reports matching stats", () => {
    resetSchema();
    const file = tempFile("parity.sqlite");
    const sqlite = openState(file);
    const sqliteResult = runScenario(sqlite);
    sqlite.close();

    const postgres = createChannelState(new PgDatabase(url));
    const postgresResult = runScenario(postgres);
    postgres.close();
    expect(postgresResult).toEqual(sqliteResult);
    expect(postgresResult).toMatchObject({
      duplicate: { duplicate: true, existingEventId: "evt-1" },
      created: 1,
      repeated: 0,
      pending: "mock/b/out",
      recovered: 1,
      echo: "logical-1",
      published: "result.published",
      events: 1,
      deliveries: 2,
      queueDepth: 1,
    });

    const now = Date.now();
    const sqliteStats = readChannelStats(file, now);
    const postgresStats = readChannelStatsFromPostgres(url, now);
    expect(postgresStats.events).toBe(sqliteStats.events);
    expect(postgresStats.publishedResults).toBe(sqliteStats.publishedResults);
    expect(postgresStats.eventsWithoutDeliveries).toBe(sqliteStats.eventsWithoutDeliveries);
    expect(postgresStats.deliveries).toEqual(sqliteStats.deliveries);
    expect(postgresStats.queueDepth).toBe(sqliteStats.queueDepth);
    const accountShape = (stats: typeof sqliteStats) =>
      stats.accounts.map(({ oldestBacklogAt: _oldest, ...rest }) => rest);
    expect(accountShape(postgresStats)).toEqual(accountShape(sqliteStats));

    const config = tempFile("channeld.yml");
    writeFileSync(config, [
      `stateFile: ${tempFile("missing.sqlite")}`,
      "accounts:",
      "  - id: b",
      "    platform: mock",
      "    adapter: { command: [\"node\", \"mock.js\"] }",
      "rules: []",
    ].join("\n"));
    const status = runCli(["status", "--config", config], { CHAT_ROOM_DATABASE_URL: url });
    expect(status.status).toBe(0);
    expect(JSON.parse(String(status.stdout)).queueDepth).toBe(postgresStats.queueDepth);
    expect(String(status.stdout) + String(status.stderr)).not.toContain(password);
  });

  test("recovers in-flight deliveries across a close and reopen", () => {
    resetSchema();
    let state = createChannelState(new PgDatabase(url));
    state.commitIngest(event());
    const created = state.enqueueDeliveries("evt-1", RULE, [target("b")], ["payload"])[0]!;
    state.markDelivery(created.deliveryId, "in_flight", { attemptCount: 1 });
    state.close();

    state = createChannelState(new PgDatabase(url));
    expect(state.recoverInFlightDeliveries(["mock/b"])).toBe(1);
    expect(state.getDelivery(created.deliveryId)?.state).toBe("pending");
    expect(state.nextPendingDelivery("mock/b", Date.now() + 60_000)?.deliveryId).toBe(created.deliveryId);
    state.close();
  });

  test("recovers a SIGKILLed writer without duplicating the event or delivery", async () => {
    resetSchema();
    const crashed = await runCrashFixture(tempFile("crash.sqlite"));
    expect(crashed.signal).toBe("SIGKILL");

    const state = createChannelState(new PgDatabase(url));
    expect(state.countEvents()).toBe(1);
    expect(state.getEvent(crashed.eventId)?.eventId).toBe(crashed.eventId);
    expect(state.listDeliveries()).toHaveLength(1);
    expect(state.getDelivery(crashed.deliveryId)?.state).toBe("pending");

    const now = Date.now() + 60_000;
    expect(state.nextPendingDelivery("mock/b", now)?.deliveryId).toBe(crashed.deliveryId);
    state.markDelivery(crashed.deliveryId, "sent", { attemptCount: 1, providerMessage: "recovered" });
    expect(state.nextPendingDelivery("mock/b", now)).toBeUndefined();
    expect(state.getDelivery(crashed.deliveryId)?.state).toBe("sent");
    state.close();
  });

  test("suppresses duplicate inbound events and their deliveries", () => {
    resetSchema();
    const state = createChannelState(new PgDatabase(url));
    const first = state.commitIngest(event("evt-dup", "dedup-dup"));
    const second = state.commitIngest(event("evt-dup-second", "dedup-dup"));
    expect(first).toEqual({ duplicate: false, eventId: "evt-dup", ingressSeq: 1 });
    expect(second).toEqual({ duplicate: true, existingEventId: "evt-dup" });
    expect(state.countEvents()).toBe(1);
    expect(state.getEvent("evt-dup-second")).toBeUndefined();

    const created = state.enqueueDeliveries("evt-dup", RULE, [target("b")], ["payload"]);
    const repeated = state.enqueueDeliveries("evt-dup", RULE, [target("b")], ["payload"]);
    expect(created).toHaveLength(1);
    expect(repeated).toHaveLength(0);
    expect(state.listDeliveries()).toHaveLength(1);
    state.close();
  });

  test("migrates a populated SQLite file, refuses a non-empty target, and keeps rollback", () => {
    resetSchema();
    const file = tempFile("migration.sqlite");
    const source = openState(file);
    source.commitIngest(event());
    source.commitIngest(event("evt-2", "dedup-2"));
    const first = source.enqueueDeliveries("evt-1", RULE, [target("b")], ["payload"])[0]!;
    const second = source.enqueueDeliveries("evt-1", { ...RULE, id: "relay-two" }, [target("c")], ["payload"])[0]!;
    source.recordSent({
      deliveryId: first.deliveryId,
      attemptId: "attempt-1",
      providerMessage: "native-1",
      echo: { endpoint: "mock", nativeMessageId: "native-1", logicalMessageId: "logical-1" },
    });
    source.recordReceipt({ deliveryId: second.deliveryId, attemptId: "attempt-2", state: "retryable", detail: "later" });
    source.markDelivery(first.deliveryId, "sent", { attemptCount: 1, providerMessage: "native-1" });
    const delivery = source.getDelivery(first.deliveryId)!;
    source.recordPublishedResult(delivery, source.listReceipts(first.deliveryId)[0]);
    const sourceDeliveries = source.listDeliveries();
    const sourceReceipts = source.listReceipts(first.deliveryId);
    source.close();
    const sourceStats = readChannelStats(file);

    const migrated = runCli(["migrate", "--state", file, "--to-postgres", url]);
    expect(migrated.status).toBe(0);
    const report = JSON.parse(String(migrated.stdout)) as { tables: Array<{ table: string; rows: number }> };
    expect(report.tables.map((entry) => entry.table)).toEqual([
      "channel_events", "channel_deliveries", "channel_receipts", "channel_echoes",
    ]);
    expect(Object.fromEntries(report.tables.map((entry) => [entry.table, entry.rows]))).toEqual({
      channel_events: 3,
      channel_deliveries: 2,
      channel_receipts: 2,
      channel_echoes: 1,
    });

    const postgres = createChannelState(new PgDatabase(url));
    expect(postgres.listDeliveries()).toEqual(sourceDeliveries);
    expect(postgres.listReceipts(first.deliveryId)).toEqual(sourceReceipts);
    expect(postgres.findEcho("mock", "native-1")).toBe("logical-1");
    expect(postgres.findProviderMessage("mock", "logical-1")).toBe("native-1");
    expect(postgres.getEvent("evt-1")).toMatchObject({ eventId: "evt-1", ingressSeq: 1 });
    expect(postgres.getPublishedResult(first.deliveryId)?.deliveryId).toBe(first.deliveryId);
    postgres.close();

    const postgresStats = readChannelStatsFromPostgres(url);
    expect(postgresStats.events).toBe(sourceStats.events);
    expect(postgresStats.publishedResults).toBe(sourceStats.publishedResults);
    expect(postgresStats.eventsWithoutDeliveries).toBe(sourceStats.eventsWithoutDeliveries);
    expect(postgresStats.deliveries).toEqual(sourceStats.deliveries);
    expect(postgresStats.queueDepth).toBe(sourceStats.queueDepth);

    const sqliteCheck = new DatabaseSync(file);
    const postgresCheck = new PgDatabase(url);
    const maxColumns: Array<[string, string]> = [
      ["channel_events", "event_id"],
      ["channel_deliveries", "delivery_id"],
      ["channel_receipts", "receipt_id"],
      ["channel_echoes", "native_message_id"],
    ];
    for (const [table, column] of maxColumns) {
      const sourceMax = sqliteCheck.prepare(`SELECT MAX(${column}) AS value FROM ${table}`).get() as { value: unknown };
      const targetMax = postgresCheck.query(`SELECT MAX(${column} COLLATE "C") AS value FROM ${table}`).get() as { value: unknown };
      expect(String(targetMax.value)).toBe(String(sourceMax.value));
    }
    const sourceSeq = sqliteCheck.prepare("SELECT MAX(ingress_seq) AS value FROM channel_events").get() as { value: unknown };
    const targetSeq = postgresCheck.query("SELECT MAX(ingress_seq) AS value FROM channel_events").get() as { value: unknown };
    expect(String(targetSeq.value)).toBe(String(sourceSeq.value));
    sqliteCheck.close();
    postgresCheck.close();

    expect(() => migrateToPostgres(file, url)).toThrow(/target database is not empty/);
    expect(readChannelStats(file).queueDepth).toBe(sourceStats.queueDepth);
  });

  test("migrates legacy echo order from SQLite rowids", () => {
    resetSchema();
    const file = tempFile("legacy-echoes.sqlite");
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE channel_echoes (
      endpoint TEXT NOT NULL,
      native_message_id TEXT NOT NULL,
      logical_message_id TEXT NOT NULL,
      delivery_id TEXT,
      PRIMARY KEY (endpoint, native_message_id)
    )`);
    legacy.close();

    let state = openState(file);
    state.commitIngest(event());
    const delivery = state.enqueueDeliveries("evt-1", RULE, [target("b")], ["payload"])[0]!;
    state.close();

    // Legacy rows predate created_at; the upgrade leaves them at 0.
    const seed = new DatabaseSync(file);
    const insert = seed.prepare(
      "INSERT INTO channel_echoes (endpoint, native_message_id, logical_message_id, delivery_id) VALUES (?, ?, ?, ?)",
    );
    insert.run("mock", "legacy-1", "legacy-room", delivery.deliveryId);
    insert.run("mock", "legacy-2", "legacy-room", delivery.deliveryId);
    seed.close();

    state = openState(file);
    state.recordSent({
      deliveryId: delivery.deliveryId,
      attemptId: "attempt-new",
      providerMessage: "native-new",
      echo: { endpoint: "mock", nativeMessageId: "native-new", logicalMessageId: "legacy-room" },
    });
    state.close();

    const source = new DatabaseSync(file);
    const sourceOrder = (source.prepare(
      `SELECT native_message_id FROM channel_echoes
       WHERE endpoint = 'mock' AND logical_message_id = 'legacy-room' ORDER BY rowid ASC`,
    ).all() as Array<{ native_message_id: string }>).map((row) => row.native_message_id);
    source.close();
    expect(sourceOrder).toEqual(["legacy-1", "legacy-2", "native-new"]);

    migrateToPostgres(file, url);

    const migrated = new PgDatabase(url);
    const targetRows = migrated.query(
      `SELECT native_message_id, created_at FROM channel_echoes
       WHERE endpoint = ? AND logical_message_id = ? ORDER BY created_at ASC, native_message_id ASC`,
    ).all("mock", "legacy-room") as Array<{ native_message_id: string; created_at: number }>;
    expect(targetRows.map((row) => row.native_message_id)).toEqual(sourceOrder);
    expect(targetRows.slice(0, 2).every((row) => Number(row.created_at) > 0)).toBe(true);
    expect(Number(targetRows[0]!.created_at)).toBeLessThan(Number(targetRows[2]!.created_at));
    migrated.close();

    const postgres = createChannelState(new PgDatabase(url));
    expect(postgres.findProviderMessage("mock", "legacy-room")).toBe("native-new");
    postgres.close();
  });
});
