/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-unread-open-test-token";

test.skipIf(!browserModule)("opening a room clears its unread badge and a refresh does not bring it back", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-unread-open-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    await context.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_UnreadOwner");
    await page.locator("#inRoomName").fill("__Test_Unread_A");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      return { id: app.state.room.id, sessionID: app.LS.sessionID };
    }, "/assets/chat/state.js");
    // Room B comes from the rail dialog, so room A sits inactive in the rail.
    // Messages posted while A is active are acknowledged by A's poll before a
    // badge can exist, so the peer's backlog has to arrive after the switch.
    await page.locator("#btnNewRoom").click();
    await page.locator("#inRoomNameChat").fill("__Test_Unread_B");
    await page.locator("#btnCreateChatRoom").click();
    await page.waitForFunction(async ({ url, id }: { url: string; id: string }) =>
      (await import(url)).app.state.room?.id !== id, { url: "/assets/chat/state.js", id: room.id });
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "__Test_UnreadPeer", participantId: "__Test_UnreadPeer", participantName: "__Test_UnreadPeer" });
    for (let index = 0; index < 4; index++) await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_UnreadPeer", text: `__Test_unread ${index}` });
    // A sidebar refresh caches the server count for A while it is inactive. The
    // regression only exists when the row carries that cached number: without it
    // the row falls back to this tab's unread set, which the click always clears.
    await page.evaluate(async (url: string) => { await (await import(url)).app.refreshRoomList(true); }, "/assets/chat/state.js");
    await page.waitForFunction(async ({ url, id }: { url: string; id: string }) =>
      (Number((await import(url)).app.state.availableRooms?.find((item: any) => item.id === id)?.unread) || 0) > 0,
    { url: "/assets/chat/state.js", id: room.id });
    // The rail list drawn by room-list.ts is #roomListChat; #roomList belongs to
    // the start screen. The unread count is the plain .r-badge, never the
    // question or join-request marker that shares the corner.
    const badgeText = (roomId: string) => page.evaluate((id: string) => {
      const row = [...document.querySelectorAll("#roomListChat [data-room-id]")].find((el) => (el as HTMLElement).dataset.roomId === id);
      return row?.querySelector(".r-badge:not(.r-badge-question):not(.r-badge-requests)")?.textContent?.trim() ?? "";
    }, roomId);
    // The rail badge must come from this tab's own unread set, so the click below
    // clears something real instead of a number the server had already dropped.
    await page.waitForFunction(async ({ url, id }: { url: string; id: string }) =>
      ((await import(url)).app.state.rooms.get(id)?.unreadIds.size ?? 0) > 0, { url: "/assets/chat/state.js", id: room.id });
    await page.waitForFunction((id: string) => {
      const row = [...document.querySelectorAll("#roomListChat [data-room-id]")].find((el) => (el as HTMLElement).dataset.roomId === id);
      return Boolean(row?.querySelector(".r-badge:not(.r-badge-question):not(.r-badge-requests)")?.textContent?.trim());
    }, room.id);
    expect(Number(await badgeText(room.id))).toBeGreaterThan(0);
    // Hold the read acknowledgement: the clear asserted next must be the one the
    // click performs, not a number that a finished round trip happened to fix.
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    await page.route("**/read", async (route: any) => { await readGate; await route.continue(); });
    // Display receipts advance the server watermark and then refresh the whole
    // listing, which would mask the stale cached count this test is about. The
    // plain read acknowledgement has to clear it on its own.
    await page.route("**/receipts", (route: any) => route.abort());
    await page.locator(`#roomListChat .room-row[data-room-id="${room.id}"]`).click();
    // app.state.unread is the count updateBadge puts in the title. It must be 0
    // by the time the click returns: the clear belongs to the click, not to the
    // read round trip this test is still holding.
    const cleared = await page.evaluate(async ({ url, id }: { url: string; id: string }) => {
      const { app } = await import(url), entry = app.state.rooms.get(id);
      return { unread: app.state.unread, local: entry?.unreadIds.size ?? 0 };
    }, { url: "/assets/chat/state.js", id: room.id });
    expect(cleared).toEqual({ unread: 0, local: 0 });
    await page.waitForFunction((id: string) => {
      const row = [...document.querySelectorAll("#roomListChat [data-room-id]")].find((el) => (el as HTMLElement).dataset.roomId === id);
      return !row?.querySelector(".r-badge:not(.r-badge-question):not(.r-badge-requests)")?.textContent?.trim();
    }, room.id, { timeout: 2000 });
    releaseRead();
    // The server watermark follows the click; the refreshes below must find it.
    await waitForReadWatermark(room, origin);
    // The acknowledgement must also patch the cached listing the inactive row
    // draws from. Wait for the client side of the answer, then switch to B with no
    // refresh: the row has to stay clean, which is the case that regressed.
    await page.waitForFunction(async ({ url, id }: { url: string; id: string }) => {
      const { app } = await import(url), entry = app.state.rooms.get(id);
      return Boolean(entry && !entry.readPending);
    }, { url: "/assets/chat/state.js", id: room.id });
    const roomB = await page.evaluate(async ({ url, id }: { url: string; id: string }) => {
      const { app } = await import(url);
      return [...app.state.rooms.keys()].find((key: string) => key !== id) as string;
    }, { url: "/assets/chat/state.js", id: room.id });
    await page.locator(`#roomListChat .room-row[data-room-id="${roomB}"]`).click();
    await page.waitForFunction(async ({ url, id }: { url: string; id: string }) =>
      (await import(url)).app.state.room?.id === id, { url: "/assets/chat/state.js", id: roomB });
    const cachedUnread = await page.evaluate(async ({ url, id }: { url: string; id: string }) =>
      Number((await import(url)).app.state.availableRooms?.find((item: any) => item.id === id)?.unread) || 0,
    { url: "/assets/chat/state.js", id: room.id });
    expect(cachedUnread).toBe(0);
    expect(await badgeText(room.id)).toBe("");
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await page.waitForTimeout(2000);
      await page.evaluate(async (url: string) => { await (await import(url)).app.refreshRoomList(true); }, "/assets/chat/state.js");
    }
    expect(await badgeText(room.id)).toBe("");
    const listed = await page.evaluate(async ({ url, id }: { url: string; id: string }) => {
      const { app } = await import(url);
      const entry = app.state.availableRooms?.find((item: any) => item.id === id);
      return { unread: entry?.unread ?? 0, roomB: [...app.state.rooms.keys()].find((key: string) => key !== id) };
    }, { url: "/assets/chat/state.js", id: room.id });
    // The refreshed listing carries no unread for A, because opening it wrote the
    // read watermark back to the server.
    expect(listed.unread).toBe(0);
    // The badge must stay gone once A is an inactive row again, which is the
    // shape every later refresh renders it in.
    expect(listed.roomB).toBeTruthy();
    await page.locator(`#roomListChat .room-row[data-room-id="${listed.roomB}"]`).click();
    await page.waitForFunction(async ({ url, id }: { url: string; id: string }) => (await import(url)).app.state.room?.id === id, { url: "/assets/chat/state.js", id: listed.roomB });
    await page.waitForTimeout(2000);
    expect(await badgeText(room.id)).toBe("");
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

