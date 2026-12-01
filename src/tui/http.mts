// Minimal runtime-neutral HTTP client for the central chat-room server. Uses
// global fetch; requests fail fast on a dead center and honor caller aborts.
import type {
  Announcement,
  CatchUpPage,
  HistoryPage,
  InboxPage,
  JoinRequest,
  Member,
  MessageView,
  OkResult,
  Question,
  QuestionAnswer,
  RecallResult,
  Reminder,
  ReminderScheduleInput,
  Resource,
  ResourcesPage,
  RevealedMessage,
  RoomWire,
} from "./wire.mjs";
import {
  isAnnouncement,
  isCatchUpPage,
  isHistoryPage,
  isInboxPage,
  isJoinRequest,
  isMember,
  isMessageView,
  isOk,
  isQuestion,
  isQuestionsAnswer,
  isRecallResult,
  isReminder,
  isResource,
  isResourcesPage,
  isRevealed,
  isRoom,
  roomList,
} from "./wire.mjs";

const JOIN_PENDING = "Join request submitted. You are not a member yet; a human administrator must approve it.";

export type JoinStatus = "pending" | "joined" | "none";

export interface ApiOptions {
  url?: string;
  token?: string;
  requestTimeoutMs?: number;
}

export interface ApiCallOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
  parseJson?: boolean;
}

export interface ApiCallResult {
  status: number;
  data: unknown;
  response: Response;
}

export interface JoinPendingResult {
  pending: true;
  message: string;
}

export interface JoinRoomResult {
  pending: false;
  room: RoomWire | null;
}

export type JoinResult = JoinPendingResult | JoinRoomResult;

export interface JoinRequestsResult {
  status: number;
  requests: JoinRequest[];
}

export interface SendOptions {
  replyToMessageID?: string;
  parentMessageId?: string;
  isQuestion?: boolean;
  clientMessageID?: string;
}

export interface PollOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PageOptions {
  afterSeq?: number;
  limit?: number;
}

export interface ResourceContent {
  bytes: Uint8Array;
  contentType: string;
}

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const HINTS: Record<number, string> = {
  401: "unauthorized: check the server token (CHAT_ROOM_SERVER_TOKEN)",
  403: "forbidden: your session is not a room member or lacks permission",
  404: "not found: the room or resource does not exist",
  409: "conflict: you are not a room member, or the name is already in use",
};

function field(data: unknown, key: string): unknown {
  if (!data || typeof data !== "object") return undefined;
  return (data as Record<string, unknown>)[key];
}

function listField(data: unknown, key: string): unknown[] {
  const value = field(data, key);
  return Array.isArray(value) ? value : [];
}

function list<T>(data: unknown, key: string, guard: (value: unknown) => value is T): T[] {
  return listField(data, key).filter(guard);
}

function apiError(status: number, statusText: string, data: unknown): ApiError {
  const hint = HINTS[status];
  if (hint) return new ApiError(`${hint} (HTTP ${status})`, status);
  const serverText = typeof field(data, "error") === "string" ? String(field(data, "error")).trim() : "";
  const detail = serverText || statusText || "request failed";
  return new ApiError(`HTTP ${status}: ${detail}`, status);
}

function query(params: Record<string, string | number | undefined>): string {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
    .join("&");
}

