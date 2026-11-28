import { existsSync } from "node:fs";
import { PgDatabase } from "./database.ts";
import { initializeChannelSchema } from "./schema.ts";
import { Database, type SQLQueryBindings, type StateDatabase } from "./sqlite.ts";

// One-shot SQLite -> PostgreSQL copy for Channel D. Stop the relay host first:
// this takes a SQLite write lock, but nothing blocks a running PostgreSQL writer.
// Rollback is unsetting CHAT_ROOM_DATABASE_URL; the SQLite file is never modified.

export type MigrationReport = { tables: Array<{ table: string; rows: number }> };

const TABLES = ["channel_events", "channel_deliveries", "channel_receipts", "channel_echoes"] as const;

const COLUMNS: Record<(typeof TABLES)[number], string[]> = {
  channel_events: ["event_id", "dedup_key", "payload", "ingress_seq", "committed_at"],
  channel_deliveries: [
    "delivery_id", "event_id", "rule_id", "rule_version", "target", "idempotency_key", "payload",
    "state", "attempt_count", "next_attempt_at", "last_error", "provider_message", "created_at", "updated_at",
  ],
  channel_receipts: [
    "receipt_id", "delivery_id", "attempt_id", "state", "provider_message", "detail", "observed_at",
  ],
  channel_echoes: ["endpoint", "native_message_id", "logical_message_id", "delivery_id", "created_at"],
};

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

function rowCount(db: StateDatabase, table: string): number {
  const row = db.query(`SELECT COUNT(*) AS count FROM ${quote(table)}`).get() as { count: unknown };
  return Number(row.count);
}

function hasTable(db: StateDatabase, table: string): boolean {
  return (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: unknown }>)
    .some((row) => String(row.name) === table);
}

function assertEmptyTarget(target: PgDatabase): void {
  const tables = target.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()",
  ).all() as Array<{ table_name: string }>;
  const nonEmpty: string[] = [];
  for (const { table_name: table } of tables) {
    const count = rowCount(target, table);
    if (count > 0) nonEmpty.push(`${table} (${count})`);
  }
  if (nonEmpty.length > 0) {
    throw new Error(`target database is not empty: ${nonEmpty.join(", ")}; migrate into a fresh database`);
  }
}

function maxValue(db: StateDatabase, table: string, column: string, binary = false): unknown {
  const expression = binary ? `${quote(column)} COLLATE "C"` : quote(column);
  const row = db.query(`SELECT MAX(${expression}) AS value FROM ${quote(table)}`).get() as { value: unknown };
  return row.value ?? null;
}

function assertMaxima(source: StateDatabase, target: StateDatabase): void {
  const maxColumns: Record<(typeof TABLES)[number], string> = {
    channel_events: "event_id",
    channel_deliveries: "delivery_id",
    channel_receipts: "receipt_id",
    channel_echoes: "native_message_id",
  };
  for (const table of TABLES) {
    const column = maxColumns[table];
    const expected = maxValue(source, table, column);
    const actual = maxValue(target, table, column, true);
    if (String(expected) !== String(actual)) {
      throw new Error(`max ${column} mismatch for ${table}: source ${String(expected)}, target ${String(actual)}`);
    }
  }
  const sourceSeq = maxValue(source, "channel_events", "ingress_seq");
  const targetSeq = maxValue(target, "channel_events", "ingress_seq");
  if (String(sourceSeq) !== String(targetSeq)) {
    throw new Error(`max ingress_seq mismatch: source ${String(sourceSeq)}, target ${String(targetSeq)}`);
  }
}

function copyTable(
  source: StateDatabase,
  target: StateDatabase,
  table: string,
  columns: string[],
  select: string,
): number {
  const rows = source.query(`SELECT ${select} FROM ${quote(table)}`).all() as Array<Record<string, unknown>>;
  const insert = target.query(
    `INSERT INTO ${quote(table)} (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
  );
  for (const row of rows) {
    insert.run(...(columns.map((column) => row[column]) as SQLQueryBindings[]));
  }
  return rows.length;
}

/**
 * Copy the four channel tables into an empty PostgreSQL database, preserving
 * ids and ingress_seq. Throws before writing if the target holds any rows.
 */
export function migrateToPostgres(sqlitePath: string, url: string): MigrationReport {
  if (!url.trim()) throw new Error("PostgreSQL URL is required");
  if (!existsSync(sqlitePath)) throw new Error(`SQLite state database not found: ${sqlitePath}`);
  const source = new Database(sqlitePath);
  let target: PgDatabase | undefined;
  try {
    target = new PgDatabase(url);
    const destination = target;
    for (const table of TABLES) {
      if (!hasTable(source, table)) throw new Error(`SQLite channel state not found: ${sqlitePath}`);
    }
    assertEmptyTarget(destination);
    initializeChannelSchema(destination);

    const echoHasCreatedAt = (source.query("PRAGMA table_info(channel_echoes)").all() as Array<{ name: unknown }>)
      .some((column) => column.name === "created_at");
    // Legacy rows predate created_at. rowid preserves their insertion order and
    // stays below epoch timestamps written after the upgrade.
    const echoTimestamp = echoHasCreatedAt
      ? "CASE WHEN created_at IS NULL OR created_at = 0 THEN rowid ELSE created_at END"
      : "rowid";
    const echoColumns = COLUMNS.channel_echoes.filter((column) => column !== "created_at");
    const copies: Array<{ table: string; rows: number }> = [];

    source.transaction(() => {
      destination.transaction(() => {
        for (const table of TABLES) {
          const columns = COLUMNS[table];
          const select = table === "channel_echoes"
            ? `${echoColumns.join(",")}, ${echoTimestamp} AS created_at`
            : columns.join(",");
          const expected = rowCount(source, table);
          const rows = copyTable(source, destination, table, columns, select);
          const actual = rowCount(destination, table);
          if (rows !== expected || actual !== expected) {
            throw new Error(`row count mismatch for ${table}: source ${expected}, copied ${rows}, target ${actual}`);
          }
          copies.push({ table, rows });
        }
        assertMaxima(source, destination);
        return copies;
      }).immediate();
    }).immediate();

    return { tables: copies };
  } finally {
    source.close();
    target?.close();
  }
}