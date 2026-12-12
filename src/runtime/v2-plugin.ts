import type { Skill, Plugin } from "@opencode/plugin";
import { z } from "zod";
import { request, type QueueTransport } from "../center/center-client.ts";
import { backgroundOwnSession, discoverVerifiedHost, verifyHostSession } from "./background.ts";
import { receiverOwnerID } from "../state/receiver-owner.ts";
import { watchBlockedSession } from "./blocked-watch.ts";
import { receptionOf, receptionWatch } from "./reception-watch.ts";
import { attachV2Receiver } from "./v2-receiver.ts";
import { observeReceiptContext, receiptDestination } from "../agent/agent-receipts.ts";
import { chatroomSkill } from "../agent/chatroom-skill.ts";
import { adminToolDescription, adminToolSchema } from "../agent/admin-client.ts";

type CenterOptions = { center: string; token: string; directory?: string };
export type V2Runtime = {
  protocol: "v1" | "v2";
  selfServerUrl: string;
  selfDirectory: string;
  transport: QueueTransport;
  center: CenterOptions;
};

export function createV2Setup(deps: {
  runtime(directory: string, transport: QueueTransport): V2Runtime;
  run<T>(runtime: V2Runtime, callback: () => T): T;
  execute(args: z.infer<ReturnType<typeof roomSchema>>, sessionID: string, permissionContext: { directory: string; worktree?: string; signal?: AbortSignal; ask(input: { permission: string; patterns: string[]; always: string[]; metadata: Record<string, unknown> }): Promise<void> }): Promise<string>;
  admin?: (args: z.infer<typeof adminToolSchema>, sessionID: string, transport: QueueTransport, center: CenterOptions) => Promise<string>;
  observe(runtime: V2Runtime, sessionID: string): Promise<void>;
  poll(sessions: ReadonlySet<string>, transport: QueueTransport, center: CenterOptions): Promise<void>;
  resolveOwner?: () => Promise<string | undefined>;
  attachReceiver?: typeof attachV2Receiver;
}) {
  return async (context: Plugin.Context): Promise<() => Promise<void>> => {
    const sessions = new Set<string>();
    const directory = context.location.directory;
    const version = context.app?.version ?? "";
    const host = version ? await discoverVerifiedHost(version).catch(() => undefined) : undefined;
    const ownerID = host ? await receiverOwnerID(host.origin) : undefined;
    let ownerRetry: ReturnType<typeof setInterval> | undefined;
    const transport: QueueTransport = {
      directory,
      protocol: "v2",
      receiverOwnerID: ownerID,
      verifySession: (sessionID) => verifyHostSession(sessionID, version),
      backgroundSession: (sessionID) => backgroundOwnSession(sessionID, version),
      promptQueue: async (sessionID, id, text, delivery) => {
        const result = await context.session.prompt({ sessionID, id, text, delivery, resume: true });
        // A queued steer has a separate fallback for blocked turns.
        if (delivery === "steer") watchBlockedSession(sessionID, id, version);
        return result;
      },
    };
    const runtime = deps.runtime(directory, transport);
    const slowRuns = receptionWatch(
      id => deps.run(runtime, () => receptionOf(runtime, id)),
      id => transport.backgroundSession!(id),
      id => deps.run(runtime, () => deps.poll(new Set([id]), transport, runtime.center)),
    );
    let toolRegistration: { dispose(): Promise<void> } | undefined;
    let adminRegistration: { dispose(): Promise<void> } | undefined;
    let commandRegistration: { dispose(): Promise<void> } | undefined;
    let promptRegistration: { dispose(): Promise<void> } | undefined;
    let contextRegistration: { dispose(): Promise<void> } | undefined;
    let skillRegistration: { dispose(): Promise<void> } | undefined;
    let toolGuardRegistration: { dispose(): Promise<void> } | undefined;
    let afterRegistration: { dispose(): Promise<void> } | undefined;
    let releaseReceiver: (() => void) | undefined;

    try {
      skillRegistration = await context.skill.transform((editor) => {
        if (!editor.get(chatroomSkill.id)) editor.add({
          ...chatroomSkill,
          id: chatroomSkill.id as Skill.ID,
          name: chatroomSkill.name as Skill.Name,
          path: chatroomSkill.path as Skill.Info["path"],
        });
      });
      promptRegistration = await context.session.hook("prompt", async (input) => {
        sessions.add(input.sessionID);
        await deps.run(runtime, () => deps.observe(runtime, input.sessionID));
      });
      contextRegistration = await context.session.hook("context", async (input) => {
        try {
          if (!transport.receiverOwnerID) {
            if (deps.resolveOwner) transport.receiverOwnerID = await deps.resolveOwner();
            else if (version) {
              const host = await discoverVerifiedHost(version).catch(() => undefined);
              if (host) transport.receiverOwnerID = await receiverOwnerID(host.origin);
            }
          }
          if (transport.receiverOwnerID) observeReceiptContext(input.sessionID, input.messages,
            receiptDestination(runtime.center.center), transport.receiverOwnerID);
        } catch { /* Context evidence never fails model preparation. */ }
      });
      toolRegistration = await context.tool.transform((editor) => editor.add({
        name: "room",
        description: "Chat room operations: create, join, join_status, leave and list rooms; send and poll messages; get_message fetches one message by ID (recalled messages come back as tombstones); catch_up pages messages after a seq cursor and is read-only (no read receipt or wake); send accepts parentMessageId to reply. forward_targets lists the exact ready relay targets for this room; forward queues one already-sent reply to one listed target and reports queued, never delivered. List members, announcements and tasks; create, update and delete room tasks; manage reminders. In an approval room join returns pending: you are not a member yet; call join_status to check whether an administrator approved you. Reminder schedules use the server timezone unless an IANA timezone is provided; once schedules require an ISO datetime. Upload files and media; upload_resource returns a [[resource:UUID]] marker, and the attachment renders only when that exact marker is included in a send message. read_resource saves files to a private temporary path and leaves them there until removed or system cleanup. delete_resource removes an uploaded file; servers allow human room administrators any resource and agents only their own uploads.",
        options: { codemode: false },
        input: roomSchema(),
        execute: async (args, toolContext) => {
          sessions.add(toolContext.sessionID);
          return deps.run(runtime, async () => {
            await deps.observe(runtime, toolContext.sessionID);
            const permissionContext = {
              directory: context.location.directory,
              worktree: context.location.directory,
              signal: toolContext.signal,
              ask: (input: { permission: string; patterns: string[]; always: string[]; metadata: Record<string, unknown> }) => context.permission.assert({
                sessionID: toolContext.sessionID,
                agent: toolContext.agent,
                action: input.permission,
                resources: input.patterns,
                save: input.always,
                metadata: input.metadata,
                source: { type: "tool", messageID: toolContext.messageID, id: toolContext.id },
              }),
            };
            const result = await deps.execute(args, toolContext.sessionID, permissionContext);
            return { content: [{ type: "text", text: result }] };
          });
        },
      }));
      // A session that belongs to a room asks there, where the question is
      // recorded and every member sees it; the host dialog reaches one person.
      const toolHook = (context.tool as { hook?: unknown }).hook;
      if (typeof toolHook === "function") afterRegistration = await context.tool.hook("execute.after", async (input) => {
        slowRuns.finish(input.sessionID, input.id);
      });
      if (typeof toolHook === "function") toolGuardRegistration = await context.tool.hook("execute.before", async (input) => {
        if (input.tool !== "question") {
          slowRuns.start(input.sessionID, input.id);
          return;
        }
        let member = false;
        try {
          member = await deps.run(runtime, () => roomMembership(runtime.center, input.sessionID));
        } catch {
          return; // A center that cannot answer must not block the agent's tooling.
        }
        if (member) throw new Error("Do not ask through the host dialog while this session belongs to a room. Send the question in the room instead: room tool, action send, isQuestion true, with the room ID and enough context for the human to answer.");
      });
      if (deps.admin) adminRegistration = await context.tool.transform((editor) => editor.add({
        name: "admin",
        description: adminToolDescription,
        options: { codemode: false },
        input: adminToolSchema,
        execute: async (args, toolContext) => ({ content: [{ type: "text", text: await deps.run(runtime,
          () => deps.admin!(args, toolContext.sessionID, transport, runtime.center)) }] }),
      }));
      commandRegistration = await context.command.transform((editor) => editor.add({
        name: "room",
        description: "Chat room operations",
        execute: async ({ sessionID, prompt, delivery }) => {
          sessions.add(sessionID);
          await deps.run(runtime, () => deps.observe(runtime, sessionID));
          await context.session.prompt({
            sessionID,
            text: `${prompt.text}\n\nThe user invoked /room. Use the room tool to perform this command.`,
            files: prompt.files,
            agents: prompt.agents,
            skills: prompt.skills,
            delivery,
          });
        },
      }));
      const attachReceiver = deps.attachReceiver ?? attachV2Receiver;
      releaseReceiver = attachReceiver({
        sessions, version, transport, center: runtime.center,
        poll: (ids, target, center) => {
          if (target.receiverOwnerID) transport.receiverOwnerID = target.receiverOwnerID;
          return deps.run(runtime, () => deps.poll(ids, target, center));
        },
      });
      // Host discovery has a short timeout and can miss a slow start. Without an owner
      // identity the receiver polls nothing, so retry until it resolves.
      if (!transport.receiverOwnerID && version) {
        const resolve = async () => {
          const found = await discoverVerifiedHost(version).catch(() => undefined);
          const resolved = found ? await receiverOwnerID(found.origin).catch(() => undefined) : undefined;
          if (!resolved) return;
          transport.receiverOwnerID = resolved;
          if (ownerRetry) clearInterval(ownerRetry);
          ownerRetry = undefined;
        };
        ownerRetry = setInterval(() => void resolve(), 5000);
        ownerRetry.unref?.();
      }
    } catch (error) {
      slowRuns.dispose();
      if (ownerRetry) clearInterval(ownerRetry);
      releaseReceiver?.();
      await dispose(toolRegistration, adminRegistration, commandRegistration, promptRegistration, contextRegistration, skillRegistration, toolGuardRegistration, afterRegistration);
      throw error;
    }
    return async () => {
      slowRuns.dispose();
      if (ownerRetry) clearInterval(ownerRetry);
      releaseReceiver?.();
      await dispose(toolRegistration, adminRegistration, commandRegistration, promptRegistration, contextRegistration, skillRegistration, toolGuardRegistration, afterRegistration);
    };
  };
}

