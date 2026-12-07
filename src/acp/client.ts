// Stable ACP client (v2 first, v1 fallback): launch one trusted local agent,
// give it the chat-room MCP server over stdio, send one prompt, then clean up.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

import { loadRoomConfig, resolveClientSettings } from "../config/file-config.ts";
import { AcpConnection, AcpTimeoutError, MAX_OUTPUT_CHARS } from "./protocol.ts";

const DEFAULT_RUN_TIMEOUT_MS = 600_000;
const DEFAULT_CHECK_TIMEOUT_MS = 15_000;
const MAX_PROMPT_CHARS = 1_000_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 3_600_000;
const STOP_REASONS = new Set([
  "end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled", "error",
]);
const V1_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  auth: { terminal: false },
};

export type McpEnv = Array<{ name: string; value: string }>;
export type AcpCenter = { center: string; token: string; env: McpEnv };

type Options =
  | { mode: "check"; command: string; args: string[] }
  | { mode: "run"; sessionId: string; prompt: string; cwd: string; command: string; args: string[] };

let active = 0;

function writeStdout(text: string): void {
  process.stdout.write(text);
}

function writeStderr(text: string): void {
  process.stderr.write(`acp: ${text}\n`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "ACP operation failed";
}

export function safeAgentText(value: string): string {
  return value
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .slice(0, MAX_OUTPUT_CHARS);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export async function runAcp(args: readonly string[], cliEntry: string): Promise<number> {
  if (active > 0) {
    writeStderr("another ACP client is already running");
    return 1;
  }
  active += 1;
  try {
    if (!path.isAbsolute(cliEntry) || !isFile(cliEntry)) {
      writeStderr("CLI entry must be an absolute file path");
      return 1;
    }
    if (args[0] === "watch") {
      const { runAcpWatch } = await import("./watch.ts");
      return await runAcpWatch(args.slice(1), cliEntry);
    }
    const parsed = parseArgs(args);
    if (typeof parsed === "string") {
      writeStderr(parsed);
      return 2;
    }
    const timeoutMs = timeoutFor(parsed.mode);
    return await runOnce(parsed, cliEntry, timeoutMs);
  } catch (error) {
    writeStderr(messageOf(error));
    return error instanceof AcpTimeoutError ? 3 : 1;
  } finally {
    active -= 1;
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function timeoutFor(mode: "check" | "run"): number {
  const raw = process.env.CHAT_ROOM_ACP_TIMEOUT_MS;
  if (raw && /^\d+$/.test(raw)) {
    const value = Number(raw);
    if (value >= MIN_TIMEOUT_MS && value <= MAX_TIMEOUT_MS) return value;
  }
  return mode === "check" ? DEFAULT_CHECK_TIMEOUT_MS : DEFAULT_RUN_TIMEOUT_MS;
}

function parseArgs(args: readonly string[]): Options | string {
  if (args.some((arg) => typeof arg !== "string")) return "arguments must be strings";
  const mode = args[0];
  if (mode === "check") {
    if (args[1] !== "--" || args.length < 3) return "usage: acp check -- <command> [args...]";
    return { mode, command: args[2]!, args: args.slice(3) };
  }
  if (mode !== "run") return "usage: acp check|run ...";
  let sessionId = "";
  let prompt = "";
  let cwd = process.cwd();
  let command: string[] | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      command = args.slice(index + 1);
      break;
    }
    if (arg === "--session-id" || arg === "--prompt" || arg === "--cwd") {
      const value = args[index + 1];
      index += 1;
      if (value === undefined || value === "") return `missing value for ${arg}`;
      if (arg === "--session-id") sessionId = value;
      else if (arg === "--prompt") prompt = value;
      else cwd = path.resolve(value);
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (!command || command.length === 0) return "usage: acp run ... -- <command> [args...]";
  if (!/^\S{1,200}$/.test(sessionId)) return "--session-id must be 1-200 characters without spaces";
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) return "--prompt must be 1-1000000 characters";
  if (!isDirectory(cwd)) return "--cwd must be an existing directory";
  return { mode, sessionId, prompt, cwd, command: command[0]!, args: command.slice(1) };
}

async function runOnce(options: Options, cliEntry: string, timeoutMs: number): Promise<number> {
  const centerEnv = options.mode === "run" ? resolveAcpCenter().env : [];
  const child = spawn(options.command, options.args, {
    cwd: options.mode === "run" ? options.cwd : process.cwd(),
    env: process.env,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    windowsHide: true,
  });
  const connection = new AcpConnection(child, timeoutMs);
  try {
    const { version, initialize } = await negotiate(connection);
    if (options.mode === "check") {
      writeStdout(`${JSON.stringify(checkSummary(initialize, version), null, 2)}\n`);
      return 0;
    }
    const server = mcpServer(options.sessionId, cliEntry, centerEnv);
    const created = record(await connection.request("session/new", {
      cwd: options.cwd,
      // v2 marks the transport; v1 stdio entries carry no discriminator.
      mcpServers: [version === 2 ? { type: "stdio", ...server } : server],
    }));
    const sessionId = created?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) {
      throw new Error("agent returned no session id");
    }
    connection.setSessionId(sessionId);
    connection.markPromptActive();
    const prompt = { sessionId, prompt: [{ type: "text", text: options.prompt }] };
    let stopReason: unknown;
    if (version === 2) {
      // The prompt response only acknowledges insertion; the turn ends with an
      // idle state_update, which may arrive before that response.
      const idle = connection.waitForIdle();
      const accepted = record(await connection.request("session/prompt", prompt));
      if (typeof accepted?.messageId !== "string" || !accepted.messageId) {
        throw new Error("agent did not accept the prompt");
      }
      const state = await idle;
      stopReason = state.stopReason ?? (state.closed ? "error" : "end_turn");
    } else {
      const result = record(await connection.request("session/prompt", prompt));
      stopReason = result?.stopReason;
    }
    connection.markPromptDone();
    if (typeof stopReason !== "string" || !STOP_REASONS.has(stopReason)) {
      throw new Error("agent returned an invalid stop reason");
    }
    const text = safeAgentText(connection.output);
    if (text) writeStdout(text.endsWith("\n") ? text : `${text}\n`);
    if (stopReason === "end_turn") return 0;
    writeStderr(`stop reason: ${stopReason}`);
    return stopReason === "cancelled" ? 3 : 1;
  } finally {
    await connection.shutdown();
  }
}

export async function negotiate(connection: AcpConnection): Promise<{ version: 1 | 2; initialize: Record<string, unknown> }> {
  const first = record(await connection.request("initialize", {
    protocolVersion: 2,
    capabilities: { auth: {} },
    info: { name: "opencode-chat-room", title: "ChatRoom", version: "2" },
  }));
  if (first?.protocolVersion === 2) return { version: 2, initialize: first };
  if (first?.protocolVersion !== 1) throw new Error("agent does not support ACP protocol version 1 or 2");
  // The agent selected v1, so our v2 parameters were ignored. Repeat the
  // handshake with v1 parameters so it knows what this client supports; a peer
  // that refuses a repeat already negotiated v1, so keep the first response.
  try {
    const second = record(await connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: V1_CAPABILITIES,
      clientInfo: { name: "opencode-chat-room", version: "1" },
    }));
    return { version: 1, initialize: second?.protocolVersion === 1 ? second : first };
  } catch {
    return { version: 1, initialize: first };
  }
}

