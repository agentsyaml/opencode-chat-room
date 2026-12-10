import { tool } from "@opencode-ai/plugin";
import type { ToolContext as V1ToolContext } from "@opencode-ai/plugin";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import RoomService, { RoomError, type Message } from "./rooms/room-service.ts";
import {
  formatRoom,
  acknowledgeReadWithReceipts,
  identity,
  loadRegistry,
  loadRooms,
  writeState,
  readState,
  readUnreadMessages,
  recallMessage,
  senderName,
  timeOf,
  type Registry,
  type RegistryEntry,
} from "./state/store.ts";
import { flushReceiptCandidates, receiptDestination } from "./agent/agent-receipts.ts";
import { centerAction, deleteAgentResource } from "./center/center-client.ts";
import { createQueueTransport, type QueueTransport } from "./center/queue-transport.ts";
import { checkCenterInbox, RESTORE_CATCH_UP_MS } from "./center/center-inbox.ts";
import { assertDeliveryLease } from "./center/session-delivery.ts";
import { wakeSessions } from "./center/center-wake.ts";
import { clearPendingAdmission } from "./center/queue.ts";
import { createNotifier } from "./runtime/plugin-notifications.ts";
import { explicitlyAddresses } from "./center/mentions.ts";
import { createV2Setup, type V2Runtime } from "./runtime/v2-plugin.ts";
import { createV1Server } from "./runtime/v1-plugin.ts";
import { runAnnouncementTool } from "./agent/announcement-tool.ts";
import { runTaskTool } from "./agent/task-tool.ts";
import { uploadAgentResource } from "./rooms/resource-upload.ts";
import { readAgentResource, resourceReadFailure } from "./rooms/resource-read.ts";
import { adminTool, adminToolDescription, adminToolSchema } from "./agent/admin-client.ts";
import { runReminderTool } from "./center/reminder-client.ts";
import { loadRoomConfig, resolveClientSettings } from "./config/file-config.ts";
import { request } from "./center/center-client.ts";
import { configureNotificationDelay } from "./center/notification-delay.ts";
// ponytail: CHAT_ROOM_SERVER_URL switches to central mode (all state on a
// central server); unset = standalone local-file mode. A chatroom.json(c)/yaml
// file is the shared fallback; environment variables still override it.
const connection = resolveClientSettings(loadRoomConfig());
configureNotificationDelay(connection);
const centerUrl = connection.url;
const centerToken = connection.token;
// A configured OpenCode serve URL is required to wake exited sessions.
const serveWakeUrl = connection.wakeServeUrl;
type PluginRuntime = V2Runtime;

const runtimeContext = new AsyncLocalStorage<PluginRuntime>();
const defaultRuntime: PluginRuntime = {
  selfServerUrl: "",
  selfDirectory: "",
  protocol: "v1",
  transport: createQueueTransport(),
  center: { center: centerUrl, token: centerToken, directory: "" },
};
const currentRuntime = (): PluginRuntime => runtimeContext.getStore() ?? defaultRuntime;

async function withRooms<T>(
  fn: (svc: RoomService, registry: Registry) => T,
  readOnly = false,
): Promise<T> {
  const run = (svc: RoomService, registry: Registry): T => {
    try {
      return fn(svc, registry);
    } catch (err) {
      if (err instanceof RoomError) {
        return `error: ${actionableError(err)}` as unknown as T;
      }
      throw err;
    }
  };
  return readOnly ? readState(run) : writeState(run);
}

function registerSelfInState(
  service: RoomService,
  reg: Registry,
  runtime: PluginRuntime,
  roomId: string,
  sessionID: string,
  name = identity(),
  receiverOwnerID?: string,
): void {
      const latestMessageTs = service.listRooms().find((room) => room.id === roomId)?.messages.at(-1)?.createdAt ?? 0;
      const regRoom = (reg[roomId] =
        reg[roomId] ?? Object.create(null) as Record<string, RegistryEntry>);
      regRoom[sessionID] = {
        serverUrl: runtime.selfServerUrl,
        apiPrefix: runtime.protocol === "v1" ? "" : "/api",
        protocol: runtime.protocol,
        ...(receiverOwnerID ? { receiverOwnerID } : regRoom[sessionID]?.receiverOwnerID ? { receiverOwnerID: regRoom[sessionID]!.receiverOwnerID } : {}),
        name,
        directory: runtime.selfDirectory || undefined,
        // ponytail: re-join must not rewind the read watermark (unread
        // messages before the re-join would be silently dropped); a first
        // join starts reading at join time
        lastReadTs:
          regRoom[sessionID]?.lastReadTs ??
          Math.max(Date.now(), latestMessageTs),
        lastQueuedTs: regRoom[sessionID]?.lastQueuedTs,
      };
}

