// Terminal UI language layer. Modules call t("key", vars); a missing key falls
// back to English and then to the key itself, so a language pack can never
// blank the screen. Dictionaries live in locales/en and locales/zh-CN.
import EN from "./locales/en.mjs";
import ZH from "./locales/zh-CN.mjs";

export type Language = "en" | "zh-CN";

export const LANGUAGES: readonly Language[] = ["en", "zh-CN"];
export const DEFAULT_LANGUAGE: Language = "en";

export function normalizeLanguage(value: unknown): Language {
  const text = String(value ?? "").trim().toLowerCase().replace("_", "-");
  if (text === "zh" || text === "zh-cn") return "zh-CN";
  return DEFAULT_LANGUAGE;
}

const DICTIONARIES: Record<Language, Record<string, string>> = { en: EN, "zh-CN": ZH };
let current: Language = DEFAULT_LANGUAGE;

export function setLanguage(value: unknown): Language {
  current = normalizeLanguage(value);
  return current;
}

export function getLanguage(): Language {
  return current;
}

export function messageKeys(language: string = DEFAULT_LANGUAGE): string[] {
  return Object.keys(DICTIONARIES[normalizeLanguage(language)]);
}

/** Look up a visible string. Vars replace {name} placeholders. */
export function t(key: string, vars?: Record<string, string | number | undefined>): string {
  const text = DICTIONARIES[current][key] ?? EN[key] ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
}