// Server results as the TUI consumes them. Guards in wire.mjs validate the
// fields that would otherwise need a cast at every call site.
export interface ChatApi {
  listRooms(sessionID: string): Promise<RoomWire[]>;
  getRoom(roomId: string): Promise<RoomWire | null>;
  history(roomId: string, sessionID: string, beforeSeq?: number, limit?: number): Promise<HistoryPage | null>;
  join(roomId: string, sessionID: string, name: string): Promise<JoinResult>;
  joinStatus(roomId: string, sessionID: string): Promise<JoinStatus>;
  leave(roomId: string, sessionID: string): Promise<void>;
  getMessage(roomId: string, messageId: string, sessionID: string): Promise<MessageView | null>;
  catchUp(roomId: string, sessionID: string, options?: PageOptions): Promise<CatchUpPage | null>;
  send(roomId: string, sessionID: string, text: string, options?: SendOptions): Promise<RoomWire | null>;
  poll(roomId: string, sessionID: string, afterTs?: number, options?: PollOptions): Promise<InboxPage | null>;
  markRead(roomId: string, sessionID: string, ts: number): Promise<void>;
  members(roomId: string): Promise<Member[]>;
  announcements(roomId: string): Promise<Announcement[]>;
  saveAnnouncement(roomId: string, name: string, content: string, sessionID: string): Promise<Announcement | null>;
  deleteAnnouncement(roomId: string, name: string, sessionID: string): Promise<void>;
  questions(roomId: string): Promise<Question[]>;
  answerQuestion(roomId: string, questionId: string, sessionID: string, text: string): Promise<QuestionAnswer | null>;
  reminders(roomId: string, sessionID: string): Promise<Reminder[]>;
  createReminder(roomId: string, sessionID: string, text: string, schedule: ReminderScheduleInput): Promise<Reminder | null>;
  updateReminder(roomId: string, reminderId: string, sessionID: string, patch: Record<string, unknown>): Promise<Reminder | null>;
  deleteReminder(roomId: string, reminderId: string, sessionID: string): Promise<void>;
  recall(roomId: string, messageId: string, sessionID: string): Promise<RecallResult | null>;
  reveal(roomId: string, messageId: string, sessionID: string): Promise<RevealedMessage | null>;
  resources(roomId: string, sessionID: string, limit?: number, offset?: number): Promise<ResourcesPage | null>;
  resourceContent(roomId: string, resourceId: string): Promise<ResourceContent>;
  deleteResource(roomId: string, resourceId: string, sessionID: string): Promise<OkResult | null>;
  joinRequests(roomId: string, sessionID: string): Promise<JoinRequestsResult>;
  decideJoin(roomId: string, requestSessionID: string, sessionID: string, decision: string): Promise<OkResult | null>;
  uploadResource(roomId: string, sessionID: string, filename: string, bytes: Uint8Array): Promise<Resource | null>;
  createRoom(name: string, sessionID: string, ownerId: string, joinPolicy?: string): Promise<RoomWire | null>;
  updateRoom(roomId: string, sessionID: string, patch: Record<string, unknown>): Promise<RoomWire | null>;
  deleteRoom(roomId: string, sessionID: string): Promise<OkResult | null>;
}

