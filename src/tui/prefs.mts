// Persistent TUI preferences in $XDG_CONFIG_HOME/chatroom/tui.json. The file
// only stores language, theme, participant and url; a server token is never
// written or accepted from this layer.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Env, TuiProjectConfig } from "./config.mjs";
import { loadTuiConfig } from "./config.mjs";
import { DEFAULT_LANGUAGE, normalizeLanguage } from "./i18n.mjs";
import type { Language } from "./i18n.mjs";

export type Theme = "dark" | "light";

export interface TuiPreferences {
  language?: Language;
  theme?: Theme;
  participant?: string;
  url?: string;
}

export interface ResolvedTuiPreferences {
  language: Language;
  theme: Theme;
  prefs: TuiPreferences;
  prefsFile: string;
}

export interface PreferenceFlags {
  language?: string;
  theme?: string;
}

export interface PreferenceSources {
  prefs?: TuiPreferences;
  project?: TuiProjectConfig | null;
}

export const PREFS_FILE_NAME = "tui.json";
export const DEFAULT_THEME: Theme = "dark";
export const THEMES: readonly Theme[] = ["dark", "light"];
const LANGUAGE_VALUES: readonly string[] = ["en", "zh", "zh-cn", "zh_cn"];

export function normalizeTheme(value: unknown): Theme {
  return String(value ?? "").trim().toLowerCase() === "light" ? "light" : "dark";
}

export function tuiPrefsFile(env: Env = process.env): string {
  const home = env.HOME || os.homedir();
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(configHome, "chatroom", PREFS_FILE_NAME);
}

/** Keep only known, valid fields; unknown or malformed values are dropped. */
function cleanPrefs(value: unknown): TuiPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const prefs: TuiPreferences = {};
  const language = typeof record.language === "string" ? record.language.trim().toLowerCase() : "";
  if (LANGUAGE_VALUES.includes(language)) prefs.language = normalizeLanguage(language);
  const theme = typeof record.theme === "string" ? record.theme.trim().toLowerCase() : "";
  if (THEMES.includes(theme as Theme)) prefs.theme = theme as Theme;
  if (typeof record.participant === "string" && record.participant.trim()) {
    prefs.participant = record.participant.trim().slice(0, 64);
  }
  if (typeof record.url === "string" && /^https?:\/\/[^/]+/i.test(record.url.trim())) {
    prefs.url = record.url.trim().replace(/\/+$/, "");
  }
  return prefs;
}

/** A missing or malformed file is not an error: it means "no preferences". */
export function loadTuiPrefs(env: Env = process.env): TuiPreferences {
  try {
    const data: unknown = JSON.parse(readFileSync(tuiPrefsFile(env), "utf8"));
    return cleanPrefs(data);
  } catch {
    return {};
  }
}

export function saveTuiPrefs(env: Env = process.env, patch: TuiPreferences = {}): TuiPreferences {
  const prefs = cleanPrefs({ ...loadTuiPrefs(env), ...cleanPrefs(patch) });
  const file = tuiPrefsFile(env);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(prefs, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  return prefs;
}

function envValue(env: Env, key: string): string | undefined {
  const value = env[key];
  return value === undefined || value === "" ? undefined : value;
}

/** Resolve language and theme: flags > env > tui.json > project config > defaults. */
export function resolveTuiPreferences(
  env: Env = process.env,
  cwd = process.cwd(),
  flags: PreferenceFlags = {},
  sources: PreferenceSources = {},
): ResolvedTuiPreferences {
  const prefs = sources.prefs ?? loadTuiPrefs(env);
  const project = sources.project === undefined ? loadTuiConfig(env, cwd) : sources.project;
  return {
    language: normalizeLanguage(
      flags.language
        ?? envValue(env, "CHAT_ROOM_TUI_LANGUAGE")
        ?? prefs.language
        ?? project?.client?.language
        ?? project?.language
        ?? DEFAULT_LANGUAGE,
    ),
    theme: normalizeTheme(
      flags.theme
        ?? envValue(env, "CHAT_ROOM_TUI_THEME")
        ?? prefs.theme
        ?? project?.client?.theme
        ?? project?.theme
        ?? DEFAULT_THEME,
    ),
    prefs,
    prefsFile: tuiPrefsFile(env),
  };
}
