// Headless chat state for the TUI. Kept free of terminal and palette code so
// the reducer can be tested against a fake api. Palette methods are attached
// from palette-app.mjs.
import { attachPalette } from "./palette-app.mjs";
import { attachInfo } from "./info-app.mjs";
import { attachSettings } from "./settings-app.mjs";
import { attachReminders } from "./reminder-app.mjs";
import { attachRoomSettings } from "./room-settings-app.mjs";
import { attachMessageActions } from "./message-app.mjs";
import { attachJoinRequests } from "./join-app.mjs";
import { canonicalizeMentions } from "./mentions.mjs";
import { mergeMessages, messageStamp, oldestSeq } from "./messages.mjs";
import type { ChatMessage } from "./messages.mjs";
import { normalizeLanguage, setLanguage, t } from "./i18n.mjs";
import { normalizeTheme } from "./prefs.mjs";
import type { ChatApi } from "./http.mjs";
import type { RoomWire } from "./wire.mjs";
import type {
  AppListener,
  AppPrefs,
  AppSettings,
  ChatAppOptions,
  ChatState,
  PendingSend,
  RoomSummary,
  SavePrefs,
  Schedule,
  StatusKind,
  TimerHandle,
} from "./app-types.mjs";

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
const FIRST_BACKOFF = BACKOFF_MS[0] ?? 1000;
const MAX_BACKOFF = BACKOFF_MS.at(-1) ?? 15000;

const joinStatusOf = (result: unknown): unknown =>
  typeof result === "string" ? result
    : result !== null && typeof result === "object" && "status" in result ? result.status : undefined;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error ?? "unknown error"));

const normalizeRoom = (room: RoomWire): RoomSummary => ({
  id: String(room.id ?? ""),
  name: String(room.name ?? room.id ?? "room"),
  participants: Array.isArray(room.participants) ? room.participants : [],
  joined: room.joined === true,
});

export class ChatApp {
  declare api: ChatApi;
  declare sessionID: string;
  declare participant: string;
  declare autoPoll: boolean;
  declare schedule: Schedule;
  declare savePrefs: SavePrefs | null;
  declare settings: AppSettings;
  declare token: string;
  declare prefs: AppPrefs;
  declare downloadDir: string;
  declare closed: boolean;
  declare pollToken: number;
  declare timers: Set<TimerHandle>;
  declare pollAbort: AbortController | null;
  declare cache: Map<string, ChatMessage[]>;
  declare historyCursor: Map<string, number>;
  declare historyMore: Map<string, boolean>;
  declare historyPages: Map<string, number>;
  declare historyInflight: Set<string>;
  declare listeners: Set<AppListener>;
  declare state: ChatState;
  declare drafts: Map<string, string>;
  declare pendingSends: Map<string, PendingSend>;
  declare inflightSends: Set<string>;

  constructor({ api, sessionID, participant, host = "", autoPoll = true, settings = {}, savePrefs = null, downloadDir = process.cwd(), schedule = (fn, ms) => setTimeout(fn, ms) }: ChatAppOptions) {
    this.api = api;
    this.sessionID = sessionID;
    this.participant = participant;
    this.autoPoll = autoPoll;
    this.schedule = schedule;
    this.savePrefs = typeof savePrefs === "function" ? savePrefs : null;
    this.settings = { ...settings };
    this.token = this.settings.token ?? "";
    delete this.settings.token;
    this.prefs = {
      language: normalizeLanguage(this.settings.language),
      theme: normalizeTheme(this.settings.theme),
      participant: this.settings.participant ?? participant,
      url: this.settings.server ?? "",
    };
    setLanguage(this.prefs.language);
    this.downloadDir = downloadDir;
    this.closed = false;
    this.pollToken = 0;
    this.timers = new Set();
    this.pollAbort = null;
    this.cache = new Map();
    this.historyCursor = new Map();
    this.historyMore = new Map();
    this.historyPages = new Map();
    this.historyInflight = new Set();
    this.listeners = new Set();
    this.drafts = new Map();
    this.pendingSends = new Map();
    this.inflightSends = new Set();
    this.state = {
      host,
      participant,
      theme: this.prefs.theme,
      language: this.prefs.language,
      connection: "connecting",
      rooms: [],
      selected: 0,
      current: null,
      joined: false,
      messages: [],
      pending: null,
      focus: "rooms",
      draft: "",
      highlight: null,
      help: false,
      status: "",
      statusKind: "info",
      palette: null,
      quit: false,
    };
  }

