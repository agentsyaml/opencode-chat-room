import { randomUUID } from "node:crypto";
import type { RuleConfig, RuleTarget } from "./config.ts";
import { PgDatabase } from "./pg/database.ts";
import { initializeChannelSchema } from "./pg/schema.ts";
import { Database, type StateDatabase } from "./pg/sqlite.ts";
import type { IngestEvent } from "./protocol.ts";
import { buildPublishedResult, PUBLISHED_RESULT_PREFIX, type PublishedResultEvent } from "./published.ts";
import { accountKey } from "./stats.ts";
import {
  DELIVERY_STATES,
  TERMINAL_DELIVERY_STATES,
  isTerminalDeliveryState,
  toDelivery,
  toReceipt,
  type CommitResult,
  type CreatedDelivery,
  type DeliveryPatch,
  type DeliveryRow,
  type DeliveryState,
  type PlannedDelivery,
  type RawRow,
  type ReceiptInput,
  type ReceiptRow,
  type SentRecordInput,
} from "./state-rows.ts";

export {
  readChannelStats,
  readChannelStatsFromPostgres,
  type ChannelAccountStats,
  type ChannelStats,
} from "./stats.ts";
export type { PublishedResultEvent } from "./published.ts";
export {
  DELIVERY_STATES,
  TERMINAL_DELIVERY_STATES,
  isTerminalDeliveryState,
};
export type {
  CommitResult,
  CreatedDelivery,
  DeliveryPatch,
  DeliveryRow,
  DeliveryState,
  PlannedDelivery,
  ReceiptInput,
  ReceiptRow,
  SentRecordInput,
};

export interface ChannelState {
  commitIngest(event: IngestEvent): CommitResult;
  /**
   * Commit the event and its outbound plan in one transaction. The plan callback
   * runs only for a new event and receives the stored event with its ingressSeq,
   * so a duplicate never re-plans against changed config.
   */
  commitIngestWithPlan(
    event: IngestEvent,
    plan: (stored: IngestEvent) => PlannedDelivery[],
  ): { result: CommitResult; created: CreatedDelivery[] };
  /** Remove a freshly committed event when a downstream consumer failed. */
  deleteIngestEvent(eventId: string): void;
  enqueueDeliveries(
    triggerEventId: string,
    rule: RuleConfig,
    targets: RuleTarget[],
    payloads: string[],
  ): CreatedDelivery[];
  nextPendingDelivery(accountKey: string, now: number): DeliveryRow | undefined;
  markDelivery(deliveryId: string, state: DeliveryState, patch?: DeliveryPatch): void;
  recordSent(input: SentRecordInput): string;
  pauseAccountDeliveries(accountKey: string, reason: string): number;
  abandonUnconfiguredDeliveries(configuredAccountKeys: string[]): DeliveryRow[];
  resumePausedDeliveries(): number;
  recoverInFlightDeliveries(idempotentAccountKeys: string[]): number;
  recordReceipt(input: ReceiptInput): string;
  recordPublishedResult(delivery: DeliveryRow, receipt?: ReceiptRow): void;
  getPublishedResult(deliveryId: string): PublishedResultEvent | undefined;
  recordEcho(endpoint: string, nativeMessageId: string, logicalMessageId: string, deliveryId?: string): void;
  findEcho(endpoint: string, nativeMessageId: string): string | undefined;
  /** Latest sent provider message for one logical message at one endpoint. */
  findProviderMessage(endpoint: string, logicalMessageId: string): string | undefined;
  getDelivery(deliveryId: string): DeliveryRow | undefined;
  getEvent(eventId: string): IngestEvent | undefined;
  listDeliveries(): DeliveryRow[];
  countEvents(): number;
  listReceipts(deliveryId: string): ReceiptRow[];
  close(): void;
}

function transaction<T>(db: StateDatabase, fn: () => T): T {
  return db.transaction(fn).immediate();
}

