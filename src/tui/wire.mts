// Server wire shapes shared by the TUI HTTP client and its views. Guarded
// constructors check the fields a client indexes by, so malformed payloads
// degrade to null or an empty list instead of reaching a typed caller.
import type { ChatMessage, Participant } from "./messages.mjs";

export interface Member {
  sessionID?: string;
  membershipID?: string;
  name?: string;
  type?: string;
  protocol?: string;
  host?: string;
  activity?: { state?: string; observedAt?: number | null };
}

export interface Announcement {
  name?: string;
  content?: unknown;
  updatedAt?: unknown;
}

export interface Question {
  id?: unknown;
  senderId?: string;
  text?: unknown;
  answeredByMessageID?: unknown;
}

export interface Resource {
  id?: unknown;
  name?: string;
  size?: unknown;
  uploaderName?: string;
  uploaderSessionID?: string;
  createdAt?: unknown;
}

export interface JoinRequest {
  sessionID?: unknown;
  name?: string;
  participantId?: string;
  isAgent?: unknown;
  createdAt?: unknown;
}

export interface ReminderScheduleInput {
  type?: string;
  expression?: string;
  timezone?: string;
  at?: string;
}

export interface Reminder {
  id?: unknown;
  paused?: unknown;
  text?: unknown;
  schedule?: ReminderScheduleInput;
  nextRunAt?: unknown;
}

export interface RoomWire {
  id: string;
  name?: string;
  participants?: Participant[];
  messages?: ChatMessage[];
  hasMore?: boolean;
  nextBeforeSeq?: number | null;
  recallVersion?: number;
  joined?: boolean;
  ownerId?: string;
  adminIds?: string[];
  successorId?: string | null;
  joinPolicy?: string;
  kind?: string;
  adminSessionID?: string | null;
}

export interface HistoryPage {
  messages: ChatMessage[];
  hasMore?: boolean;
  nextBeforeSeq?: number | null;
  recallVersion?: number;
}

export interface InboxItem extends ChatMessage {
  roomName?: string;
  roomKind?: "group" | "direct";
  answerQuestionExcerpt?: string;
}

export interface InboxPage {
  member: boolean;
  items: InboxItem[];
  hasMore?: boolean;
  recallVersion?: number;
}

export interface MessageView {
  id: string;
  roomId?: string;
  seq?: number;
  senderId?: string;
  senderName?: string;
  text?: string | null;
  createdAt?: number | string;
  isQuestion?: boolean;
  parentMessageId?: string | null;
  answeredByMessageId?: string | null;
  recalled?: boolean;
  recalledAt?: number;
  recalledBy?: string | null;
  unavailable?: string;
  resourceIDs?: string[];
}

export interface RevealedMessage {
  messageID?: string;
  text?: string | null;
  senderId?: string;
  createdAt?: number;
  recalledAt?: number;
}

export interface RecallResult {
  ok?: boolean;
  messageID?: string;
  text?: string | null;
  senderId?: string;
  createdAt?: number;
  recalledAt?: number;
}

export interface CatchUpPage {
  messages: MessageView[];
  nextCursor?: number;
  hasMore?: boolean;
  unreadMentions?: Array<{ id: string; seq?: number }>;
  unreadMentionCount?: number;
  unansweredQuestions?: Array<{ id: string; seq?: number }>;
  unansweredQuestionCount?: number;
}

export interface ResourcesPage {
  resources: Resource[];
  total?: number;
}

export interface QuestionAnswer {
  questionID?: string;
  answer?: unknown;
}

export interface OkResult {
  ok?: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const isString = (value: unknown): boolean => typeof value === "string";
const isNumber = (value: unknown): boolean => typeof value === "number";
const isBoolean = (value: unknown): boolean => typeof value === "boolean";
const optional = (value: unknown, check: (value: unknown) => boolean): boolean =>
  value === undefined || check(value);
const nullable = (value: unknown, check: (value: unknown) => boolean): boolean =>
  value === undefined || value === null || check(value);
const isMessageText = (value: unknown): boolean => value === null || isString(value);
const isIdRefList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => {
    const ref = record(item);
    return ref !== null && isString(ref.id) && optional(ref.seq, isNumber);
  });
const isParticipantList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => {
    const participant = record(item);
    return participant !== null && optional(participant.id, isString) && optional(participant.name, isString);
  });

// Valid entries are kept; one malformed entry is skipped so the caller still
// gets the rest of an otherwise valid page.
function keepItems<T>(value: unknown, guard: (value: unknown) => value is T): T[] | null {
  return Array.isArray(value) ? value.filter(guard) : null;
}

export function isStoredMessage(value: unknown): value is ChatMessage {
  const message = record(value);
  return message !== null
    && isString(message.id) && message.id !== ""
    && optional(message.createdAt, (item) => isNumber(item) || isString(item))
    && optional(message.text, isString)
    && optional(message.seq, isNumber)
    && optional(message.senderId, isString)
    && optional(message.senderSessionID, isString)
    && optional(message.recalledAt, isNumber)
    && optional(message.isQuestion, isBoolean);
}

export function isInboxItem(value: unknown): value is InboxItem {
  if (!isStoredMessage(value)) return false;
  const item = record(value);
  return item !== null
    && optional(item.roomName, isString)
    && optional(item.roomKind, (kind) => kind === "group" || kind === "direct")
    && optional(item.answerQuestionExcerpt, isString);
}