  subscribe(listener: AppListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  touch() {
    for (const listener of this.listeners) listener(this.state);
  }

  later(fn: () => unknown, ms: number) {
    if (this.closed) return undefined;
    let timer: TimerHandle | undefined;
    const run = () => {
      if (timer !== undefined) this.timers.delete(timer);
      return fn();
    };
    timer = this.schedule(run, ms);
    if (timer !== undefined) this.timers.add(timer);
    return timer;
  }

  setStatus(text: string, kind: StatusKind = "info") {
    this.state.status = text;
    this.state.statusKind = kind;
    this.touch();
  }

  async init() {
    await this.refreshRooms(true);
  }

  async refreshRooms(quiet = false) {
    try {
      const list = await this.api.listRooms(this.sessionID);
      const rooms = (Array.isArray(list) ? list : []).map(normalizeRoom);
      const selectedID = this.state.rooms[this.state.selected]?.id;
      this.state.rooms = rooms;
      const found = selectedID ? rooms.findIndex((room) => room.id === selectedID) : -1;
      this.state.selected = found >= 0 ? found : Math.min(this.state.selected, Math.max(0, rooms.length - 1));
      this.state.connection = "online";
      if (!quiet) {
        this.state.status = t("status.refreshed");
        this.state.statusKind = "info";
      }
      this.touch();
      return true;
    } catch (error) {
      this.state.connection = "offline";
      this.state.status = t("status.refreshFailed", { error: errorText(error) });
      this.state.statusKind = "error";
      this.touch();
      return false;
    }
  }

  isCurrent(roomID: string) {
    return this.state.current?.id === roomID;
  }

  async openSelected() {
    return this.openRoom(this.state.selected);
  }

  async openRoom(indexOrRoom: number | RoomSummary) {
    const index = typeof indexOrRoom === "number" ? indexOrRoom : this.state.rooms.indexOf(indexOrRoom);
    const summary = this.state.rooms[index];
    if (!summary) return;
    const previous = this.state.current;
    if (previous) this.drafts.set(previous.id, this.state.draft);
    this.state.selected = index;
    this.stopPolling();
    this.state.current = { id: summary.id, name: summary.name, participants: summary.participants };
    // Restore the destination's draft so unsent text never follows the user.
    // With no current room, prefer the destination's draft and otherwise keep
    // text typed from the room list.
    this.state.draft = this.drafts.get(summary.id)
      ?? (previous ? "" : String(this.state.draft ?? ""));
    this.state.joined = summary.joined;
    this.state.messages = [];
    this.state.pending = null;
    this.state.highlight = null;
    this.state.status = t("status.opening", { name: summary.name });
    this.state.statusKind = "info";
    this.touch();
    if (summary.joined) await this.loadRoom(summary.id);
    else await this.joinRoom(summary.id);
  }

  async joinRoom(roomID: string) {
    try {
      const result = await this.api.join(roomID, this.sessionID, this.participant);
      if (!this.isCurrent(roomID)) return;
      if (result.pending) {
        const message = String(result.message ?? t("status.joinPending"));
        this.state.pending = { roomId: roomID, message };
        this.state.joined = false;
        this.state.status = message;
        this.state.statusKind = "info";
        this.touch();
        this.later(() => this.checkJoin(roomID), 1500);
        return;
      }
      this.enterRoom(result.room, roomID, true);
    } catch (error) {
      if (this.isCurrent(roomID)) this.setStatus(t("status.joinFailed", { error: errorText(error) }), "error");
    }
  }

  async checkJoin(roomID: string) {
    if (this.closed || !this.isCurrent(roomID) || this.state.pending?.roomId !== roomID) return;
    try {
      const status = joinStatusOf(await this.api.joinStatus(roomID, this.sessionID));
      if (!this.isCurrent(roomID) || this.state.pending?.roomId !== roomID) return;
      if (status === "joined") {
        this.state.pending = null;
        this.setStatus(t("status.joinApproved"), "success");
        await this.loadRoom(roomID);
        return;
      }
      if (status === "pending") {
        this.later(() => this.checkJoin(roomID), 1500);
        return;
      }
      this.state.pending = null;
      this.setStatus(t("status.joinStale"), "error");
    } catch {
      this.later(() => this.checkJoin(roomID), 1500);
    }
  }

  async loadRoom(roomID: string) {
    try {
      const room = await this.api.getRoom(roomID);
      if (!this.isCurrent(roomID) || !room) return;
      if (room.joined === false) {
        this.notJoined(roomID, t("status.notMember"));
        return;
      }
      this.enterRoom(room, roomID, false);
    } catch (error) {
      if (this.isCurrent(roomID)) this.setStatus(t("status.openFailed", { error: errorText(error) }), "error");
    }
  }

  enterRoom(room: RoomWire | null, roomID: string, joinedNow: boolean) {
    if (!room || typeof room !== "object") {
      this.setStatus(t("status.roomMissing"), "error");
      return;
    }
    const summary = this.state.rooms.find((item) => item.id === roomID);
    if (summary) {
      summary.joined = true;
      summary.name = String(room.name ?? summary.name);
      if (Array.isArray(room.participants)) summary.participants = room.participants;
    }
    const cache = this.historyList(roomID);
    mergeMessages(cache, room.messages);
    this.state.current = {
      id: roomID,
      name: String(room.name ?? summary?.name ?? roomID),
      participants: Array.isArray(room.participants) ? room.participants : summary?.participants ?? [],
    };
    this.state.joined = true;
    this.state.pending = null;
    this.state.messages = cache;
    this.state.connection = "online";
    this.state.status = joinedNow ? t("status.joined", { name: this.state.current.name }) : "";
    this.state.statusKind = "success";
    if (typeof room.hasMore === "boolean") this.historyMore.set(roomID, room.hasMore);
    const oldest = oldestSeq(cache);
    if (oldest !== undefined) this.historyCursor.set(roomID, oldest);
    this.touch();
    this.markRead();
    if (this.autoPoll) this.startPolling();
  }

  historyList(roomID: string): ChatMessage[] {
    let list = this.cache.get(roomID);
    if (!list) {
      list = [];
      this.cache.set(roomID, list);
    }
    return list;
  }

  merge(items: unknown) {
    mergeMessages(this.state.messages, items);
  }

  lastTs(): number {
    return this.state.messages.reduce((max, message) => Math.max(max, messageStamp(message)), 0);
  }

  async pollOnce(): Promise<boolean> {
    const room = this.state.current;
    if (!room || !this.state.joined) return false;
    const roomID = room.id;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    this.pollAbort = controller;
    try {
      const result = await this.api.poll(
        roomID,
        this.sessionID,
        this.lastTs(),
        controller ? { signal: controller.signal } : undefined,
      );
      if (!this.isCurrent(roomID)) return false;
      if (result === null) throw new Error("Invalid inbox response");
      if (result.member === false) {
        this.notJoined(roomID, t("status.memberLost"));
        return false;
      }
      const wasOffline = this.state.connection !== "online";
      this.merge(result.items);
      this.state.connection = "online";
      if (wasOffline) {
        this.state.status = t("status.reconnected");
        this.state.statusKind = "success";
      }
      this.touch();
      this.markRead();
      return true;
    } catch (error) {
      if (controller?.signal.aborted) return false;
      this.state.connection = "reconnecting";
      this.state.status = t("status.connectionLost", { error: errorText(error) });
      this.state.statusKind = "error";
      this.touch();
      return false;
    } finally {
      if (this.pollAbort === controller) this.pollAbort = null;
    }
  }

  startPolling() {
    const token = ++this.pollToken;
    let delay = 0;
    const step = async () => {
      if (this.closed || token !== this.pollToken || !this.state.joined) return;
      const ok = await this.pollOnce();
      if (this.closed || token !== this.pollToken || !this.state.joined) return;
      delay = ok ? 0 : Math.min(delay ? delay * 2 : FIRST_BACKOFF, MAX_BACKOFF);
      this.later(step, delay);
    };
    void step();
  }

  stopPolling() {
    this.pollToken += 1;
    this.pollAbort?.abort();
  }

  notJoined(roomID: string, message: string) {
    if (!this.isCurrent(roomID)) return;
    this.state.joined = false;
    const summary = this.state.rooms.find((room) => room.id === roomID);
    if (summary) summary.joined = false;
    this.setStatus(message, "error");
  }

  markRead() {
    const room = this.state.current;
    const newest = this.lastTs();
    if (!room || !newest) return;
    try {
      const result = this.api.markRead?.(room.id, this.sessionID, newest);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // A read receipt failure must not interrupt the UI.
    }
  }

  async send() {
    const raw = String(this.state.draft ?? "").trim();
    if (!raw) return;
    const room = this.state.current;
    if (!room || !this.state.joined) {
      this.setStatus(t("status.joinBeforeSend"), "error");
      return;
    }
    // One unresolved send per room: a second trigger must leave its draft alone.
    if (this.inflightSends.has(room.id)) return;
    const text = canonicalizeMentions(raw, room.participants);
    // Reuse the attempt's id when the same failed text is sent again, so a lost
    // response cannot produce two messages. Attempts are keyed by room so a
    // failure in one room cannot seed an id in another.
    const attempt = this.pendingSends.get(room.id);
    const pending = attempt && attempt.text === raw
      ? attempt
      : { text: raw, clientMessageID: globalThis.crypto.randomUUID() };
    this.pendingSends.set(room.id, pending);
    this.inflightSends.add(room.id);
    this.state.draft = "";
    this.drafts.set(room.id, "");
    this.touch();
    try {
      const result = await this.api.send(room.id, this.sessionID, text, { clientMessageID: pending.clientMessageID });
      // The room may have been deleted while the request was in flight.
      if (this.pendingSends.get(room.id) !== pending) return;
      this.pendingSends.delete(room.id);
      if (!this.isCurrent(room.id)) {
        // A late success belongs to its room's cache, not the visible room.
        const cache = this.historyList(room.id);
        if (Array.isArray(result?.messages)) mergeMessages(cache, result.messages);
        else if (result?.id) mergeMessages(cache, [result]);
        return;
      }
      if (Array.isArray(result?.messages)) this.merge(result.messages);
      else if (result?.id) this.merge([result]);
      this.state.highlight = null;
      this.state.connection = "online";
      this.setStatus(t("status.sent"), "success");
      this.markRead();
    } catch (error) {
      // The room may have been deleted while the request was in flight.
      if (this.pendingSends.get(room.id) !== pending) return;
      // Keep text typed while the request was in flight; it belongs to the
      // sending room, so a late failure cannot edit another room's draft.
      const typed = this.drafts.get(room.id) ?? "";
      const restored = typed ? `${raw}\n${typed}` : raw;
      this.drafts.set(room.id, restored);
      if (this.isCurrent(room.id)) {
        this.state.draft = restored;
        this.setStatus(t("status.sendFailed", { error: errorText(error) }), "error");
      }
    } finally {
      this.inflightSends.delete(room.id);
    }
  }

  rememberDraft() {
    if (this.state.current) this.drafts.set(this.state.current.id, this.state.draft);
  }

  setDraft(text: string) {
    this.state.draft = String(text ?? "");
    this.rememberDraft();
  }

  appendDraft(text: string) {
    this.state.draft += String(text ?? "");
    this.rememberDraft();
    this.state.focus = "composer";
    this.state.help = false;
    this.touch();
  }

  moveSelection(delta: number) {
    if (!this.state.rooms.length) return;
    this.state.selected = Math.min(
      this.state.rooms.length - 1,
      Math.max(0, this.state.selected + delta),
    );
    this.state.highlight = null;
    this.touch();
  }

  selectRoom(index: number) {
    if (!this.state.rooms[index]) return;
    this.state.selected = index;
    this.state.highlight = null;
    this.touch();
  }

  toggleFocus() {
    this.state.focus = this.state.focus === "rooms" ? "composer" : "rooms";
    if (this.state.focus === "composer") this.state.help = false;
    this.touch();
  }

  toggleHelp() {
    this.state.help = !this.state.help;
    this.touch();
  }

  clearOrBlur() {
    this.state.draft = "";
    this.rememberDraft();
    this.state.focus = "rooms";
    this.state.highlight = null;
    this.touch();
  }

  clearHighlight() {
    if (!this.state.highlight) return;
    this.state.highlight = null;
    this.touch();
  }

  quit() {
    this.state.quit = true;
    this.close();
    this.touch();
  }

  close() {
    this.closed = true;
    this.pollToken += 1;
    this.pollAbort?.abort();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}

attachPalette(ChatApp);
attachInfo(ChatApp);
attachSettings(ChatApp);
attachReminders(ChatApp);
attachRoomSettings(ChatApp);
attachMessageActions(ChatApp);
attachJoinRequests(ChatApp);

export function createApp(options: ChatAppOptions) {
  return new ChatApp(options);
}
