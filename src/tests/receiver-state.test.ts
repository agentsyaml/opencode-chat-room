import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { nextPresenceSequence, receiverStateDirectory } from "../state/receiver-state.ts";

const saved = {
  state: process.env.CHAT_ROOM_STATE_DIR,
  xdg: process.env.XDG_CONFIG_HOME,
};
afterEach(() => {
  if (saved.state === undefined) delete process.env.CHAT_ROOM_STATE_DIR; else process.env.CHAT_ROOM_STATE_DIR = saved.state;
  if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.xdg;
});

test("receiver state sits beside the room database when a state directory is set", () => {
  process.env.CHAT_ROOM_STATE_DIR = "/data";
  expect(receiverStateDirectory()).toBe("/data");
});

test("receiver state follows the config directory when no state directory is set", () => {
  delete process.env.CHAT_ROOM_STATE_DIR;
  process.env.XDG_CONFIG_HOME = "/tmp/cfg";
  expect(receiverStateDirectory()).toBe(path.join("/tmp/cfg", "opencode", "chat-room"));
});

test("without any setting it stays next to the home config, never at the filesystem root", () => {
  delete process.env.CHAT_ROOM_STATE_DIR;
  delete process.env.XDG_CONFIG_HOME;
  const dir = receiverStateDirectory();
  expect(dir).toBe(path.join(os.homedir(), ".config", "opencode", "chat-room"));
  expect(dir.startsWith("/opencode")).toBe(false);
});

test("presence sequence follows the clock, so a reset counter is never rejected as stale", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chat-room-seq-"));
  process.env.CHAT_ROOM_STATE_DIR = dir;
  try {
    expect(nextPresenceSequence("owner", 1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(nextPresenceSequence("owner", 1_800_000_000_000)).toBe(1_800_000_000_001);
    // A clock that steps back must not lower the watermark the center already has.
    expect(nextPresenceSequence("owner", 1_700_000_000_000)).toBe(1_800_000_000_002);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
