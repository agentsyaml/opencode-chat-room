import test from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage } from "../messages.mjs";
import type { RoomWire } from "../wire.mjs";
import type { ChatApp } from "../app.mjs";
import type { PaletteState } from "../app-types.mjs";
import {
  apiDouble,
  currentOf,
  makeApp,
  nextScheduled,
  paletteOf,
  type ApiCall,
  type ApiDouble,
} from "./app-fixture.mts";

const rooms: RoomWire[] = [
  { id: "r1", name: "general", participants: [{ id: "alex", name: "alex" }, { id: "bob", name: "bob" }], joined: true },
  { id: "r2", name: "design", participants: [{ id: "alex", name: "alex" }], joined: false },
];

const message = (id: string, text: string, createdAt: number, extra: Record<string, unknown> = {}): ChatMessage =>
  ({ id, senderId: "bob", text, createdAt, ...extra });

function roomPayload(id: string): RoomWire {
  const summary = rooms.find((room) => room.id === id);
  return {
    id,
    name: summary?.name ?? id,
    participants: summary?.participants ?? [],
    messages: [message("m1", "hello", 1000)],
  };
}

function fakeApi(): ApiDouble {
  const calls: ApiCall[] = [];
  return apiDouble({
    async listRooms(sessionID) {
      calls.push(["listRooms", sessionID]);
      return rooms.map((room) => ({ ...room }));
    },
    async getRoom(id) {
      calls.push(["getRoom", id]);
      return roomPayload(id);
    },
    async join(id, sessionID, name) {
      calls.push(["join", id, sessionID, name]);
      return { pending: false, room: roomPayload(id) };
    },
    async joinStatus(id, sessionID) {
      calls.push(["joinStatus", id, sessionID]);
      return "joined";
    },
    async send(id, sessionID, text) {
      calls.push(["send", id, sessionID, text]);
      return message("m9", text, 4000, { senderId: "alex" });
    },
    async poll(id, sessionID, lastTs) {
      calls.push(["poll", id, sessionID, lastTs]);
      return { member: true, items: [], hasMore: false, recallVersion: 1 };
    },
    async markRead(id, sessionID, ts) {
      calls.push(["markRead", id, sessionID, ts]);
    },
    async deleteRoom(id, sessionID) {
      calls.push(["deleteRoom", id, sessionID]);
      return { ok: true };
    },
  }, calls);
}

const called = (api: ApiDouble, name: string) => api.calls.filter((call) => call[0] === name);
async function deleteCurrentRoom(app: ChatApp) {
  const palette: PaletteState = {
    mode: "confirm",
    items: [],
    selected: 0,
    error: "",
    results: [],
    searching: false,
    confirm: { action: "room-delete", text: "Delete #general", data: { id: "r1" } },
    detail: null,
  };
  app.state.palette = palette;
  app.roomSettings = { room: { id: "r1" }, canEdit: true, canDelete: true };
  await app.runRoomSettingsConfirm(palette.confirm!);
}

test("open a joined room loads messages and marks the newest read", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  assert.equal(currentOf(app).id, "r1");
  assert.equal(app.state.joined, true);
  assert.deepEqual(app.state.messages.map((item) => item.id), ["m1"]);
  assert.deepEqual(called(api, "markRead").at(-1), ["markRead", "r1", "s1", 1000]);
});

