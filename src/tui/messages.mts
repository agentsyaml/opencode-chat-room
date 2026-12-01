// Shared message helpers: ordering, sequence cursors, merging and display text.

export interface Participant {
  id?: string;
  name?: string;
}

export interface ChatMessage {
  id: string;
  createdAt?: number | string;
  text?: string;
  seq?: number;
  senderId?: string;
  senderSessionID?: string;
  recalledAt?: number;
  isQuestion?: boolean;
  [extra: string]: unknown;
}

export interface ChatRoom {
  participants?: readonly Participant[];
}

export interface FormattedMessage {
  time: string;
  sender: string;
  body: string;
  recalled: boolean;
  question: boolean;
}

export function messageStamp(message: ChatMessage | null | undefined): number {
  const value = message?.createdAt;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function oldestSeq(messages: Iterable<ChatMessage | null | undefined>): number | undefined {
  let oldest: number | undefined;
  for (const message of messages) {
    if (typeof message?.seq === "number" && (oldest === undefined || message.seq < oldest)) oldest = message.seq;
  }
  return oldest;
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== "object") return false;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" && id !== "";
}

/** Merge by message id, keep the first copy, and pick up recall updates. */
export function mergeMessages(target: ChatMessage[], items: unknown): ChatMessage[] {
  if (!Array.isArray(items) || !items.length) return target;
  const known = new Map(target.map((message) => [message.id, message]));
  for (const itemsEntry of items) {
    if (!isChatMessage(itemsEntry)) continue;
    const found = known.get(itemsEntry.id);
    if (found) {
      if (itemsEntry.recalledAt && !found.recalledAt) found.recalledAt = itemsEntry.recalledAt;
      continue;
    }
    const copy: ChatMessage = { ...itemsEntry };
    known.set(itemsEntry.id, copy);
    target.push(copy);
  }
  target.sort((a, b) => messageStamp(a) - messageStamp(b));
  return target;
}

/** Strip terminal control characters from server-provided text. */
export function sanitizeText(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ")
    .replace(/\t/g, "  ");
}

function formatTime(value: unknown): string {
  const date = new Date(typeof value === "number" ? value : String(value ?? ""));
  if (Number.isNaN(date.getTime())) return "--:--";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function senderName(room: ChatRoom | null | undefined, message: ChatMessage | null | undefined): string {
  const id = message?.senderId ?? message?.senderSessionID ?? "?";
  const person = (room?.participants ?? []).find((entry) => entry?.id === id);
  return sanitizeText(person?.name ?? id);
}

/** Display fields for one message; recalled bodies are never shown. */
export function formatMessage(
  message: ChatMessage | null | undefined,
  room: ChatRoom | null | undefined,
): FormattedMessage {
  const recalled = Boolean(message?.recalledAt);
  return {
    time: formatTime(message?.createdAt),
    sender: senderName(room, message),
    body: recalled ? "[recalled]" : sanitizeText(message?.text),
    recalled,
    question: Boolean(message?.isQuestion),
  };
}
