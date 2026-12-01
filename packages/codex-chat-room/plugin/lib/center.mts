// Central chat-room HTTP client and the room action used by the Codex MCP tool.
// This mirrors the subset of the OpenCode plugin's central mode that the
// central server can serve without a host session transport.
import os from "node:os";
import { resolveCodexConfig, type Env } from "./config.mjs";

export interface CenterConfig {
  url: string;
  token: string;
}

export interface Participant {
  id: string;
  name: string;
}

export interface RoomMessage {
  id: string;
  senderId: string;
  senderSessionID?: string;
  text: string;
  createdAt: number;
  recalledAt?: number;
}

export interface RoomPayload {
  id: string;
  name: string;
  roomId?: string;
  status?: string;
  participants?: Participant[];
  messages?: RoomMessage[];
}

export interface PollItem {
  id: string;
  senderId: string;
  senderSessionID?: string;
  text: string;
  createdAt: number;
  recalledAt?: number;
}

export interface TaskStepInput {
  text?: unknown;
  done?: unknown;
}

export interface RoomArgs {
  action: string;
  name?: string;
  roomId?: string;
  messageId?: string;
  text?: string;
  isQuestion?: boolean;
  parentMessageId?: string;
  afterSeq?: number;
  limit?: number;
  announcementName?: string;
  content?: string;
  taskId?: string;
  title?: string;
  description?: string;
  assignee?: string;
  status?: string;
  dueDate?: string;
  participants?: string[];
  conclusion?: string;
  steps?: Array<string | TaskStepInput>;
  joinPolicy?: string;
}

interface TaskFields {
  title?: string;
  description?: string;
  assignee?: string;
  status?: string;
  dueDate?: string;
  participants?: string[];
  conclusion?: string;
  steps?: unknown[];
}

interface TaskStep {
  text: string;
  done: boolean;
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export function centerConfig(env: Env = process.env): CenterConfig {
  const { url, token } = resolveCodexConfig(env);
  return { url: url.replace(/\/+$/, ""), token };
}

export function sessionIDFor(threadID: string): string {
  return `codex:${threadID}`;
}

export function identity(name?: string): string {
  return (name || `${os.userInfo().username}@${os.hostname()}`).slice(0, 64);
}

export function timeOf(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-US", { hour12: false });
}

export async function request<T = unknown>(
  cfg: CenterConfig,
  path: string,
  method: Method,
  body?: unknown,
  timeout = 15000,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${cfg.url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeout),
  });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`${method} ${path} failed (${res.status}): ${errorText(data)}`);
  }
  return data as T;
}

function errorText(data: unknown): string {
  if (data && typeof data === "object" && "error" in data) {
    const error = (data as { error?: unknown }).error;
    if (error !== undefined && error !== null) return String(error);
  }
  return "unknown";
}

function senderName(room: RoomPayload, message: RoomMessage): string {
  const participant = (room.participants || []).find((p) => p.id === message.senderId);
  return participant?.name ?? message.senderId;
}

export function formatRoom(room: RoomPayload): string {
  const members = (room.participants || []).map((p) => p.name).join(", ");
  const lines = [`Room ${room.id} (${room.name}) \u2014 members: ${members}`];
  for (const message of (room.messages || []).slice(-5)) {
    lines.push(`[${timeOf(message.createdAt)}] ${senderName(room, message)}: ${message.text}`);
  }
  return lines.join("\n");
}

function normalizeSteps(value: unknown): TaskStep[] {
  if (!Array.isArray(value)) return [];
  const steps: TaskStep[] = [];
  for (const step of value) {
    if (typeof step === "string") {
      if (step) steps.push({ text: step, done: false });
      continue;
    }
    if (step && typeof step === "object" && !Array.isArray(step)) {
      const record = step as { text?: unknown; done?: unknown };
      if (typeof record.text === "string" && record.text) steps.push({ text: record.text, done: record.done === true });
    }
  }
  return steps;
}

function formatTask(value: unknown): string {
  const task = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const steps = normalizeSteps(task.steps);
  const done = steps.filter((step) => step.done).length;
  const participants = Array.isArray(task.participants) ? task.participants : [];
  return `${task.id} [${task.status}] ${task.title}` +
    `${task.assignee ? ` (assignee: ${task.assignee})` : ""}` +
    `${task.creatorName ? ` (creator: ${task.creatorName})` : ""}` +
    `${task.dueDate ? ` (due: ${task.dueDate})` : ""}` +
    `${participants.length ? ` (participants: ${participants.join(", ")})` : ""}` +
    `${task.description ? `\n  ${task.description}` : ""}` +
    `${steps.length ? `\n  steps: ${done}/${steps.length}${steps.map((step) => `\n  - [${step.done ? "x" : " "}] ${step.text}`).join("")}` : ""}` +
    `${task.conclusion ? `\n  conclusion: ${task.conclusion}` : ""}`;
}

function formatTasks(tasks: unknown): string {
  if (!Array.isArray(tasks) || tasks.length === 0) return "no tasks";
  return tasks.map(formatTask).join("\n");
}

