// Shared ChatApp state and option shapes. Attach modules extend ChatApp by
// declaration merging; they must not redeclare the fields listed here.
import type { ChatApi } from "./http.mjs";
import type { Language } from "./i18n.mjs";
import type { ChatMessage, Participant } from "./messages.mjs";
import type { Command, SearchResult } from "./palette.mjs";
import type { Theme, TuiPreferences } from "./prefs.mjs";
import type { JoinRequest, Resource, RoomWire } from "./wire.mjs";

export type ConnectionState = "connecting" | "online" | "offline" | "reconnecting";
export type StatusKind = "info" | "error" | "success";
export type FocusTarget = "rooms" | "composer";
export type TimerHandle = ReturnType<typeof setTimeout>;

export interface CurrentRoom {
  id: string;
  name: string;
  participants: Participant[];
}

export interface RoomSummary extends CurrentRoom {
  joined: boolean;
}

export interface PendingJoin {
  roomId: string;
  message: string;
}

export interface PendingSend {
  text: string;
  clientMessageID: string;
}

export type AppPrefs = Required<TuiPreferences>;

export interface AppSettings {
  server?: string;
  participant?: string;
  language?: string;
  theme?: string;
  token?: string;
  sessionFile?: string;
  configFile?: string;
  prefsFile?: string;
  requestTimeoutMs?: number;
  pollTimeoutMs?: number;
}

// The room payload as the settings editor reads it: nullable wire fields are
// folded to undefined so the markdown formatter gets plain optionals.
export interface SettingsRoom {
  id: string;
  name?: string;
  description?: string;
  ownerId?: string;
  adminIds?: string[];
  adminSessionID?: string;
  successorId?: string;
  joinPolicy?: string;
  kind?: string;
}

export interface RoomSettingsState {
  room: SettingsRoom;
  canEdit: boolean;
  canDelete: boolean;
}

// The palette is one mutable object whose staged fields drive the overlay:
// commands/search, then an info list, then prompt/confirm/detail overlays.
export type PaletteMode = "commands" | "search" | "info" | "prompt" | "detail" | "confirm";
export type PaletteScope = "room" | "all";

export type PaletteData = Record<string, string | undefined>;

export interface PalettePrompt {
  label: string;
  value: string;
  action: string;
  data: PaletteData;
}

export interface PaletteConfirm {
  text: string;
  action: string;
  data: PaletteData;
}

export interface PalettePrevious {
  mode: PaletteMode;
  hint?: string;
}

export interface PaletteDetail {
  title: string;
  markdown: string;
  kind?: string;
}

// One row shape covers every info list; each kind fills only its own fields.
export interface PaletteItem {
  name: string;
  value: string;
  content?: string;
  text?: string;
  open?: boolean;
  paused?: boolean;
  resource?: Resource;
  request?: JoinRequest;
}

export interface PaletteState {
  mode: PaletteMode;
  kind?: string;
  title?: string;
  subtitle?: string;
  roomId?: string;
  roomParticipants?: Participant[];
  roomMeta?: RoomWire;
  items: PaletteItem[];
  selected: number;
  error: string;
  loading?: boolean;
  hint?: string;
  query?: string;
  scope?: PaletteScope;
  results: SearchResult[];
  commands?: Command[];
  searching: boolean;
  // ui-content models a missing prompt as an absent optional; runtime writers
  // may also leave null, which every reader treats the same.
  prompt?: PalettePrompt;
  confirm: PaletteConfirm | null;
  detail: PaletteDetail | null;
  previous?: PalettePrevious | null;
}

export interface ChatState {
  host: string;
  participant: string;
  theme: Theme;
  language: Language;
  connection: ConnectionState;
  rooms: RoomSummary[];
  selected: number;
  current: CurrentRoom | null;
  joined: boolean;
  messages: ChatMessage[];
  pending: PendingJoin | null;
  focus: FocusTarget;
  draft: string;
  highlight: string | null;
  help: boolean;
  status: string;
  statusKind: StatusKind;
  palette: PaletteState | null;
  quit: boolean;
}

export type AppListener = (state: ChatState) => void;
export type Schedule = (fn: () => void, ms: number) => TimerHandle | undefined;
export type SavePrefs = (prefs: TuiPreferences) => unknown;

export interface ChatAppOptions {
  api: ChatApi;
  sessionID: string;
  participant: string;
  host?: string;
  autoPoll?: boolean;
  settings?: AppSettings;
  savePrefs?: SavePrefs | null;
  downloadDir?: string;
  schedule?: Schedule;
}
