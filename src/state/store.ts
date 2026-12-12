// Shared state facade for the standalone SQLite database.
// (rooms + registry), identity, and formatting. Used by plugin.ts (standalone
// mode) and src/server/chat-server.ts (central mode).
import { Buffer } from "node:buffer";
import path from "node:path";
import os from "node:os";
import RoomService, { type Message, type Room } from "../rooms/room-service.ts";
import { acknowledgeQueued as sqliteAcknowledgeQueued, acknowledgeRead as sqliteAcknowledgeRead, claimReceiverOwner as sqliteClaimReceiverOwner, answerQuestion as sqliteAnswerQuestion, appendRoomMessage as sqliteAppendRoomMessage, sendReply as sqliteSendReply, readHistoryPage, readMessage as sqliteReadMessage, readOpenQuestionRefs as sqliteReadOpenQuestionRefs, MAX_OPEN_QUESTION_REFS, readInboxPage as sqliteInboxPage, countUnreadByRoom as sqliteCountUnreadByRoom, readMessageReceipts, readQuestionExcerpt as sqliteQuestionExcerpt, readQuestions as sqliteReadQuestions, countOpenQuestions as sqliteCountOpenQuestions, readSqliteRoomSummaries, readSqliteState, readUnreadPage, recallMessage as sqliteRecallMessage, revealMessageContent as sqliteRevealMessageContent, isMessageRecalled, recalledMessageIDs as sqliteRecalledMessageIDs, updateMessageText as sqliteUpdateMessageText, writeMessageDeliveries, writeMessageReceipts, writePresenceState, writeSqliteState, type HistoryMessage, type JoinRequest, listJoinRequests as sqliteListJoinRequests, readJoinRequest as sqliteReadJoinRequest, type RecallMessageResult, type RevealMessageResult, type RoomSummary } from "./sqlite-state.ts";
export type { JoinRequest, RecallMessageResult, RevealMessageResult } from "./sqlite-state.ts";
export type { ChannelMember } from "./sqlite-channels.ts";

import { readChannelAccountNames, readChannelAccounts, type ChannelMember } from "./sqlite-channels.ts";
import type { UiDocument } from "../protocol/ui.ts";
import { receptionAgentNames } from "../protocol/room.ts";