test("pending join shows the server message and waits for approval", async () => {
  const api = fakeApi();
  api.join = async (id, sessionID, name) => {
    api.calls.push(["join", id, sessionID, name]);
    return { pending: true, message: "waiting for an administrator" };
  };
  let status = "pending";
  api.joinStatus = async (id, sessionID) => {
    api.calls.push(["joinStatus", id, sessionID]);
    return status;
  };
  const { app, scheduled } = makeApp(api);
  await app.init();
  await app.openRoom(1);

  assert.equal(app.state.joined, false);
  const pending = app.state.pending;
  assert.ok(pending);
  assert.equal(pending.roomId, "r2");
  assert.equal(pending.message, "waiting for an administrator");
  assert.equal(scheduled.length, 1);
  const first = scheduled[0];
  assert.ok(first);
  assert.equal(first.ms, 1500);

  await nextScheduled(scheduled).fn();
  const retry = app.state.pending;
  assert.ok(retry);
  assert.equal(retry.roomId, "r2");
  assert.equal(scheduled.length, 1);

  status = "joined";
  await nextScheduled(scheduled).fn();
  assert.equal(app.state.joined, true);
  assert.equal(app.state.pending, null);
  assert.equal(currentOf(app).id, "r2");
  assert.deepEqual(app.state.messages.map((item) => item.id), ["m1"]);
});

test("older adapters may answer joinStatus with a status object", async () => {
  const api = fakeApi();
  api.join = async () => ({ pending: true, message: "waiting" });
  api.joinStatus = async () => ({ status: "joined" });
  const { app, scheduled } = makeApp(api);
  await app.init();
  await app.openRoom(1);
  const pending = app.state.pending;
  assert.ok(pending);
  assert.equal(pending.roomId, "r2");

  await nextScheduled(scheduled).fn();
  assert.equal(app.state.joined, true);
  assert.equal(app.state.pending, null);
  assert.equal(currentOf(app).id, "r2");
});

test("composer draft sends and merges the response", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.toggleFocus();
  app.setDraft("hi 世界\nsecond line");
  assert.equal(app.state.draft, "hi 世界\nsecond line");

  await app.send();
  assert.deepEqual(called(api, "send").at(-1), ["send", "r1", "s1", "hi 世界\nsecond line"]);
  assert.equal(app.state.draft, "");
  assert.deepEqual(app.state.messages.map((item) => item.id), ["m1", "m9"]);
});

test("a failed send keeps text typed while the request was in flight", async () => {
  const api = fakeApi();
  let fail: ((error: Error) => void) | undefined;
  api.send = (id, sessionID, text) => {
    api.calls.push(["send", id, sessionID, text]);
    return new Promise<never>((_resolve, reject) => { fail = reject; });
  };
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("hello");
  const sending = app.send();
  assert.equal(app.state.draft, "");
  app.setDraft("x");
  fail?.(new Error("offline"));
  await sending;
  assert.equal(app.state.draft, "hello\nx");
});

test("a retried send reuses the first attempt's client message id", async () => {
  const api = fakeApi();
  const attempts: Array<{ text: string; clientMessageID: string | undefined }> = [];
  api.send = (id, sessionID, text, options) => {
    attempts.push({ text, clientMessageID: options?.clientMessageID });
    if (attempts.length === 1) return Promise.reject(new Error("offline"));
    return Promise.resolve(message("m9", text, 4000, { senderId: "alex" }));
  };
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("hello");
  await app.send();
  assert.equal(app.state.draft, "hello");
  await app.send();
  assert.equal(attempts.length, 2);
  const [first, second] = attempts;
  assert.ok(first);
  assert.ok(second);
  assert.ok(first.clientMessageID);
  assert.equal(second.clientMessageID, first.clientMessageID);
  assert.equal(app.state.draft, "");
});

test("rapid send keeps one attempt per room and leaves newly typed text intact", async () => {
  const api = fakeApi();
  const { promise, resolve } = Promise.withResolvers<ChatMessage>();
  const sentTexts: string[] = [];
  api.send = (id, sessionID, text) => {
    api.calls.push(["send", id, sessionID, text]);
    sentTexts.push(text);
    return promise;
  };
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("first");
  const first = app.send();
  app.setDraft("second");
  const second = app.send();
  assert.equal(sentTexts.length, 1);
  assert.equal(app.state.draft, "second");
  resolve(message("m9", "first", 4000, { senderId: "alex" }));
  await Promise.all([first, second]);
  assert.equal(app.state.draft, "second");
  await app.send();
  assert.deepEqual(sentTexts, ["first", "second"]);
});

