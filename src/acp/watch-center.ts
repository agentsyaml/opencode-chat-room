// Everything the ACP watcher says to the center: join, read the inbox, render
// a notification, and acknowledge a finished batch. Kept apart from the turn
// engine so that a change to ack retries cannot disturb session resumption.
import os from "node:os";

import { request, type CenterOpts } from "../center/center-client.ts";
import { withMessageIds } from "../center/message-ids.ts";
import { formatNotificationLines } from "../state/store.ts";
import { record } from "./json.ts";
import { sleep } from "./watch-util.ts";

const POLL_TIMEOUT_MS = 5_000;
const ACK_RETRY_DELAYS_MS = [0, 100, 250, 500, 1_000];

export type InboxItem = {
  id: string;
  roomId: string;
  roomName: string;
  roomKind?: "group" | "direct";
  senderId: string;
  text: string;
  createdAt: number;
  answerQuestionExcerpt?: string;
};

export type InboxResult = {
  member?: boolean;
  membershipID?: string;
  items?: InboxItem[];
  queuedTs?: Record<string, number>;
  hasMore?: boolean;
};

// Join with the watcher's own session id; the reply says whether the room
// accepted it now or queued a request for an administrator.
export async function joinRoom(
  opts: CenterOpts,
  options: { sessionId: string; roomId: string; cwd: string },
  name: string,
): Promise<string> {
  try {
    const data = await request(opts, `/rooms/${encodeURIComponent(options.roomId)}/join`, "POST", {
      sessionID: options.sessionId,
      participantId: name,
      participantName: name,
      // The owning host is what makes this an agent membership, not a person's.
      host: os.hostname(),
      directory: options.cwd,
    });
    // A room with approval answers 202 and { status: "pending" }: no membership yet.
    return data.pending === true || data.status === "pending"
      ? `join request for room ${options.roomId} waits for approval`
      : `joined room ${options.roomId} as ${name}`;
  } catch (error) {
    return `join failed: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}

export async function readRoomInbox(opts: CenterOpts, chatSessionId: string, roomId: string): Promise<unknown> {
  const query = new URLSearchParams({
    sessionID: chatSessionId,
    roomId,
    excludeSelf: "1",
    timeout: String(POLL_TIMEOUT_MS),
  });
  return await request(opts, `/inbox?${query.toString()}`, "GET");
}

export function renderNotification(items: InboxItem[]): { text: string; omitted: boolean } {
  const { lines, visibleIndices } = formatNotificationLines(withMessageIds(items));
  const first = items[0]!;
  const context = first.roomKind === "direct"
    ? `Direct conversation in room ${first.roomName} (chat_room_id=${first.roomId})`
    : `New messages in room ${first.roomName} (chat_room_id=${first.roomId})`;
  return {
    text: `<notification>\n${context}:\n${lines.join("\n")}\n</notification>`,
    omitted: visibleIndices.length !== items.length,
  };
}

export function parseInbox(value: unknown): InboxResult | string {
  const input = record(value);
  if (!input || typeof input.member !== "boolean") return "inbox response invalid";
  if (input.member && (typeof input.membershipID !== "string" || !input.membershipID)) {
    return "center does not provide membershipID; upgrade the center";
  }
  if (input.hasMore !== undefined && typeof input.hasMore !== "boolean") return "inbox response invalid";
  const items = input.items === undefined ? [] : input.items;
  if (!Array.isArray(items)) return "inbox response invalid";
  const parsed: InboxItem[] = [];
  for (const entry of items) {
    const item = record(entry);
    if (!item || typeof item.id !== "string" || !item.id ||
      typeof item.roomId !== "string" || typeof item.roomName !== "string" ||
      typeof item.senderId !== "string" || typeof item.text !== "string" ||
      !Number.isSafeInteger(item.createdAt) || (item.createdAt as number) <= 0 ||
      (item.roomKind !== undefined && item.roomKind !== "group" && item.roomKind !== "direct") ||
      (item.answerQuestionExcerpt !== undefined && typeof item.answerQuestionExcerpt !== "string")) {
      return "inbox response invalid";
    }
    parsed.push(item as unknown as InboxItem);
  }
  const queuedInput = input.queuedTs === undefined ? {} : record(input.queuedTs);
  if (!queuedInput) return "inbox response invalid";
  const queuedTs: Record<string, number> = {};
  for (const [key, value] of Object.entries(queuedInput)) {
    if (!Number.isSafeInteger(value) || (value as number) < 0) return "inbox response invalid";
    queuedTs[key] = value as number;
  }
  return {
    member: input.member,
    membershipID: typeof input.membershipID === "string" ? input.membershipID : undefined,
    items: parsed,
    queuedTs,
    hasMore: input.hasMore === true,
  };
}

async function postAck(opts: CenterOpts, body: unknown, signal: AbortSignal): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const response = await fetch(`${opts.center}/queued/member`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (response.status >= 300 && response.status < 400) {
    throw Object.assign(new Error("ack redirect refused"), { status: response.status, permanent: true });
  }
  if (!response.ok) throw Object.assign(new Error("ack failed"), { status: response.status });
  const data = await response.json().catch(() => null);
  if (record(data)?.ok !== true) {
    throw Object.assign(new Error("ack response is not confirmed"), { permanent: true });
  }
}

export type AckOutcome = "ok" | "stopped" | "stale" | "failed";

export async function acknowledgeCompletion(
  opts: CenterOpts,
  sessionID: string,
  roomID: string,
  membershipID: string,
  throughTs: number,
  stopping: () => boolean,
  signal: AbortSignal,
): Promise<AckOutcome> {
  for (let attempt = 0; attempt < ACK_RETRY_DELAYS_MS.length; attempt += 1) {
    if (stopping()) return "stopped";
    try {
      await postAck(opts, { roomId: roomID, sessionID, membershipID, ts: throughTs }, signal);
      return "ok";
    } catch (error) {
      if (stopping()) return "stopped";
      const details = record(error);
      if (details?.permanent) return "failed";
      const status = details?.status;
      if (status === 409) return "stale";
      const transient = status === undefined || status === 408 || status === 425 || status === 429 ||
        (typeof status === "number" && status >= 500);
      if (!transient || attempt === ACK_RETRY_DELAYS_MS.length - 1) return "failed";
      await sleep(ACK_RETRY_DELAYS_MS[attempt + 1]!);
    }
  }
  return "failed";
}
