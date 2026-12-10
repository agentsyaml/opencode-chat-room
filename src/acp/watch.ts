// Opt-in ACP room watch: one trusted local ACP session (v2, else v1), one
// explicit room, one prompt per delivered notification. It never joins, reads
// receipts, or spawns a worker per message.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { request, type CenterOpts } from "../center/center-client.ts";
import {
  claimBackgroundAttempt,
  hasAcpWatchCompletion,
  receiverStateDirectory,
  saveAcpWatchCompletion,
} from "../state/receiver-state.ts";
import { mcpServer, negotiate, resolveAcpCenter, safeAgentText } from "./client.ts";
import {
  acknowledgeCompletion,
  joinRoom,
  parseInbox,
  readRoomInbox,
  renderNotification,
} from "./watch-center.ts";
import { parseWatchArgs, type WatchOptions } from "./watch-args.ts";
import { record } from "./json.ts";
import { sleep } from "./watch-util.ts";
import { AcpConnection, AcpTimeoutError } from "./protocol.ts";

// A cold agent may spend ~30s fetching its model config before session/new
// answers; a shorter limit silently drops the first message after a restart.
const SETUP_TIMEOUT_MS = 60_000;
const DEFAULT_TURN_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 3_600_000;
const RETRY_MS = 1_000;
const MAX_IDLE_ERRORS = 30;
// A resume can fail for a reason that clears in seconds (a cold agent still
// starting, a network blip). Retrying is what protects the agent's context, so
// one attempt plus three retries; the saved id survives even when they run out.
function resumeRetryDelays(): number[] {
  const raw = process.env.CHAT_ROOM_ACP_RESUME_RETRY_MS ?? "1000,2000,4000";
  const delays = raw.split(",").map((value) => Number(value.trim())).filter((value) => Number.isFinite(value) && value >= 0);
  return delays.length ? delays : [1_000, 2_000, 4_000];
}
const STOP_REASONS = new Set([
  "end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled", "error",
]);
const TERMINAL_STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);
// Repeat deliveries happen after a crash; the agent decides from its history.
const REPEAT_NOTICE =
  "(This message may have reached you before the watcher restarted. If you already handled it, reply briefly that it is handled and do not repeat the work.)";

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

function writeOut(text: string): void {
  if (text) process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function diagnostic(text: string): void {
  process.stderr.write(`acp watch: ${text}\n`);
}

// The agent's own session is what carries context. Persist its id per room and
// resume it on restart; a missing or rejected id falls back to a new session.
type SavedSession = { sessionId: string; cwd: string };

function sessionFile(): string {
  return path.join(receiverStateDirectory(), "acp-sessions.json");
}

function readSavedSession(key: string): SavedSession | undefined {
  try {
    const parsed = JSON.parse(readFileSync(sessionFile(), "utf8")) as Record<string, SavedSession>;
    const entry = parsed[key];
    return entry && typeof entry.sessionId === "string" && typeof entry.cwd === "string" ? entry : undefined;
  } catch {
    return undefined;
  }
}

function writeSavedSession(key: string, value: SavedSession): void {
  let parsed: Record<string, SavedSession> = {};
  try { parsed = JSON.parse(readFileSync(sessionFile(), "utf8")) as Record<string, SavedSession>; } catch { parsed = {}; }
  parsed[key] = value;
  const file = sessionFile();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(parsed), { mode: 0o600 });
  renameSync(temp, file);
}

// Only a refusal that cannot change by retrying retires the saved session:
// the agent no longer has it (-32002), or it does not implement the method /
// rejects the parameters (-32601 / -32602). A timeout or a dead child may work
// on the next restart, so the saved id stays.
const PERMANENT_RESUME_CODES = new Set(["-32002", "-32601", "-32602"]);
export function isPermanentResumeFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = /JSON-RPC error (-?\d+)/.exec(message)?.[1];
  return code !== undefined && PERMANENT_RESUME_CODES.has(code);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A session this run gave up on is still the agent's context; keep its id in a
// side file so a person can resume it by hand instead of it being overwritten.
function keepStaleSession(key: string, value: SavedSession): void {
  try {
    const file = path.join(receiverStateDirectory(), "acp-sessions-stale.json");
    let parsed: Record<string, SavedSession & { at?: number }> = {};
    try { parsed = JSON.parse(readFileSync(file, "utf8")) as typeof parsed; } catch { parsed = {}; }
    parsed[key] = { ...value, at: Date.now() };
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(parsed), { mode: 0o600 });
  } catch { /* keeping a stale id is best effort; the run must continue */ }
}