function unregisterSelfInState(reg: Registry, roomId: string, sessionID: string): void {
  if (!reg[roomId]) return;
  delete reg[roomId][sessionID];
  if (!Object.keys(reg[roomId]).length) delete reg[roomId];
}

async function refreshSelf(runtime: PluginRuntime, sessionID: string): Promise<void> {
  await writeState((_svc, registry) => {
    try {
      for (const members of Object.values(registry)) {
        const entry = members[sessionID];
        if (!entry) continue;
        if (runtime.protocol === "v2" && (entry.directory !== runtime.selfDirectory ||
          entry.receiverOwnerID && entry.receiverOwnerID !== runtime.transport.receiverOwnerID)) continue;
        entry.serverUrl = runtime.selfServerUrl;
        entry.apiPrefix = runtime.protocol === "v1" ? "" : "/api";
        entry.protocol = runtime.protocol;
        if (runtime.protocol !== "v2") entry.directory = runtime.selfDirectory || undefined;
      }
    } catch {
      // Existing watermarks and identities remain untouched if refresh fails.
    }
  });
}

// ponytail: push is best-effort; poll remains the fallback; log every attempt for debugging
async function bumpLastRead(
  roomId: string,
  sessionID: string,
  ts: number,
): Promise<boolean> {
  assertDeliveryLease();
  const updated = await writeState((_svc, reg) => {
    try {
      const entry = reg[roomId]?.[sessionID];
      if (entry) {
        // never rewind: an older in-flight push must not lower the watermark
        entry.lastReadTs = Math.max(entry.lastReadTs ?? 0, ts);
        return true;
      }
      return false;
    } catch {
      // best-effort: an unpromoted read position only means poll repeats
      return false;
    }
  });
  if (updated) clearPendingAdmission(sessionID, roomId, ts);
  return updated;
}

export async function acknowledgeStandalonePoll(roomID: string, sessionID: string, throughTs: number,
  messages: Message[], identityForReceipt?: { membershipID: string; receiverOwnerID?: string }): Promise<void> {
  if (!identityForReceipt) { await bumpLastRead(roomID, sessionID, throughTs); return; }
  if (!messages.length || !messages.every((message) => typeof message.id === "string" && message.id)) return;
  const result = await acknowledgeReadWithReceipts(roomID, sessionID, throughTs, messages.map((message) => message.id!), "tool", identityForReceipt);
  if (result.status === "ok") clearPendingAdmission(sessionID, roomID, result.readThroughTs ?? 0);
}

