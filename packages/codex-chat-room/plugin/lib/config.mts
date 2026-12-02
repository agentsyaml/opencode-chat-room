// Shared chatroom.json(c)/yaml configuration for the Codex plugin. The
// semantics mirror the root loader: file discovery, JSONC stripping, strict
// types for known fields, and environment variables winning over file values.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

export type Env = Record<string, string | undefined>;

export interface ClientConfig {
  url?: string;
  token?: string;
  delivery?: boolean;
  codexBin?: string;
  notificationDelayMs?: number;
  notificationJitterMs?: number;
}

export interface ChatroomFileConfig {
  url?: string;
  token?: string;
  client?: ClientConfig;
}

export interface ResolvedCodexConfig {
  url: string;
  token: string;
  delivery: boolean;
  codexBin: string;
  notificationDelayMs: number;
  notificationJitterMs: number;
}

type YamlModule = { parse(text: string): unknown };

// Codex copies plugin files into a cache without node_modules, so YAML support
// must stay optional: JSON/JSONC configs work even when `yaml` cannot resolve.
let yamlParser: YamlModule | null | undefined;
function parseYaml(text: string): unknown {
  if (yamlParser === undefined) {
    try {
      yamlParser = createRequire(import.meta.url)("yaml") as YamlModule;
    } catch {
      yamlParser = null;
    }
  }
  if (!yamlParser) throw new Error("chatroom config: YAML needs the yaml package; use chatroom.json");
  return yamlParser.parse(text);
}

const FILE_NAMES = ["chatroom.json", "chatroom.jsonc", "chatroom.yaml", "chatroom.yml"];