// Escape LIKE wildcards so an account key matches as a literal prefix.
function likePrefix(value: string): string {
  return `${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export function openState(path: string): ChannelState {
  const url = process.env.CHAT_ROOM_DATABASE_URL?.trim();
  return createChannelState(url ? new PgDatabase(url) : new Database(path));
}

/** Build a state store over an already-opened backend (used by Postgres tests). */
export function createChannelState(db: StateDatabase): ChannelState {
  initializeChannelSchema(db, { backfillEchoOrder: db instanceof Database });
  let closed = false;

  function getDelivery(deliveryId: string): DeliveryRow | undefined {
    const row = db.prepare("SELECT * FROM channel_deliveries WHERE delivery_id = ?").get(deliveryId) as
      | RawRow
      | undefined;
    return row ? toDelivery(row) : undefined;
  }

  function insertDeliveries(
    triggerEventId: string,
    entries: PlannedDelivery[],
    now: number,
  ): CreatedDelivery[] {
    const created: CreatedDelivery[] = [];
    const insert = db.prepare(
      `INSERT OR IGNORE INTO channel_deliveries
        (delivery_id, event_id, rule_id, rule_version, target, idempotency_key, payload, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    );
    for (const entry of entries) {
      const idempotencyKey = `${triggerEventId}:${entry.ruleId}:${entry.ruleVersion}:0:${entry.target}`;
      const deliveryId = `dlv-${randomUUID()}`;
      const result = insert.run(
        deliveryId,
        triggerEventId,
        entry.ruleId,
        entry.ruleVersion,
        entry.target,
        idempotencyKey,
        entry.payload,
        now,
        now,
      );
      if (Number(result.changes) > 0) {
        created.push({
          deliveryId,
          target: entry.target,
          ruleId: entry.ruleId,
          ruleVersion: entry.ruleVersion,
        });
      }
    }
    return created;
  }

  function commitWithPlan(
    event: IngestEvent,
    plan: (stored: IngestEvent) => PlannedDelivery[],
  ): { result: CommitResult; created: CreatedDelivery[] } {
    return transaction(db, () => {
      const existing = db.prepare("SELECT event_id FROM channel_events WHERE dedup_key = ?").get(
        event.sourceDedupKey,
      ) as RawRow | undefined;
      if (existing) {
        return {
          result: { duplicate: true, existingEventId: String(existing.event_id) } as CommitResult,
          created: [] as CreatedDelivery[],
        };
      }
      const max = db.prepare("SELECT COALESCE(MAX(ingress_seq), 0) AS seq FROM channel_events").get() as RawRow;
      const ingressSeq = event.ingressSeq ?? Number(max.seq) + 1;
      const stored = { ...event, ingressSeq };
      db.prepare(
        `INSERT INTO channel_events (event_id, dedup_key, payload, ingress_seq, committed_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(event.eventId, event.sourceDedupKey, JSON.stringify(stored), ingressSeq, Date.now());
      return {
        result: { duplicate: false, eventId: event.eventId, ingressSeq } as CommitResult,
        created: insertDeliveries(event.eventId, plan(stored), Date.now()),
      };
    });
  }

  return {
    commitIngest(event: IngestEvent): CommitResult {
      return commitWithPlan(event, () => []).result;
    },

    commitIngestWithPlan(event, plan) {
      return commitWithPlan(event, plan);
    },

    deleteIngestEvent(eventId) {
      db.prepare("DELETE FROM channel_events WHERE event_id = ?").run(eventId);
    },

    enqueueDeliveries(triggerEventId, rule, targets, payloads) {
      if (targets.length !== payloads.length) {
        throw new Error("enqueueDeliveries: targets and payloads must have the same length");
      }
      const entries: PlannedDelivery[] = targets.map((target, index) => ({
        ruleId: rule.id,
        ruleVersion: rule.version,
        target: `${target.platform}/${target.account}/${target.room}`,
        payload: payloads[index] ?? "",
      }));
      let created: CreatedDelivery[] = [];
      transaction(db, () => {
        created = insertDeliveries(triggerEventId, entries, Date.now());
      });
      return created;
    },

    nextPendingDelivery(accountKey, now) {
      const prefix = `${accountKey.replace(/\/+$/, "")}/`;
      const row = db.prepare(
        `SELECT * FROM channel_deliveries
         WHERE target LIKE ? ESCAPE '\\'
           AND state IN ('pending', 'retryable', 'rate_limited')
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY created_at ASC, delivery_id ASC
         LIMIT 1`,
      ).get(likePrefix(prefix), now) as RawRow | undefined;
      return row ? toDelivery(row) : undefined;
    },

    markDelivery(deliveryId, state, patch = {}) {
      if (!DELIVERY_STATES.includes(state)) throw new Error(`unknown delivery state: ${state}`);
      const current = getDelivery(deliveryId);
      if (!current) throw new Error(`delivery not found: ${deliveryId}`);
      const terminal = isTerminalDeliveryState(state);
      const nextAttemptAt = patch.nextAttemptAt !== undefined
        ? patch.nextAttemptAt
        : terminal ? null : current.nextAttemptAt;
      db.prepare(
        `UPDATE channel_deliveries
         SET state = ?, attempt_count = ?, next_attempt_at = ?, last_error = ?, provider_message = ?, updated_at = ?
         WHERE delivery_id = ?`,
      ).run(
        state,
        patch.attemptCount ?? current.attemptCount,
        nextAttemptAt,
        patch.lastError !== undefined ? patch.lastError : current.lastError,
        patch.providerMessage !== undefined ? patch.providerMessage : current.providerMessage,
        Date.now(),
        deliveryId,
      );
    },

    recordSent(input) {
      const receiptId = `rcp-${randomUUID()}`;
      const observedAt = input.observedAt ?? Date.now();
      transaction(db, () => {
        // The provider already accepted: mark sent, receipt and echo in one
        // transaction. A DB failure leaves the row in_flight, never re-sent here.
        const updated = db.prepare(
          `UPDATE channel_deliveries
           SET state = 'sent', next_attempt_at = NULL, last_error = NULL, provider_message = ?, updated_at = ?
           WHERE delivery_id = ?`,
        ).run(input.providerMessage, observedAt, input.deliveryId);
        if (Number(updated.changes) === 0) throw new Error(`delivery not found: ${input.deliveryId}`);
        db.prepare(
          `INSERT INTO channel_receipts
            (receipt_id, delivery_id, attempt_id, state, provider_message, detail, observed_at)
           VALUES (?, ?, ?, 'sent', ?, ?, ?)`,
        ).run(
          receiptId,
          input.deliveryId,
          input.attemptId,
          input.providerMessage,
          input.detail ?? null,
          observedAt,
        );
        if (input.echo) {
          db.prepare(
            `INSERT OR IGNORE INTO channel_echoes
              (endpoint, native_message_id, logical_message_id, delivery_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(
            input.echo.endpoint,
            input.echo.nativeMessageId,
            input.echo.logicalMessageId,
            input.deliveryId,
            observedAt,
          );
        }
      });
      return receiptId;
    },

    pauseAccountDeliveries(accountKey, reason) {
      const prefix = `${accountKey.replace(/\/+$/, "")}/`;
      const result = db.prepare(
        `UPDATE channel_deliveries
         SET state = 'paused', next_attempt_at = NULL, last_error = ?, updated_at = ?
         WHERE target LIKE ? ESCAPE '\\'
           AND state IN ('pending', 'retryable', 'rate_limited')`,
      ).run(reason, Date.now(), likePrefix(prefix));
      return Number(result.changes);
    },

    abandonUnconfiguredDeliveries(configuredAccountKeys) {
      const configured = new Set(configuredAccountKeys);
      // Account keys are the first two target segments; filter in JS so the
      // same SQL runs on SQLite and PostgreSQL.
      const rows = (db.prepare(
        `SELECT * FROM channel_deliveries
         WHERE state IN ('pending', 'retryable', 'rate_limited', 'in_flight', 'paused')
         ORDER BY created_at ASC, delivery_id ASC`,
      ).all() as RawRow[]).filter((row) => !configured.has(accountKey(String(row.target))));
      if (rows.length === 0) return [];
      const update = db.prepare(
        `UPDATE channel_deliveries
         SET state = 'unknown', next_attempt_at = NULL, last_error = ?, updated_at = ?
         WHERE delivery_id = ?
           AND state IN ('pending', 'retryable', 'rate_limited', 'in_flight', 'paused')`,
      );
      transaction(db, () => {
        const now = Date.now();
        for (const row of rows) {
          update.run("account is not configured; add it back to retry", now, String(row.delivery_id));
        }
      });
      return rows.map((row) => ({ ...toDelivery(row), state: "unknown" as const }));
    },

    resumePausedDeliveries() {
      const result = db.prepare(
        `UPDATE channel_deliveries
         SET state = 'pending', next_attempt_at = NULL, updated_at = ?
         WHERE state = 'paused'`,
      ).run(Date.now());
      return Number(result.changes);
    },

    recoverInFlightDeliveries(idempotentAccountKeys: string[]): number {
      const idempotent = new Set(idempotentAccountKeys);
      const rows = db.prepare(
        "SELECT delivery_id, target FROM channel_deliveries WHERE state = 'in_flight'",
      ).all() as RawRow[];
      if (!rows.length) return 0;
      const now = Date.now();
      const update = db.prepare(
        `UPDATE channel_deliveries
         SET state = ?, next_attempt_at = NULL,
             last_error = 'recovered stale in_flight after restart', updated_at = ?
         WHERE delivery_id = ? AND state = 'in_flight'`,
      );
      transaction(db, () => {
        for (const row of rows) {
          const state = idempotent.has(accountKey(String(row.target))) ? "pending" : "unknown";
          update.run(state, now, String(row.delivery_id));
        }
      });
      return rows.length;
    },

    recordReceipt(input) {
      const receiptId = `rcp-${randomUUID()}`;
      db.prepare(
        `INSERT INTO channel_receipts
          (receipt_id, delivery_id, attempt_id, state, provider_message, detail, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        receiptId,
        input.deliveryId,
        input.attemptId,
        input.state,
        input.providerMessage ?? null,
        input.detail ?? null,
        input.observedAt ?? Date.now(),
      );
      return receiptId;
    },

    recordPublishedResult(delivery, receipt) {
      const now = Date.now();
      const event = buildPublishedResult(delivery, receipt, now);
      db.prepare(
        `INSERT OR IGNORE INTO channel_events (event_id, dedup_key, payload, ingress_seq, committed_at)
         VALUES (?, ?, ?, NULL, ?)`,
      ).run(event.eventId, event.sourceDedupKey, JSON.stringify(event), now);
    },

    getPublishedResult(deliveryId) {
      const row = db.prepare("SELECT payload FROM channel_events WHERE dedup_key = ?").get(
        `${PUBLISHED_RESULT_PREFIX}${deliveryId}`,
      ) as RawRow | undefined;
      return row ? (JSON.parse(String(row.payload)) as PublishedResultEvent) : undefined;
    },

    recordEcho(endpoint, nativeMessageId, logicalMessageId, deliveryId) {
      db.prepare(
        `INSERT OR IGNORE INTO channel_echoes
          (endpoint, native_message_id, logical_message_id, delivery_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(endpoint, nativeMessageId, logicalMessageId, deliveryId ?? null, Date.now());
    },

    findEcho(endpoint, nativeMessageId) {
      const row = db.prepare(
        "SELECT logical_message_id FROM channel_echoes WHERE endpoint = ? AND native_message_id = ?",
      ).get(endpoint, nativeMessageId) as RawRow | undefined;
      return row ? String(row.logical_message_id) : undefined;
    },

    findProviderMessage(endpoint, logicalMessageId) {
      const row = db.prepare(
        `SELECT native_message_id FROM channel_echoes
         WHERE endpoint = ? AND logical_message_id = ? AND delivery_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
      ).get(endpoint, logicalMessageId) as RawRow | undefined;
      return row ? String(row.native_message_id) : undefined;
    },

    getDelivery,

    getEvent(eventId) {
      const row = db.prepare("SELECT payload FROM channel_events WHERE event_id = ?").get(eventId) as
        | RawRow
        | undefined;
      return row ? (JSON.parse(String(row.payload)) as IngestEvent) : undefined;
    },

    listDeliveries() {
      return (db.prepare(
        "SELECT * FROM channel_deliveries ORDER BY created_at ASC, delivery_id ASC",
      ).all() as RawRow[]).map(toDelivery);
    },

    listReceipts(deliveryId) {
      return (db.prepare(
        "SELECT * FROM channel_receipts WHERE delivery_id = ? ORDER BY observed_at ASC, receipt_id ASC",
      ).all(deliveryId) as RawRow[]).map(toReceipt);
    },

    countEvents() {
      // Ingest events only; published results are reported by readChannelStats.
      const row = db.prepare(
        "SELECT COUNT(*) AS count FROM channel_events WHERE dedup_key NOT LIKE ?",
      ).get(`${PUBLISHED_RESULT_PREFIX}%`) as RawRow;
      return Number(row.count);
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}