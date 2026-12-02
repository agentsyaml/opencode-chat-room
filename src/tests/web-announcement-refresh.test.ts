import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-announcement-refresh-token";
const STATE = "/assets/chat/state.js";

test.skipIf(!browserModule)("announcement refresh keeps geometry and Alt+Arrow reaches rooms", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const dir = await mkdtemp(path.join(os.tmpdir(), "chat-announcement-refresh-"));
  const artifacts = process.env.CHAT_UI_SCREENSHOT_DIR || dir;
  await mkdir(artifacts, { recursive: true });
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(dir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("Refresh tester");
    await page.locator("#inRoomName").fill("__Test_AnnounceRefreshA");
    await page.locator("#btnCreate").click();
    await page.locator("#msgInput").waitFor({ state: "visible" });
    const roomA = await roomId(page);
    await seed(page, roomA, ["A one", "A two", "A three"]);
    const roomB = await createRoom(page, "__Test_AnnounceRefreshB");
    await seed(page, roomB, ["B one"]);
    await selectRoom(page, roomA);

    await fastRefresh(page, roomA);
    await changedRowCountRefresh(page, roomA);
    await slowAndErrorRefresh(page, roomA);
    await altArrowPane(page, roomA, roomB);
    await altArrowModalAndEditor(page, roomA, roomB);
    if (errors.length) throw new Error(JSON.stringify(errors));
    await page.screenshot({ path: path.join(artifacts, "chat-announcement-refresh.png") });
    await page.close();
  } finally {
    await browser?.close(); server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);

async function fastRefresh(page: any, roomId: string) {
  await openPanel(page);
  await page.waitForFunction(() => document.querySelectorAll("#announcementList button").length === 3);
  const before = await geometry(page);
  await page.locator("#announcementList button").nth(1).click(); await page.locator("#btnCloseAnnouncement").click();
  await sample(page);
  await page.locator("#btnRefreshAnnouncements").click();
  await page.waitForFunction(() => (window as any).__timing.doneAt > 0);
  await page.waitForTimeout(250);
  const { frames, mutations, timing: t } = await collect(page);
  const same = frames.filter((frame: any) => frame.rows === 3 && !frame.loading);
  // Same content means every pixel of the list stays where it was, loading or not.
  expect(new Set(frames.map((frame: any) => `${frame.top}/${frame.height}`)).size).toBe(1);
  expect(new Set(same.map((frame: any) => frame.headTop)).size).toBe(1);
  expect(frames.some((frame: any) => frame.loading)).toBe(true);
  // A cold first poll can sample a few ms late; an unthrottled response is ~10-30ms.
  expect(t.visible).toBeGreaterThan(130);
  // One atomic commit replaces the whole list in a single childList record.
  const commits = mutations.filter((mutation: any) => mutation.added > 0 || mutation.removed > 0);
  expect(commits).toHaveLength(1);
  expect(commits[0]).toMatchObject({ added: 3, removed: 3 });
  expect(await geometry(page)).toEqual(before);
}

async function changedRowCountRefresh(page: any, roomId: string) {
  await put(page, roomId, "A four", "four");
  await sample(page);
  await page.locator("#btnRefreshAnnouncements").click();
  await page.waitForFunction(() => (window as any).__timing.doneAt > 0);
  await page.waitForTimeout(250);
  const { frames } = await collect(page);
  const loading = frames.filter((frame: any) => frame.loading);
  // The old rows hold their exact box while the new set loads.
  expect(loading.length).toBeGreaterThan(0);
  expect(new Set(loading.map((frame: any) => `${frame.top}/${frame.height}`)).size).toBe(1);
  expect(new Set(loading.map((frame: any) => frame.headTop)).size).toBe(1);
  expect(loading.every((frame: any) => frame.rows === 3)).toBe(true);
  // No frame shows a collapsed or half-built list.
  expect(frames.some((frame: any) => frame.rows > 0 && frame.rows < 3)).toBe(false);
  // The new set arrives in one reflow, then stays put instead of oscillating.
  const after = frames.filter((frame: any) => frame.rows === 4);
  expect(after.length).toBeGreaterThan(0);
  expect(new Set(after.map((frame: any) => `${frame.top}/${frame.height}`)).size).toBe(1);
  expect(after[0].height).toBeGreaterThan(loading[0].height);
  expect(await page.locator("#announcementList button").count()).toBe(4);
}

async function slowAndErrorRefresh(page: any, roomId: string) {
  const pattern = "**/rooms/*/announcements";
  let served = 0;
  await page.route(pattern, async (route: any) => {
    if (route.request().method() !== "GET") return route.continue();
    const start = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 450));
    const response = await route.fetch(); served = Date.now() - start;
    await route.fulfill({ response });
  });
  await sample(page);
  await page.locator("#btnRefreshAnnouncements").click();
  await page.waitForFunction(() => (window as any).__timing.doneAt > 0);
  const slow = await page.evaluate(() => {
    const timing = (window as any).__timing;
    for (const timer of (window as any).__timers || []) clearInterval(timer);
    return timing.doneAt - timing.loadingAt;
  });
  // A slow answer commits as soon as it lands; a tacked-on 150ms would exceed the request.
  expect(slow).toBeGreaterThan(served - 80);
  expect(slow).toBeLessThan(served + 110);
  await page.unroute(pattern);

  await page.route(pattern, (route: any) => route.request().method() === "GET"
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) })
    : route.continue());
  const rowsBefore = await page.locator("#announcementList button").count();
  await page.locator("#btnRefreshAnnouncements").click();
  await page.waitForFunction(() => document.querySelector("#announcementStatus")?.textContent === "Could not load announcements. Your draft is still here.");
  expect(await page.locator("#announcementList button").count()).toBe(rowsBefore);
  expect(await page.locator("#announcementStatus").evaluate((node: HTMLElement) => node.classList.contains("is-loading"))).toBe(false);
  await page.unroute(pattern);
  await closePanel(page);
  expect(roomId).toBeTruthy();
}