export function createApi({ url, token, requestTimeoutMs = 10000 }: ApiOptions): ChatApi {
  const base = String(url ?? "").replace(/\/+$/, "");

  async function call(route: string, {
    method = "GET",
    body,
    signal,
    timeoutMs = requestTimeoutMs,
    headers: extra = {},
    parseJson = true,
  }: ApiCallOptions = {}): Promise<ApiCallResult> {
    const headers: Record<string, string> = { ...extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined && typeof body !== "string" && !(body instanceof Uint8Array)) headers["Content-Type"] = "application/json";
    const timeout = AbortSignal.timeout(timeoutMs);
    const payload = body === undefined ? undefined : typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    const res = await fetch(`${base}${route}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload as RequestInit["body"] }),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    // Binary downloads must not be cloned and JSON-parsed; that would duplicate the
    // whole payload in memory before the caller reads it.
    const data: unknown = parseJson || !res.ok
      ? await res.clone().json().catch(() => ({}))
      : {};
    if (!res.ok) throw apiError(res.status, res.statusText, data);
    return { status: res.status, data, response: res };
  }

  const room = (roomId: string) => `/rooms/${encodeURIComponent(roomId)}`;

  return {
    async listRooms(sessionID: string): Promise<RoomWire[]> {
      return roomList((await call(`/rooms?${query({ sessionID })}`)).data);
    },
    async getRoom(roomId: string): Promise<RoomWire | null> {
      const { data } = await call(room(roomId));
      return isRoom(data) ? data : null;
    },
    async history(roomId: string, sessionID: string, beforeSeq?: number, limit = 100): Promise<HistoryPage | null> {
      const pageSize = Math.min(200, Math.max(1, Math.floor(limit)));
      const params = { limit: pageSize, excludeSessionID: sessionID, beforeSeq };
      const { data } = await call(`${room(roomId)}/history?${query(params)}`);
      return isHistoryPage(data) ? data : null;
    },
    async join(roomId: string, sessionID: string, name: string): Promise<JoinResult> {
      const { status, data } = await call(`${room(roomId)}/join`, {
        method: "POST",
        body: { sessionID, participantId: name, participantName: name },
      });
      if (status === 202) {
        const message = field(data, "message");
        return { pending: true, message: typeof message === "string" ? message : JOIN_PENDING };
      }
      return { pending: false, room: isRoom(data) ? data : null };
    },
    async joinStatus(roomId: string, sessionID: string): Promise<JoinStatus> {
      const { data } = await call(`${room(roomId)}/join-requests/status?${query({ sessionID })}`);
      const status = field(data, "status");
      return status === "pending" || status === "joined" ? status : "none";
    },
    async leave(roomId: string, sessionID: string): Promise<void> {
      await call(`${room(roomId)}/leave`, { method: "POST", body: { sessionID } });
    },
    async getMessage(roomId: string, messageId: string, sessionID: string): Promise<MessageView | null> {
      const { data } = await call(`${room(roomId)}/messages/${encodeURIComponent(messageId)}?${query({ sessionID })}`);
      return isMessageView(data) ? data : null;
    },
    async catchUp(roomId: string, sessionID: string, { afterSeq, limit }: PageOptions = {}): Promise<CatchUpPage | null> {
      const pageSize = limit === undefined ? undefined : Math.min(200, Math.max(1, Math.floor(limit)));
      const { data } = await call(`${room(roomId)}/catch-up?${query({ sessionID, afterSeq, limit: pageSize })}`);
      return isCatchUpPage(data) ? data : null;
    },
    async send(roomId: string, sessionID: string, text: string, {
      replyToMessageID,
      parentMessageId,
      isQuestion,
      clientMessageID,
    }: SendOptions = {}): Promise<RoomWire | null> {
      const { data } = await call(`${room(roomId)}/messages`, {
        method: "POST",
        body: {
          sessionID,
          text,
          ...(replyToMessageID ? { replyToMessageID } : {}),
          ...(parentMessageId ? { parentMessageId } : {}),
          ...(isQuestion ? { isQuestion: true } : {}),
          ...(clientMessageID ? { clientMessageID } : {}),
        },
      });
      return isRoom(data) ? data : null;
    },
    async poll(
      roomId: string,
      sessionID: string,
      afterTs?: number,
      { signal, timeoutMs = 20000 }: PollOptions = {},
    ): Promise<InboxPage | null> {
      const wait = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : 20000;
      const after = afterTs !== undefined && Number.isFinite(afterTs) && afterTs >= 0 ? afterTs : undefined;
      const params = { sessionID, roomId, excludeSelf: 0, timeout: wait, afterTs: after };
      // The inbox holds the request for up to `wait`; the normal request timeout
      // must not cut that long poll short and report a false disconnect.
      const longPollTimeout = Math.max(requestTimeoutMs, wait + 5000);
      const { data } = await call(`/inbox?${query(params)}`, { signal, timeoutMs: longPollTimeout });
      return isInboxPage(data) ? data : null;
    },
    async markRead(roomId: string, sessionID: string, ts: number): Promise<void> {
      await call("/read", { method: "POST", body: { roomId, sessionID, ts } });
    },
    async members(roomId: string): Promise<Member[]> {
      return list((await call(`${room(roomId)}/members`)).data, "members", isMember);
    },
    async announcements(roomId: string): Promise<Announcement[]> {
      return list((await call(`${room(roomId)}/announcements`)).data, "announcements", isAnnouncement);
    },
    async saveAnnouncement(roomId: string, name: string, content: string, sessionID: string): Promise<Announcement | null> {
      const { data } = await call(`${room(roomId)}/announcements/${encodeURIComponent(name)}`, {
        method: "PUT", body: { sessionID, content },
      });
      const announcement = field(data, "announcement");
      return isAnnouncement(announcement) ? announcement : null;
    },
    async deleteAnnouncement(roomId: string, name: string, sessionID: string): Promise<void> {
      await call(`${room(roomId)}/announcements/${encodeURIComponent(name)}`, { method: "DELETE", body: { sessionID } });
    },
    async questions(roomId: string): Promise<Question[]> {
      return list((await call(`${room(roomId)}/questions`)).data, "questions", isQuestion);
    },
    async answerQuestion(roomId: string, questionId: string, sessionID: string, text: string): Promise<QuestionAnswer | null> {
      const { data } = await call(`${room(roomId)}/questions/${encodeURIComponent(questionId)}/answers`, {
        method: "POST", body: { sessionID, text },
      });
      return isQuestionsAnswer(data) ? data : null;
    },
    async reminders(roomId: string, sessionID: string): Promise<Reminder[]> {
      return list((await call(`${room(roomId)}/reminders?${query({ sessionID })}`)).data, "reminders", isReminder);
    },
    async createReminder(roomId: string, sessionID: string, text: string, schedule: ReminderScheduleInput): Promise<Reminder | null> {
      const { data } = await call(`${room(roomId)}/reminders`, { method: "POST", body: { sessionID, text, schedule } });
      const reminder = field(data, "reminder");
      return isReminder(reminder) ? reminder : null;
    },
    async updateReminder(roomId: string, reminderId: string, sessionID: string, patch: Record<string, unknown>): Promise<Reminder | null> {
      const { data } = await call(`${room(roomId)}/reminders/${encodeURIComponent(reminderId)}`, {
        method: "PATCH", body: { sessionID, ...patch },
      });
      const reminder = field(data, "reminder");
      return isReminder(reminder) ? reminder : null;
    },
    async deleteReminder(roomId: string, reminderId: string, sessionID: string): Promise<void> {
      await call(`${room(roomId)}/reminders/${encodeURIComponent(reminderId)}`, { method: "DELETE", body: { sessionID } });
    },
    async recall(roomId: string, messageId: string, sessionID: string): Promise<RecallResult | null> {
      const { data } = await call(`${room(roomId)}/messages/${encodeURIComponent(messageId)}/recall`, {
        method: "POST", body: { sessionID },
      });
      return isRecallResult(data) ? data : null;
    },
    async reveal(roomId: string, messageId: string, sessionID: string): Promise<RevealedMessage | null> {
      const { data } = await call(`${room(roomId)}/messages/${encodeURIComponent(messageId)}/content?${query({ sessionID })}`);
      return isRevealed(data) ? data : null;
    },
    async resources(roomId: string, sessionID: string, limit = 500, offset = 0): Promise<ResourcesPage | null> {
      const { data } = await call(`${room(roomId)}/resources?${query({ limit, offset })}`, {
        headers: { "x-session-id": sessionID },
      });
      return isResourcesPage(data) ? data : null;
    },
    async resourceContent(roomId: string, resourceId: string): Promise<ResourceContent> {
      const { response } = await call(`${room(roomId)}/resources/${encodeURIComponent(resourceId)}/content`, {
        parseJson: false,
      });
      return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get("content-type") ?? "" };
    },
    async deleteResource(roomId: string, resourceId: string, sessionID: string): Promise<OkResult | null> {
      const { data } = await call(`${room(roomId)}/resources/${encodeURIComponent(resourceId)}`, {
        method: "DELETE",
        body: {},
        headers: { "x-session-id": sessionID },
      });
      return isOk(data) ? data : null;
    },
    async joinRequests(roomId: string, sessionID: string): Promise<JoinRequestsResult> {
      const { status, data } = await call(`${room(roomId)}/join-requests?${query({ sessionID })}`);
      return {
        status,
        requests: Array.isArray(data) ? data.filter(isJoinRequest) : [],
      };
    },
    async decideJoin(roomId: string, requestSessionID: string, sessionID: string, decision: string): Promise<OkResult | null> {
      const { data } = await call(`${room(roomId)}/join-requests/${encodeURIComponent(requestSessionID)}/${decision}`, {
        method: "POST",
        body: { sessionID },
      });
      return isOk(data) ? data : null;
    },
    async uploadResource(roomId: string, sessionID: string, filename: string, bytes: Uint8Array): Promise<Resource | null> {
      const { data } = await call(`${room(roomId)}/resources`, {
        method: "POST",
        body: bytes,
        headers: { "x-session-id": sessionID, "x-file-name": encodeURIComponent(filename), "Content-Type": "application/octet-stream" },
      });
      const resource = field(data, "resource");
      return isResource(resource) ? resource : null;
    },
    async createRoom(name: string, sessionID: string, ownerId: string, joinPolicy = "open"): Promise<RoomWire | null> {
      const body = { name, sessionID, ownerId, joinPolicy };
      const { data } = await call("/rooms", { method: "POST", body });
      return isRoom(data) ? data : null;
    },
    async updateRoom(roomId: string, sessionID: string, patch: Record<string, unknown>): Promise<RoomWire | null> {
      const body = { sessionID, ...patch };
      const { data } = await call(`${room(roomId)}`, { method: "PATCH", body });
      return isRoom(data) ? data : null;
    },
    async deleteRoom(roomId: string, sessionID: string): Promise<OkResult | null> {
      const { data } = await call(`${room(roomId)}`, { method: "DELETE", body: { sessionID } });
      return isOk(data) ? data : null;
    },
  };
}