export function statePath(): string {
  // JSON path remains the migration source; SQLite lives beside it.
  if (process.env.CHAT_ROOM_STATE_DIR) {
    return path.join(process.env.CHAT_ROOM_STATE_DIR, "rooms.json");
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode", "chat-room", "rooms.json");
}

export function databasePath(): string { return path.join(path.dirname(statePath()), "chat-room.sqlite"); }
export function writeState<T>(callback: (service: RoomService, registry: Registry) => T): Promise<T> {
  return writeSqliteState(databasePath(), callback);
}
export async function readState<T>(callback: (service: RoomService, registry: Registry) => T): Promise<T> {
  const state = await readSqliteState(databasePath());
  const service = new RoomService();
  service.hydrate(state.rooms);
  return callback(service, state.registry);
}
export function isReceptionSession(sessionID: string): Promise<boolean> {
  return readState((svc, registry) => svc.listRooms().some(room => {
    const member = registry[room.id]?.[sessionID];
    return !!member && receptionAgentNames(room).includes(member.name);
  }));
}
export async function readUnreadMessages(roomID: string, afterTs: number, limit = 100, sessionID?: string, senderName?: string, newest = false) {
  return readUnreadPage(databasePath(), roomID, afterTs, limit, sessionID, senderName, newest);
}
export async function countUnreadMessages(sessionID: string): Promise<Record<string, number>> {
  return sqliteCountUnreadByRoom(databasePath(), sessionID);
}
export async function readInboxMessages(sessionID: string, roomID: string | null, excludeSelf: boolean, limit = 100, afterTs?: number) {
  return sqliteInboxPage(databasePath(), sessionID, roomID, excludeSelf, limit, afterTs);
}
export async function readChannelMembers(roomID: string): Promise<ChannelMember[]> {
  return readChannelAccounts(databasePath(), roomID);
}

export async function readHistory(roomID: string, beforeSeq?: number, limit = 100, exclude?: { sessionID: string; name: string }, afterSeq?: number): Promise<{ messages: HistoryMessage[]; nextBeforeSeq: number | null; hasMore: boolean; recallVersion: number }> {
  return readHistoryPage(databasePath(), roomID, beforeSeq, limit, exclude?.sessionID, exclude?.name, afterSeq);
}
export async function updateMessageText(roomID: string, messageID: string, sessionID: string, text: string) { return sqliteUpdateMessageText(databasePath(), roomID, messageID, sessionID, text); }
export async function readMessage(roomID: string, messageID: string): Promise<HistoryMessage | undefined> {
  return sqliteReadMessage(databasePath(), roomID, messageID);
}
export async function readOpenQuestionRefs(roomID: string, limit = MAX_OPEN_QUESTION_REFS): Promise<Array<{ id: string; seq: number }>> {
  return sqliteReadOpenQuestionRefs(databasePath(), roomID, limit);
}
export async function readQuestions(roomID: string): Promise<Message[]> { return sqliteReadQuestions(databasePath(), roomID); }
export async function countOpenQuestions(roomID: string): Promise<number> { return sqliteCountOpenQuestions(databasePath(), roomID); }
export function claimReceiverOwner(roomID: string, sessionID: string, ownerID: string) { return sqliteClaimReceiverOwner(databasePath(), roomID, sessionID, ownerID); }
export function acknowledgeRead(roomID: string, sessionID: string, ts: number) { return sqliteAcknowledgeRead(databasePath(), roomID, sessionID, ts); }
export function acknowledgeQueued(roomID: string, sessionID: string, ts: number, membershipID?: string) { return sqliteAcknowledgeQueued(databasePath(), roomID, sessionID, ts, membershipID); }
export async function answerQuestion(roomID: string, questionID: string, sessionID: string, text: string) { return sqliteAnswerQuestion(databasePath(), roomID, questionID, sessionID, text); }
export async function sendReply(roomID: string, targetID: string, sessionID: string, text: string, clientMessageID?: string) { return sqliteSendReply(databasePath(), roomID, targetID, sessionID, text, clientMessageID); }
export function appendRoomMessage(roomID: string, sessionID: string, text: string, isQuestion: boolean, clientMessageID?: string, ui?: UiDocument) { return sqliteAppendRoomMessage(databasePath(), roomID, sessionID, text, isQuestion, clientMessageID, ui); }
export async function readQuestionExcerpt(roomID: string, questionID: string, answerID: string) { return sqliteQuestionExcerpt(databasePath(), roomID, questionID, answerID); }
export function readJoinRequest(roomID: string, sessionID: string): Promise<JoinRequest | undefined> { return sqliteReadJoinRequest(databasePath(), roomID, sessionID); }
export function listJoinRequests(roomID: string, agentOnly = false): Promise<JoinRequest[]> { return sqliteListJoinRequests(databasePath(), roomID, agentOnly); }

// Soft recall + member-only reveal. Same implementation standalone and central.
export function recallMessage(roomID: string, messageID: string, sessionID: string): Promise<RecallMessageResult> {
  return sqliteRecallMessage(databasePath(), roomID, messageID, sessionID);
}
export function revealMessageContent(roomID: string, messageID: string, sessionID: string): Promise<RevealMessageResult> {
  return sqliteRevealMessageContent(databasePath(), roomID, messageID, sessionID);
}
export function messageRecalled(roomID: string, messageID: string): Promise<boolean> {
  return isMessageRecalled(databasePath(), roomID, messageID);
}
// Authoritative batch recall check for pending notification batches; independent
// of the in-memory 500-message window.
export async function recalledMessageIDs(roomID: string, messageIDs: string[]): Promise<Set<string>> {
  return new Set(await sqliteRecalledMessageIDs(databasePath(), roomID, messageIDs));
}

export async function loadRooms(): Promise<Room[]> {
  return (await readSqliteState(databasePath())).rooms;
}

export function readRoomSummaries(): Promise<RoomSummary[]> {
  return readSqliteRoomSummaries(databasePath());
}

export async function readReceipts(roomID: string, messageIDs?: string[]): Promise<MessageReceipt[] | undefined> {
  return readMessageReceipts(databasePath(), roomID, messageIDs);
}

export type WorkState = "working" | "idle" | "waiting" | "unknown";
export type ReceiptEvidence = "displayed" | "tool" | "context";
export type MessageReceiptReader = { sessionID: string; name: string; readAt: number; evidence: ReceiptEvidence };
export type MessageDelivery = { sessionID: string; name: string; deliveredAt: number };
export type MessageReceipt = { messageID: string; readers: MessageReceiptReader[]; deliveredTo?: MessageDelivery[] };
export type PresenceReport = { sessionID: string; state: WorkState };
export type ReceiptIdentity = { membershipID: string; receiverOwnerID?: string };
export type DeliveryIdentity = { membershipID: string; receiverOwnerID: string };
export type ReceiptWriteResult = { status: "ok"; acceptedIDs: string[]; readThroughTs?: number } | { status: "membership" | "messageIDs"; acceptedIDs: [] };

export function recordMessageReceipts(roomID: string, sessionID: string, messageIDs: string[], evidence: ReceiptEvidence, identity: ReceiptIdentity): Promise<ReceiptWriteResult> {
  return writeMessageReceipts(databasePath(), roomID, sessionID, messageIDs, evidence, identity, Date.now());
}

export function recordMessageDeliveries(roomID: string, sessionID: string, messageIDs: string[], identity: DeliveryIdentity): Promise<ReceiptWriteResult> {
  return writeMessageDeliveries(databasePath(), roomID, sessionID, messageIDs, identity, Date.now());
}

export function acknowledgeReadWithReceipts(roomID: string, sessionID: string, readThroughTs: number, messageIDs: string[], evidence: ReceiptEvidence, identity: ReceiptIdentity): Promise<ReceiptWriteResult> {
  return writeMessageReceipts(databasePath(), roomID, sessionID, messageIDs, evidence, identity, Date.now(), readThroughTs);
}

export function reportPresence(reports: PresenceReport[], ownerID?: string, sequence?: number) {
  return writePresenceState(databasePath(), reports, ownerID, sequence, Date.now());
}

export type RegistryEntry = {
  serverUrl: string;
  apiPrefix: string;
  protocol?: "v1" | "v2";
  name: string;
  lastReadTs?: number;
  lastQueuedTs?: number;
  directory?: string;
  // ora-1 #2: 归属主机——跨机 @-wake 只由所属机器执行；web 条目不填
  host?: string;
  receiverOwnerID?: string;
  membershipID?: string;
  identityID?: string;
  workState?: WorkState;
  lastSeenAt?: number;
};
export type Registry = Record<string, Record<string, RegistryEntry>>;

export async function loadRegistry(): Promise<Registry> {
  return (await readSqliteState(databasePath())).registry;
}

export function identity(name?: string): string {
  // ponytail: cap the resolved identity so long-hostname defaults can't hit
  // the central server's 64-char name limit on a path the user never typed
  return (name || `${os.userInfo().username}@${os.hostname()}`).slice(0, 64);
}

export function formatServeWakePrompt(
  roomName: string,
  roomId: string,
  lines: ReadonlyArray<string>,
): string {
  return `<notification>\nNew messages in room ${roomName} (chat_room_id=${roomId}):\n${lines.join("\n")}\n</notification>`;
}

// ponytail: oversize protection for push payloads — truncate long texts and
// cap the number of unread lines per notification
const MAX_LINE = 300;
const MAX_LINES = 20;

// Display lines for a push. `capped` means the notification is lossy because
// lines were folded or message text was truncated; callers must not advance
// the watermark until a full poll confirms it.
function notificationPreview(text: string): string {
  if (text.length <= MAX_LINE) return text;
  let end = MAX_LINE;
  for (const mention of text.matchAll(/<at>@[^<\r\n]+<\/at>/g)) {
    if (mention.index >= end) break;
    if (mention.index + mention[0].length > end) {
      end = mention.index;
      break;
    }
  }
  return `${text.slice(0, end)}…`;
}

export function notificationMessageLine(
  item: { createdAt: number; senderId: string; text: string },
  text = item.text,
): string {
  return `- [${timeOf(item.createdAt)}] ${item.senderId}: ${text}`;
}

// A relayed Channel message is a person waiting for an answer; every one of
// them carries the same reminder so the reception agent cannot miss the clock.
// The ids stay on the message line: an agent must forward by message id, never
// rebuild a platform/account/chat target of its own.
// The notification renderer prefixes every line with the chat message id, so the
// relay marker is never at the very start of the text.
const CHANNEL_RELAY = /^(?:\(chat_message_id=[^)]*\) )?\[([^\]]+)\] message_id=/;
const CHANNEL_REMINDER = "  Note: a person is waiting for your answer. Reply within 10s with forward set to this message's id.";
export const isChannelRelay = (text: string): boolean => CHANNEL_RELAY.test(text);

