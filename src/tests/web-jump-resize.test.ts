/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-jump-resize-token";

test.skipIf(!browserModule)("jump button holds through resizes and fades in only after the settle", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-jump-resize-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    page.setDefaultTimeout(15000);
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_JumpOwner");
    await page.locator("#inRoomName").fill("__Test_JumpResize");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const info = await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      return { roomId: app.state.room.id, sessionID: app.LS.sessionID };
    }, "/assets/chat/state.js");
    for (let index = 0; index < 24; index++) {
      await api(origin, `/rooms/${info.roomId}/messages`, "POST", { sessionID: info.sessionID, text: `__Test_jump ${index}\n${"A line of conversation content.\n".repeat(3)}` });
    }
    await page.locator("#msgList .msg").nth(23).waitFor();
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      app.stopPolling(); clearTimeout(app.state.memberRefreshTimer);
    }, "/assets/chat/state.js");
    // Reader scrolls away for real, so the follow-bottom flag is cleared before the
    // fake clock freezes anything the resize logic would otherwise wait on.
    const box = await page.locator("#thread").boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, -10000);
    await page.locator("#btnJump").waitFor({ state: "visible" });
    // From here on the clock is paused: every settle boundary is virtual time, so the
    // assertions no longer depend on how long the machine takes to fire the callback.
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));

    const state = () => page.evaluate(() => {
      const button = document.querySelector<HTMLElement>("#btnJump")!;
      return { hidden: button.hidden, settling: button.classList.contains("is-settling"), animation: getComputedStyle(button).animationName };
    });
    const advance = (ms: number) => page.clock.runFor(ms);

    // Negative control: with no resize and no timer advanced, the button is shown.
    expect(await state()).toEqual({ hidden: false, settling: false, animation: "none" });

    // One real viewport change hides it immediately and holds through the whole window.
    await resize(page, 1200);
    expect((await state()).hidden).toBe(true);
    // The scroll path only calls updateJump; an update inside the hold must stay hidden.
    await page.evaluate(async (url: string) => (await import(url)).app.updateJump(), "/assets/chat/state.js");
    expect((await state()).hidden).toBe(true);
    await advance(1999);
    // A scroll update inside the hold (the reading anchor re-pin fires here) must not reveal it.
    expect((await state()).hidden).toBe(true);
    await advance(1);
    expect(await state()).toEqual({ hidden: false, settling: true, animation: "jump-fade-in" });

    // A second resize restarts the quiet window instead of inheriting the first one.
    await resize(page, 1240);
    await advance(1500);
    expect((await state()).hidden).toBe(true);
    await resize(page, 1200);
    await advance(1999);
    expect((await state()).hidden).toBe(true);
    await advance(1);
    expect(await state()).toEqual({ hidden: false, settling: true, animation: "jump-fade-in" });

    // At the bottom the settle keeps it hidden, with no fade class left behind.
    await page.evaluate(async (url: string) => {
      const thread = document.querySelector<HTMLElement>("#thread")!;
      const scrolled = new Promise<void>((resolve) => thread.addEventListener("scroll", () => resolve(), { once: true }));
      (await import(url)).app.jumpToBottom();
      await scrolled;
    }, "/assets/chat/state.js");
    expect(await state()).toEqual({ hidden: true, settling: false, animation: "none" });
    await resize(page, 1240);
    await advance(1999);
    expect((await state()).hidden).toBe(true);
    await advance(1);
    expect(await state()).toEqual({ hidden: true, settling: false, animation: "none" });

    // Reduced motion keeps the settle delay and drops the fade.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await scrollThreadTo(page, 0);
    expect(await state()).toEqual({ hidden: false, settling: false, animation: "none" });
    await resize(page, 1200);
    await advance(1999);
    expect((await state()).hidden).toBe(true);
    await advance(1);
    expect(await state()).toEqual({ hidden: false, settling: true, animation: "none" });
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

/** Resizes and resolves on the browser's own resize event, so the hold is already armed. */
async function resize(page: any, width: number) {
  const resized = page.evaluate(() => new Promise<void>((resolve) => window.addEventListener("resize", () => resolve(), { once: true })));
  await page.setViewportSize({ width, height: 850 });
  await resized;
}

/** Scrolls and resolves on the resulting scroll event; works with the page clock paused. */
async function scrollThreadTo(page: any, top: number) {
  await page.evaluate((value: number) => new Promise<void>((resolve) => {
    const thread = document.querySelector<HTMLElement>("#thread")!;
    thread.addEventListener("scroll", () => resolve(), { once: true });
    thread.scrollTop = value;
  }), top);
}

async function api(origin: string, route: string, method: string, body: unknown) {
  const response = await fetch(`${origin}${route}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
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