async function bumpLastQueued(
  roomId: string,
  sessionID: string,
  ts: number,
): Promise<boolean> {
  assertDeliveryLease();
  const updated = await writeState((_svc, reg) => {
    try {
      const entry = reg[roomId]?.[sessionID];
      if (entry) {
        entry.lastQueuedTs = Math.max(entry.lastQueuedTs ?? 0, ts);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  });
  if (updated) clearPendingAdmission(sessionID, roomId, ts);
  return updated;
}

const notifier = createNotifier({
  transport: () => currentRuntime().transport,
  bumpQueued: (roomId, sessionID, ts) => bumpLastQueued(roomId, sessionID, ts),
});
const { notifyRoom, notifyTarget } = notifier;
const restoreScans = new Map<string, { afterTs: number; untilTs?: number }>();
const restoreKey = (sid: string, roomID: string, ownerID = "") => JSON.stringify([ownerID, sid, roomID]);
export async function pollKnownSessions(
  sessions: ReadonlySet<string>,
  transport: QueueTransport,
  opts: PluginRuntime["center"],
): Promise<void> {
  if (opts.center) {
    await Promise.all([...sessions].map((sessionID) =>
      checkCenterInbox(opts, sessionID, transport),
    ));
    if (transport.receiverOwnerID) await flushReceiptCandidates({ destination: receiptDestination(opts.center), receiverOwnerID: transport.receiverOwnerID, center: opts.center, token: opts.token }).catch(() => {});
    return;
  }
  const [rooms, registry] = await Promise.all([loadRooms(), loadRegistry()]);
  for (const sessionID of sessions) {
    const owned = transport.mentionOnlySessions?.has(sessionID) ?? false;
    for (const room of rooms) {
      const entry = registry[room.id]?.[sessionID];
      if (!entry) continue;
      // The room's reception agent is answered without an @ mention.
      const receptionNames = room.receptionAgents?.length ? room.receptionAgents
        : room.receptionAgent ? [room.receptionAgent] : [];
      const mentionOnly = owned && !receptionNames.includes(entry.name);
      if (transport.protocol === "v2" && entry.receiverOwnerID &&
        (entry.protocol !== "v2" || entry.receiverOwnerID !== transport.receiverOwnerID)) continue;
      if (mentionOnly && (entry.protocol !== "v2" || entry.receiverOwnerID !== transport.receiverOwnerID)) continue;
      const cursor = Math.max(entry.lastReadTs ?? 0, entry.lastQueuedTs ?? 0);
      const key = restoreKey(sessionID, room.id, transport.receiverOwnerID);
      let scan = restoreScans.get(key) ?? { afterTs: cursor };
      if (scan.afterTs < cursor) scan = { ...scan, afterTs: cursor };
      if (mentionOnly) {
        const recent = await readUnreadMessages(room.id, cursor, 20, sessionID, entry.name);
        if (recent.items.some((message) => message.createdAt >= Date.now() - RESTORE_CATCH_UP_MS)) {
          await notifyTarget(sessionID, {
            roomId: room.id, roomName: room.name, roomKind: room.kind ?? "group", messages: recent.items,
          }, { ...transport, mentionOnlySessions: new Set([...transport.mentionOnlySessions ?? []].filter((id) => id !== sessionID)) });
          continue;
        }
      }
      if (mentionOnly && (scan.untilTs === undefined || scan.untilTs <= cursor)) {
        scan.untilTs = undefined;
        const tail = await readUnreadMessages(room.id, cursor, 20, sessionID, entry.name, true);
        if (tail.items.some((message) => explicitlyAddresses(message, entry.name, sessionID, room.kind))) {
          scan.untilTs = tail.items.at(-1)!.createdAt;
          scan.afterTs = Math.max(scan.afterTs, scan.untilTs);
        } else {
          const candidates = await readUnreadMessages(room.id, scan.afterTs, 20, sessionID, entry.name);
          if (!candidates.items.length) { restoreScans.set(key, scan); continue; }
          scan.afterTs = candidates.items.at(-1)!.createdAt;
          if (candidates.items.some((message) => explicitlyAddresses(message, entry.name, sessionID, room.kind))) scan.untilTs = scan.afterTs;
          restoreScans.set(key, scan);
          if (scan.untilTs === undefined) continue;
        }
      }
      if (mentionOnly) restoreScans.set(key, scan);
      const page = await readUnreadMessages(room.id, cursor, 20, sessionID, entry.name);
      if (!page.items.length) continue;
      const target = mentionOnly ? { ...transport, mentionOnlySessions: new Set([...transport.mentionOnlySessions!].filter((id) => id !== sessionID)) } : transport;
      await notifyTarget(sessionID, {
        roomId: room.id,
          roomName: room.name,
          roomKind: room.kind ?? "group",
          messages: page.items,
      }, target);
      if (mentionOnly && scan.untilTs !== undefined) {
        const queued = (await loadRegistry())[room.id]?.[sessionID]?.lastQueuedTs ?? cursor;
        if (queued >= scan.untilTs) restoreScans.delete(key);
      }
    }
  }
  await flushReceiptCandidates({ destination: receiptDestination(""), receiverOwnerID: transport.receiverOwnerID }).catch(() => {});
}

const READ_ONLY_ACTIONS = new Set(["list", "members", "poll", "join_status", "announcement_list", "announcement_read", "task_list"]);

function actionableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: unknown })?.status;
  if (/^room not found/i.test(message)) return `${message}; run room action list to get a valid room UUID`;
  if (/^not joined/i.test(message)) return `${message}; call join for this room first, and wait for approval if required`;
  if (message === "EMPTY_MESSAGE" || /message text is empty/i.test(message)) return "message text is empty; pass a non-empty text body";
  if (message === "NOT_OWNER") return "only the room owner can do this; ask the room owner or a room administrator";
  if (message === "DIRECT_ROOM_FULL") return "this direct room is limited to its two participants; create or join another room";
  if (status === 401 || message === "unauthorized") return `${message === "unauthorized" ? "unauthorized" : message}; set CHAT_ROOM_SERVER_TOKEN to the server access token, then retry`;
  if (status === 403 || message === "forbidden") return `${message === "forbidden" ? "forbidden" : message}; check that you joined this room and have permission for this action`;
  if (typeof status === "number" && status >= 500) return `${message}; the center failed to handle the request, retry later and report the server log`;
  if ((error as { name?: unknown })?.name === "TimeoutError" || /timed? ?out|aborted/i.test(message)) {
    return "center request timed out; check CHAT_ROOM_SERVER_URL and network, then retry";
  }
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(message)) {
    return "could not reach the center; check CHAT_ROOM_SERVER_URL and that the server is running";
  }
  return message;
}

