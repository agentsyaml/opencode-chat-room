// Central mode room API client. Recipient runtimes poll the server and deliver
// inbox items through their host's supported notification transport.
import RoomService, {
  type Message,
  type Participant,
  type Room,
} from "../rooms/room-service.ts";
import os from "node:os";
import {
  formatRoom,
  identity,
  timeOf,
} from "../state/store.ts";
import {
  clearPendingAdmission,
} from "./queue.ts";
import type { InboxItem } from "./center-inbox.ts";
import { assertDeliveryLease } from "./session-delivery.ts";
import { formatTasks, taskFields, validateTaskFields, type Task } from "../agent/task-tool.ts";
import type { CatchUpOptions, CatchUpPage } from "../protocol/addressing.ts";
import { isForwardTarget, runForwardAction } from "./forward-client.ts";
export { queueAdmissionId } from "./queue.ts";
export { createQueueTransport, sendAsyncNotification, sendQueue } from "./queue-transport.ts";
export type { QueueTransport, PushResult } from "./queue-transport.ts";

type Json = Record<string, unknown>;

function toRoom(r: Json): Room {
  const participants = new Map<string, Participant>();
  if (Array.isArray(r.participants)) {
    for (const p of r.participants as Participant[]) {
      if (p && typeof p.id === "string" && typeof p.name === "string") {
        participants.set(p.id, p);
      }
    }
  }
  return {
    id: String(r.id ?? ""),
    name: String(r.name ?? ""),
    ownerId: String(r.ownerId ?? ""),
    createdAt: Number(r.createdAt ?? 0),
    kind: r.kind === "direct" ? "direct" : "group",
    ...(Array.isArray(r.directSessionIDs) ? { directSessionIDs: r.directSessionIDs as string[] } : {}),
    participants,
    messages: Array.isArray(r.messages) ? (r.messages as Message[]) : [],
  };
}

function svcOf(room: Json): RoomService {
  const svc = new RoomService();
  svc.hydrate([toRoom(room)]);
  return svc;
}

export type CenterOpts = { center: string; token: string; directory?: string };

export type JoinRequestStatus = "pending" | "joined" | "none";
export type JoinRequest = {
  sessionID: string;
  participantId: string;
  name: string;
  isAgent: boolean;
  createdAt: number;
};

async function reviewRequest<T>(run: Promise<T>, verb: string): Promise<T> {
  try {
    return await run;
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 403) throw new Error(`not allowed: only a human administrator or the designated management agent can ${verb} join requests`);
    if (status === 404) throw new Error("join request already handled or gone; list the pending requests again");
    if (status === 409) throw new Error("join request is stale: the requester identity or name collides; deny it and ask them to join again");
    throw error;
  }
}

export async function joinStatus(opts: CenterOpts, roomId: string, sessionID: string): Promise<JoinRequestStatus> {
  const data = await request(opts, `/rooms/${encodeURIComponent(roomId)}/join-requests/status?sessionID=${encodeURIComponent(sessionID)}`, "GET");
  return data.status === "pending" || data.status === "joined" ? data.status : "none";
}

export async function listJoinRequests(opts: CenterOpts, roomId: string, reviewerSessionID: string,
  extraHeaders?: Record<string, string>): Promise<JoinRequest[]> {
  const data = await reviewRequest(
    request(opts, `/rooms/${encodeURIComponent(roomId)}/join-requests?sessionID=${encodeURIComponent(reviewerSessionID)}`, "GET", undefined, extraHeaders),
    "list",
  );
  const rows = Array.isArray(data) ? data : [];
  return rows
    .filter((row) => row && typeof row.sessionID === "string" && typeof row.name === "string")
    .map((row) => ({
      sessionID: String(row.sessionID),
      participantId: String(row.participantId ?? row.name),
      name: String(row.name),
      isAgent: row.isAgent === true,
      createdAt: Number(row.createdAt ?? 0),
    }));
}

export async function decideJoinRequest(opts: CenterOpts, roomId: string, requestSessionID: string,
  approve: boolean, reviewerSessionID: string, extraHeaders?: Record<string, string>): Promise<void> {
  await reviewRequest(
    request(opts, `/rooms/${encodeURIComponent(roomId)}/join-requests/${encodeURIComponent(requestSessionID)}/${approve ? "approve" : "deny"}`, "POST", { sessionID: reviewerSessionID }, extraHeaders),
    approve ? "approve" : "deny",
  );
}

