import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Liveness answers without the bearer token on purpose: a monitor that receives
// 401 cannot tell "healthy" from "broken", and treating 401 as broken is what
// restarts the center in a loop.
const stateDir = await mkdtemp(path.join(os.tmpdir(), "health-"));
process.env.CHAT_ROOM_STATE_DIR = stateDir;
delete process.env.CHAT_ROOM_DATABASE_URL;
const { createApp } = await import("./app.ts");

const token = "health-test-token";
const app = createApp({ here: stateDir, token, serveWakeUrl: "", channeld: () => undefined });

afterAll(() => rm(stateDir, { recursive: true, force: true }).catch(() => undefined));

test("/health answers 200 without a token and leaks nothing", async () => {
  const response = await app(new Request("http://localhost/health"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});

test("/healthz answers too, so either probe name works", async () => {
  const response = await app(new Request("http://localhost/healthz"));
  expect(response.status).toBe(200);
});

test("everything else still needs the token", async () => {
  const response = await app(new Request("http://localhost/rooms"));
  expect(response.status).toBe(401);
});
