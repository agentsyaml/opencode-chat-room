// Semantic colors for the OpenTUI view. Dark and light variants follow the
// same roles OpenCode uses: background surface, text, muted metadata, border,
// selection, accent and feedback colors.
import type { CliRenderer, ThemeMode } from "@opentui/core";
import { t } from "./i18n.mjs";

export interface Palette {
  surface: string;
  raised: string;
  text: string;
  muted: string;
  faint: string;
  border: string;
  accent: string;
  selectedBg: string;
  selectedFg: string;
  error: string;
  success: string;
  warning: string;
}

export interface TuiTheme extends Palette {
  mode: ThemeMode;
}

export interface ThemeController {
  theme: TuiTheme;
  mode: ThemeMode;
  set(next: unknown): boolean;
}

export interface ConnectionStyle {
  label: string;
  dot: string;
  color: string;
}

const PALETTES: Record<ThemeMode, Palette> = {
  dark: {
    surface: "#0e1116",
    raised: "#171c24",
    text: "#e6e9ef",
    muted: "#98a2b3",
    faint: "#667085",
    border: "#2a313d",
    accent: "#5eead4",
    selectedBg: "#12333a",
    selectedFg: "#ecfeff",
    error: "#fca5a5",
    success: "#6ee7b7",
    warning: "#fcd34d",
  },
  light: {
    surface: "#f8fafc",
    raised: "#eef2f7",
    text: "#101828",
    muted: "#5a6475",
    faint: "#98a2b3",
    border: "#d0d5dd",
    accent: "#0f766e",
    selectedBg: "#0f766e",
    selectedFg: "#f0fdfa",
    error: "#b42318",
    success: "#087443",
    warning: "#b54708",
  },
};

export function themeFor(mode: unknown): TuiTheme {
  const normalized: ThemeMode = mode === "light" ? "light" : "dark";
  return { mode: normalized, ...PALETTES[normalized] };
}

export function createTheme(renderer: CliRenderer, preferred: unknown): ThemeController {
  const mode: ThemeMode = preferred === "light" || preferred === "dark"
    ? preferred
    : renderer.themeMode === "light" ? "light" : "dark";
  const theme = themeFor(mode);
  return {
    theme,
    mode,
    set(next: unknown): boolean {
      if (next !== "light" && next !== "dark") return false;
      Object.assign(theme, themeFor(next));
      this.mode = next;
      return true;
    },
  };
}

export function connectionStyle(theme: TuiTheme, connection: string): ConnectionStyle {
  switch (connection) {
    case "online": return { label: t("connection.online"), dot: "●", color: theme.success };
    case "reconnecting": return { label: t("connection.reconnecting"), dot: "◌", color: theme.warning };
    case "offline": return { label: t("connection.offline"), dot: "●", color: theme.error };
    default: return { label: t("connection.connecting"), dot: "○", color: theme.muted };
  }
}
