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
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(dir, port), stdio: "ignore" });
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

    await fastRefresh(page);
    await changedRowCountRefresh(page, roomA);
    await slowAndErrorRefresh(page, roomA);
    await altArrowPane(page, roomA, roomB);
    await altArrowModalAndEditor(page, roomA, roomB);
    await page.screenshot({ path: path.join(artifacts, "chat-announcement-refresh.png") });
    await doubleEscape(page);
    if (errors.length) throw new Error(JSON.stringify(errors));
    await virtualFloor(browser, origin, roomA);
    await page.close();
  } finally {
    await browser?.close(); server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);

async function fastRefresh(page: any) {
  await openPanel(page);
  // Cached rows can be present while opening the panel still refreshes them.
  await page.waitForFunction(() =>
    document.querySelectorAll("#announcementList button").length === 3 &&
    !document.querySelector("#announcementStatus")?.classList.contains("is-loading"));
  const before = await geometry(page);
  await page.locator("#announcementList button").nth(1).click(); await page.locator("#btnCloseAnnouncement").click();
  await sample(page);
  await page.locator("#btnRefreshAnnouncements").click();
  await page.waitForFunction(() => (window as any).__timing.committedAt > 0);
  await page.waitForTimeout(100);
  const { frames, mutations, sawLoading } = await collect(page);
  const same = frames.filter((frame: any) => frame.rows === 3 && !frame.loading);
  // Same content means every pixel of the list stays where it was, loading or not.
  expect(new Set(frames.map((frame: any) => `${frame.top}/${frame.height}`)).size).toBe(1);
  expect(new Set(same.map((frame: any) => frame.headTop)).size).toBe(1);
  // The loading class was present right after the button handler ran.
  expect(sawLoading).toBe(true);
  // The commit arrives as one observer callback with 3 removals and 3 additions.
  const commits = mutations.filter((mutation: any) => mutation.added > 0 || mutation.removed > 0);
  expect(commits).toHaveLength(1);
  expect(commits[0]).toMatchObject({ added: 3, removed: 3 });
  expect(await geometry(page)).toEqual(before);
}

async function changedRowCountRefresh(page: any, roomId: string) {
  await put(page, roomId, "A four", "four");
  await sample(page);
  await page.locator("#btnRefreshAnnouncements").click();
  await page.waitForFunction(() => (window as any).__timing.committedAt > 0);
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
  await page.waitForFunction(() => (window as any).__timing.committedAt > 0);
  const { timing } = await collect(page);
  // A slow answer commits near the request time; an extra 150ms would exceed the upper bound.
  expect(timing.elapsed).toBeGreaterThan(served - 80);
  expect(timing.elapsed).toBeLessThan(served + 110);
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

async function doubleEscape(page: any) {
  // The panel's closing Escape counts as the first press; the next returns focus.
  await page.locator("#announcementHeading").focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(120);
  expect(await page.locator("#announcementsDialog").isVisible()).toBe(false);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("msgInput");

  await page.evaluate(async (url: string) => (await import(url)).app.setPanelMode("announcements", "pane"), STATE);
  await openPanel(page);
  // A docked pane is not a popup: Escape leaves it and its focus alone; Alt+Esc closes it.
  await page.locator("#announcementHeading").focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(120);
  expect(await page.locator("#announcementsDialog").isVisible()).toBe(true);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("announcementHeading");
  await page.keyboard.press("Alt+Escape");
  await page.locator("#announcementsDialog").waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.id === "btnRoomOptions");
  await page.evaluate(async (url: string) => (await import(url)).app.setPanelMode("announcements", "dialog"), STATE);
}