export function isRoom(value: unknown): value is RoomWire {
  const room = record(value);
  if (!room || !isString(room.id) || !room.id) return false;
  if (!optional(room.name, isString)
    || !optional(room.hasMore, isBoolean)
    || !nullable(room.nextBeforeSeq, isNumber)
    || !optional(room.recallVersion, isNumber)
    || !optional(room.joined, isBoolean)
    || !optional(room.ownerId, isString)
    || !optional(room.adminIds, (ids) => Array.isArray(ids) && ids.every(isString))
    || !nullable(room.successorId, isString)
    || !optional(room.joinPolicy, isString)
    || !optional(room.kind, isString)
    || !nullable(room.adminSessionID, isString)
    || !optional(room.participants, isParticipantList)) return false;
  const messages = keepItems(room.messages, isStoredMessage);
  if (room.messages !== undefined && messages === null) return false;
  if (messages) room.messages = messages;
  return true;
}

export function roomList(value: unknown): RoomWire[] {
  return Array.isArray(value) ? value.filter(isRoom) : [];
}

export function isHistoryPage(value: unknown): value is HistoryPage {
  const page = record(value);
  if (page === null || !optional(page.hasMore, isBoolean)
    || !nullable(page.nextBeforeSeq, isNumber)
    || !optional(page.recallVersion, isNumber)) return false;
  const messages = keepItems(page.messages, isStoredMessage);
  if (messages === null) return false;
  page.messages = messages;
  return true;
}

export function isInboxPage(value: unknown): value is InboxPage {
  const page = record(value);
  if (page === null || !isBoolean(page.member)
    || !optional(page.hasMore, isBoolean)
    || !optional(page.recallVersion, isNumber)) return false;
  const items = keepItems(page.items, isInboxItem);
  if (items === null) return false;
  page.items = items;
  return true;
}

export function isMessageView(value: unknown): value is MessageView {
  const message = record(value);
  return message !== null
    && isString(message.id) && message.id !== ""
    && optional(message.roomId, isString)
    && optional(message.seq, isNumber)
    && optional(message.senderId, isString)
    && optional(message.senderName, isString)
    && optional(message.text, isMessageText)
    && optional(message.createdAt, (item) => isNumber(item) || isString(item))
    && optional(message.isQuestion, isBoolean)
    && nullable(message.parentMessageId, isString)
    && nullable(message.answeredByMessageId, isString)
    && optional(message.recalled, isBoolean)
    && optional(message.recalledAt, isNumber)
    && nullable(message.recalledBy, isString)
    && optional(message.unavailable, isString)
    && optional(message.resourceIDs, (ids) => Array.isArray(ids) && ids.every(isString));
}

export function isCatchUpPage(value: unknown): value is CatchUpPage {
  const page = record(value);
  if (page === null || !optional(page.nextCursor, isNumber)
    || !optional(page.hasMore, isBoolean)
    || !optional(page.unreadMentions, isIdRefList)
    || !optional(page.unreadMentionCount, isNumber)
    || !optional(page.unansweredQuestions, isIdRefList)
    || !optional(page.unansweredQuestionCount, isNumber)) return false;
  const messages = keepItems(page.messages, isMessageView);
  if (messages === null) return false;
  page.messages = messages;
  return true;
}

export function isRecallResult(value: unknown): value is RecallResult {
  const result = record(value);
  return result !== null
    && optional(result.ok, isBoolean)
    && optional(result.messageID, isString)
    && optional(result.text, isMessageText)
    && optional(result.senderId, isString)
    && optional(result.createdAt, isNumber)
    && optional(result.recalledAt, isNumber);
}

export function isRevealed(value: unknown): value is RevealedMessage {
  const message = record(value);
  return message !== null
    && optional(message.messageID, isString)
    && optional(message.text, isMessageText)
    && optional(message.senderId, isString)
    && optional(message.createdAt, isNumber)
    && optional(message.recalledAt, isNumber);
}

export function isResource(value: unknown): value is Resource {
  const resource = record(value);
  return resource !== null
    && optional(resource.name, isString)
    && optional(resource.uploaderName, isString)
    && optional(resource.uploaderSessionID, isString);
}

export function isResourcesPage(value: unknown): value is ResourcesPage {
  const page = record(value);
  if (page === null || !optional(page.total, isNumber)) return false;
  const resources = keepItems(page.resources, isResource);
  if (resources === null) return false;
  page.resources = resources;
  return true;
}

export function isMember(value: unknown): value is Member {
  const member = record(value);
  return member !== null
    && optional(member.sessionID, isString)
    && optional(member.membershipID, isString)
    && optional(member.name, isString)
    && optional(member.type, isString)
    && optional(member.protocol, isString)
    && optional(member.host, isString)
    && optional(member.activity, (item) => {
      const activity = record(item);
      return activity !== null
        && optional(activity.state, isString)
        && nullable(activity.observedAt, isNumber);
    });
}

export function isAnnouncement(value: unknown): value is Announcement {
  const announcement = record(value);
  return announcement !== null && optional(announcement.name, isString);
}

export function isQuestion(value: unknown): value is Question {
  const question = record(value);
  return question !== null && optional(question.senderId, isString);
}

export function isJoinRequest(value: unknown): value is JoinRequest {
  const request = record(value);
  return request !== null
    && optional(request.name, isString)
    && optional(request.participantId, isString);
}

export function isReminder(value: unknown): value is Reminder {
  const reminder = record(value);
  return reminder !== null && optional(reminder.schedule, (item) => {
    const schedule = record(item);
    return schedule !== null
      && optional(schedule.type, isString)
      && optional(schedule.expression, isString)
      && optional(schedule.timezone, isString)
      && optional(schedule.at, isString);
  });
}

export function isQuestionsAnswer(value: unknown): value is QuestionAnswer {
  const answer = record(value);
  return answer !== null && optional(answer.questionID, isString);
}

export function isOk(value: unknown): value is OkResult {
  const result = record(value);
  return result !== null && optional(result.ok, isBoolean);
}
