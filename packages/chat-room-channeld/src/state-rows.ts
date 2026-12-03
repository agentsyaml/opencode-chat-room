// Row shapes and mappers shared by the Channel D state store.

export const DELIVERY_STATES = [
  "pending",
  "in_flight",
  "sent",
  "retryable",
  "rate_limited",
  "permanent",
  "unsupported",
  "unknown",
  "exhausted",
  "paused",
] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

export const TERMINAL_DELIVERY_STATES: readonly DeliveryState[] = [
  "sent",
  "permanent",
  "unsupported",
  "exhausted",
  "unknown",
];

export function isTerminalDeliveryState(state: DeliveryState): boolean {
  return TERMINAL_DELIVERY_STATES.includes(state);
}

export interface DeliveryPatch {
  attemptCount?: number;
  nextAttemptAt?: number | null;
  lastError?: string | null;
  providerMessage?: string | null;
}

export interface DeliveryRow {
  deliveryId: string;
  eventId: string;
  ruleId: string;
  ruleVersion: number;
  target: string;
  idempotencyKey: string;
  payload: string;
  state: DeliveryState;
  attemptCount: number;
  nextAttemptAt: number | null;
  lastError: string | null;
  providerMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ReceiptRow {
  receiptId: string;
  deliveryId: string;
  attemptId: string;
  state: string;
  providerMessage: string | null;
  detail: string | null;
  observedAt: number;
}

export interface SentRecordInput {
  deliveryId: string;
  attemptId: string;
  providerMessage: string | null;
  detail?: string | null;
  observedAt?: number;
  echo?: { endpoint: string; nativeMessageId: string; logicalMessageId: string };
}

export interface ReceiptInput {
  deliveryId: string;
  attemptId: string;
  state: string;
  providerMessage?: string | null;
  detail?: string | null;
  observedAt?: number;
}

export type CommitResult =
  | { duplicate: true; existingEventId: string }
  | { duplicate: false; eventId: string; ingressSeq: number };

/** One authorized outbound delivery, frozen before the ingest transaction. */
export interface PlannedDelivery {
  ruleId: string;
  ruleVersion: number;
  target: string;
  payload: string;
}

export interface CreatedDelivery {
  deliveryId: string;
  target: string;
  ruleId: string;
  ruleVersion: number;
}

export type RawRow = Record<string, unknown>;

export function toDelivery(row: RawRow): DeliveryRow {
  return {
    deliveryId: String(row.delivery_id),
    eventId: String(row.event_id),
    ruleId: String(row.rule_id),
    ruleVersion: Number(row.rule_version),
    target: String(row.target),
    idempotencyKey: String(row.idempotency_key),
    payload: String(row.payload),
    state: String(row.state) as DeliveryState,
    attemptCount: Number(row.attempt_count),
    nextAttemptAt: row.next_attempt_at === null ? null : Number(row.next_attempt_at),
    lastError: row.last_error === null ? null : String(row.last_error),
    providerMessage: row.provider_message === null ? null : String(row.provider_message),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function toReceipt(row: RawRow): ReceiptRow {
  return {
    receiptId: String(row.receipt_id),
    deliveryId: String(row.delivery_id),
    attemptId: String(row.attempt_id),
    state: String(row.state),
    providerMessage: row.provider_message === null ? null : String(row.provider_message),
    detail: row.detail === null ? null : String(row.detail),
    observedAt: Number(row.observed_at),
  };
}
