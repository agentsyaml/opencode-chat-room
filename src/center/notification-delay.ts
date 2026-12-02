import { directlyMentions } from "./mentions.ts";
import type { QueueItem } from "./queue.ts";
import { NOTIFICATION_DELAY_MAX_MS, type ClientSettings } from "../protocol/config.ts";

// Notification pacing for the plugin side: an Agent that was not directly named
// keeps its notification pending for a fixed wait plus a random spread, so one
// send does not start every member's LLM request at the same instant.
export type NotificationDelaySettings = Pick<ClientSettings, "notificationDelayMs" | "notificationJitterMs">;

let configured: NotificationDelaySettings | undefined;

/** Config-file values resolved by the plugin; an env var still wins per field. */
export function configureNotificationDelay(settings: NotificationDelaySettings): void {
  configured = settings;
}

function envMs(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value > NOTIFICATION_DELAY_MAX_MS) {
    throw new Error(`${key} must be an integer from 0 to ${NOTIFICATION_DELAY_MAX_MS}`);
  }
  return value;
}

export function notificationDelaySettings(env: NodeJS.ProcessEnv = process.env): NotificationDelaySettings {
  return {
    notificationDelayMs: envMs(env, "CHAT_ROOM_NOTIFICATION_DELAY_MS") ?? configured?.notificationDelayMs ?? 0,
    notificationJitterMs: envMs(env, "CHAT_ROOM_NOTIFICATION_JITTER_MS") ?? configured?.notificationJitterMs ?? 2000,
  };
}

/** Inclusive wait in [delay, delay + jitter]; a zero jitter means exactly the fixed wait. */
export function sampleNotificationWait(settings: NotificationDelaySettings, random = Math.random): number {
  const offset = settings.notificationJitterMs === 0
    ? 0
    : Math.min(settings.notificationJitterMs, Math.floor(random() * (settings.notificationJitterMs + 1)));
  return settings.notificationDelayMs + offset;
}

// One sampled deadline per pending admission: retries and sweeps reuse it.
const waitUntil = new Map<string, number>();
// Admissions whose prompt already reached a dispatch attempt. An attempt is
// ambiguous, so a later named @ must retry the original prompt, not merge into it.
const attempted = new Set<string>();

export function markNotificationAttempt(admissionID: string): void {
  attempted.add(admissionID);
}

/**
 * True only for a pending admission that sampled a wait here and never reached
 * a dispatch attempt: its merged in-order batch can replace it safely. A pending
 * admission from before a restart has no sampled wait, so it is not mergeable.
 */
export function notificationMergeable(
  pending: { id: string; items: readonly QueueItem[] },
  fit: readonly QueueItem[],
  recipient: string | undefined,
  sessionID: string,
): boolean {
  if (recipient === undefined || !waitUntil.has(pending.id) || attempted.has(pending.id)) return false;
  const fitIDs = new Set(fit.map((item) => item.id).filter((id): id is string => Boolean(id)));
  // A merged batch that would drop a held item belongs to the flush path instead.
  if (!pending.items.every((item) => item.id === undefined || fitIDs.has(item.id))) return false;
  const held = new Set(pending.items.map((item) => item.id).filter((id): id is string => Boolean(id)));
  return fit.some((item) => item.id !== undefined && !held.has(item.id) &&
    directlyMentions(item, recipient, sessionID));
}

function sampledWait(admissionID: string, now: number): { at: number; sampled: boolean } {
  const existing = waitUntil.get(admissionID);
  if (existing !== undefined) return { at: existing, sampled: false };
  const at = now + sampleNotificationWait(notificationDelaySettings());
  if (waitUntil.size >= 1000) {
    const oldest = waitUntil.keys().next().value;
    if (oldest !== undefined) waitUntil.delete(oldest);
  }
  waitUntil.set(admissionID, at);
  return { at, sampled: true };
}

/**
 * undefined sends now. deferAt holds the delivery back. flush means send now
 * and then retry at once: a named @ arrived after the held prefix, so the old
 * prefix flushes in order and the mention must not wait for another trigger.
 */
export type NotificationPacing =
  | { deferAt: number; sampled: boolean }
  | { flush: true }
  | undefined;

/**
 * A named @ in the pending prefix or the fresh delta cancels the wait, so the
 * older queued prefix flushes in order instead of waiting out its sampled time.
 */
export function notificationPacing(
  admission: { id: string; items: readonly QueueItem[] },
  fresh: readonly QueueItem[],
  recipient: string | undefined,
  sessionID: string,
  now = Date.now(),
): NotificationPacing {
  if (recipient === undefined) return undefined;
  const named = (item: QueueItem) => directlyMentions(item, recipient, sessionID);
  const held = new Set(admission.items.map((item) => item.id).filter((id): id is string => Boolean(id)));
  const uncovered = fresh.filter((item) => item.id !== undefined && !held.has(item.id));
  if (uncovered.some(named)) return { flush: true };
  if (admission.items.some(named)) return undefined;
  const wait = sampledWait(admission.id, now);
  return wait.at > now ? { deferAt: wait.at, sampled: wait.sampled } : undefined;
}

export function forgetNotificationWait(admissionID: string): void {
  waitUntil.delete(admissionID);
  attempted.delete(admissionID);
}

const retries = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();

/** A detached retry outside session locks and sweeps; never blocks a named mention. */
export function scheduleNotificationRetry(key: string, at: number, run: () => Promise<unknown>): void {
  const existing = retries.get(key);
  if (existing && existing.at <= at) return;
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    if (retries.get(key)?.at !== at) return;
    retries.delete(key);
    void run().catch(() => {});
  }, Math.max(0, at - Date.now()));
  timer.unref?.();
  retries.set(key, { at, timer });
}

export function stopNotificationRetries(): void {
  for (const { timer } of retries.values()) clearTimeout(timer);
  retries.clear();
}