function forgetSavedSession(key: string): void {
  try {
    const parsed = JSON.parse(readFileSync(sessionFile(), "utf8")) as Record<string, SavedSession>;
    if (!(key in parsed)) return;
    delete parsed[key];
    writeFileSync(sessionFile(), JSON.stringify(parsed), { mode: 0o600 });
  } catch { /* a missing file already means nothing to forget */ }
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
    const { version, initialize } = await negotiate(connection);
    const server = mcpServer(options.sessionId, cliEntry, center.env);
    const mcpServers = [version === 2 ? { type: "stdio", ...server } : server];
    const key = `${center.center}|${options.sessionId}|${options.roomId}`;
    const saved = readSavedSession(key);
    let acpSessionId: string | undefined;
    // v2 removed session/load: it always resumes through session/resume. A v1
    // agent may omit loadSession, and asking anyway only earns an error.
    const canResume = version === 2 || record(record(initialize)?.agentCapabilities)?.loadSession === true;
    if (saved && saved.cwd === options.cwd && !canResume) {
      // Nothing to resume with, and a stale entry would be retried on every
      // restart, so retire it once here.
      forgetSavedSession(key);
    }
    if (saved && saved.cwd === options.cwd && canResume) {
      const resumeMethod = version === 2 ? "session/resume" : "session/load";
      // Resuming keeps the agent's own context; the replay arrives as updates
      // and must not leak into the next turn's stdout.
      const retryDelays = resumeRetryDelays();
      for (let attempt = 0; attempt <= retryDelays.length && !acpSessionId; attempt += 1) {
        try {
          const loaded = record(await connection.request(resumeMethod, {
            sessionId: saved.sessionId,
            cwd: options.cwd,
            mcpServers,
          }));
          const resumed = typeof loaded?.sessionId === "string" && loaded.sessionId ? loaded.sessionId : saved.sessionId;
          connection.resetOutput();
          acpSessionId = resumed;
        } catch (error) {
          // Only the agent saying it no longer has that session retires the id;
          // a timeout or a dead child says nothing about the session.
          if (isPermanentResumeFailure(error)) {
            diagnostic(`could not resume the previous agent session (${describeError(error)}); starting a new one`);
            forgetSavedSession(key);
            break;
          }
          const wait = retryDelays[attempt];
          if (wait === undefined || connection.isClosed) {
            // Staying offline would stop reception entirely: keep the old id
            // where a person can find it, and serve with a fresh session.
            keepStaleSession(key, saved);
            diagnostic(`resume failed after ${attempt + 1} attempts (${describeError(error)}); context lost, starting a new session, previous id kept in acp-sessions-stale.json`);
            break;
          }
          diagnostic(`could not resume the previous agent session (${describeError(error)}); retrying in ${wait}ms`);
          await sleep(wait);
        }
      }
    }
    if (!acpSessionId) {
      const created = record(await connection.request("session/new", {
        cwd: options.cwd,
        // v2 marks the transport; v1 stdio entries carry no discriminator.
        mcpServers,
      }));
      const createdId = created?.sessionId;
      if (typeof createdId !== "string" || !createdId) throw new Error("agent returned no session id");
      acpSessionId = createdId;
      try { writeSavedSession(key, { sessionId: createdId, cwd: options.cwd }); } catch { /* resuming next time is best effort */ }
    }
    connection.setSessionId(acpSessionId);
    connection.disarmTimeout();
    if (options.prompt) {
      const turn = await promptTurn(connection, acpSessionId, options.prompt, turnTimeout(), version);
      writeOut(turn.text);
      connection.resetOutput();
      if (turn.stopReason !== "end_turn") {
        diagnostic(`initial prompt stopped: ${turn.stopReason}`);
        return exitForStop(turn.stopReason);
      }
    }
    return await watchLoop(connection, acpSessionId, options, opts, version, () => stopping, shutdown.signal);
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
  version: 1 | 2,
  steer = false,
): Promise<{ stopReason: string; text: string }> {
  // A steered turn shares the running turn's deadline and output buffer: the
  // text is only for stdout, while delivery happens through the room tool.
  if (!steer) {
    connection.resetOutput();
    connection.armTimeout(timeoutMs);
  }
  connection.markPromptActive();
  try {
    const prompt = { sessionId: acpSessionId, prompt: [{ type: "text", text }] };
    let stopReason: unknown;
    if (version === 2) {
      // v2 acknowledges insertion only; the turn ends with an idle state_update.
      const idle = connection.waitForIdle();
      const accepted = record(await connection.request("session/prompt", prompt));
      if (typeof accepted?.messageId !== "string" || !accepted.messageId) {
        throw new Error("agent did not accept the prompt");
      }
      const state = await idle;
      stopReason = state.stopReason ?? (state.closed ? "error" : "end_turn");
    } else {
      stopReason = record(await connection.request("session/prompt", prompt))?.stopReason;
    }
    if (typeof stopReason !== "string" || !STOP_REASONS.has(stopReason)) {
      throw new Error("agent returned an invalid stop reason");
    }
    return { stopReason, text: safeAgentText(connection.output) };
  } finally {
    if (!steer) connection.disarmTimeout();
    connection.markPromptDone();
  }
}