async function virtualFloor(browser: any, origin: string, room: string) {
  // A dedicated real-app page keeps the paused clock away from the main page's rAF checks.
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.evaluate(async ({ url, id, name }: any) => {
      const { app } = await import(url);
      await app.joinRoom(id, name);
    }, { url: STATE, id: room, name: "Virtual floor" });
    await page.waitForFunction((id: string) => document.querySelector("#btnCopyId")?.getAttribute("title")?.endsWith(id), room);
    await openPanel(page);
    await page.waitForFunction(() => {
      const status = document.querySelector("#announcementStatus");
      return document.querySelectorAll("#announcementList button").length > 0 && !status?.classList.contains("is-loading");
    });
    const path = `/rooms/${encodeURIComponent(room)}/announcements`;
    const fixture = await page.evaluate(async ({ url, path }: any) => {
      const { app } = await import(url);
      return await app.api(path);
    }, { url: STATE, path });
    const rows = await page.locator("#announcementList button").count();
    // Exact-path mock: the fixture settles as a microtask; all other calls keep real HTTP.
    await page.evaluate(async ({ url, path, fixture }: any) => {
      const { app } = await import(url);
      const original = app.api;
      (window as any).__mockCalls = 0;
      (window as any).__restoreApi = () => { app.api = original; };
      app.api = (input: any, init?: any) => {
        if (String(input) === path) { (window as any).__mockCalls++; return Promise.resolve(fixture); }
        return original(input, init);
      };
    }, { url: STATE, path, fixture });
    // Pause safely ahead, then install the observation; only the product timer can move the commit.
    await page.clock.pauseAt(new Date(Date.now() + 5000));
    await page.evaluate(() => {
      (window as any).__vc = { callbacks: 0 };
      const list = document.querySelector("#announcementList")!;
      list.querySelectorAll("button").forEach((button, index) => button.setAttribute("data-probe", String(index)));
      new MutationObserver((records) => {
        if (records.some((record) => record.addedNodes.length || record.removedNodes.length))
          (window as any).__vc.callbacks++;
      }).observe(list, { childList: true });
    });
    const seen = () => page.evaluate(() => ({
      probes: document.querySelectorAll("#announcementList button[data-probe]").length,
      loading: document.querySelector("#announcementStatus")!.classList.contains("is-loading"),
      callbacks: (window as any).__vc.callbacks,
      mockCalls: (window as any).__mockCalls,
    }));
    // The mock's resolved promise lets the load microtasks settle inside this evaluate.
    await page.evaluate(() => document.querySelector<HTMLElement>("#btnRefreshAnnouncements")!.click());
    expect(await seen()).toEqual({ probes: rows, loading: true, callbacks: 0, mockCalls: 1 });
    await page.clock.fastForward(149);
    expect(await seen()).toEqual({ probes: rows, loading: true, callbacks: 0, mockCalls: 1 });
    await page.clock.fastForward(1);
    expect(await seen()).toEqual({ probes: 0, loading: false, callbacks: 1, mockCalls: 1 });
  } finally {
    await page.evaluate(() => (window as any).__restoreApi?.()).catch(() => {});
    await page.close();
  }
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
    for (const cleanup of (window as any).__cleanups || []) cleanup();
    const gen = ((window as any).__gen || 0) + 1; (window as any).__gen = gen;
    (window as any).__frames = []; (window as any).__mutations = [];
    (window as any).__timing = { clickedAt: 0, committedAt: 0 };
    const status = document.querySelector("#announcementStatus")!;
    (window as any).__sawLoading = false;
    // Capture before the button handler; read the class after it, still in the same click dispatch.
    const onClick = (event: Event) => {
      const target = event.target as Element | null;
      if (!(window as any).__timing.clickedAt && target?.closest("#btnRefreshAnnouncements"))
        (window as any).__timing.clickedAt = performance.now();
    };
    const onBubble = (event: Event) => {
      const target = event.target as Element | null;
      if (target?.closest("#btnRefreshAnnouncements")) (window as any).__sawLoading = status.classList.contains("is-loading");
    };
    document.addEventListener("click", onClick, true);
    document.addEventListener("click", onBubble);
    const child = new MutationObserver((records) => {
      // Aggregate per callback: browsers may split one replacement into several records.
      let removed = 0, added = 0;
      for (const record of records) { removed += record.removedNodes.length; added += record.addedNodes.length; }
      (window as any).__mutations.push({ removed, added });
      if ((window as any).__timing.clickedAt && !(window as any).__timing.committedAt && added)
        (window as any).__timing.committedAt = performance.now();
    });
    child.observe(list, { childList: true });
    (window as any).__observers = [child];
    (window as any).__cleanups = [
      () => document.removeEventListener("click", onClick, true),
      () => document.removeEventListener("click", onBubble),
    ];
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
    (window as any).__gen++; // stop the rAF sampler before the next phase
    for (const observer of (window as any).__observers || []) observer.disconnect();
    for (const cleanup of (window as any).__cleanups || []) cleanup();
    const timing = (window as any).__timing;
    return { frames: (window as any).__frames, mutations: (window as any).__mutations, sawLoading: (window as any).__sawLoading, timing: { ...timing, elapsed: timing.committedAt - timing.clickedAt } };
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