export const roomArgs = z.object({
  action: z.enum(["create", "join", "join_status", "leave", "list", "send", "stream", "poll", "recall", "get_message", "catch_up", "members", "forward_targets", "forward", "upload_resource", "read_resource", "delete_resource", "announcement_list", "announcement_read", "announcement_write", "announcement_delete", "reminder_list", "reminder_create", "reminder_update", "reminder_delete", "task_list", "task_create", "task_update", "task_delete"]),
  name: z.string().max(64).optional().describe("For join: your own participant display name, NOT the room name (required). For create: the new room name."),
  roomId: z.string().optional().describe("Room UUID, not the room name. Required for resource actions and every room-scoped action."),
  messageId: z.string().optional().describe("For recall, get_message and forward: the full message ID returned by send, poll, or catch_up."),
  target: z.object({
    platform: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Target platform identifier from forward_targets."),
    account: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Target account identifier from forward_targets."),
    room: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Target room identifier from forward_targets."),
  }).optional().describe("For forward and send: one exact ready target from forward_targets; tool arguments cannot choose credentials."),
  forward: z.union([
    z.string().min(1).max(128).describe("The full ID of the relayed message you are answering; the server sends the reply back to that message's chat."),
    z.object({
      platform: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Target platform identifier from forward_targets."),
      account: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Target account identifier from forward_targets."),
      room: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Target room identifier from forward_targets."),
    }),
  ]).optional().describe("For send: queue the new reply back to the IM message it answers, by passing that message's id; sent first, then forwarded."),
  origin: z.string().min(1).max(128).optional().describe("For forward: the relayed message id whose chat the reply returns to; alternative to an explicit target."),
  resourceId: z.string().optional().describe("Resource UUID returned by upload_resource. read_resource and delete_resource also require roomId."),
  filePath: z.string().optional().describe("Absolute path to a regular local file to upload; central mode only; requires host read permission."),
  isQuestion: z.boolean().optional().describe("For send: mark the message as a question awaiting an answer."),
  parentMessageId: z.string().optional().describe("For send: the ID of the message this one answers or replies to."),
  replyToMessageID: z.string().optional().describe("Legacy alias of parentMessageId for send."),
  clientMessageID: z.string().max(100).optional().describe("For send: idempotency key; retrying with the same ID and parent creates one message."),
  afterSeq: z.number().int().min(0).optional().describe("For catch_up: return messages with seq greater than this cursor; omit to start at 0."),
  limit: z.number().int().min(1).max(200).optional().describe("For catch_up: page size from 1 to 200; the server default is 50."),
  announcementName: z.string().optional().describe("Exact announcement name from announcement_list; distinct from participant or room name."),
  content: z.string().optional().describe("Announcement content, at most 5000 Unicode characters; required for announcement_write."),
  taskId: z.string().optional().describe("Task UUID from task_list; required for task_update and task_delete."),
  title: z.string().optional().describe("Task title, 1 to 200 characters; required for task_create."),
  description: z.string().optional().describe("Task description, at most 5000 characters."),
  assignee: z.string().optional().describe("Participant display name responsible for the task; empty leaves it unassigned."),
  status: z.enum(["todo", "doing", "done"]).optional().describe("Task status; the assignee may change only this field."),
  dueDate: z.string().optional().describe("Task due date as YYYY-MM-DD; empty clears it."),
  participants: z.array(z.string()).optional().describe("Task participants as room participant display names; empty clears them."),
  conclusion: z.string().optional().describe("Task conclusion, at most 5000 characters; empty clears it."),
  steps: z.array(z.union([z.string(), z.object({ text: z.string(), done: z.boolean().optional() })])).optional().describe("Task checklist, at most 30 steps; each is text of 1 to 300 characters or {text, done}; empty clears them."),
  reminderId: z.string().optional().describe("Reminder UUID from reminder_list; required for reminder_update and reminder_delete."),
  schedule: z.discriminatedUnion("type", [z.object({ type: z.literal("once"), at: z.string(), timezone: z.string().refine((value) => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } }, "timezone must be an IANA timezone").optional() }), z.object({ type: z.literal("cron"), expression: z.string().regex(/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/), timezone: z.string().refine((value) => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } }, "timezone must be an IANA timezone").optional() })]).optional(),
  paused: z.boolean().optional(),
  joinPolicy: z.enum(["open", "approval"]).optional().describe("For create: \"approval\" holds new identities as pending until a human administrator approves them; central mode only."),
  streamId: z.string().max(100).optional().describe("For stream: stable id reused on every call; the first call creates the message, later calls rewrite it."),
  done: z.boolean().optional().describe("For stream: true on the final call; the message stops growing."),
  text: z.string().max(5000).optional().describe("Message text, at most 5000 characters; required for send."),
}).superRefine((args, ctx) => {
  if (args.action === "join" && !args.name?.trim()) {
    ctx.addIssue({ code: "custom", path: ["name"], message: "name is required to join a room; pass your participant display name" });
  }
  if (args.action === "forward" && !args.messageId) {
    ctx.addIssue({ code: "custom", path: ["messageId"], message: "messageId is required to forward; send the reply first" });
  }
  if (args.action === "forward" && !args.target) {
    ctx.addIssue({ code: "custom", path: ["target"], message: "target is required for forward; run forward_targets first" });
  }
  if (args.action === "stream" && !args.streamId) {
    ctx.addIssue({ code: "custom", path: ["streamId"], message: "streamId is required for stream; reuse it on every call" });
  }
});
type RoomArguments = z.infer<typeof roomArgs>;

