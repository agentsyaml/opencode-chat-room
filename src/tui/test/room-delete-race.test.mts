// Controlled race for deleting a room while the user switches elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import type { RoomWire } from "../wire.mts";
import type { PaletteState } from "../app-types.mts";
import { apiDouble, makeApp } from "./app-fixture.mts";

const rooms: RoomWire[] = ["a", "b", "c"].map((id) => ({ id, name: id, participants: [], joined: true }));

function roomPayload(id: string): RoomWire {
  const summary = rooms.find((room) => room.id === id);
  return { id, name: summary?.name ?? id, participants: summary?.participants ?? [], messages: [] };
}

const deletePalette = (id: string): PaletteState => ({
  mode: "confirm",
  items: [],
  selected: 0,
  error: "",
  results: [],
  searching: false,
  confirm: { action: "room-delete", text: "", data: { id } },
  detail: null,
});

test("deleting a room while showing another evicts it without touching the current room", async () => {
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean }>();
  const api = apiDouble({
    listRooms: async () => rooms.map((room) => ({ ...room })),
    getRoom: async (id: string) => roomPayload(id),
    markRead: async () => {},
    deleteRoom: () => promise,
  });
  const { app } = makeApp(api);
  await app.init();
  await app.openRoom(0);
  const palette = deletePalette("a");
  app.state.palette = palette;
  app.roomSettings = { room: { id: "a" }, canEdit: true, canDelete: true };
  const deleting = app.runRoomSettingsConfirm(palette.confirm!);
  app.closePalette();
  await app.openRoom(2);
  app.setDraft("draft C");
  const currentPalette: PaletteState = {
    mode: "commands",
    items: [],
    selected: 0,
    error: "",
    results: [],
    searching: false,
    confirm: null,
    detail: null,
  };
  app.state.palette = currentPalette;
  resolve({ ok: true });
  await deleting;
  assert.deepEqual(app.state.rooms.map((room) => room.id), ["b", "c"]);
  assert.equal(app.state.current?.id, "c");
  assert.equal(app.state.joined, true);
  assert.equal(app.state.draft, "draft C");
  assert.equal(app.state.palette, currentPalette);
  assert.equal(app.state.rooms[app.state.selected]?.id, "c");
  assert.equal(app.drafts.has("a"), false);
  assert.equal(app.pendingSends.has("a"), false);
  assert.equal(app.cache.has("a"), false);
});
