import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { databasePath, formatNotificationLines, notificationMessageLine, recordMessageDeliveries, recordMessageReceipts } from "../state/store.ts";
import { acquireDeliveryLease, deleteReceiptCandidate, deleteReceiptDelivery, markReceiptCandidateReady, ownsDeliveryLease, receiptCandidates, readyReceiptCandidates, readyReceiptDeliveries, releaseDeliveryLease, rescheduleReceiptDelivery, saveReceiptCandidate, saveReceiptDelivery, type ReceiptDelivery } from "../state/receiver-state.ts";

// shortcut: expire unobserved proofs after seven days; increase if hosts may stay disconnected longer.
const UNOBSERVED_TTL = 7 * 24 * 60 * 60_000;
type Item = { id?: string; text: string; senderId?: string; createdAt?: number; answerQuestionExcerpt?: string };
type CappedItem = Item & { senderId: string; createdAt: number };
export type ReceiptCandidate = {
  admissionID: string; sessionID: string; roomID: string; membershipID: string;
  receiverOwnerID: string; destination: string; messageIDs: string[]; textHash: string; createdAt: number;
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function receiptCandidateKey(candidate: ReceiptCandidate): string {
  return hash(JSON.stringify([candidate.sessionID, candidate.admissionID, candidate.roomID, candidate.destination, candidate.receiverOwnerID, candidate.membershipID]));
}
function hasCappedMetadata(item: Item): item is CappedItem {
  return typeof item.senderId === "string" && typeof item.createdAt === "number" && Number.isSafeInteger(item.createdAt) &&
    !/[\r\n]/.test(item.senderId) && !/[\r\n]/.test(item.text);
}

export function receiptDestination(center: string): string {
  if (!center) return path.resolve(databasePath());
  const url = new URL(center);
  url.username = ""; url.password = ""; url.search = ""; url.hash = "";
  return url.href.replace(/\/+$/, "");
}

export function prepareReceiptCandidate(input: {
  admissionID: string; sessionID: string; roomID: string; membershipID?: string;
  receiverOwnerID?: string; destination: string; items: Item[]; prompt: string; capped: boolean;
}): ReceiptCandidate | undefined {
  if (!input.membershipID || input.membershipID.length > 128 || !input.receiverOwnerID ||
    !input.sessionID || input.sessionID.length > 128 || !input.roomID || input.roomID.length > 128 ||
    !input.items.length || input.items.length > 500 || input.items.some((item) => typeof item.id !== "string" || !item.id || item.id.length > 128 || typeof item.text !== "string")) return undefined;
  // shortcut: capped multiline notifications fail closed; use structured rendered-line metadata if partial proofs become necessary.
  let evidenceItems = input.items;
  if (input.capped) {
    const cappedItems = input.items.filter(hasCappedMetadata);
    if (cappedItems.length !== input.items.length) return undefined;
    const closing = input.prompt.lastIndexOf("\n</notification>");
    if (closing < 0) return undefined;
    const rendered = formatNotificationLines(cappedItems);
    const block = `\n${rendered.lines.join("\n")}\n</notification>`;
    if (!input.prompt.endsWith(block)) return undefined;
    const displayedCounts = new Map<string, number>();
    for (const line of rendered.lines.filter((value) => value.startsWith("- ["))) displayedCounts.set(line, (displayedCounts.get(line) ?? 0) + 1);
    const candidateCounts = new Map<string, number>();
    for (const item of cappedItems) {
      const line = notificationMessageLine(item);
      candidateCounts.set(line, (candidateCounts.get(line) ?? 0) + 1);
    }
    evidenceItems = rendered.visibleIndices.map((index) => cappedItems[index]!).filter((item) => {
      const line = notificationMessageLine(item);
      return candidateCounts.get(line) === 1 && displayedCounts.get(line) === 1 && !formatNotificationLines([item]).capped;
    });
  }
  if (!evidenceItems.length) return undefined;
  const candidate: ReceiptCandidate = {
    admissionID: input.admissionID, sessionID: input.sessionID, roomID: input.roomID,
    membershipID: input.membershipID, receiverOwnerID: input.receiverOwnerID,
    destination: input.destination, messageIDs: evidenceItems.map((item) => item.id!),
    textHash: hash(input.prompt), createdAt: Date.now(),
  };
  const key = receiptCandidateKey(candidate);
  try { saveReceiptCandidate(key, candidate, candidate.createdAt + UNOBSERVED_TTL); }
  catch { return undefined; }
  return candidate;
}

function contextText(message: unknown): { id: string; text: string } | undefined {
  if (!message || typeof message !== "object") return;
  const value = message as { id?: unknown; role?: unknown; content?: unknown };
  if (value.role !== "user" || typeof value.id !== "string" || !Array.isArray(value.content)) return;
  if (!value.content.every((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string")) return;
  return { id: value.id, text: value.content.map((part) => (part as { text: string }).text).join("") };
}

function matchesReceiptText(text: string, expectedHash: string): boolean {
  if (hash(text) === expectedHash) return true;
  // Other context hooks can append metadata after the notification.
  const closing = "</notification>";
  const end = text.lastIndexOf(`${closing}\n`);
  return end >= 0 && text.startsWith("<notification>") && hash(text.slice(0, end + closing.length)) === expectedHash;
}

export function observeReceiptContext(sessionID: string, messages: readonly unknown[], destination: string, ownerID: string): number {
  let observed = 0;
  for (const message of messages) {
    const context = contextText(message);
    if (!context) continue;
    for (const candidate of receiptCandidates<ReceiptCandidate>(sessionID, context.id, destination, ownerID, Date.now())) {
      if (!matchesReceiptText(context.text, candidate.textHash)) continue;
      const key = receiptCandidateKey(candidate);
      if (markReceiptCandidateReady(key)) observed++;
    }
  }
  return observed;
}

export function markReceiptDelivered(candidate: ReceiptCandidate | undefined): void {
  if (!candidate) return;
  const now = Date.now();
  try {
    saveReceiptDelivery(receiptCandidateKey(candidate), {
      sessionID: candidate.sessionID, roomID: candidate.roomID, destination: candidate.destination,
      receiverOwnerID: candidate.receiverOwnerID, membershipID: candidate.membershipID,
      messageIDs: candidate.messageIDs,
    }, now, now + UNOBSERVED_TTL);
  } catch { /* Best effort: the host ack is already spent and never replayed, so a store failure loses this confirmation. */ }
}

const DELIVERY_FLUSH_LIMIT = 8;
const DELIVERY_FLUSH_LEASE_MS = 30_000;
const DELIVERY_MAX_ATTEMPTS = 8;
const deliveryFlushes = new Map<string, Promise<void>>();

export function flushReceiptDeliveries(input: {
  destination: string; receiverOwnerID?: string; center?: string; token?: string;
}): Promise<void> {
  const key = JSON.stringify([input.destination, input.receiverOwnerID ?? ""]);
  const running = deliveryFlushes.get(key);
  if (running) return running;
  const task = flushOneReceiptDelivery(input, key).finally(() => deliveryFlushes.delete(key));
  deliveryFlushes.set(key, task);
  return task;
}

async function flushOneReceiptDelivery(input: { destination: string; receiverOwnerID?: string; center?: string; token?: string }, cursorKey: string): Promise<void> {
  const leaseKey = `delivery-flush:${hash(cursorKey)}`;
  const holder = randomUUID(), now = Date.now();
  if (!acquireDeliveryLease(leaseKey, holder, now, now + DELIVERY_FLUSH_LEASE_MS)) return;
  const owned = () => ownsDeliveryLease(leaseKey, holder, Date.now());
  try {
    let deliveries: Array<{ id: string; value: ReceiptDelivery; attempts: number }>;
    try { deliveries = readyReceiptDeliveries(input.destination, input.receiverOwnerID, Date.now(), DELIVERY_FLUSH_LIMIT); }
    catch { return; }
    const retry = (id: string, attempts: number) => {
      if (!owned()) return;
      const next = attempts + 1;
      if (next >= DELIVERY_MAX_ATTEMPTS) { deleteReceiptDelivery(id); return; }
      rescheduleReceiptDelivery(id, next, Date.now() + Math.min(60_000 * 2 ** next, 3_600_000));
    };
    for (const { id, value, attempts } of deliveries) {
      if (!owned()) break;
      try {
        if (input.center) {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (input.token) headers.Authorization = `Bearer ${input.token}`;
          const response = await fetch(`${input.center.replace(/\/+$/, "")}/rooms/${encodeURIComponent(value.roomID)}/deliveries`, {
            method: "POST", headers, body: JSON.stringify({ sessionID: value.sessionID, membershipID: value.membershipID,
              receiverOwnerID: value.receiverOwnerID, messageIDs: value.messageIDs }),
            signal: AbortSignal.timeout(3000),
          });
          if (!owned()) break;
          if (response.ok) {
            const body = await response.json() as { acceptedIDs?: unknown };
            const accepted = new Set(Array.isArray(body.acceptedIDs) ? body.acceptedIDs.filter((item): item is string => typeof item === "string") : []);
            if (!owned()) break;
            if (value.messageIDs.every((messageID) => accepted.has(messageID))) deleteReceiptDelivery(id);
            else retry(id, attempts);
          } else if (response.status === 400 || response.status === 404 || response.status === 409) deleteReceiptDelivery(id);
          else retry(id, attempts);
        } else {
          const result = await recordMessageDeliveries(value.roomID, value.sessionID, value.messageIDs, {
            membershipID: value.membershipID, receiverOwnerID: value.receiverOwnerID,
          });
          if (!owned()) break;
          if (result.status === "ok" && value.messageIDs.every((messageID) => result.acceptedIDs.includes(messageID))) deleteReceiptDelivery(id);
          else if (result.status === "membership" || result.status === "messageIDs") deleteReceiptDelivery(id);
          else retry(id, attempts);
        }
      } catch { retry(id, attempts); }
    }
  } finally { releaseDeliveryLease(leaseKey, holder); }
}

const receiptFlushes = new Map<string, Promise<void>>();
// shortcut: cursor resets on process restart; persist it if restart storms delay backlog progress.
const receiptFlushCursors = new Map<string, string>();
const RECEIPT_FLUSH_LIMIT = 8;
const RECEIPT_FLUSH_LEASE_MS = 30_000;
export function flushReceiptCandidates(input: {
  destination: string; receiverOwnerID?: string; center?: string; token?: string;
}): Promise<void> {
  const key = JSON.stringify([input.destination, input.receiverOwnerID ?? ""]);
  const running = receiptFlushes.get(key);
  if (running) return running;
  const task = flushOneReceiptCandidate(input, key)
    .catch(() => {})
    .finally(() => receiptFlushes.delete(key));
  receiptFlushes.set(key, task);
  return task;
}

async function flushOneReceiptCandidate(input: { destination: string; receiverOwnerID?: string; center?: string; token?: string }, cursorKey: string): Promise<void> {
  const leaseKey = `receipt-flush:${hash(cursorKey)}`;
  const holder = randomUUID(), now = Date.now();
  if (!acquireDeliveryLease(leaseKey, holder, now, now + RECEIPT_FLUSH_LEASE_MS)) return;
  try {
  let candidates: Array<{ id: string; value: ReceiptCandidate }>;
  let cursor = receiptFlushCursors.get(cursorKey) ?? "";
  try {
    candidates = readyReceiptCandidates<ReceiptCandidate>(input.destination, input.receiverOwnerID, Date.now(), RECEIPT_FLUSH_LIMIT, cursor);
    if (!candidates.length && cursor) {
      cursor = "";
      candidates = readyReceiptCandidates<ReceiptCandidate>(input.destination, input.receiverOwnerID, Date.now(), RECEIPT_FLUSH_LIMIT);
    }
  }
  catch { return; }
  if (candidates.length) receiptFlushCursors.set(cursorKey, candidates.at(-1)!.id);
  for (const { id, value } of candidates) {
    try {
      if (input.center) {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (input.token) headers.Authorization = `Bearer ${input.token}`;
        const response = await fetch(`${input.center.replace(/\/+$/, "")}/rooms/${encodeURIComponent(value.roomID)}/receipts`, {
          method: "POST", headers, body: JSON.stringify({ sessionID: value.sessionID, membershipID: value.membershipID,
            receiverOwnerID: value.receiverOwnerID, messageIDs: value.messageIDs, evidence: "context" }),
          signal: AbortSignal.timeout(3000),
        });
        if (response.ok) {
          const body = await response.json() as { acceptedIDs?: unknown };
          const accepted = new Set(Array.isArray(body.acceptedIDs) ? body.acceptedIDs.filter((item): item is string => typeof item === "string") : []);
          if (value.messageIDs.every((messageID) => accepted.has(messageID)) && ownsDeliveryLease(leaseKey, holder, Date.now())) deleteReceiptCandidate(id);
        } else if (response.status === 400 || response.status === 404 || response.status === 409) deleteReceiptCandidate(id);
      } else {
        await recordMessageReceipts(value.roomID, value.sessionID, value.messageIDs, "context", {
          membershipID: value.membershipID, receiverOwnerID: value.receiverOwnerID,
        });
        deleteReceiptCandidate(id);
      }
    } catch { /* Transient upload failures keep ready proof for the next receiver sweep. */ }
  }
  } finally { releaseDeliveryLease(leaseKey, holder); }
}