function taskSteps(steps: Array<string | TaskStepInput>): unknown[] {
  return steps.map((step) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) return step;
    return { text: step.text, done: step.done === true };
  });
}

function taskFields(args: RoomArgs): TaskFields {
  return {
    ...(args.title !== undefined ? { title: args.title.trim() } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
    ...(args.assignee !== undefined ? { assignee: args.assignee.trim() } : {}),
    ...(args.status !== undefined ? { status: args.status } : {}),
    ...(args.dueDate !== undefined ? { dueDate: String(args.dueDate).trim() } : {}),
    ...(Array.isArray(args.participants) ? { participants: args.participants.map((name) => String(name).trim()) } : {}),
    ...(args.conclusion !== undefined ? { conclusion: args.conclusion } : {}),
    ...(Array.isArray(args.steps) ? { steps: taskSteps(args.steps) } : {}),
  };
}

interface RoomSummary {
  id: string;
  name: string;
  participants?: Participant[];
}

interface InboxResult {
  member?: boolean;
  hasMore?: boolean;
  items?: PollItem[];
}

interface TaskEnvelope {
  task: { id: string; title: string; status: string };
}

interface Announcement {
  name: string;
  content: string;
}

export async function centerAction(cfg: CenterConfig, args: RoomArgs, sessionID: string): Promise<string> {
  switch (args.action) {
    case "list": {
      const rooms = await request<RoomSummary[]>(cfg, `/rooms?sessionID=${encodeURIComponent(sessionID)}`, "GET");
      if (!Array.isArray(rooms) || rooms.length === 0) return "no rooms yet";
      return rooms.map((r) => `${r.id} (${r.name}): ${(r.participants || []).length} members`).join("\n");
    }
    case "create": {
      const name = args.name?.trim();
      if (!name) return "error: name is required";
      const room = await request<RoomPayload>(cfg, "/rooms", "POST", {
        name,
        ownerId: identity(),
        sessionID,
        host: os.hostname(),
        ...(args.joinPolicy ? { joinPolicy: args.joinPolicy } : {}),
      });
      return formatRoom(room);
    }
    case "join": {
      const name = args.name?.trim();
      if (!name) return "error: name is required to join a room";
      if (!args.roomId) return "error: roomId is required";
      const me = identity(name);
      const room = await request<RoomPayload>(cfg, `/rooms/${encodeURIComponent(args.roomId)}/join`, "POST", {
        sessionID,
        participantId: me,
        participantName: me,
        host: os.hostname(),
      });
      if (room.status === "pending") {
        return `pending: join request sent to room ${args.roomId}; a human administrator must approve it. You are NOT a member yet: do not claim you joined, and do not send or poll until join_status reports joined.`;
      }
      return formatRoom(room);
    }
    case "join_status": {
      if (!args.roomId) return "error: roomId is required";
      const result = await request<{ status?: string }>(cfg, `/rooms/${encodeURIComponent(args.roomId)}/join-requests/status?sessionID=${encodeURIComponent(sessionID)}`, "GET");
      if (result.status === "joined") return `joined room ${args.roomId}`;
      if (result.status === "pending") return `pending: join request for room ${args.roomId} is waiting for a human administrator; you are NOT a member yet`;
      return `none: no join request for room ${args.roomId}; run join with your name to request access`;
    }
    case "leave": {
      if (!args.roomId) return "error: roomId is required";
      await request(cfg, `/rooms/${encodeURIComponent(args.roomId)}/leave`, "POST", { sessionID });
      return `left room ${args.roomId}`;
    }
    case "get_message": {
      if (!args.roomId) return "error: roomId is required";
      if (!args.messageId) return "error: messageId is required";
      const message = await request(cfg,
        `/rooms/${encodeURIComponent(args.roomId)}/messages/${encodeURIComponent(args.messageId)}?sessionID=${encodeURIComponent(sessionID)}`,
        "GET");
      return JSON.stringify(message);
    }
    case "catch_up": {
      if (!args.roomId) return "error: roomId is required";
      const afterSeq = args.afterSeq ?? 0;
      const limit = args.limit ?? 50;
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return "error: afterSeq must be a non-negative integer";
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) return "error: limit must be 1-200";
      const query = new URLSearchParams({ sessionID, afterSeq: String(afterSeq), limit: String(limit) });
      const page = await request(cfg, `/rooms/${encodeURIComponent(args.roomId)}/catch-up?${query}`, "GET");
      return JSON.stringify(page);
    }
    case "members": {
      if (!args.roomId) return "error: roomId is required";
      const room = await request<RoomPayload>(cfg, `/rooms/${encodeURIComponent(args.roomId)}`, "GET");
      const names = (room.participants || []).map((p) => p.name);
      return names.length ? names.join("\n") : "no members";
    }
    case "send": {
      if (!args.roomId) return "error: roomId is required";
      if (!args.text?.trim()) return "error: text is required";
      const text = args.text.trim();
      const room = await request<RoomPayload>(cfg, `/rooms/${encodeURIComponent(args.roomId)}/messages`, "POST", {
        sessionID,
        text,
        ...(args.isQuestion ? { isQuestion: true } : {}),
        ...(args.parentMessageId ? { parentMessageId: args.parentMessageId } : {}),
      });
      const messages = room.messages || [];
      const sentID = [...messages].reverse().find((message) => message.senderSessionID === sessionID && message.text === text)?.id
        ?? messages.at(-1)?.id;
      return `sent: ${text}\n${sentID ? `message_id=${sentID} room_id=${room.id ?? room.roomId ?? ""}\n` : ""}${formatRoom(room)}`;
    }
    case "recall": {
      if (!args.roomId) return "error: roomId is required";
      if (!args.messageId) return "error: messageId is required";
      await request(cfg, `/rooms/${encodeURIComponent(args.roomId)}/messages/${encodeURIComponent(args.messageId)}/recall`, "POST", { sessionID });
      return `recalled message ${args.messageId}`;
    }
    case "poll": {
      if (!args.roomId) return "error: roomId is required";
      const result = await request<InboxResult>(
        cfg,
        `/inbox?sessionID=${encodeURIComponent(sessionID)}&roomId=${encodeURIComponent(args.roomId)}&excludeSelf=1`,
        "GET",
      );
      if (!result.member) return "error: not joined";
      const items = (result.items || []).filter((item) => item.senderSessionID !== sessionID && !item.recalledAt);
      if (items.length === 0) return "no new messages";
      const lines = items.map((item) => `[${timeOf(item.createdAt)}] ${item.senderId}: ${item.text} (id: ${item.id})`);
      const maxTs = items.reduce((max, item) => Math.max(max, item.createdAt), 0);
      await request(cfg, "/read", "POST", { roomId: args.roomId, sessionID, ts: maxTs }).catch(() => {});
      return lines.join("\n") + (result.hasMore ? "\nMore unread messages remain; poll again." : "");
    }
    case "announcement_list":
    case "announcement_read":
    case "announcement_write":
    case "announcement_delete": {
      if (!args.roomId) return "error: roomId is required";
      const root = `/rooms/${encodeURIComponent(args.roomId)}/announcements`;
      if (args.action === "announcement_list") {
        const result = await request<{ announcements?: Announcement[] }>(cfg, root, "GET");
        return (result.announcements || []).map((item) => `${item.name}: ${item.content}`).join("\n") || "no announcements";
      }
      if (!args.announcementName) return "error: announcementName is required";
      const path = `${root}/${encodeURIComponent(args.announcementName)}`;
      if (args.action === "announcement_read") {
        const result = await request<{ announcement: Announcement }>(cfg, path, "GET");
        return `${result.announcement.name}:\n${result.announcement.content}`;
      }
      if (args.action === "announcement_write") {
        if (typeof args.content !== "string") return "error: content is required";
        const result = await request<{ announcement: Announcement }>(cfg, path, "PUT", { sessionID, content: args.content });
        return `announcement saved: ${result.announcement.name}`;
      }
      await request(cfg, path, "DELETE", { sessionID });
      return `announcement deleted: ${args.announcementName}`;
    }
    case "task_list": {
      if (!args.roomId) return "error: roomId is required";
      const result = await request<{ tasks?: unknown }>(cfg, `/rooms/${encodeURIComponent(args.roomId)}/tasks?sessionID=${encodeURIComponent(sessionID)}`, "GET");
      return formatTasks(result.tasks);
    }
    case "task_create": {
      if (!args.roomId) return "error: roomId is required";
      if (typeof args.title !== "string" || !args.title.trim()) return "error: title is required to create a task";
      const task = await request<TaskEnvelope>(cfg, `/rooms/${encodeURIComponent(args.roomId)}/tasks`, "POST", {
        sessionID,
        ...taskFields(args),
      });
      return `task created: ${task.task.title} (id: ${task.task.id}, status: ${task.task.status})`;
    }
    case "task_update": {
      if (!args.roomId) return "error: roomId is required";
      if (!args.taskId) return "error: taskId is required";
      const fields = taskFields(args);
      if (!Object.keys(fields).length) return "error: at least one of title, description, assignee, status, dueDate, participants, conclusion, or steps is required to update a task";
      if (fields.status !== undefined && !["todo", "doing", "done"].includes(fields.status)) return "error: status must be todo, doing, or done";
      if (fields.title !== undefined && !fields.title) return "error: title must contain 1 to 200 characters";
      const result = await request<TaskEnvelope>(cfg, `/rooms/${encodeURIComponent(args.roomId)}/tasks/${encodeURIComponent(args.taskId)}`, "PATCH", { sessionID, ...fields });
      return `task updated: ${result.task.title} (id: ${result.task.id}, status: ${result.task.status})`;
    }
    case "task_delete": {
      if (!args.roomId) return "error: roomId is required";
      if (!args.taskId) return "error: taskId is required";
      await request(cfg, `/rooms/${encodeURIComponent(args.roomId)}/tasks/${encodeURIComponent(args.taskId)}`, "DELETE", { sessionID });
      return `task deleted: ${args.taskId}`;
    }
    default:
      return "error: unknown action";
  }
}