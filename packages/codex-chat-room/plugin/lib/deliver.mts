// Delivery: turn unread central inbox items into Codex queued user messages.
// Codex exposes the supported path through `codex queue`, which appends to the
// thread's persisted queue and resumes an unloaded thread when asked to.
import { spawn } from "node:child_process";
import { request, sessionIDFor, timeOf, type CenterConfig, type PollItem } from "./center.mjs";

const MAX_MESSAGES = 20;
const MAX_TEXT = 300;

export interface DeliveryItem extends PollItem {
  roomId: string;
  roomName: string;
  roomKind?: string;
  answerQuestionExcerpt?: string;
}

interface InboxResult {
  member?: boolean;
  items?: DeliveryItem[];
  queuedTs?: Record<string, number>;
}

export interface DeliveryRoom {
  roomId: string;
  roomName: string;
  roomKind?: string;
  items: DeliveryItem[];
}

interface QueueResult {
  code: number;
  stderr: string;
}

export interface SpawnedChild {
  stderr: { on(event: "data", listener: (chunk: unknown) => void): unknown } | null;
  on(event: "close", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: { stdio: ["ignore", "ignore", "pipe"] },
) => SpawnedChild;

export interface DeliveryOptions {
  log?: (line: string) => void;
  spawnFn?: SpawnFunction;
  timeoutMs?: number;
  bin?: string;
}

export interface StartDeliveryOptions extends DeliveryOptions {
  cfg: CenterConfig;
  threadID: string;
}

function visibleText(text: unknown): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

// `<at>@name</at>` reaches the agent raw so it copies the tagged mention form.
// A budget cut inside one would show broken markup, so stop before the tag.
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  for (const mention of text.matchAll(/<at>@[^<\r\n]+<\/at>/g)) {
    const start = mention.index ?? 0;
    if (start >= max) break;
    if (start + mention[0].length > max) return `${text.slice(0, start)}\u2026`;
  }
  return `${text.slice(0, max)}\u2026`;
}

export function formatPrompt(room: DeliveryRoom, items: DeliveryItem[]): string {
  const context = room.roomKind === "direct"
    ? `Direct conversation in room ${room.roomName} (${room.roomId})`
    : `New messages in room ${room.roomName} (${room.roomId})`;
  const lines: string[] = [];
  for (const item of items.slice(-MAX_MESSAGES)) {
    const text = visibleText(item.text);
    const body = cutText(text, MAX_TEXT);
    if (item.answerQuestionExcerpt) lines.push(`  \u21b3 Answer to: \u201c${visibleText(item.answerQuestionExcerpt)}\u201d`);
    lines.push(`- [${timeOf(item.createdAt)}] ${item.senderId}: (id: ${item.id}) ${body}`);
  }
  return `<notification>\n${context}:\n${lines.join("\n")}\n</notification>`;
}

export function queueArgs(threadID: string, prompt: string, bin: string = process.env.CHAT_ROOM_CODEX_BIN || "codex"): [string, string[]] {
  return [bin, ["queue", "--thread", threadID, "--message", prompt, "--resume"]];
}

export function runQueue(threadID: string, prompt: string, options: { spawnFn?: SpawnFunction; bin?: string } = {}): Promise<QueueResult> {
  const [bin, args] = queueArgs(threadID, prompt, options.bin);
  const spawnFn = options.spawnFn ?? spawn;
  return new Promise((resolve) => {
    let stderr = "";
    let child: SpawnedChild;
    try {
      child = spawnFn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (error) {
      resolve({ code: -1, stderr: errorMessage(error) });
      return;
    }
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 2000) stderr += String(chunk);
    });
    child.on("error", (error) => resolve({ code: -1, stderr: errorMessage(error) }));
    child.on("close", (code) => resolve({ code: code ?? -1, stderr: stderr.trim() }));
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function deliverOnce(cfg: CenterConfig, threadID: string, options: DeliveryOptions = {}): Promise<{ delivered: number; failed: number }> {
  const sessionID = sessionIDFor(threadID);
  const timeout = options.timeoutMs ?? 10000;
  const result = await request<InboxResult>(
    cfg,
    `/inbox?sessionID=${encodeURIComponent(sessionID)}&excludeSelf=1&timeout=${timeout}`,
    "GET",
    undefined,
    timeout + 15000,
  );
  if (!result.member) return { delivered: 0, failed: 0 };
  const queuedTs = result.queuedTs ?? {};
  const rooms = new Map<string, DeliveryRoom>();
  for (const item of result.items || []) {
    if (item.recalledAt || item.createdAt <= (queuedTs[item.roomId] ?? 0)) continue;
    const group = rooms.get(item.roomId) ?? { roomId: item.roomId, roomName: item.roomName, roomKind: item.roomKind, items: [] };
    if (group.items.length < MAX_MESSAGES) group.items.push(item);
    rooms.set(item.roomId, group);
  }
  let delivered = 0;
  let failed = 0;
  for (const room of rooms.values()) {
    const prompt = formatPrompt(room, room.items);
    const queued = await runQueue(threadID, prompt, options);
    if (queued.code !== 0) {
      failed++;
      (options.log ?? console.error)(`[codex-chat-room] queue failed for ${room.roomId}: ${queued.stderr || `exit ${queued.code}`}`);
      continue;
    }
    const maxTs = room.items.reduce((max, item) => Math.max(max, item.createdAt), 0);
    try {
      await request(cfg, "/queued", "POST", { roomId: room.roomId, sessionID, ts: maxTs });
      delivered++;
    } catch (error) {
      // shortcut: at-least-once delivery — a failed watermark update repeats
      // the queued prompt on the next poll; upgrade if duplicates become a problem
      failed++;
      (options.log ?? console.error)(`[codex-chat-room] watermark update failed for ${room.roomId}: ${errorMessage(error)}`);
    }
  }
  return { delivered, failed };
}

export function startDelivery({ cfg, threadID, log = console.error, spawnFn, timeoutMs = 15000, bin }: StartDeliveryOptions): { stop(): void } {
  let stopped = false;
  let failures = 0;
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const run = async (): Promise<void> => {
    while (!stopped) {
      try {
        const result = await deliverOnce(cfg, threadID, { log, spawnFn, timeoutMs, bin });
        failures = result.failed > 0 ? failures + 1 : 0;
        if (result.failed > 0) await wait(Math.min(5000 * 2 ** failures, 60000));
        // A pending session returns immediately with no items; avoid busy-polling
        // the center until approval makes it a member.
        else if (result.delivered === 0) await wait(1500);
      } catch (error) {
        failures++;
        log(`[codex-chat-room] delivery poll failed: ${errorMessage(error)}`);
        await wait(Math.min(5000 * 2 ** failures, 60000));
      }
    }
  };
  void run();
  return { stop() { stopped = true; } };
}
