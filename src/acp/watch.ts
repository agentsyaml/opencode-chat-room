// Opt-in ACP room watch: one trusted local ACP v1 session, one explicit room,
// one prompt per delivered notification. It never joins, reads receipts, or
// spawns a worker per message.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

import { request, type CenterOpts } from "../center/center-client.ts";
import { withMessageIds } from "../center/message-ids.ts";
import {
  claimBackgroundAttempt,
  hasAcpWatchCompletion,
  saveAcpWatchCompletion,
} from "../state/receiver-state.ts";
import { formatNotificationLines } from "../state/store.ts";
import { mcpServer, resolveAcpCenter, safeAgentText } from "./client.ts";
import { AcpConnection, AcpTimeoutError } from "./protocol.ts";

const SETUP_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 3_600_000;
const POLL_TIMEOUT_MS = 5_000;
const RETRY_MS = 1_000;
const MAX_IDLE_ERRORS = 30;
const STOP_REASONS = new Set([
  "end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled",
]);
const TERMINAL_STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);
const ACK_RETRY_DELAYS_MS = [0, 100, 250, 500, 1_000];

type InboxItem = {
  id: string;
  roomId: string;
  roomName: string;
  roomKind?: "group" | "direct";
  senderId: string;
  text: string;
  createdAt: number;
  answerQuestionExcerpt?: string;
};

type InboxResult = {
  member?: boolean;
  membershipID?: string;
  items?: InboxItem[];
  queuedTs?: Record<string, number>;
  hasMore?: boolean;
};

type WatchOptions = {
  sessionId: string;
  roomId: string;
  prompt?: string;
  cwd: string;
  command: string;
  args: string[];
};

