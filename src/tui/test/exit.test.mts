import test from "node:test";
import assert from "node:assert/strict";
import { buildCommands, filterCommands } from "../palette.mjs";
import { apiDouble, makeApp } from "./app-fixture.mts";

function makeQuitApp() {
  return makeApp(apiDouble({
    listRooms: async () => [],
    poll: async () => ({ member: true, items: [] }),
    markRead: async () => {},
  })).app;
}

test("/exit lists the quit command and Enter quits through the app hook", async () => {
  const app = makeQuitApp();
  app.openPalette({ slash: true });
  app.setPaletteQuery("/exit");
  assert.deepEqual(app.paletteCommands().map((command) => command.id), ["quit"]);
  await app.runPaletteSelection();
  assert.equal(app.state.quit, true);
  assert.equal(app.state.palette, null);
});

test("/quit and q resolve to the same single quit command", () => {
  const commands = buildCommands({});
  assert.equal(commands.filter((command) => command.id === "quit").length, 1);
  assert.equal(commands.some((command) => command.id === "exit"), false);
  for (const query of ["exit", "quit", "q"]) {
    assert.ok(filterCommands(commands, query).some((command) => command.id === "quit"), query);
  }
  assert.equal(filterCommands(commands, "settings").some((command) => command.id === "quit"), false);
});