export async function request(
  opts: CenterOpts,
  path: string,
  method: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Json> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (opts.token) {
    headers["Authorization"] = `Bearer ${opts.token}`;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${opts.center}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    // ponytail: don't hang the tool call on a dead center
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) {
    // The server says why and what to do next (a channel send refusal names the
    // members who may send); dropping it leaves the agent unable to tell anyone.
    const hint = data.hint === undefined ? "" : ` (${String(data.hint)})`;
    throw Object.assign(new Error(`${String(data.error ?? `center error ${res.status}`)}${hint}`), { status: res.status });
  }
  return data;
}

/** Fetch one message by stable ID; a recalled message returns the server tombstone. */
export async function getMessage(opts: CenterOpts, roomId: string, messageId: string, sessionID: string): Promise<Json> {
  return request(
    opts,
    `/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}?sessionID=${encodeURIComponent(sessionID)}`,
    "GET",
  );
}

export type { CatchUpOptions, CatchUpPage };

/** Page forward from a persisted seq. Strictly read-only: no receipts, read
 * watermark, wake, or model call happens on this path. */
export async function catchUp(
  opts: CenterOpts,
  roomId: string,
  params: CatchUpOptions,
): Promise<CatchUpPage> {
  const { sessionID, afterSeq, limit } = params;
  if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
    throw new Error("afterSeq must be a non-negative integer");
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
    throw new Error("limit must be between 1 and 200");
  }
  const query = new URLSearchParams({ sessionID });
  if (afterSeq !== undefined) query.set("afterSeq", String(afterSeq));
  if (limit !== undefined) query.set("limit", String(limit));
  return (await request(
    opts,
    `/rooms/${encodeURIComponent(roomId)}/catch-up?${query}`,
    "GET",
  )) as unknown as CatchUpPage;
}

export async function markQueued(
  opts: CenterOpts,
  roomId: string,
  sessionID: string,
  ts: number,
): Promise<boolean> {
  assertDeliveryLease();
  return request(opts, "/queued", "POST", { roomId, sessionID, ts })
    .then(() => true)
    .catch(() => false);
}

