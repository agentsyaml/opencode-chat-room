// Fixtures shared by the app, exit and settings tests. The doubles implement
// the full ChatApi surface; unused calls throw so a test cannot silently rely
// on a method it did not provide.
import assert from "node:assert/strict";
import { createApp } from "../app.mjs";
import type { ChatApp } from "../app.mjs";
import type {
  ChatAppOptions,
  CurrentRoom,
  PaletteItem,
  PalettePrompt,
  PaletteState,
  Schedule,
} from "../app-types.mjs";
import type { ChatApi } from "../http.mjs";

export type ApiCall = [string, ...unknown[]];
// Older adapters answer joinStatus with { status } instead of the string.
export type LegacyJoinStatus = (roomId: string, sessionID: string) => Promise<unknown>;

export interface ApiDouble extends Omit<ChatApi, "joinStatus"> {
  calls: ApiCall[];
  joinStatus: LegacyJoinStatus;
}

type ApiOverrides = Partial<Omit<ApiDouble, "calls" | "joinStatus">> & { joinStatus?: LegacyJoinStatus };

export interface ScheduledCall {
  fn: () => unknown;
  ms: number;
}

function unexpected(name: string) {
  return async (): Promise<never> => {
    throw new Error(`unexpected API call: ${name}`);
  };
}

const STUBS: Omit<ChatApi, "joinStatus"> = {
  listRooms: unexpected("listRooms"),
  getRoom: unexpected("getRoom"),
  history: unexpected("history"),
  join: unexpected("join"),
  leave: unexpected("leave"),
  getMessage: unexpected("getMessage"),
  catchUp: unexpected("catchUp"),
  send: unexpected("send"),
  poll: unexpected("poll"),
  markRead: unexpected("markRead"),
  members: unexpected("members"),
  announcements: unexpected("announcements"),
  saveAnnouncement: unexpected("saveAnnouncement"),
  deleteAnnouncement: unexpected("deleteAnnouncement"),
  questions: unexpected("questions"),
  answerQuestion: unexpected("answerQuestion"),
  reminders: unexpected("reminders"),
  createReminder: unexpected("createReminder"),
  updateReminder: unexpected("updateReminder"),
  deleteReminder: unexpected("deleteReminder"),
  recall: unexpected("recall"),
  reveal: unexpected("reveal"),
  resources: unexpected("resources"),
  resourceContent: unexpected("resourceContent"),
  deleteResource: unexpected("deleteResource"),
  joinRequests: unexpected("joinRequests"),
  decideJoin: unexpected("decideJoin"),
  uploadResource: unexpected("uploadResource"),
  createRoom: unexpected("createRoom"),
  updateRoom: unexpected("updateRoom"),
  deleteRoom: unexpected("deleteRoom"),
};

export function apiDouble(overrides: ApiOverrides = {}, calls: ApiCall[] = []): ApiDouble {
  return { ...STUBS, calls, joinStatus: async () => "none", ...overrides };
}

export interface AppFixture {
  app: ChatApp;
  scheduled: ScheduledCall[];
}

export function makeApp(
  api: ApiDouble,
  options: Partial<Pick<ChatAppOptions, "sessionID" | "participant" | "settings" | "savePrefs" | "autoPoll" | "host" | "downloadDir">> = {},
): AppFixture {
  const scheduled: ScheduledCall[] = [];
  const schedule: Schedule = (fn, ms) => {
    scheduled.push({ fn, ms });
    return undefined;
  };
  // Test doubles deliberately implement only the calls each test exercises.
  const app = createApp({
    api: api as unknown as ChatApi,
    sessionID: "s1",
    participant: "alex",
    autoPoll: false,
    schedule,
    ...options,
  });
  return { app, scheduled };
}

export function paletteOf(app: ChatApp): PaletteState {
  const palette = app.state.palette;
  assert.ok(palette);
  return palette;
}

export function promptOf(palette: PaletteState): PalettePrompt {
  const prompt = palette.prompt;
  assert.ok(prompt);
  return prompt;
}

export function itemAt(palette: PaletteState, index: number): PaletteItem {
  const item = palette.items[index];
  assert.ok(item);
  return item;
}

export function currentOf(app: ChatApp): CurrentRoom {
  const room = app.state.current;
  assert.ok(room);
  return room;
}

export function nextScheduled(scheduled: ScheduledCall[]): ScheduledCall {
  const next = scheduled.shift();
  assert.ok(next);
  return next;
}

export function last<T>(items: T[]): T {
  const value = items.at(-1);
  assert.ok(value);
  return value;
}

export function firstCall(calls: ApiCall[], name: string): ApiCall {
  const call = calls.find((entry) => entry[0] === name);
  assert.ok(call, `missing API call: ${name}`);
  return call;
}

export function lastCall(calls: ApiCall[], name: string): ApiCall {
  return last(calls.filter((entry) => entry[0] === name));
}
