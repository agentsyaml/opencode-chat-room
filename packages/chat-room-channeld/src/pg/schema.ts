import type { StateDatabase } from "./sqlite.ts";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS channel_events (
  event_id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  ingress_seq INTEGER,
  committed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL,
  target TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error TEXT,
  provider_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_receipts (
  receipt_id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  state TEXT NOT NULL,
  provider_message TEXT,
  detail TEXT,
  observed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_echoes (
  endpoint TEXT NOT NULL,
  native_message_id TEXT NOT NULL,
  logical_message_id TEXT NOT NULL,
  delivery_id TEXT,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (endpoint, native_message_id)
);
`;

/** Create tables, add missing columns, and backfill legacy echo order from rowid. */
export function initializeChannelSchema(
  db: StateDatabase,
  options: { backfillEchoOrder?: boolean } = {},
): void {
  db.exec(SCHEMA);
  const columns = db.query("PRAGMA table_info(channel_echoes)").all() as Array<{ name?: unknown }>;
  if (!columns.some((column) => column.name === "created_at")) {
    db.exec("ALTER TABLE channel_echoes ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
  }
  if (options.backfillEchoOrder) {
    // Legacy rows predate created_at; rowid keeps their original insertion order.
    db.exec("UPDATE channel_echoes SET created_at = rowid WHERE created_at = 0");
  }
}