export async function deleteAgentResource(opts: CenterOpts, roomID: string, resourceID: string, sessionID: string): Promise<string> {
  if (!opts.center) return "error: resource deletion requires CHAT_ROOM_SERVER_URL (central server mode)";
  if (!roomID) return "error: roomId is required; use a room UUID from the room list, not the room name";
  if (!resourceID) return "error: resourceId is required; use the resource UUID returned by upload_resource";
  try {
    await request(opts, `/rooms/${encodeURIComponent(roomID)}/resources/${encodeURIComponent(resourceID)}`, "DELETE", {}, { "X-Session-ID": sessionID });
    return `deleted resource ${resourceID}`;
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function centerAction(
  opts: CenterOpts,
  args: {
    action: string;
    name?: string;
    roomId?: string;
    messageId?: string;
    parentMessageId?: string;
    replyToMessageID?: string;
    clientMessageID?: string;
    afterSeq?: number;
    limit?: number;
    text?: string;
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
    steps?: Array<string | { text: string; done?: boolean }>;
    isQuestion?: boolean;
    receiverOwnerID?: string;
    protocol?: "v1" | "v2";
    joinPolicy?: "open" | "approval";
    target?: unknown;
    forward?: unknown;
    origin?: unknown;
  streamId?: string;
  done?: boolean;
  },
  sessionID: string,
): Promise<string> {
  const { center, token } = opts;
  switch (args.action) {
    case "list": {
      const rooms = (await request(opts, `/rooms?sessionID=${encodeURIComponent(sessionID)}`, "GET")) as unknown as Json[];
      if (!Array.isArray(rooms) || rooms.length === 0) {
        return "no rooms yet";
      }
      return rooms
        .map(
          (r) =>
            `${r.id} (${r.name}): ${
              Array.isArray(r.participants) ? r.participants.length : 0
            } members`,
        )
        .join("\n");
    }
    case "create": {
      if (!args.name?.trim()) {
        return "error: name is required for create; pass the new room name";
      }
      const room = await request(opts, "/rooms", "POST", {
        name: args.name.trim(),
        ownerId: identity(),
        sessionID,
        // Record the owning host so only that host wakes this session.
        host: os.hostname(),
        directory: opts.directory,
        ...(args.joinPolicy ? { joinPolicy: args.joinPolicy } : {}),
        ...(args.protocol === "v2" ? { protocol: "v2", receiverOwnerID: args.receiverOwnerID } : {}),
      });
      return formatRoom(svcOf(room), toRoom(room));
    }
    case "join": {
      if (!args.name?.trim()) {
        return "error: name is required to join a room; pass your participant display name";
      }
      if (!args.roomId) {
        return "error: roomId is required; use a room UUID from the room list, not the room name";
      }
      const me = identity(args.name.trim());
      const room = await request(
        opts,
        `/rooms/${encodeURIComponent(args.roomId)}/join`,
        "POST",
        {
          sessionID,
          participantId: me,
          participantName: me,
          // Record the owning host so only that host wakes this session.
          host: os.hostname(),
          directory: opts.directory,
          ...(args.protocol === "v2" ? { protocol: "v2", receiverOwnerID: args.receiverOwnerID } : {}),
        },
      );
      if (room.status === "pending") {
        return `pending: join request sent to room ${args.roomId}; a human administrator must approve it. You are NOT a member yet: do not claim you joined, and do not send or poll until join_status reports joined.`;
      }
      return formatRoom(svcOf(room), toRoom(room));
    }
    case "join_status": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      const status = await joinStatus(opts, args.roomId, sessionID);
      if (status === "joined") return `joined room ${args.roomId}`;
      if (status === "pending") {
        return `pending: join request for room ${args.roomId} is waiting for a human administrator; you are NOT a member yet`;
      }
      return `none: no join request for room ${args.roomId}; run join with your name to request access`;
    }
    case "leave": {
      if (!args.roomId) {
        return "error: roomId is required; use a room UUID from the room list, not the room name";
      }
      await request(
        opts,
        `/rooms/${encodeURIComponent(args.roomId)}/leave`,
        "POST",
        { sessionID },
      );
      return `left room ${args.roomId}`;
    }
    case "members": {
      if (!args.roomId) {
        return "error: roomId is required; use a room UUID from the room list, not the room name";
      }
      const room = await request(
        opts,
        `/rooms/${encodeURIComponent(args.roomId)}`,
        "GET",
      );
      const svc = svcOf(room);
      const members = svc.getParticipants(toRoom(room).id);
      return members.length > 0
        ? members.map((m) => m.name).join("\n")
        : "no members";
    }
    case "announcement_list":
    case "announcement_read":
    case "announcement_write":
    case "announcement_delete": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      if (args.action !== "announcement_list" && !args.announcementName) return "error: announcementName is required; run announcement_list, then pass one listed name exactly";
      const root = `/rooms/${encodeURIComponent(args.roomId)}/announcements`;
      if (args.action === "announcement_list") {
        const result = await request(opts, root, "GET") as { announcements: Array<{ name: string; content: string }> };
        return result.announcements.map((item) => `${item.name}: ${item.content}`).join("\n") || "no announcements";
      }
      const path = `${root}/${encodeURIComponent(args.announcementName!)}`;
      if (args.action === "announcement_read") {
        const result = await request(opts, path, "GET") as { announcement: { name: string; content: string } };
        return `${result.announcement.name}:\n${result.announcement.content}`;
      }
      if (args.action === "announcement_write") {
        if (typeof args.content !== "string") return "error: content is required; pass the announcement text";
        const result = await request(opts, path, "PUT", { sessionID, content: args.content }) as { announcement: { name: string; content: string } };
        return `announcement saved: ${result.announcement.name}`;
      }
      await request(opts, path, "DELETE", { sessionID });
      return `announcement deleted: ${args.announcementName}`;
    }
    case "task_list": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      const result = await request(opts, `/rooms/${encodeURIComponent(args.roomId)}/tasks?sessionID=${encodeURIComponent(sessionID)}`, "GET") as { tasks?: Task[] };
      return formatTasks(Array.isArray(result.tasks) ? result.tasks : []);
    }
    case "task_create": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      const error = validateTaskFields(args, true);
      if (error) return `error: ${error}`;
      const result = await request(opts, `/rooms/${encodeURIComponent(args.roomId)}/tasks`, "POST", {
        sessionID,
        ...taskFields(args),
      }) as { task: Task };
      return `task created: ${result.task.title} (id: ${result.task.id}, status: ${result.task.status})`;
    }
    case "task_update": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      if (!args.taskId) return "error: taskId is required; run task_list to get a task ID";
      const error = validateTaskFields(args, false);
      if (error) return `error: ${error}`;
      const fields = taskFields(args);
      if (!Object.keys(fields).length) return "error: at least one of title, description, assignee, status, dueDate, participants, conclusion, or steps is required to update a task";
      const result = await request(opts, `/rooms/${encodeURIComponent(args.roomId)}/tasks/${encodeURIComponent(args.taskId)}`, "PATCH", {
        sessionID,
        ...fields,
      }) as { task: Task };
      return `task updated: ${result.task.title} (id: ${result.task.id}, status: ${result.task.status})`;
    }
    case "task_delete": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      if (!args.taskId) return "error: taskId is required; run task_list to get a task ID";
      await request(opts, `/rooms/${encodeURIComponent(args.roomId)}/tasks/${encodeURIComponent(args.taskId)}`, "DELETE", { sessionID });
      return `task deleted: ${args.taskId}`;
    }
    case "get_message": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      if (!args.messageId) return "error: messageId is required; use the full message ID returned by send, poll, or catch_up";
      return JSON.stringify(await getMessage(opts, args.roomId, args.messageId, sessionID));
    }
    case "catch_up": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      if (args.afterSeq !== undefined && (!Number.isSafeInteger(args.afterSeq) || args.afterSeq < 0)) {
        return "error: afterSeq must be a non-negative integer";
      }
      if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 200)) {
        return "error: limit must be between 1 and 200";
      }
      const page = await catchUp(opts, args.roomId, {
        sessionID,
        ...(args.afterSeq === undefined ? {} : { afterSeq: args.afterSeq }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      });
      return JSON.stringify(page);
    }
    case "forward_targets":
      return runForwardAction(opts, args, sessionID);
    case "forward":
      return runForwardAction(opts, { ...args, origin: typeof args.origin === "string" ? args.origin : typeof args.forward === "string" ? args.forward : undefined }, sessionID);
    case "stream": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      if (!args.streamId?.trim()) return "error: streamId is required; reuse the same id for every chunk";
      if (!args.text?.trim()) return "error: text is required; pass the full text so far, not only the new chunk";
      const written = await request(
        opts,
        `/rooms/${encodeURIComponent(args.roomId)}/streams`,
        "POST",
        {
          sessionID,
          streamId: args.streamId.trim(),
          text: args.text.trim(),
          ...(args.done ? { done: true } : {}),
        },
      ) as { messageId?: string; done?: boolean };
      return `stream ${written?.done ? "completed" : "updated"}${written?.messageId ? ` message_id=${written.messageId}` : ""}`;
    }
    case "send": {
      if (!args.roomId) {
        return "error: roomId is required; use a room UUID from the room list, not the room name";
      }
      if (!args.text?.trim()) {
        return "error: text is required; pass a non-empty message body";
      }
      const room = await request(
        opts,
        `/rooms/${encodeURIComponent(args.roomId)}/messages`,
        "POST",
        {
          sessionID,
          text: args.text.trim(),
          ...(args.isQuestion ? { isQuestion: true } : {}),
          // replyToMessageID stays for old callers; parentMessageId is the alias
          // the server and the newer agent surfaces use.
          ...(args.replyToMessageID ? { replyToMessageID: args.replyToMessageID } : {}),
          ...(args.parentMessageId ? { parentMessageId: args.parentMessageId } : {}),
          ...(args.clientMessageID ? { clientMessageID: args.clientMessageID } : {}),
        },
      );
      const parsed = toRoom(room);
      const sentID = [...parsed.messages].reverse()
        .find((message) => message.senderSessionID === sessionID && message.text === args.text!.trim())?.id
        ?? parsed.messages.at(-1)?.id;
      const sent = `sent${sentID ? ` message_id=${sentID}` : ""} room_id=${parsed.id}`;
      // target belongs to the forward action; passing it on send used to be ignored silently.
      if (args.forward === undefined && args.target !== undefined) {
        return `${sent}\nerror: use forward (not target) to queue this reply in the same call`;
      }
      if (args.forward === undefined) return sent;
      // A string is the relayed message being answered: the server resolves the
      // destination chat from its own record of that message.
      const forwardOrigin = typeof args.forward === "string" ? args.forward.trim() : "";
      if (!forwardOrigin && !isForwardTarget(args.forward)) {
        return `${sent}\nerror: forward must be the relayed message id being answered, or one target from forward_targets`;
      }
      if (!sentID) return `${sent}\nerror: forward skipped because the sent message id is unknown`;
      const forwarded = await runForwardAction(
        opts,
        { action: "forward", roomId: args.roomId, messageId: sentID, ...(forwardOrigin ? { origin: forwardOrigin } : { target: args.forward }) },
        sessionID,
      );
      return `${sent}\n${forwarded}`;
    }
    case "recall": {
      if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
      if (!args.messageId) return "error: messageId is required; use the full message ID returned by send or poll";
      await request(opts, `/rooms/${encodeURIComponent(args.roomId)}/messages/${encodeURIComponent(args.messageId)}/recall`, "POST", { sessionID });
      return `recalled message ${args.messageId}`;
    }
    case "poll": {
      if (!args.roomId) {
        return "error: roomId is required; use a room UUID from the room list, not the room name";
      }
      let member: { membershipID?: string; receiverOwnerID?: string } | undefined;
      let legacyCenter = false;
      try {
        const registry = await request(opts, `/rooms/${encodeURIComponent(args.roomId)}/registry`, "GET") as Record<string, { membershipID?: string; receiverOwnerID?: string }>;
        member = registry[sessionID];
        legacyCenter = Boolean(member && !member.membershipID);
      } catch (error) { legacyCenter = (error as { status?: number }).status === 404; }
      const result = (await request(
        opts,
        `/inbox?sessionID=${encodeURIComponent(sessionID)}&roomId=${encodeURIComponent(args.roomId)}&excludeSelf=0`,
        "GET",
      )) as unknown as { member: boolean; items: InboxItem[]; hasMore?: boolean };
      // ponytail: F6 — same gate as standalone: only members can read
      if (!result.member) {
        return "error: not joined; call join for this room first, and wait for approval if required";
      }
      const items = (Array.isArray(result.items) ? result.items : [])
        .filter((item) => item.senderSessionID !== sessionID && !item.recalledAt);
      if (items.length === 0) {
        return "no new messages";
      }
      const lines = items.map(
        (it) => `[${timeOf(it.createdAt)}] ${it.senderId}: ${it.text} (chat_message_id=${it.id})`,
      );
      // ponytail: F7 — serialize the acknowledgment before returning so a
      // following action cannot race the read watermark update. A failure only
      // repeats the messages, never loses them.
      const maxTs = items.reduce((mx, it) => Math.max(mx, it.createdAt), 0);
      const exactIDs = items.map((item) => item.id);
      const body = {
        roomId: args.roomId,
        sessionID,
        ts: maxTs,
        ...(member?.membershipID && exactIDs.every((id) => typeof id === "string" && id)
          ? { messageIDs: exactIDs, membershipID: member.membershipID, evidence: "tool",
              ...(member.receiverOwnerID ? { receiverOwnerID: member.receiverOwnerID } : {}) }
          : {}),
      };
      if (member?.membershipID && !exactIDs.every((id) => typeof id === "string" && id)) {
        // Without stable IDs, do not perform an unguarded watermark update.
      } else if (member?.membershipID || legacyCenter) {
        await request(opts, "/read", "POST", body)
          .then(() => clearPendingAdmission(sessionID, args.roomId!, maxTs))
          .catch(() => {});
      }
      return lines.join("\n") + (result.hasMore ? "\nMore unread messages remain; poll again." : "");
    }
    default:
      return "error: unknown action";
  }
}