function exitForStop(stopReason: string): number {
  return stopReason === "cancelled" ? 3 : stopReason === "end_turn" ? 0 : 1;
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

async function watchLoop(
  connection: AcpConnection,
  acpSessionId: string,
  options: WatchOptions,
  opts: CenterOpts,
  version: 1 | 2,
  stopping: () => boolean,
  signal: AbortSignal,
): Promise<number> {
  let waiting: "waiting" | "member" | undefined;
  let idleErrors = 0;
  let failure: number | null = null;
  // Join once at startup: an existing membership keeps this host on the record,
  // and a room with approval still waits for a reviewer.
  if (options.joinName) diagnostic(await joinRoom(opts, options, options.joinName));
  const running = new Map<number, Promise<void>>();
  while (!connection.isClosed && failure === null) {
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
    const cutoff = inbox.queuedTs?.[options.roomId] ?? 0;
    // One notification timestamp is one turn. Without steer only the oldest
    // waits for the queue; with steer the next timestamp may start while an
    // earlier turn still runs.
    const times = [...new Set(items.map((item) => item.createdAt))]
      .filter((time) => time > cutoff)
      .sort((left, right) => left - right);
    const oldest = options.steer ? times.find((time) => !running.has(time)) : times[0];
    if (oldest === undefined) continue;
    const last = items[items.length - 1]!;
    if (inbox.hasMore && last.createdAt === oldest) {
      diagnostic("oldest notification spans a paginated inbox page; not prompting");
      return 1;
    }
    const batch = items.filter((item) => item.createdAt === oldest);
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
    // A turn for this batch is already running; the queue still lists it
    // because its acknowledgement waits for that turn.
    if (running.has(throughTs)) continue;
    if (connection.isClosed) return stopping() ? 0 : 1;
    let claimed: boolean;
    try {
      claimed = claimBackgroundAttempt(options.sessionId, options.roomId, service, throughTs);
    } catch {
      diagnostic("attempt fence unavailable; stopping");
      return 1;
    }
    // An unresolved attempt means an earlier process may have delivered this
    // message. Ask once more, saying so, instead of stalling the reception:
    // the agent can tell from its own history whether it already answered.
    if (!claimed) diagnostic("an earlier attempt for this message is unresolved; asking once more");
    const text = claimed ? rendered.text : `${rendered.text}\n\n${REPEAT_NOTICE}`;
    const steer = options.steer && running.size > 0;
    const task = runTurn(connection, acpSessionId, version, opts, options, membershipID, throughTs, service, text, steer, stopping, signal)
      .then((exit) => { if (exit !== null && failure === null) failure = exit; })
      .catch(() => { if (failure === null) failure = 1; })
      .finally(() => { running.delete(throughTs); });
    running.set(throughTs, task);
    // Without steer the loop serializes; with steer the poll below can start
    // the next message while this turn keeps running.
    if (!options.steer) await task;
    if (failure !== null) break;
  }
  if (running.size) await Promise.allSettled([...running.values()]);
  if (failure !== null) return failure;
  if (!stopping() && !connection.isClosed) diagnostic("agent exited");
  return stopping() || connection.isClosed ? (stopping() ? 0 : 1) : 1;
}

async function runTurn(
  connection: AcpConnection,
  acpSessionId: string,
  version: 1 | 2,
  opts: CenterOpts,
  options: WatchOptions,
  membershipID: string,
  throughTs: number,
  service: string,
  text: string,
  steer: boolean,
  stopping: () => boolean,
  signal: AbortSignal,
): Promise<number | null> {
  let turn: { stopReason: string; text: string };
  try {
    turn = await promptTurn(connection, acpSessionId, text, turnTimeout(), version, steer);
  } catch (error) {
    if (stopping()) return 0;
    diagnostic(error instanceof AcpTimeoutError ? "turn timed out; not replaying" : "ACP turn ended without a result; not replaying");
    return error instanceof AcpTimeoutError ? 3 : 1;
  }
  writeOut(turn.text);
  if (!steer) connection.resetOutput();
  if (!TERMINAL_STOP_REASONS.has(turn.stopReason)) {
    diagnostic(`turn stopped: ${turn.stopReason}; not acknowledging`);
    return exitForStop(turn.stopReason);
  }
  try {
    saveAcpWatchCompletion(options.sessionId, options.roomId, service, throughTs);
  } catch {
    diagnostic("completion marker unavailable; not acknowledging");
    return 1;
  }
  return finishDelivery(connection, opts, options, membershipID, throughTs, stopping, signal);
}