function isDirectory(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function turnTimeout(): number {
  const raw = process.env.CHAT_ROOM_ACP_TURN_TIMEOUT_MS;
  if (raw && /^\d+$/.test(raw)) {
    const value = Number(raw);
    if (value >= MIN_TIMEOUT_MS && value <= MAX_TIMEOUT_MS) return value;
  }
  return DEFAULT_TURN_TIMEOUT_MS;
}

function parseWatchArgs(args: readonly string[]): WatchOptions | string {
  if (args.some((arg) => typeof arg !== "string")) return "arguments must be strings";
  let sessionId = "";
  let roomId = "";
  let prompt: string | undefined;
  let cwd = process.cwd();
  let command: string[] | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      command = args.slice(index + 1);
      break;
    }
    if (arg === "--session-id" || arg === "--room-id" || arg === "--prompt" || arg === "--cwd") {
      const value = args[index + 1];
      index += 1;
      if (value === undefined || value === "") return `missing value for ${arg}`;
      if (arg === "--session-id") sessionId = value;
      else if (arg === "--room-id") roomId = value;
      else if (arg === "--prompt") prompt = value;
      else cwd = path.resolve(value);
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (!command || command.length === 0) return "usage: acp watch ... -- <command> [args...]";
  if (!/^\S{1,200}$/.test(sessionId)) return "--session-id must be 1-200 characters without spaces";
  if (!/^\S{1,200}$/.test(roomId)) return "--room-id must be 1-200 characters without spaces";
  if (prompt !== undefined && prompt.length > 1_000_000) return "--prompt must be at most 1000000 characters";
  if (!isDirectory(cwd)) return "--cwd must be an existing directory";
  return { sessionId, roomId, prompt, cwd, command: command[0]!, args: command.slice(1) };
}

function writeOut(text: string): void {
  if (text) process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function diagnostic(text: string): void {
  process.stderr.write(`acp watch: ${text}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export async function runAcpWatch(args: readonly string[], cliEntry: string): Promise<number> {
  const options = parseWatchArgs(args);
  if (typeof options === "string") {
    diagnostic(options);
    return 2;
  }
  if (!path.isAbsolute(cliEntry) || !isFile(cliEntry)) {
    diagnostic("CLI entry must be an absolute file path");
    return 1;
  }
  let center;
  try {
    center = resolveAcpCenter();
  } catch (error) {
    diagnostic(error instanceof Error ? error.message : "cannot resolve center");
    return 1;
  }
  const opts: CenterOpts = { center: center.center, token: center.token };
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    windowsHide: true,
  });
  const connection = new AcpConnection(child);
  const shutdown = new AbortController();
  let stopping = false;
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    shutdown.abort();
    void connection.shutdown();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    connection.armTimeout(SETUP_TIMEOUT_MS);
    const initialize = record(await connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: false },
      },
      clientInfo: { name: "opencode-chat-room", version: "1" },
    }));
    if (initialize?.protocolVersion !== 1) throw new Error("agent does not support ACP protocol version 1");
    const created = record(await connection.request("session/new", {
      cwd: options.cwd,
      mcpServers: [mcpServer(options.sessionId, cliEntry, center.env)],
    }));
    const acpSessionId = created?.sessionId;
    if (typeof acpSessionId !== "string" || !acpSessionId) throw new Error("agent returned no session id");
    connection.setSessionId(acpSessionId);
    connection.disarmTimeout();
    if (options.prompt) {
      const turn = await promptTurn(connection, acpSessionId, options.prompt, turnTimeout());
      writeOut(turn.text);
      connection.resetOutput();
      if (turn.stopReason !== "end_turn") {
        diagnostic(`initial prompt stopped: ${turn.stopReason}`);
        return exitForStop(turn.stopReason);
      }
    }
    return await watchLoop(connection, acpSessionId, options, opts, () => stopping, shutdown.signal);
  } catch (error) {
    if (stopping) return 0;
    diagnostic(error instanceof Error ? error.message : "ACP watch failed");
    return error instanceof AcpTimeoutError ? 3 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    connection.disarmTimeout();
    await connection.shutdown();
  }
}

async function promptTurn(
  connection: AcpConnection,
  acpSessionId: string,
  text: string,
  timeoutMs: number,
): Promise<{ stopReason: string; text: string }> {
  connection.resetOutput();
  connection.markPromptActive();
  connection.armTimeout(timeoutMs);
  try {
    const result = record(await connection.request("session/prompt", {
      sessionId: acpSessionId,
      prompt: [{ type: "text", text }],
    }));
    const stopReason = result?.stopReason;
    if (typeof stopReason !== "string" || !STOP_REASONS.has(stopReason)) {
      throw new Error("agent returned an invalid stop reason");
    }
    return { stopReason, text: safeAgentText(connection.output) };
  } finally {
    connection.disarmTimeout();
    connection.markPromptDone();
  }
}

function exitForStop(stopReason: string): number {
  return stopReason === "cancelled" ? 3 : stopReason === "end_turn" ? 0 : 1;
}

type AckOutcome = "ok" | "stopped" | "stale" | "failed";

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

async function acknowledgeCompletion(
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

// One ACK path for recovered completion and fresh terminal result.
async function finishDelivery(
  connection: AcpConnection, opts: CenterOpts, options: WatchOptions, membershipID: string,
  throughTs: number, stopping: () => boolean, signal: AbortSignal,
): Promise<number | null> {
  const ack = await acknowledgeCompletion(
    opts, options.sessionId, options.roomId, membershipID, throughTs, stopping, signal,
  );
  if (ack === "ok") {
    connection.resetOutput();
    return null;
  }
  if (ack === "stopped") return 0;
  diagnostic(ack === "stale" ? "membership changed; not acknowledging" : "queue acknowledgement failed");
  return 1;
}

async function readRoomInbox(opts: CenterOpts, chatSessionId: string, roomId: string): Promise<unknown> {
  const query = new URLSearchParams({
    sessionID: chatSessionId,
    roomId,
    excludeSelf: "1",
    timeout: String(POLL_TIMEOUT_MS),
  });
  return await request(opts, `/inbox?${query.toString()}`, "GET");
}

function renderNotification(items: InboxItem[]): { text: string; omitted: boolean } {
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

function parseInbox(value: unknown): InboxResult | string {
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

async function watchLoop(
  connection: AcpConnection,
  acpSessionId: string,
  options: WatchOptions,
  opts: CenterOpts,
  stopping: () => boolean,
  signal: AbortSignal,
): Promise<number> {
  let waiting: "waiting" | "member" | undefined;
  let idleErrors = 0;
  while (!connection.isClosed) {
    let raw: unknown;
    try {
      raw = await readRoomInbox(opts, options.sessionId, options.roomId);
    } catch {
      if (connection.isClosed) return stopping() ? 0 : 1;
      idleErrors += 1;
      if (idleErrors > MAX_IDLE_ERRORS) {
        diagnostic("inbox reads kept failing");
        return 1;
      }
      diagnostic("inbox read failed; retrying");
      await sleep(RETRY_MS);
      continue;
    }
    if (connection.isClosed) return stopping() ? 0 : 1;
    const parsed = parseInbox(raw);
    if (typeof parsed === "string") {
      if (parsed.includes("membershipID")) {
        diagnostic(parsed);
        return 1;
      }
      idleErrors += 1;
      if (idleErrors > MAX_IDLE_ERRORS) {
        diagnostic("inbox responses kept failing validation");
        return 1;
      }
      diagnostic("inbox response invalid; retrying");
      await sleep(RETRY_MS);
      continue;
    }
    idleErrors = 0;
    const inbox = parsed;
    if (inbox.member !== true) {
      if (waiting !== "waiting") diagnostic(`waiting: not a member of room ${options.roomId}`);
      waiting = "waiting";
      await sleep(RETRY_MS);
      continue;
    }
    waiting = "member";
    const membershipID = inbox.membershipID;
    if (!membershipID) {
      diagnostic("center does not provide membershipID; upgrade the center");
      return 1;
    }
    const items = (inbox.items ?? []).filter((item) => item.roomId === options.roomId);
    if (!items.length) continue;
    const oldest = items.reduce((min, item) => Math.min(min, item.createdAt), items[0]!.createdAt);
    const last = items[items.length - 1]!;
    if (inbox.hasMore && last.createdAt === oldest) {
      diagnostic("oldest notification spans a paginated inbox page; not prompting");
      return 1;
    }
    const cutoff = inbox.queuedTs?.[options.roomId] ?? 0;
    const batch = items.filter((item) => item.createdAt === oldest && item.createdAt > cutoff);
    if (!batch.length) continue;
    const rendered = renderNotification(batch);
    if (rendered.omitted) {
      diagnostic("notification formatter omitted message IDs; not prompting");
      return 1;
    }
    const throughTs = batch.reduce((max, item) => Math.max(max, item.createdAt), oldest);
    const service = JSON.stringify(["acp-watch", opts.center, options.sessionId, options.roomId, membershipID]);
    let completed: boolean;
    try {
      completed = hasAcpWatchCompletion(options.sessionId, options.roomId, service, throughTs);
    } catch {
      diagnostic("completion marker unavailable; stopping");
      return 1;
    }
    if (completed) {
      const exit = await finishDelivery(connection, opts, options, membershipID, throughTs, stopping, signal);
      if (exit !== null) return exit;
      continue;
    }
    if (connection.isClosed) return stopping() ? 0 : 1;
    let claimed: boolean;
    try {
      claimed = claimBackgroundAttempt(options.sessionId, options.roomId, service, throughTs);
    } catch {
      diagnostic("attempt fence unavailable; stopping");
      return 1;
    }
    if (!claimed) {
      diagnostic("an earlier attempt for this message is unresolved; not replaying");
      return 1;
    }
    if (connection.isClosed) return stopping() ? 0 : 1;
    let turn: { stopReason: string; text: string };
    try {
      turn = await promptTurn(connection, acpSessionId, rendered.text, turnTimeout());
    } catch (error) {
      if (stopping()) return 0;
      diagnostic(error instanceof AcpTimeoutError ? "turn timed out; not replaying" : "ACP turn ended without a result; not replaying");
      return error instanceof AcpTimeoutError ? 3 : 1;
    }
    if (!TERMINAL_STOP_REASONS.has(turn.stopReason)) {
      writeOut(turn.text);
      connection.resetOutput();
      diagnostic(`turn stopped: ${turn.stopReason}; not acknowledging`);
      return exitForStop(turn.stopReason);
    }
    try {
      saveAcpWatchCompletion(options.sessionId, options.roomId, service, throughTs);
    } catch {
      writeOut(turn.text);
      connection.resetOutput();
      diagnostic("completion marker unavailable; not acknowledging");
      return 1;
    }
    writeOut(turn.text);
    connection.resetOutput();
    const exit = await finishDelivery(connection, opts, options, membershipID, throughTs, stopping, signal);
    if (exit !== null) return exit;
  }
  if (!stopping()) diagnostic("agent exited");
  return stopping() ? 0 : 1;
}