function checkSummary(initialize: Record<string, unknown>, version: 1 | 2): Record<string, unknown> {
  const agent = record(version === 2 ? initialize.info : initialize.agentInfo);
  const capabilities = record(version === 2 ? initialize.capabilities : initialize.agentCapabilities);
  const mcp = record(version === 2 ? record(capabilities?.session)?.mcp : capabilities?.mcpCapabilities);
  const methods = Array.isArray(initialize.authMethods) ? initialize.authMethods : [];
  const authMethods = methods.flatMap((method) => {
    const id = record(method)?.id;
    return typeof id === "string" ? [id] : [];
  });
  return {
    protocolVersion: version,
    agent: agent ? {
      name: typeof agent.name === "string" ? agent.name : null,
      version: typeof agent.version === "string" ? agent.version : null,
    } : null,
    mcp: { stdio: true, http: mcp?.http === true, sse: mcp?.sse === true },
    authMethods,
  };
}

export function resolveAcpCenter(): AcpCenter {
  // The trusted local agent can read this registration. Keep only the center
  // URL and token here so no ambient config or state crosses the ACP wire.
  let settings: ReturnType<typeof resolveClientSettings>;
  try {
    settings = resolveClientSettings(loadRoomConfig());
  } catch {
    throw new Error("cannot load chatroom client config");
  }
  if (!settings.url) throw new Error("no center URL configured");
  if (!validCenter(settings.url)) throw new Error("configured center URL is invalid");
  const center = settings.url.replace(/\/+$/, "");
  const env: McpEnv = [{ name: "CHAT_ROOM_SERVER_URL", value: center }];
  if (settings.token) env.push({ name: "CHAT_ROOM_SERVER_TOKEN", value: settings.token });
  return { center, token: settings.token, env };
}

function validCenter(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function mcpServer(sessionId: string, cliEntry: string, env: McpEnv): Record<string, unknown> {
  return {
    name: "chatroom",
    command: process.execPath,
    args: [cliEntry, "mcp", "--session-id", sessionId],
    env,
  };
}
