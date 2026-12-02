import os from "node:os";
import {
  formatNotificationLines,
  formatServeWakePrompt,
} from "../state/store.ts";
import { explicitlyAddresses } from "./mentions.ts";
import { withMessageIds } from "./message-ids.ts";
import { notificationPrefix } from "./notification-budget.ts";
import {
  clearPendingAdmission,
  getOrCreatePendingAdmission,
  markPendingAdmissionAdmitted,
  pendingAdmission,
  prunePendingAdmission,
  rejectPendingAdmission,
  type PendingAdmission,
  type QueueItem,
} from "./queue.ts";
import { markQueued, request, type CenterOpts } from "./center-client.ts";
import { pushItemsToSession, serializeSessionPush, type InboxItem } from "./center-inbox.ts";
import { forgetNotificationWait, markNotificationAttempt, notificationPacing, scheduleNotificationRetry } from "./notification-delay.ts";
import { sendAsyncNotification, sendQueue, type QueueTransport } from "./queue-transport.ts";

const checking = new WeakSet<QueueTransport>();
// One-session wake retries that arrived while a sweep was in flight. Each keeps
// its own eligible set, so a retry for one recipient never widens another's.
const wakeRetries = new WeakMap<QueueTransport, Set<string>>();
const wakeRetryKeys = new WeakMap<QueueTransport, string>();
let wakeRetryKeySeq = 0;

function wakeRetryKey(transport: QueueTransport): string {
  const key = wakeRetryKeys.get(transport) ?? `center-wake:${wakeRetryKeySeq++}`;
  wakeRetryKeys.set(transport, key);
  return key;
}

function wakeSessionRetry(
  opts: CenterOpts, transport: QueueTransport, serveUrl: string, sessionID: string,
): Promise<void> {
  if (checking.has(transport)) {
    const ids = wakeRetries.get(transport) ?? new Set<string>();
    ids.add(sessionID);
    wakeRetries.set(transport, ids);
    return Promise.resolve();
  }
  return wakeSessions(opts, transport, serveUrl, new Set([sessionID]));
}

function scheduleWakeDrain(opts: CenterOpts, transport: QueueTransport, serveUrl: string): void {
  if (!wakeRetries.get(transport)?.size) return;
  scheduleNotificationRetry(wakeRetryKey(transport), Date.now(), async () => {
    const ids = wakeRetries.get(transport);
    wakeRetries.delete(transport);
    if (!ids) return;
    for (const sessionID of ids) await wakeSessionRetry(opts, transport, serveUrl, sessionID);
  });
}