const roomExecute = async (
  args: RoomArguments,
  context: V1ToolContext & { signal?: AbortSignal },
) => {
    if (args.action === "join" && !args.name?.trim()) return "error: name is required to join a room; pass your participant display name";
    const runtime = currentRuntime();
    if (args.action === "reminder_list" || args.action === "reminder_create" || args.action === "reminder_update" || args.action === "reminder_delete") {
      return await runReminderTool(runtime.center, args, context.sessionID);
    }
    if (args.action === "upload_resource") return uploadAgentResource(runtime.center, args.roomId ?? "", args.filePath ?? "", context.sessionID, context);
    if (args.action === "delete_resource") return deleteAgentResource(runtime.center, args.roomId ?? "", args.resourceId ?? "", context.sessionID);
    if (args.action === "read_resource") {
      if (!args.roomId) return "error: roomId is required for read_resource; use the room UUID, not the room name";
      if (!args.resourceId) return "error: resourceId is required for read_resource; use the resource UUID returned by upload_resource";
      try {
        if (!context.ask) return "error: host webfetch permission is unavailable";
        return await readAgentResource(runtime.center, args.roomId ?? "", args.resourceId ?? "", context, context.abort ?? context.signal);
      } catch (error) { return `error: ${resourceReadFailure(error)}`; }
    }
    try {
      const explicitV2Join = runtime.protocol === "v2" && (args.action === "create" || args.action === "join");
      // A host that cannot verify the session still knows its own receiver
      // owner; dropping it writes an ownerless membership that no receiver can
      // ever find again.
      const receiverOwnerID = explicitV2Join
        ? (runtime.transport.verifySession
          ? await runtime.transport.verifySession(context.sessionID).catch(() => undefined)
          : undefined) ?? runtime.transport.receiverOwnerID
        : undefined;
      if (runtime.center.center) {
        // ponytail: central mode — self-pull inbox first, then act via HTTP
        // (skipped for poll: poll itself pulls the inbox, so racing the
        // fire-and-forget check would read the position it just advanced;
        // get_message and catch_up stay read-only: no delivery, ack or wake)
        if (args.action !== "poll" && args.action !== "get_message" && args.action !== "catch_up" && args.action !== "forward_targets") {
          void checkCenterInbox(runtime.center, context.sessionID, runtime.transport);
        }
        return await centerAction(runtime.center, {
          ...args,
          ...(runtime.protocol === "v2" ? { protocol: "v2" as const, receiverOwnerID } : {}),
        }, context.sessionID);
      }
      if (args.action === "recall") {
        if (!args.roomId) return "error: roomId is required; use a room UUID from the room list, not the room name";
        if (!args.messageId) return "error: messageId is required; use the full message ID returned by send or poll";
        try {
          const recalled = await recallMessage(args.roomId, args.messageId, context.sessionID);
          switch (recalled.status) {
            case "ok": return `recalled message ${recalled.messageID}`;
            case "missing": return `error: message not found: ${args.messageId}`;
            case "member": return "error: not joined; call join for this room first, and wait for approval if required";
            case "forbidden": return "error: only the sender or a room admin can recall this message";
          }
        } catch (err) {
          return `error: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      const announcementResult = await runAnnouncementTool(args, context.sessionID);
      if (announcementResult !== undefined) return announcementResult;
      const taskResult = await runTaskTool(args, context.sessionID);
      if (taskResult !== undefined) return taskResult;
      if (args.action === "forward_targets" || args.action === "forward") {
        return `error: ${args.action} requires central server mode (CHAT_ROOM_SERVER_URL)`;
      }
      // ponytail: act as the identity this session registered with on join
      let selfName = identity();
      let joinPrevName: string | undefined;
      let joinPrevShared = false;
      let leaveNameShared = false;
      let pollLastRead = 0;
      let pollEntry = false;
      let pollIdentity: { membershipID: string; receiverOwnerID?: string } | undefined;
      let pollPage: Awaited<ReturnType<typeof readUnreadMessages>> | undefined;
      let pollMaxTs: number | undefined;
      const notifications: Array<{ roomId: string; roomName: string; messages: Message[] }> = [];
      if (args.action === "poll" && args.roomId) {
        const entry = (await loadRegistry())[args.roomId]?.[context.sessionID];
        pollEntry = entry !== undefined;
        if (entry?.membershipID) pollIdentity = { membershipID: entry.membershipID, ...(entry.receiverOwnerID ? { receiverOwnerID: entry.receiverOwnerID } : {}) };
        selfName = entry?.name ?? selfName;
        pollLastRead = entry?.lastReadTs ?? 0;
        if (entry) pollPage = await readUnreadMessages(args.roomId, pollLastRead, 100, context.sessionID, selfName);
      }
      const result = await withRooms<string>(
        (svc, registry) => {
        notifications.length = 0;
        if (args.roomId) {
          const members = registry[args.roomId] ?? {};
          if (args.action === "send" || args.action === "leave" || args.action === "poll") selfName = members[context.sessionID]?.name ?? selfName;
          if (args.action === "join") joinPrevName = members[context.sessionID]?.name;
          if (args.action === "join" && joinPrevName) joinPrevShared = Object.entries(members).some(([sid, entry]) => sid !== context.sessionID && entry.name === joinPrevName);
          if (args.action === "leave") leaveNameShared = Object.entries(members).some(([sid, entry]) => sid !== context.sessionID && entry.name === selfName);
          if (args.action === "poll") pollEntry = members[context.sessionID] !== undefined;
        }
        switch (args.action) {
          case "create": {
            if (!args.name?.trim()) {
              return "error: name is required for create; pass the new room name";
            }
            if (args.joinPolicy === "approval") {
              return "error: joinPolicy \"approval\" requires central mode (set CHAT_ROOM_SERVER_URL); local rooms are always open";
            }
            const created = svc.createRoom(args.name.trim(), identity());
            registerSelfInState(svc, registry, runtime, created.id, context.sessionID, undefined, receiverOwnerID);
            return formatRoom(svc, created);
          }
          case "join": {
            if (!args.roomId) {
              return "error: roomId is required; use a room UUID from the room list, not the room name";
            }
            const me = identity(args.name!.trim());
            // ponytail: F5 — re-join under a new name retires the old
            // participant, otherwise every rename leaks a ghost member;
            // skipped when another session still holds the old name
            if (
              joinPrevName !== undefined &&
              joinPrevName !== me &&
              !joinPrevShared &&
              svc.containsParticipant(args.roomId, joinPrevName)
            ) {
              svc.leaveRoom(args.roomId, joinPrevName);
            }
            const already = svc.containsParticipant(args.roomId, me);
            svc.joinRoom(args.roomId, { id: me, name: me });
            const room = svc.getRoom(args.roomId);
            registerSelfInState(svc, registry, runtime, args.roomId, context.sessionID, me, receiverOwnerID);
            if (!already) {
              // ponytail: membership events live in the message stream, so
              // the join notification rides the normal unread push
              svc.addEvent(args.roomId, `${me} joined the room`);
              notifications.push({ roomId: args.roomId, roomName: room.name, messages: [...room.messages] });
            }
            return formatRoom(svc, room);
          }
          case "leave": {
            if (!args.roomId) {
              return "error: roomId is required; use a room UUID from the room list, not the room name";
            }
            // ponytail: ora-2 M2 — mirror the join guard: if another session
            // still holds this name, remove only the registry entry, not the
            // participant (or the sibling window breaks with NOT_JOINED);
            // Do not emit a false leave event while the participant remains.
            if (!leaveNameShared) {
              svc.leaveRoom(args.roomId, selfName);
              const room = svc.getRoom(args.roomId);
              svc.addEvent(args.roomId, `${selfName} left the room`);
              notifications.push({ roomId: args.roomId, roomName: room.name, messages: [...room.messages] });
            }
            unregisterSelfInState(registry, args.roomId, context.sessionID);
            return `left room ${args.roomId}`;
          }
          case "list": {
            const rooms = svc.listRooms();
            if (rooms.length === 0) {
              return "no rooms yet";
            }
            return rooms
              .map(
                (r) =>
                  `${r.id} (${r.name}): ${svc.getParticipants(r.id).length} members`,
              )
              .join("\n");
          }
          case "members": {
            if (!args.roomId) {
              return "error: roomId is required; use a room UUID from the room list, not the room name";
            }
            const members = svc.getParticipants(args.roomId);
            return members.length > 0
              ? members.map((m) => m.name).join("\n")
              : "no members";
          }
          case "join_status": {
            if (!args.roomId) {
              return "error: roomId is required; use a room UUID from the room list, not the room name";
            }
            return registry[args.roomId]?.[context.sessionID]
              ? `joined room ${args.roomId}`
              : `none: not registered in room ${args.roomId}; run join with your name (local rooms are always open)`;
          }
          case "send": {
            if (!args.roomId) {
              return "error: roomId is required; use a room UUID from the room list, not the room name";
            }
            // Local rooms can neither thread replies nor dedupe retries; fail
            // loudly instead of silently dropping the caller's intent.
            if (args.parentMessageId || args.replyToMessageID) {
              return "error: replies require central server mode (CHAT_ROOM_SERVER_URL)";
            }
            if (args.clientMessageID) {
              return "error: clientMessageID requires central server mode (CHAT_ROOM_SERVER_URL)";
            }
            if (!args.text?.trim()) {
              return "error: text is required; pass a non-empty message body";
            }
            const msg = svc.sendMessage(
              args.roomId,
              selfName,
              args.text,
              context.sessionID,
              args.isQuestion,
            );
            const room = svc.getRoom(args.roomId);
            notifications.push({ roomId: args.roomId, roomName: room.name, messages: [...room.messages] });
            return `sent message_id=${msg.id} room_id=${room.id}`;
          }
          case "poll": {
            if (!args.roomId) {
              return "error: roomId is required; use a room UUID from the room list, not the room name";
            }
            // ponytail: gate on registry entry (session granularity) — a
            // participant-id check would pass for any session sharing the
            // same host identity
            if (!pollEntry) {
              return "error: not joined; call join for this room first, and wait for approval if required";
            }
            if (!svc.containsParticipant(args.roomId, selfName)) {
              return "error: not joined; call join for this room first, and wait for approval if required";
            }
            // ponytail: only messages newer than this session's last read (or
            // last successful push) — queue-notified messages don't repeat
            const messages = (pollPage?.items ?? []).filter((message) => !message.recalledAt);
            if (messages.length === 0) {
              return "no new messages";
            }
            pollMaxTs = messages.reduce(
              (mx, m) => Math.max(mx, m.createdAt),
              0,
            );
            return messages
              .map(
                (m) =>
                  `[${timeOf(m.createdAt)}] ${senderName(svc, m)}: ${m.text} (id: ${m.id})`,
              )
              .join("\n") + (pollPage?.hasMore ? "\nMore unread messages remain; poll again." : "");
          }
          case "get_message":
          case "catch_up":
            return `error: ${args.action} requires central server mode (CHAT_ROOM_SERVER_URL)`;
          default:
            return "error: unsupported room action";
        }
      }, READ_ONLY_ACTIONS.has(args.action));
      for (const notification of notifications) {
        void notifyRoom(notification.roomId, notification.roomName,
          context.sessionID, notification.messages).catch(() => {});
      }
      if (args.action === "poll" && pollMaxTs !== undefined && pollMaxTs > 0) {
        await acknowledgeStandalonePoll(args.roomId!, context.sessionID, pollMaxTs,
          (pollPage?.items ?? []).filter((message) => !message.recalledAt), pollIdentity);
      }
      return result;
    } catch (err) {
      return `error: ${actionableError(err)}`;
    }
};
const room = tool({
  description: "Chat room operations: create, join, leave and list rooms; send, poll and recall messages; get_message fetches one message by ID (recalled messages come back as tombstones); catch_up pages messages after a seq cursor and is read-only (no read receipt or wake). Send accepts parentMessageId to reply to a message. forward_targets lists the exact ready relay targets for this room; forward queues one already-sent reply to one listed target and reports queued, never delivered. List members, announcements and tasks; create, update and delete room tasks; manage reminders. Sent and polled messages carry full message IDs; recall takes roomId plus messageId and withdraws the message for everyone (agents their own, room admins any). Reminder schedules use the server timezone unless an IANA timezone is provided; once schedules require an ISO datetime. Upload files and media; upload_resource returns a [[resource:UUID]] marker, and the attachment renders only when that exact marker is included in a send message. Resource actions need both roomId (the room UUID) and resourceId (the UUID in the marker); the marker alone does not identify the room. read_resource saves files to a private temporary path and leaves them there until removed or system cleanup. delete_resource removes an uploaded file; servers allow human room administrators any resource and agents only their own uploads. Room joinPolicy \"approval\" makes join a pending request: you are not a member while pending, never claim otherwise, and use join_status to check whether a human administrator approved it.",
  args: roomArgs.shape,
  execute: roomExecute,
});

const admin = tool({
  description: adminToolDescription,
  args: adminToolSchema.shape,
  execute: (args, context) => adminTool(args, context, currentRuntime().center, currentRuntime().transport),
});
export const server = createV1Server({
  runtime: (input, transport) => ({
    protocol: "v1",
    selfServerUrl: transport.serverUrl ?? "",
    selfDirectory: input.directory,
    transport,
    center: { center: centerUrl, token: centerToken, directory: input.directory },
  }),
  run: (runtime, callback) => runtimeContext.run(runtime, callback),
  room,
  admin,
  observe: refreshSelf,
  checkInbox: (runtime, sessionID) => checkCenterInbox(runtime.center, sessionID, runtime.transport),
  wake: (runtime, sessions) => wakeSessions(runtime.center, runtime.transport, serveWakeUrl, sessions),
  // Only a room's reception agent keeps the live conversation; its long tasks
  // are moved to the background after ten seconds instead of blocking a reply.
  receptionOf: async (runtime, sessionID) => {
    if (!centerUrl) return false;
    const name = loadRoomConfig()?.client?.participant;
    if (!name) return false;
    const rooms = await request(runtime.center, "/rooms?sessionID=" + encodeURIComponent(sessionID), "GET") as unknown as Array<{
      joined?: unknown; receptionAgent?: unknown; receptionAgents?: string[];
    }> | undefined;
    if (!Array.isArray(rooms)) return false;
    return rooms.some((room) => room.joined === true && (
      room.receptionAgent === name || (Array.isArray(room.receptionAgents) && room.receptionAgents.includes(name))
    ));
  },
  central: Boolean(centerUrl),
});
export const setup = createV2Setup({
  runtime: (directory, transport) => ({
    protocol: "v2",
    selfServerUrl: "",
    selfDirectory: directory,
    transport,
    center: { center: centerUrl, token: centerToken, directory },
  }),
  run: (runtime, callback) => runtimeContext.run(runtime, callback),
  execute: (args, sessionID, permissionContext) => roomExecute(args, { ...permissionContext, sessionID } as V1ToolContext),
  admin: (args, sessionID, transport, center) => adminTool(args, { sessionID }, center, transport),
  observe: refreshSelf,
  poll: pollKnownSessions,
});

export const id = "chat-room";
export default { id, server, setup };