test.skipIf(!browserModule)("a failed read acknowledgement gives the numbers back", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-unread-fail-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    await context.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_UnreadFailOwner");
    await page.locator("#inRoomName").fill("__Test_UnreadFail");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      return { id: app.state.room.id, sessionID: app.LS.sessionID };
    }, "/assets/chat/state.js");
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "__Test_UnreadFailPeer", participantId: "__Test_UnreadFailPeer", participantName: "__Test_UnreadFailPeer" });
    await page.locator("#btnNewRoom").click();
    await page.locator("#inRoomNameChat").fill("__Test_UnreadFailOther");
    await page.locator("#btnCreateChatRoom").click();
    await page.waitForFunction((id: string) => [...document.querySelectorAll("#roomListChat [data-room-id]")].some((el) => (el as HTMLElement).dataset.roomId === id), room.id);
    let newestPeerAt = 0;
    for (let index = 0; index < 3; index++) {
      const posted = await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_UnreadFailPeer", text: `__Test_unread_fail ${index}` }) as { messages?: Array<{ createdAt: number }> };
      newestPeerAt = Math.max(newestPeerAt, Number(posted.messages?.at(-1)?.createdAt ?? 0));
    }
    // The row must show a number before the click, or a rollback has nothing to
    // give back and the assertion below passes for the wrong reason.
    await page.waitForFunction((id: string) => {
      const row = [...document.querySelectorAll("#roomListChat [data-room-id]")].find((el) => (el as HTMLElement).dataset.roomId === id);
      return Boolean(row?.querySelector(".r-badge:not(.r-badge-question):not(.r-badge-requests)")?.textContent?.trim());
    }, room.id);
    // Every read acknowledgement fails: the optimistic clear must not stick.
    await page.route("**/read", (route: any) => route.abort());
    await page.locator(`#roomListChat .room-row[data-room-id="${room.id}"]`).click();
    await page.waitForFunction(async ({ url, id }: { url: string; id: string }) => {
      const { app } = await import(url), entry = app.state.rooms.get(id);
      return Boolean(entry && !entry.readPending);
    }, { url: "/assets/chat/state.js", id: room.id }, { timeout: 10000 });
    const after = await page.evaluate(async ({ url, id }: { url: string; id: string }) => {
      const { app } = await import(url), entry = app.state.rooms.get(id);
      return { pending: entry?.readPending ?? false, readTs: entry?.readTs ?? 0 };
    }, { url: "/assets/chat/state.js", id: room.id });
    // The rollback restored the watermark, so the unread count can come back.
    expect(after.pending).toBe(false);
    // The rollback left the watermark below the unread backlog, so the number can
    // honestly come back; a forward leap here would mean the failure was swallowed.
    expect(after.readTs).toBeLessThan(newestPeerAt);
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

async function waitForReadWatermark(room: { id: string; sessionID: string }, origin: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const rooms = await api(origin, `/rooms?sessionID=${encodeURIComponent(room.sessionID)}`, "GET") as Array<{ id: string; unread?: number }>;
    if (!rooms.find((item) => item.id === room.id)?.unread) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`server read watermark for ${room.id} never covered the backlog`);
}

async function api(origin: string, route: string, method: string, body?: unknown) {
  const response = await fetch(`${origin}${route}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${route} failed (${response.status})`);
  return response.json();
}

function isolatedEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(stateDir, "home"), XDG_STATE_HOME: path.join(stateDir, "state"), CHAT_ROOM_STATE_DIR: stateDir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}

async function unusedPort() {
  const listener = createServer(); await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address(); if (!address || typeof address === "string") throw new Error("Could not reserve local port");
  await new Promise<void>((resolve) => listener.close(() => resolve())); return address.port;
}

async function waitForServer(origin: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`${origin}/chat`)).ok) return; } catch { /* Server is starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Local chat server did not start");
}