export function roomSchema() {
  return z.object({
    action: z.enum(["create", "join", "join_status", "leave", "list", "send", "stream", "poll", "get_message", "catch_up", "members", "forward_targets", "forward", "upload_resource", "read_resource", "delete_resource", "announcement_list", "announcement_read", "announcement_write", "announcement_delete", "reminder_list", "reminder_create", "reminder_update", "reminder_delete", "task_list", "task_create", "task_update", "task_delete"]),
    name: z.string().max(64).optional().describe("For join: your own participant display name, NOT the room name (required). For create: the new room name."),
    roomId: z.string().optional(),
    messageId: z.string().optional().describe("For get_message and forward: the full message ID returned by send, poll, or catch_up."),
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
    resourceId: z.string().optional(),
    filePath: z.string().optional().describe("Local regular file to upload; central mode only; requires host read permission."),
    isQuestion: z.boolean().optional(),
    parentMessageId: z.string().optional().describe("For send: the ID of the message this one answers or replies to."),
    replyToMessageID: z.string().optional().describe("Legacy alias of parentMessageId for send."),
    clientMessageID: z.string().max(100).optional().describe("For send: idempotency key; retrying with the same ID and parent creates one message."),
    afterSeq: z.number().int().min(0).optional().describe("For catch_up: return messages with seq greater than this cursor; omit to start at 0."),
    limit: z.number().int().min(1).max(200).optional().describe("For catch_up: page size from 1 to 200; the server default is 50."),
    announcementName: z.string().optional().describe("Name of a room announcement; distinct from participant or room name."),
    content: z.string().optional().describe("Announcement content, at most 5000 Unicode characters."),
    taskId: z.string().optional().describe("Task UUID from task_list; required for task_update and task_delete."),
    title: z.string().optional().describe("Task title, 1 to 200 characters; required for task_create."),
    description: z.string().optional().describe("Task description, at most 5000 characters."),
    assignee: z.string().optional().describe("Participant display name responsible for the task; empty leaves it unassigned."),
    status: z.enum(["todo", "doing", "done"]).optional().describe("Task status; the assignee may change only this field."),
    dueDate: z.string().optional().describe("Task due date as YYYY-MM-DD; empty clears it."),
    participants: z.array(z.string()).optional().describe("Task participants as room participant display names; empty clears them."),
    conclusion: z.string().optional().describe("Task conclusion, at most 5000 characters; empty clears it."),
    steps: z.array(z.union([z.string(), z.object({ text: z.string(), done: z.boolean().optional() })])).optional().describe("Task checklist, at most 30 steps; each is text of 1 to 300 characters or {text, done}; empty clears them."),
    reminderId: z.string().optional(),
    schedule: z.discriminatedUnion("type", [z.object({ type: z.literal("once"), at: z.string(), timezone: z.string().refine((value) => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } }, "timezone must be an IANA timezone").optional() }), z.object({ type: z.literal("cron"), expression: z.string().regex(/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/), timezone: z.string().refine((value) => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } }, "timezone must be an IANA timezone").optional() })]).optional(),
    streamId: z.string().max(100).optional().describe("For stream: a stable id for one growing reply; reuse it on every call."),
    done: z.boolean().optional().describe("For stream: true on the final call; the message stops being rewritten."),
    paused: z.boolean().optional(),
    text: z.string().max(5000).optional(),
  }).superRefine((args, ctx) => {
    if (args.action === "join" && !args.name?.trim()) {
      ctx.addIssue({ code: "custom", path: ["name"], message: "name is required to join a room" });
    }
    if (args.action === "forward" && !args.messageId) {
      ctx.addIssue({ code: "custom", path: ["messageId"], message: "messageId is required to forward; send the reply first" });
    }
    if (args.action === "forward" && !args.target) {
      ctx.addIssue({ code: "custom", path: ["target"], message: "target is required for forward; run forward_targets first" });
    }
  });
}

// One answer for the guard: is this session a member of any room right now?
async function roomMembership(center: CenterOptions, sessionID: string): Promise<boolean> {
  const rooms = await request(center, `/rooms?sessionID=${encodeURIComponent(sessionID)}`, "GET");
  return Array.isArray(rooms) && rooms.some((room) => (room as { joined?: unknown }).joined === true);
}

async function dispose(...registrations: ({ dispose(): Promise<void> } | undefined)[]) {
  await Promise.all(registrations.map((registration) => registration?.dispose()));
}
