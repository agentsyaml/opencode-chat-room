// Command line for `acp watch`. Kept out of the watcher itself: parsing rules
// change for reasons the turn engine never cares about.
import path from "node:path";
import { statSync } from "node:fs";

export type WatchOptions = {
  sessionId: string;
  roomId: string;
  prompt?: string;
  cwd: string;
  command: string;
  args: string[];
  // Steer: send a new message while a turn is still running instead of
  // waiting for it, so a long task cannot hold reception.
  steer: boolean;
  // Display name to join the room with when the session is not a member yet.
  joinName?: string;
};

function isDirectory(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

export function parseWatchArgs(args: readonly string[]): WatchOptions | string {
  if (args.some((arg) => typeof arg !== "string")) return "arguments must be strings";
  let sessionId = "";
  let roomId = "";
  let prompt: string | undefined;
  let cwd = process.cwd();
  let steer = false;
  let joinName: string | undefined;
  let command: string[] | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      command = args.slice(index + 1);
      break;
    }
    if (arg === "--steer") {
      steer = true;
      continue;
    }
    if (arg === "--join") {
      const value = args[index + 1];
      index += 1;
      if (value === undefined || value.trim() === "") return "missing value for --join";
      if (value.length > 64) return "--join must be at most 64 characters";
      joinName = value.trim();
      continue;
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
  return { sessionId, roomId, prompt, cwd, command: command[0]!, args: command.slice(1), steer, joinName };
}
