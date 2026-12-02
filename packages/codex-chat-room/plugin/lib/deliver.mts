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
  delayMs?: number;
  jitterMs?: number;
  random?: () => number;
  now?: () => number;
  shouldStop?: () => boolean;
  pendingDeadlines?: Map<string, number>;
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

// A named mention is the only thing that skips the wait. @all/@所有人 and
// messages beyond the 300-character preflight do not count. A recipient whose
// own display name is exactly a broadcast name is still excluded.
export function namedMention(item: PollItem, recipient: string, sessionID?: string): boolean {
  if (!recipient.trim()) return false;
  if (recipient === "all" || recipient === "所有人") return false;
  if (item.senderId === "system" && !item.id?.startsWith("reminder:")) return false;
  if (sessionID !== undefined && item.senderSessionID === sessionID) return false;
  const escaped = recipient.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<![\\p{L}\\p{N}_.@])(?:<at>)?@${escaped}(?:</at>)?(?![\\p{L}\\p{N}_])`, "u").exec(item.text);
  return match !== null && match.index + match[0].length <= MAX_TEXT;
}

interface RegistryEntry {
  name?: string;
}

async function memberName(cfg: CenterConfig, roomId: string, sessionID: string): Promise<string | undefined> {
  try {
    const registry = await request<Record<string, RegistryEntry>>(
      cfg, `/rooms/${encodeURIComponent(roomId)}/registry`, "GET");
    const name = registry[sessionID]?.name;
    return typeof name === "string" && name ? name : undefined;
  } catch {
    // Without an authoritative name, treat the room as unmentioned (wait)
    // rather than widening delivery.
    return undefined;
  }
}

function sampleWait(delayMs: number, jitterMs: number, random: () => number): number {
  const raw = random();
  const unit = Math.min(Math.max(Number.isFinite(raw) ? raw : 0, 0), 0.999999999);
  return delayMs + Math.floor(unit * (jitterMs + 1));
}

// A room is ready when it is named in the current snapshot, when its deadline
// has passed, or when delay/jitter are disabled. Otherwise only its deadline
// is kept, never the message payload.
async function roomReady(
  cfg: CenterConfig,
  sessionID: string,
  room: DeliveryRoom,
  options: DeliveryOptions,
  now: number,
): Promise<boolean> {
  const delayMs = options.delayMs ?? 0;
  const jitterMs = options.jitterMs ?? 0;
  if (delayMs === 0 && jitterMs === 0) return true;
  const deadlines = options.pendingDeadlines;
  if (!deadlines) return true;
  const deadline = deadlines.get(room.roomId);
  if (deadline !== undefined && now >= deadline) return true;
  const name = await memberName(cfg, room.roomId, sessionID);
  if (name && room.items.some((item) => namedMention(item, name, sessionID))) {
    // Keep readiness expired until ack succeeds: if the queue fails and the
    // mention disappears from the next snapshot, the retry must not re-sample.
    deadlines.set(room.roomId, now);
    return true;
  }
  if (deadline !== undefined) return false;
  const sampled = now + sampleWait(delayMs, jitterMs, options.random ?? Math.random);
  deadlines.set(room.roomId, sampled);
  return now >= sampled;
}

const INBOX_TIMEOUT_MS = 15000;
const PENDING_POLL_CAP_MS = 500;
const PENDING_SCAN_INTERVAL_MS = 250;

/** Long-poll up to the next pending deadline, capped so mentions are seen soon. */
export function nextInboxTimeout(deadlines: ReadonlyMap<string, number>, now: number): number {
  if (deadlines.size === 0) return INBOX_TIMEOUT_MS;
  let earliest = Infinity;
  for (const deadline of deadlines.values()) earliest = Math.min(earliest, deadline);
  const remaining = earliest - now;
  return remaining > 0 ? Math.min(PENDING_POLL_CAP_MS, remaining) : 0;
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

async function deliverRoom(
  cfg: CenterConfig,
  threadID: string,
  sessionID: string,
  room: DeliveryRoom,
  options: DeliveryOptions,
): Promise<{ delivered: number; failed: number }> {
  if (options.shouldStop?.()) return { delivered: 0, failed: 0 };
  const prompt = formatPrompt(room, room.items);
  const queued = await runQueue(threadID, prompt, options);
  if (queued.code !== 0) {
    (options.log ?? console.error)(`[codex-chat-room] queue failed for ${room.roomId}: ${queued.stderr || `exit ${queued.code}`}`);
    return { delivered: 0, failed: 1 };
  }
  const maxTs = room.items.reduce((max, item) => Math.max(max, item.createdAt), 0);
  try {
    await request(cfg, "/queued", "POST", { roomId: room.roomId, sessionID, ts: maxTs });
    options.pendingDeadlines?.delete(room.roomId);
    return { delivered: 1, failed: 0 };
  } catch (error) {
    // shortcut: at-least-once delivery — a failed watermark update repeats
    // the queued prompt on the next poll; upgrade if duplicates become a problem
    (options.log ?? console.error)(`[codex-chat-room] watermark update failed for ${room.roomId}: ${errorMessage(error)}`);
    return { delivered: 0, failed: 1 };
  }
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
  if (!result.member) {
    options.pendingDeadlines?.clear();
    return { delivered: 0, failed: 0 };
  }
  const queuedTs = result.queuedTs ?? {};
  const rooms = new Map<string, DeliveryRoom>();
  for (const item of result.items || []) {
    if (item.recalledAt || item.createdAt <= (queuedTs[item.roomId] ?? 0)) continue;
    const group = rooms.get(item.roomId) ?? { roomId: item.roomId, roomName: item.roomName, roomKind: item.roomKind, items: [] };
    if (group.items.length < MAX_MESSAGES) group.items.push(item);
    rooms.set(item.roomId, group);
  }
  // A pending room missing from the current authoritative snapshot was
  // recalled, left, or already handled; never queue its stale payload.
  for (const roomId of [...(options.pendingDeadlines?.keys() ?? [])]) {
    if (!rooms.has(roomId)) options.pendingDeadlines?.delete(roomId);
  }
  const now = (options.now ?? Date.now)();
  let delivered = 0;
  let failed = 0;
  for (const room of rooms.values()) {
    if (options.shouldStop?.()) break;
    if (!(await roomReady(cfg, sessionID, room, options, now))) continue;
    if (options.shouldStop?.()) break;
    const outcome = await deliverRoom(cfg, threadID, sessionID, room, options);
    delivered += outcome.delivered;
    failed += outcome.failed;
  }
  return { delivered, failed };
}

export function startDelivery({ cfg, threadID, log = console.error, spawnFn, timeoutMs, bin, delayMs = 0, jitterMs = 2000 }: StartDeliveryOptions): { stop(): void } {
  let stopped = false;
  let failures = 0;
  const pendingDeadlines = new Map<string, number>();
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const run = async (): Promise<void> => {
    while (!stopped) {
      const pollTimeout = pendingDeadlines.size > 0
        ? nextInboxTimeout(pendingDeadlines, Date.now())
        : timeoutMs ?? INBOX_TIMEOUT_MS;
      const cycleStarted = Date.now();
      try {
        const result = await deliverOnce(cfg, threadID, {
          log,
          spawnFn,
          timeoutMs: pollTimeout,
          bin,
          delayMs,
          jitterMs,
          pendingDeadlines,
          shouldStop: () => stopped,
        });
        if (stopped) break;
        failures = result.failed > 0 ? failures + 1 : 0;
        if (result.failed > 0) {
          const backoff = Math.min(5000 * 2 ** failures, 60000);
          await wait(pendingDeadlines.size ? Math.min(backoff, PENDING_POLL_CAP_MS) : backoff);
        } else if (result.delivered === 0) {
          if (pendingDeadlines.size === 0) {
            await wait(1500);
          } else if (Date.now() - cycleStarted < PENDING_SCAN_INTERVAL_MS) {
            // A nonempty inbox returns immediately even when every room is
            // still pending; bound the gap between pending scans.
            const next = nextInboxTimeout(pendingDeadlines, Date.now());
            await wait(next === 0 ? PENDING_SCAN_INTERVAL_MS : Math.min(PENDING_SCAN_INTERVAL_MS, next));
          }
        }
      } catch (error) {
        failures++;
        log(`[codex-chat-room] delivery poll failed: ${errorMessage(error)}`);
        const backoff = Math.min(5000 * 2 ** failures, 60000);
        await wait(pendingDeadlines.size ? Math.min(backoff, PENDING_POLL_CAP_MS) : backoff);
      }
    }
  };
  void run();
  return { stop() { stopped = true; } };
}