async function wakeViaServe(
  serveUrl: string,
  sessionID: string,
  roomId: string,
  opts: CenterOpts,
  transport: QueueTransport,
  admission: PendingAdmission,
  delta: readonly QueueItem[],
  roomName: string,
  expectedHost: string | undefined,
  expectedDirectory: string | undefined,
  expectedRoomKind: "group" | "direct",
): Promise<boolean> {
  try {
    const response = await fetch(`${opts.center}/wake-claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
      body: JSON.stringify({ sessionID }),
      signal: AbortSignal.timeout(10_000),
    });
    const claim = await response.json().catch(() => ({})) as { ok?: boolean };
    if (!claim.ok) return false;
  } catch {
    return false;
  }
  const registry = await request(opts, `/rooms/${encodeURIComponent(roomId)}/registry`, "GET") as Record<string, {
    protocol?: "v1" | "v2"; receiverOwnerID?: string; lastReadTs?: number; lastQueuedTs?: number;
    name?: string; roomKind?: "group" | "direct"; host?: string; directory?: string;
  }>;
  const current = registry[sessionID];
  const cutoff = Math.max(current?.lastReadTs ?? 0, current?.lastQueuedTs ?? 0);
  const freshAdmission = prunePendingAdmission(sessionID, roomId, cutoff, (items) => {
    const { lines, capped } = formatNotificationLines(items);
    return { prompt: formatServeWakePrompt(roomName, roomId, lines), capped };
  });
  if (!current || (current.protocol ?? "v1") !== (transport.protocol ?? "v1") ||
    (transport.protocol === "v2" && current.receiverOwnerID !== transport.receiverOwnerID) ||
    current.host !== expectedHost || current.directory !== expectedDirectory ||
    (current.roomKind ?? "group") !== expectedRoomKind ||
    !freshAdmission || freshAdmission.id !== admission.id || admission.maxTs <= cutoff) {
    rejectPendingAdmission(sessionID, roomId, admission.id);
    clearPendingAdmission(sessionID, roomId, Number.MAX_SAFE_INTEGER);
    forgetNotificationWait(admission.id);
    return false;
  }
  const deferred = notificationPacing(freshAdmission, delta, current.name, sessionID);
  if (deferred && "deferAt" in deferred) {
    // A busy wake sweep records this one-session retry and drains it after the
    // sweep, so the pending admission keeps its deadline and eligible target.
    scheduleNotificationRetry(`center-wake:${JSON.stringify([sessionID, roomId])}`, deferred.deferAt,
      () => wakeSessionRetry(opts, transport, serveUrl, sessionID));
    return false;
  }
  const flush = deferred?.flush === true;
  markNotificationAttempt(admission.id);
  const target: QueueTransport = { serverUrl: serveUrl, directory: transport.directory, protocol: transport.protocol };
  const result = transport.protocol === "v1"
    ? await sendAsyncNotification(target, sessionID, admission.prompt)
    : await sendQueue(target, sessionID, admission.prompt, admission.id, "steer");
  if (result === "delivered") {
    void request(opts, "/active", "POST", { sessionID }).catch(() => {});
    markPendingAdmissionAdmitted(sessionID, roomId, admission.id);
    forgetNotificationWait(admission.id);
    if (admission.maxTs > 0 && await markQueued(opts, roomId, sessionID, admission.maxTs)) {
      clearPendingAdmission(sessionID, roomId, admission.maxTs);
    }
    if (flush) {
      scheduleNotificationRetry(`center-wake:${JSON.stringify([sessionID, roomId])}`, Date.now(),
        () => wakeSessionRetry(opts, transport, serveUrl, sessionID));
    }
  } else if (result === "rejected") {
    rejectPendingAdmission(sessionID, roomId, admission.id);
    forgetNotificationWait(admission.id);
  }
  return result === "delivered";
}

export async function wakeSessions(
  opts: CenterOpts,
  transport: QueueTransport,
  serveUrl = "",
  eligibleSessions?: ReadonlySet<string>,
): Promise<void> {
  if (checking.has(transport)) return;
  checking.add(transport);
  try {
    const rooms = await request(opts, "/rooms/summary", "GET") as unknown as Array<{ id: string; latestMsgTs: number }>;
    if (!Array.isArray(rooms)) return;
    for (const room of rooms) {
      try {
        const roomId = String(room.id ?? "");
        const latest = Number(room.latestMsgTs ?? 0);
        if (!roomId || latest === 0) continue;
        const registry = await request(opts, `/rooms/${encodeURIComponent(roomId)}/registry`, "GET") as Record<string, {
          name: string; protocol?: "v1" | "v2"; receiverOwnerID?: string; lastReadTs?: number; lastQueuedTs?: number;
          host?: string; directory?: string; roomKind?: "group" | "direct";
        }>;
        for (const [sessionID, entry] of Object.entries(registry)) {
          if (eligibleSessions && !eligibleSessions.has(sessionID)) continue;
          if (!entry.host || entry.host !== os.hostname()) continue;
          if (latest <= Math.max(entry.lastReadTs ?? 0, entry.lastQueuedTs ?? 0)) continue;
          await serializeSessionPush(sessionID, async () => {
            const inbox = await request(opts,
              `/inbox?sessionID=${encodeURIComponent(sessionID)}&roomId=${encodeURIComponent(roomId)}&excludeSelf=1&timeout=0`,
              "GET") as { items?: InboxItem[]; queuedTs?: Record<string, number>; hasMore?: boolean };
            const queuedTs = Math.max(entry.lastQueuedTs ?? 0, inbox.queuedTs?.[roomId] ?? 0);
            const items = (Array.isArray(inbox.items) ? inbox.items : []).filter(
              (item) => item.roomId === roomId && item.createdAt > queuedTs,
            );
            if (!items.length) return;
            const target = { ...transport, directory: entry.directory ?? transport.directory };
            const pushed = await pushItemsToSession(opts, sessionID, items, target, inbox.queuedTs,
              new Set(), !(inbox.hasMore ?? false));
            if (pushed !== "unreachable" || !serveUrl) return;
            const currentRegistry = await request(opts, `/rooms/${encodeURIComponent(roomId)}/registry`, "GET") as Record<string, typeof entry>;
            const current = currentRegistry[sessionID];
            if (!current || (current.protocol ?? "v1") !== (entry.protocol ?? "v1") || current.host !== entry.host ||
              current.directory !== entry.directory || (transport.protocol === "v2" && current.receiverOwnerID !== transport.receiverOwnerID)) return;
            const roomKind = current.roomKind ?? "group";
            const currentCursor = Math.max(current.lastReadTs ?? 0, current.lastQueuedTs ?? 0);
            const unread = items.filter((item) => item.createdAt > currentCursor);
            const mentioned = unread.some((item) => explicitlyAddresses(item, current.name, sessionID, roomKind));
            if (!mentioned) return;
            const live = new Set(items.map((item) => item.id).filter(Boolean));
            prunePendingAdmission(sessionID, roomId, currentCursor, (pending) => {
              const { lines, capped } = formatNotificationLines(pending);
              return { prompt: formatServeWakePrompt(unread[0]!.roomName, roomId, lines), capped };
            }, (item) => !item.id || inbox.hasMore !== false || live.has(item.id));
            const existing = pendingAdmission(sessionID, roomId);
            const deliveredIDs = new Set(existing?.state === "admitted" ? existing.items.map((item) => item.id) : []);
            const delta = existing?.state === "admitted"
              ? unread.filter((item) => item.createdAt > existing.maxTs || !deliveredIDs.has(item.id)) : unread;
            if (existing?.state === "admitted" && !delta.length) return;
            // Merge an undelivered admission with the newer delta instead of
            // replacing it, so retrying the old prompt cannot skip messages.
            const carried = existing?.state === "pending" ? existing.items : [];
            const carriedIDs = new Set(carried.map((item) => item.id));
            const merged = carried.length
              ? [...carried, ...delta.filter((item) => !carriedIDs.has(item.id)).slice(0, Math.max(0, 20 - carried.length))]
              : delta;
            const deliverable = notificationPrefix(merged);
            const displayDelta = withMessageIds(deliverable);
            const { lines, capped } = formatNotificationLines(displayDelta);
            const prompt = formatServeWakePrompt(items[0]!.roomName, roomId, lines);
            const maxTs = deliverable.reduce((max, item) => Math.max(max, item.createdAt), 0);
            const admission = getOrCreatePendingAdmission(sessionID, roomId, displayDelta, prompt, maxTs, capped);
            await wakeViaServe(serveUrl, sessionID, roomId, opts, target, admission, delta,
              items[0]!.roomName, entry.host, entry.directory, roomKind);
          });
        }
      } catch {
        // A failing room is retried on the next wake sweep.
      }
    }
  } catch {
    // The next wake sweep retries center failures.
  } finally {
    checking.delete(transport);
    scheduleWakeDrain(opts, transport, serveUrl);
  }
}