function asRecord(value: unknown, where: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`chatroom config: ${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`chatroom config: ${where} must be a string`);
  return value;
}

function optionalBoolean(value: unknown, where: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`chatroom config: ${where} must be true or false`);
  return value;
}

const MAX_NOTIFICATION_MS = 60000;

function optionalMilliseconds(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_NOTIFICATION_MS) {
    throw new Error(`chatroom config: ${where} must be an integer from 0 to ${MAX_NOTIFICATION_MS}`);
  }
  return value;
}

function envMilliseconds(env: Env, key: string): number | undefined {
  const value = envValue(env, key);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) > MAX_NOTIFICATION_MS) {
    throw new Error(`chatroom config: ${key} must be an integer from 0 to ${MAX_NOTIFICATION_MS}`);
  }
  return Number(value);
}

function parseClient(value: unknown): ClientConfig | undefined {
  const raw = asRecord(value, "client");
  if (!raw) return undefined;
  return {
    url: optionalString(raw.url, "client.url"),
    token: optionalString(raw.token, "client.token"),
    delivery: optionalBoolean(raw.delivery, "client.delivery"),
    codexBin: optionalString(raw.codexBin, "client.codexBin"),
    notificationDelayMs: optionalMilliseconds(raw.notificationDelayMs, "client.notificationDelayMs"),
    notificationJitterMs: optionalMilliseconds(raw.notificationJitterMs, "client.notificationJitterMs"),
  };
}

function parseRoomConfig(value: unknown): ChatroomFileConfig {
  const raw = asRecord(value, "root");
  if (!raw) return {};
  return {
    url: optionalString(raw.url, "url"),
    token: optionalString(raw.token, "token"),
    client: parseClient(raw.client),
  };
}

/** Remove comments and trailing commas without touching quoted strings. */
function stripJsonc(source: string): string {
  let out = "";
  let quote = "";
  let escaped = false;
  let comma = -1;
  for (let i = 0; i < source.length; i++) {
    const char = source.charAt(i);
    const next = source.charAt(i + 1);
    if (quote) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\"") {
      quote = char;
      comma = -1;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (i < source.length && source.charAt(i) !== "\n") i++;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source.charAt(i) === "*" && source.charAt(i + 1) === "/")) i++;
      i++;
      continue;
    }
    if (char === ",") {
      comma = out.length;
      out += char;
      continue;
    }
    if (char === "}" || char === "]") {
      if (comma >= 0) {
        out = out.slice(0, comma) + out.slice(comma + 1);
        comma = -1;
      }
      out += char;
      continue;
    }
    if (!/\s/.test(char)) comma = -1;
    out += char;
  }
  return out;
}

function isParseError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "YAMLParseError";
}

function parseFile(file: string): ChatroomFileConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(`chatroom config: cannot read ${file}`);
  }
  const extension = path.extname(file).toLowerCase();
  try {
    if (extension === ".yaml" || extension === ".yml") return parseRoomConfig(parseYaml(text));
    if (extension === ".jsonc") return parseRoomConfig(JSON.parse(stripJsonc(text)));
    if (extension === ".json") return parseRoomConfig(JSON.parse(text));
    try {
      return parseRoomConfig(JSON.parse(text));
    } catch {
      return parseRoomConfig(parseYaml(text));
    }
  } catch (error) {
    if (isParseError(error)) {
      // Never include parser source text: a malformed file may contain a token.
      throw new Error(`chatroom config: ${file} is not valid JSON/YAML`);
    }
    throw error;
  }
}

function candidateDirs(env: Env, cwd: string): string[] {
  const home = env.HOME || os.homedir();
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [...new Set([cwd, path.join(configHome, "chatroom")])];
}

/** Resolve the config path; explicit CHAT_ROOM_CONFIG must exist. */
export function findRoomConfigFile(env: Env = process.env, cwd: string = process.cwd()): string | null {
  const explicit = env.CHAT_ROOM_CONFIG?.trim();
  if (explicit) {
    const file = explicit.startsWith("~/") ? path.join(env.HOME || os.homedir(), explicit.slice(2)) : path.resolve(cwd, explicit);
    if (!existsSync(file)) throw new Error(`chatroom config: CHAT_ROOM_CONFIG file does not exist: ${file}`);
    return file;
  }
  for (const dir of candidateDirs(env, cwd)) {
    for (const name of FILE_NAMES) {
      const file = path.join(dir, name);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/** Read the first found chatroom.json(c)/yaml/yml, or null when absent. */
export function loadRoomConfig(env: Env = process.env, cwd: string = process.cwd()): ChatroomFileConfig | null {
  const file = findRoomConfigFile(env, cwd);
  return file ? parseFile(file) : null;
}

function envValue(env: Env, key: string): string | undefined {
  const value = env[key];
  return value === undefined || value === "" ? undefined : value;
}

/** Environment overrides the file; client.* overrides the top-level url/token. */
export function resolveCodexConfig(env: Env = process.env, cwd: string = process.cwd()): ResolvedCodexConfig {
  const file = loadRoomConfig(env, cwd);
  const delivery = envValue(env, "CHAT_ROOM_DELIVERY");
  return {
    url: envValue(env, "CHAT_ROOM_SERVER_URL") ?? file?.client?.url ?? file?.url ?? "http://127.0.0.1:4399",
    token: envValue(env, "CHAT_ROOM_SERVER_TOKEN") ?? file?.client?.token ?? file?.token ?? "",
    delivery: delivery === undefined ? file?.client?.delivery ?? true : delivery !== "0",
    codexBin: envValue(env, "CHAT_ROOM_CODEX_BIN") ?? file?.client?.codexBin ?? "codex",
    // Only unmentioned recipients wait: delay is fixed, jitter spreads the
    // rest so many agents do not queue at the same instant.
    notificationDelayMs:
      envMilliseconds(env, "CHAT_ROOM_NOTIFICATION_DELAY_MS") ?? file?.client?.notificationDelayMs ?? 0,
    notificationJitterMs:
      envMilliseconds(env, "CHAT_ROOM_NOTIFICATION_JITTER_MS") ?? file?.client?.notificationJitterMs ?? 2000,
  };
}