async function altArrowPane(page: any, roomA: string, roomB: string) {
  await page.evaluate(async (url: string) => (await import(url)).app.setPanelMode("announcements", "pane"), STATE);
  await openPanel(page);
  await page.waitForFunction((id: string) => document.querySelector("#btnCopyId")?.getAttribute("title")?.endsWith(id), roomA);
  await page.waitForFunction(() => document.querySelector("#announcementList")?.textContent?.includes("A three") && document.querySelector("#announcementList")?.textContent?.includes("A one"));
  expect(await page.locator("#announcementsDialog").evaluate((node: HTMLElement) => node.classList.contains("is-pane"))).toBe(true);
  // Stamp each frame with the room the header reports, so pre-switch frames cannot count.
  await page.evaluate(() => {
    (window as any).__texts = [];
    const tick = () => {
      (window as any).__texts.push({ room: document.querySelector("#btnCopyId")?.getAttribute("title") || "", text: document.querySelector("#announcementList")?.textContent || "" });
      if ((window as any).__texts.length < 60) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForFunction((id: string) => document.querySelector("#btnCopyId")?.getAttribute("title")?.endsWith(id), roomB);
  await page.waitForFunction(() => document.querySelector("#announcementList")?.textContent?.includes("B one"), null, { timeout: 5000 });
  const texts: { room: string; text: string }[] = await page.evaluate(() => (window as any).__texts);
  const roomBFrames = texts.filter((frame) => frame.room.endsWith(roomB));
  // The pane stays, the old room never flashes back once the header shows the new one.
  expect(await page.locator("#announcementsDialog").isVisible()).toBe(true);
  expect(await page.locator("#announcementsDialog").evaluate((node: HTMLElement) => node.classList.contains("is-pane"))).toBe(true);
  expect(roomBFrames.length).toBeGreaterThan(0);
  expect(roomBFrames.some((frame) => frame.text.includes("A one"))).toBe(false);
  expect(roomBFrames.some((frame) => frame.text.includes("B one"))).toBe(true);
  await closePanel(page);
}

async function altArrowModalAndEditor(page: any, roomA: string, roomB: string) {
  await page.evaluate(async (url: string) => (await import(url)).app.setPanelMode("announcements", "dialog"), STATE);
  await selectRoom(page, roomA);
  await openPanel(page);
  await page.waitForFunction(() => document.querySelector("#announcementList")?.textContent?.includes("A one"));
  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForFunction((id: string) => document.querySelector("#btnCopyId")?.getAttribute("title")?.endsWith(id), roomB);
  // A modal list closes on room activation instead of lingering over the new room.
  await page.locator("#announcementsDialog").waitFor({ state: "hidden" });

  await openPanel(page);
  await page.waitForFunction(() => document.querySelector("#announcementList")?.textContent?.includes("B one"));
  await page.locator("#btnNewAnnouncement").click();
  await page.locator("#announcementDialog[open]").waitFor();
  const before = await roomId(page);
  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForTimeout(300);
  expect(await roomId(page)).toBe(before);
  expect(await page.locator("#announcementDialog").isVisible()).toBe(true);
  await page.locator("#btnCloseAnnouncement").click();
  await page.locator("#announcementDialog").waitFor({ state: "hidden" });
}

async function openPanel(page: any) {
  if (await page.locator("#announcementsDialog").isVisible()) return;
  await page.locator("#btnRoomOptions").click();
  await page.locator("#btnAnnouncements").click();
  await page.locator("#announcementsDialog").waitFor({ state: "visible" });
}
async function closePanel(page: any) {
  if (!await page.locator("#announcementsDialog").isVisible()) return;
  await page.locator("#btnCloseAnnouncements").click();
  await page.locator("#announcementsDialog").waitFor({ state: "hidden" });
}

async function geometry(page: any) {
  return page.evaluate(() => {
    const rect = (selector: string) => { const node = document.querySelector<HTMLElement>(selector)!; const box = node.getBoundingClientRect(); return { top: Math.round(box.top * 100) / 100, height: Math.round(box.height * 100) / 100 }; };
    return { dialog: rect("#announcementsDialog"), head: rect("#announcementsDialog .admin-dialog-head"), list: rect("#announcementList") };
  });
}

async function sample(page: any) {
  return page.evaluate(() => {
    const list = document.querySelector("#announcementList")!;
    const body = document.querySelector(".announcements-body")!;
    // Tear down the previous sample before replacing its references.
    for (const observer of (window as any).__observers || []) observer.disconnect();
    for (const timer of (window as any).__timers || []) clearInterval(timer);
    const gen = ((window as any).__gen || 0) + 1; (window as any).__gen = gen;
    (window as any).__frames = []; (window as any).__mutations = [];
    (window as any).__timing = { start: performance.now(), loadingAt: 0, doneAt: 0 };
    const status = document.querySelector("#announcementStatus")!;
    const child = new MutationObserver((records) => { for (const record of records) (window as any).__mutations.push({ removed: record.removedNodes.length, added: record.addedNodes.length }); });
    child.observe(list, { childList: true });
    (window as any).__observers = [child];
    const probe = setInterval(() => {
      const loading = status.classList.contains("is-loading");
      if (loading && !(window as any).__timing.loadingAt) (window as any).__timing.loadingAt = performance.now();
      if (!loading && (window as any).__timing.loadingAt && !(window as any).__timing.doneAt) (window as any).__timing.doneAt = performance.now();
    }, 2);
    (window as any).__timers = [probe];
    const tick = () => {
      const box = list.getBoundingClientRect(), head = document.querySelector("#announcementsDialog .admin-dialog-head")!.getBoundingClientRect();
      (window as any).__frames.push({ top: Math.round(box.top * 100) / 100, height: Math.round(box.height * 100) / 100, headTop: Math.round(head.top * 100) / 100, rows: list.children.length, loading: status.classList.contains("is-loading"), scroll: body.scrollTop });
      if ((window as any).__gen === gen && (window as any).__frames.length < 150) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function collect(page: any) {
  return page.evaluate(() => {
    for (const observer of (window as any).__observers) observer.disconnect();
    for (const timer of (window as any).__timers || []) clearInterval(timer);
    const timing = (window as any).__timing;
    return { frames: (window as any).__frames, mutations: (window as any).__mutations, timing: { visible: timing.doneAt - timing.loadingAt, start: timing.loadingAt - timing.start } };
  });
}

async function createRoom(page: any, name: string) {
  await page.locator("#btnNewRoom").click();
  await page.locator("#inRoomNameChat").fill(name);
  await page.locator("#btnCreateChatRoom").click();
  await page.waitForFunction((roomName: string) => document.querySelector("#roomName")?.textContent === roomName, name);
  return roomId(page);
}
async function selectRoom(page: any, id: string) {
  await page.locator(`#roomListChat [data-room-id="${id}"]`).click();
  await page.waitForFunction((room: string) => document.querySelector("#btnCopyId")?.getAttribute("title")?.endsWith(room), id);
}
async function roomId(page: any) {
  return page.evaluate(async (url: string) => (await import(url)).app.state.room.id, STATE);
}
async function seed(page: any, id: string, names: string[]) {
  for (const name of names) await put(page, id, name, `body for ${name}`);
}
async function put(page: any, id: string, name: string, content: string) {
  await page.evaluate(async ({ url, id, name, content }: any) => {
    const { app } = await import(url);
    await app.api(`/rooms/${encodeURIComponent(id)}/announcements/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ sessionID: app.LS.sessionID, content }) });
  }, { url: STATE, id, name, content });
}

async function unusedPort() {
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No local port");
  await new Promise<void>((resolve) => server.close(() => resolve())); return address.port;
}
function isolatedEnv(dir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env }; for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(dir, "home"), XDG_STATE_HOME: path.join(dir, "state"), XDG_CONFIG_HOME: path.join(dir, "config"), CHAT_ROOM_STATE_DIR: dir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}
async function waitForServer(origin: string) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${origin}/chat`)).ok) return; } catch {} await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error("Local isolated chat server did not start");
}