test("a late send failure restores the text to the sending room only", async () => {
  const api = fakeApi();
  const { promise, reject } = Promise.withResolvers<ChatMessage>();
  api.send = (id, sessionID, text) => {
    api.calls.push(["send", id, sessionID, text]);
    return promise;
  };
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("failed A message");
  const sending = app.send();
  await app.openRoom(1);
  app.setDraft("current B draft");
  reject(new Error("offline"));
  await sending;
  assert.equal(currentOf(app).id, "r2");
  assert.equal(app.state.draft, "current B draft");
  await app.openRoom(0);
  assert.equal(app.state.draft, "failed A message");
});

test("retry ids are reused per room and not leaked to another room", async () => {
  const api = fakeApi();
  const attempts: Array<{ roomID: string; clientMessageID: string | undefined }> = [];
  api.send = (id, sessionID, text, options) => {
    api.calls.push(["send", id, sessionID, text]);
    attempts.push({ roomID: id, clientMessageID: options?.clientMessageID });
    if (id === "r1") return Promise.reject(new Error("offline"));
    return Promise.resolve(message("m9", text, 4000, { senderId: "alex" }));
  };
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("same text");
  await app.send();
  await app.openRoom(1);
  app.setDraft("same text");
  await app.send();
  await app.openRoom(0);
  await app.send();
  assert.equal(attempts.length, 3);
  const [first, second, third] = attempts;
  assert.ok(first && second && third);
  assert.notEqual(second.clientMessageID, first.clientMessageID);
  assert.equal(third.clientMessageID, first.clientMessageID);
});

test("a late send success updates the sending room without touching the current draft", async () => {
  const api = fakeApi();
  const { promise, resolve } = Promise.withResolvers<ChatMessage>();
  api.send = (id, sessionID, text) => {
    api.calls.push(["send", id, sessionID, text]);
    return promise;
  };
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("late A message");
  const sending = app.send();
  await app.openRoom(1);
  app.setDraft("current B draft");
  resolve(message("m9", "late A message", 4000, { senderId: "alex" }));
  await sending;
  assert.equal(currentOf(app).id, "r2");
  assert.equal(app.state.draft, "current B draft");
  assert.deepEqual(app.state.messages.map((item) => item.id), ["m1"]);
  await app.openRoom(0);
  assert.deepEqual(app.state.messages.map((item) => item.id), ["m1", "m9"]);
});

for (const outcome of ["resolve", "reject"] as const) {
  test(`a late send ${outcome} after room deletion resurrects no state`, async () => {
    const api = fakeApi();
    const { promise, resolve, reject } = Promise.withResolvers<ChatMessage>();
    api.send = (id, sessionID, text) => {
      api.calls.push(["send", id, sessionID, text]);
      return promise;
    };
    const { app } = makeApp(api);
    await app.init();
    await app.openRoom(0);
    app.setDraft("late text");
    const sending = app.send();
    await deleteCurrentRoom(app);
    if (outcome === "resolve") resolve(message("m9", "late text", 4000, { senderId: "alex" }));
    else reject(new Error("offline"));
    await sending;
    assert.equal(app.state.current, null);
    assert.equal(app.state.draft, "");
    assert.equal(app.state.statusKind, "success");
    assert.equal(app.drafts.has("r1"), false);
    assert.equal(app.pendingSends.has("r1"), false);
    assert.equal(app.cache.has("r1"), false);
  });
}

test("unsent drafts stay with their room across switches and escape clears only the current room", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("draft for room A");
  await app.openRoom(1);
  assert.equal(app.state.draft, "");
  await app.send();
  assert.equal(called(api, "send").length, 0);
  app.setDraft("draft for room B");
  app.clearOrBlur();
  assert.equal(app.state.draft, "");
  await app.openRoom(0);
  assert.equal(app.state.draft, "draft for room A");
});