export function formatNotificationLines(
  items: ReadonlyArray<{ createdAt: number; senderId: string; text: string; answerQuestionExcerpt?: string }>,
): { lines: string[]; capped: boolean; visibleIndices: number[] } {
  const visible: Array<{ item: typeof items[number]; index: number }> = [];
  let lineCount = 0;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    const required = 1 + (item.answerQuestionExcerpt ? 1 : 0) + (isChannelRelay(item.text) ? 1 : 0);
    if (lineCount + required > MAX_LINES) break;
    visible.unshift({ item, index });
    lineCount += required;
  }
  const countCapped = visible.length < items.length;
  const textCapped = items.some((it) => it.text.length > MAX_LINE);
  const capped = countCapped || textCapped;
  const lines = visible.flatMap(({ item: it }) => {
    return [
      ...(it.answerQuestionExcerpt ? [`  ↳ Answer to: “${it.answerQuestionExcerpt.replace(/[\r\n]+/g, " ")}”`] : []),
      notificationMessageLine(it, notificationPreview(it.text)),
      ...(isChannelRelay(it.text) ? [CHANNEL_REMINDER] : []),
    ];
  });
  if (countCapped) {
    lines.unshift(`\u2026 and ${items.length - visible.length} earlier messages`);
  }
  return { lines, capped, visibleIndices: visible.map(({ index }) => index) };
}

export function authHeader(): string {
  const pwd = process.env.OPENCODE_SERVER_PASSWORD;
  if (!pwd) {
    return "";
  }
  return `Basic ${Buffer.from(
    `${process.env.OPENCODE_SERVER_USERNAME ?? "opencode"}:${pwd}`,
  ).toString("base64")}`;
}

export function timeOf(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-US", { hour12: false });
}

export function senderName(svc: RoomService, m: Message): string {
  return (
    svc.getParticipants(m.roomId).find((p) => p.id === m.senderId)?.name ??
    m.senderId
  );
}

export function formatRoom(svc: RoomService, room: Room): string {
  const members = svc
    .getParticipants(room.id)
    .map((p) => p.name)
    .join(", ");
  const lines = [`Room ${room.id} (${room.name}) \u2014 members: ${members}`];
  for (const m of room.messages.slice(-5)) {
    lines.push(`[${timeOf(m.createdAt)}] ${senderName(svc, m)}: ${m.recalledAt ? "[recalled message]" : m.text}`);
  }
  return lines.join("\n");
}