test("opening with no current room restores its stored draft or keeps loose text", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.setDraft("stored A");
  Object.assign(app.state, { current: null, joined: false, draft: "loose" });
  await app.openRoom(0);
  assert.equal(app.state.draft, "stored A");
  Object.assign(app.state, { current: null, joined: false, draft: "loose again" });
  await app.openRoom(1);
  assert.equal(app.state.draft, "loose again");
});

test("room selection, help and escape behave like the key bindings", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  app.moveSelection(1);
  assert.equal(app.state.selected, 1);
  app.moveSelection(1);
  assert.equal(app.state.selected, 1);
  app.toggleHelp();
  assert.equal(app.state.help, true);
  app.toggleFocus();
  assert.equal(app.state.focus, "composer");
  assert.equal(app.state.help, false);
  app.setDraft("draft");
  app.clearOrBlur();
  assert.equal(app.state.draft, "");
  assert.equal(app.state.focus, "rooms");
});

test("poll merges new messages once and marks the newest read", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  api.poll = async (id, sessionID, lastTs) => {
    api.calls.push(["poll", id, sessionID, lastTs]);
    return {
      member: true,
      items: [message("m1", "hello", 1000), message("m2", "newer", 2000)],
      hasMore: false,
      recallVersion: 1,
    };
  };

  assert.equal(await app.pollOnce(), true);
  assert.deepEqual(app.state.messages.map((item) => item.id), ["m1", "m2"]);
  assert.ok(called(api, "markRead").some((call) => call[3] === 2000));
  assert.equal(app.state.connection, "online");
});

test("a malformed inbox response reconnects without dropping room membership", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);

  api.poll = async () => null;
  assert.equal(await app.pollOnce(), false);
  assert.equal(app.state.connection, "reconnecting");
  assert.equal(app.state.joined, true);

  api.poll = async () => ({ member: true, items: [] });
  assert.equal(await app.pollOnce(), true);
  assert.equal(app.state.connection, "online");

  api.poll = async () => ({ member: false, items: [] });
  assert.equal(await app.pollOnce(), false);
  assert.equal(app.state.joined, false);
});

test("palette search fetches an older history page without blocking", async () => {
  const api = fakeApi();
  api.history = async (id, sessionID, beforeSeq) => {
    api.calls.push(["history", id, sessionID, beforeSeq]);
    return {
      messages: [{ ...message("h1", "ancient topic", 500), seq: 3 }],
      hasMore: false,
      nextBeforeSeq: 3,
      recallVersion: 1,
    };
  };
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.openPalette();
  app.setPaletteQuery("ancient");
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(called(api, "history").length, 1);
  const palette = paletteOf(app);
  assert.deepEqual(palette.results.map((result) => result.message.id), ["h1"]);
  assert.equal(palette.searching, false);
  assert.ok(app.state.messages.some((item) => item.id === "h1"));
});

test("palette opens from the composer, closes and restores focus", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.toggleFocus();
  assert.equal(app.state.focus, "composer");

  app.openPalette();
  assert.equal(paletteOf(app).mode, "search");
  app.openPalette({ slash: true });
  assert.equal(paletteOf(app).mode, "commands");
  app.closePalette();
  assert.equal(app.state.palette, null);
  assert.equal(app.state.focus, "composer");
});

test("palette search activates the result and highlights the message", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.openPalette();
  app.setPaletteQuery("hello");

  const palette = paletteOf(app);
  assert.equal(palette.mode, "search");
  assert.equal(palette.results.length, 1);
  assert.equal(palette.results[0]?.message.id, "m1");

  await app.runPaletteSelection();
  assert.equal(app.state.palette, null);
  assert.equal(app.state.highlight, "m1");
  assert.equal(app.state.focus, "composer");
});

test("palette scope toggle switches between room and all rooms", async () => {
  const api = fakeApi();
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  app.openPalette();
  app.setPaletteQuery("hello");
  assert.equal(paletteOf(app).scope, "room");
  app.togglePaletteScope();
  assert.equal(paletteOf(app).scope, "all");
  app.togglePaletteScope();
  assert.equal(paletteOf(app).scope, "room");
});
