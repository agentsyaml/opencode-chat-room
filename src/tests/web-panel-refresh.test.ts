/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { installTaskRoutes, type TaskApi } from "./web-tasks-mock.ts";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-panel-refresh-token";
const ownerName = "__Test_RefreshOwner";
const roomName = "__Test_RefreshRoom";

test.skipIf(!browserModule)("files and tasks keep their layout while refreshing", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const dir = await mkdtemp(path.join(os.tmpdir(), "chat-panel-refresh-"));
  const artifacts = process.env.CHAT_UI_SCREENSHOT_DIR || dir;
  await mkdir(artifacts, { recursive: true });
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(dir, port), stdio: "ignore" });
  const api: TaskApi = { tasks: [], names: new Map(), admins: new Set(), clock: Date.now(), clearUrls: [], createCalls: 0 };
  const errors: string[] = [];
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, colorScheme: "light" });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill(ownerName);
    await page.locator("#inRoomName").fill(roomName);
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const roomId = await page.evaluate(() => sessionStorage.getItem("chat.roomId") || "");
    const ownerSession = await page.evaluate(async (url: string) => (await import(url)).app.LS.sessionID, "/assets/chat/state.js");
    for (let index = 1; index <= 12; index++) {
      const name = `__Test_refresh-${String(index).padStart(2, "0")}.txt`;
      await uploadResource(origin, roomId, ownerSession, name, Buffer.from(`file ${index}`));
    }
    seedTasks(api, roomId, ownerSession);
    await installTaskRoutes(page, api);

    await filesRefresh(page, origin, roomId, ownerSession);
    await tasksRefresh(page);

    expect(errors).toEqual([]);
    await page.screenshot({ path: path.join(artifacts, "web-panel-refresh.png") });
    await page.close();
  } finally {
    await browser?.close();
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM"); await stopped;
    await rm(dir, { recursive: true, force: true });
  }
}, 150000);

async function filesRefresh(page: any, origin: string, roomId: string, ownerSession: string) {
  await page.locator("#btnRoomOptions").click();
  await page.locator("#btnFiles").click();
  await page.locator("#filesDialog[open]").waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#fileList .file-row").length === 12);
  await page.waitForFunction(() => document.querySelector("#filesSummary")?.textContent?.includes("12 files"));
  // Scroll to the bottom: a refresh must not jump the list back to the top.
  const scroll = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>(".files-scroll")!;
    box.scrollTop = box.scrollHeight;
    return box.scrollTop;
  });
  expect(scroll).toBeGreaterThan(0);
  const before = await geometry(page, "files");
  await sample(page, "files");
  await page.locator("#btnRefreshFiles").click();
  await done(page);
  await page.waitForTimeout(250);
  const fast = await collect(page);
  expect(fast.frames.every((frame: any) => frame.rows === 12)).toBe(true);
  expect(fast.frames.every((frame: any) => frame.scroll === scroll)).toBe(true);
  expect(sameBox(fast.frames, "root")).toBe(true);
  expect(sameBox(fast.frames, "summary")).toBe(true);
  expect(fast.frames.some((frame: any) => frame.loading)).toBe(true);
  expect(fast.timing.visible).toBeGreaterThan(100);
  // The whole list is replaced in one commit, never row by row.
  expect(fast.mutations.filter((record: any) => record.added || record.removed)).toEqual([{ added: 12, removed: 12 }]);
  expect(sameGeometry(await geometry(page, "files"), before)).toBe(true);
  expect(await page.locator("#btnRefreshFiles").evaluate((node: HTMLElement) => node.classList.contains("is-refreshing"))).toBe(false);
  expect(await page.locator("#filesSummary").textContent()).toContain("12 files");

  const route = /\/rooms\/[^/]+\/resources\?limit=/;
  let held = 0;
  await page.route(route, async (request: any) => {
    if (request.request().method() !== "GET") return request.fallback();
    const start = Date.now();
    await sleep(350);
    const response = await request.fetch();
    held = Date.now() - start;
    await request.fulfill({ response });
  });
  await sample(page, "files");
  await page.locator("#btnRefreshFiles").click();
  await done(page);
  const slow = await collect(page);
  expect(slow.frames.every((frame: any) => frame.rows === 12)).toBe(true);
  expect(slow.frames.some((frame: any) => frame.loading)).toBe(true);
  // A held answer commits when it lands, without an extra blank frame.
  expect(slow.timing.visible).toBeGreaterThan(Math.min(held, 300));
  expect(slow.timing.visible).toBeLessThan(held + 160);
  await page.unroute(route);

  await page.route(route, (request: any) => request.request().method() === "GET"
    ? request.fulfill({ status: 500, contentType: "application/json", body: "{\"error\":\"boom\"}" })
    : request.fallback());
  const beforeError = await geometry(page, "files");
  await sample(page, "files");
  await page.locator("#btnRefreshFiles").click();
  await page.waitForFunction(() => Boolean(document.querySelector<HTMLElement>("#filesError") && !document.querySelector<HTMLElement>("#filesError")!.hidden));
  await page.waitForTimeout(200);
  const failed = await collect(page);
  // A failed refresh keeps the rows and the count on screen.
  expect(failed.frames.some((frame: any) => frame.rows < 12)).toBe(false);
  expect(await page.locator("#fileList .file-row").count()).toBe(12);
  expect(await page.locator("#btnRefreshFiles").evaluate((node: HTMLElement) => node.classList.contains("is-refreshing"))).toBe(false);
  expect(await page.locator("#filesSummary").textContent()).toContain("12 files");
  // The error banner may push the rows down, but the list keeps its size and count.
  const errorBox = await geometry(page, "files");
  expect(near(errorBox.root.height, beforeError.root.height)).toBe(true);
  expect(near(errorBox.summary.height, beforeError.summary.height)).toBe(true);
  await page.unroute(route);

  // A successful retry clears the banner in the same commit as the rows.
  await page.locator("#btnRefreshFiles").click();
  await page.waitForFunction(() => Boolean(document.querySelector<HTMLElement>("#filesError")?.hidden)
    && !document.querySelector<HTMLElement>("#btnRefreshFiles")?.classList.contains("is-refreshing"));
  await uploadResource(origin, roomId, ownerSession, "__Test_refresh-13.txt", Buffer.from("thirteen"));
  const beforeChange = await geometry(page, "files");
  await sample(page, "files");
  await page.locator("#btnRefreshFiles").click();
  await page.waitForFunction(() => document.querySelectorAll("#fileList .file-row").length === 13);
  await page.waitForTimeout(250);
  const changed = await collect(page);
  // The old rows hold the pane while the bigger set loads, then swap in one commit.
  expect(changed.frames.filter((frame: any) => frame.rows === 12).length).toBeGreaterThan(0);
  expect(changed.frames.some((frame: any) => frame.rows > 0 && frame.rows < 12)).toBe(false);
  expect(changed.mutations.filter((record: any) => record.added || record.removed)).toEqual([{ added: 13, removed: 12 }]);
  expect(await page.locator("#filesSummary").textContent()).toContain("13 files");
  expect(Math.abs((await geometry(page, "files")).root.top - beforeChange.root.top)).toBeLessThanOrEqual(2);
  await page.locator("#btnCloseFiles").click();
  await page.locator("#filesDialog").waitFor({ state: "hidden" });
}

async function tasksRefresh(page: any) {
  await page.locator("#btnRoomOptions").click();
  await page.locator("#btnTasks").click();
  await page.locator("#tasksDialog[open]").waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#taskGroups .task-row").length === 2);
  await page.waitForFunction(() => document.querySelector("#tasksSummary")?.textContent === "2 tasks");
  const before = await geometry(page, "tasks");
  await sample(page, "tasks");
  await page.locator("#btnRefreshTasks").click();
  await done(page);
  await page.waitForTimeout(250);
  const fast = await collect(page);
  expect(fast.frames.every((frame: any) => frame.rows === 2)).toBe(true);
  expect(sameBox(fast.frames, "root")).toBe(true);
  expect(sameBox(fast.frames, "summary")).toBe(true);
  expect(fast.frames.some((frame: any) => frame.loading)).toBe(true);
  expect(fast.timing.visible).toBeGreaterThan(100);
  expect(sameGeometry(await geometry(page, "tasks"), before)).toBe(true);
  expect(await page.locator("#btnRefreshTasks").evaluate((node: HTMLElement) => node.classList.contains("is-refreshing"))).toBe(false);

  const route = /\/rooms\/[^/]+\/tasks\?/;
  await page.route(route, async (request: any) => { await sleep(350); await request.fallback(); });
  await sample(page, "tasks");
  await page.locator("#btnRefreshTasks").click();
  await done(page);
  const slow = await collect(page);
  expect(slow.frames.every((frame: any) => frame.rows === 2)).toBe(true);
  expect(slow.frames.some((frame: any) => frame.loading)).toBe(true);
  expect(slow.timing.visible).toBeGreaterThan(250);
  await page.unroute(route);

  await page.route(route, (request: any) => request.fulfill({ status: 500, contentType: "application/json", body: "{\"error\":\"boom\"}" }));
  const beforeError = await geometry(page, "tasks");
  await sample(page, "tasks");
  await page.locator("#btnRefreshTasks").click();
  await page.waitForFunction(() => Boolean(document.querySelector<HTMLElement>("#tasksError") && !document.querySelector<HTMLElement>("#tasksError")!.hidden));
  await page.waitForTimeout(200);
  const failed = await collect(page);
  expect(failed.frames.some((frame: any) => frame.rows < 2)).toBe(false);
  expect(await page.locator("#taskGroups .task-row").count()).toBe(2);
  expect(await page.locator("#tasksSummary").textContent()).toBe("2 tasks");
  expect(await page.locator("#btnRefreshTasks").evaluate((node: HTMLElement) => node.classList.contains("is-refreshing"))).toBe(false);
  const taskErrorBox = await geometry(page, "tasks");
  expect(near(taskErrorBox.root.height, beforeError.root.height)).toBe(true);
  expect(near(taskErrorBox.summary.height, beforeError.summary.height)).toBe(true);
  await page.unroute(route);

  // An empty result still keeps the summary line box, so the toolbar cannot shrink.
  await page.locator("#taskFilter").selectOption("doing");
  expect(await page.locator("#tasksSummary").textContent()).toBe("0 tasks");
  expect(Math.abs((await geometry(page, "tasks")).summary.height - before.summary.height)).toBeLessThanOrEqual(1);
  await page.locator("#taskFilter").selectOption("all");
  expect(await page.locator("#tasksSummary").textContent()).toBe("2 tasks");
  await page.locator("#btnCloseTasks").click();
  await page.locator("#tasksDialog").waitFor({ state: "hidden" });
}

const done = (page: any) => page.waitForFunction(() => (window as any).__timing.doneAt > 0);

async function sample(page: any, kind: "files" | "tasks") {
  await page.evaluate((panel: string) => {
    const root = document.querySelector<HTMLElement>(panel === "files" ? "#fileList" : "#taskGroups")!;
    const summary = document.querySelector<HTMLElement>(panel === "files" ? "#filesSummary" : "#tasksSummary")!;
    const dialog = document.querySelector<HTMLElement>(panel === "files" ? "#filesDialog" : "#tasksDialog")!;
    const scroller = document.querySelector<HTMLElement>(panel === "files" ? ".files-scroll" : ".tasks-scroll")!;
    const flag = document.querySelector<HTMLElement>(panel === "files" ? "#btnRefreshFiles" : "#btnRefreshTasks")!;
    const rowSelector = panel === "files" ? ".file-row" : ".task-row";
    // Tear down the previous sample before replacing its references.
    for (const observer of (window as any).__observers || []) observer.disconnect();
    for (const timer of (window as any).__timers || []) clearInterval(timer);
    const gen = ((window as any).__gen || 0) + 1; (window as any).__gen = gen;
    const frames: unknown[] = []; (window as any).__frames = frames; (window as any).__mutations = [];
    (window as any).__timing = { loadingAt: 0, doneAt: 0 };
    const box = (node: Element) => {
      const rect = node.getBoundingClientRect();
      return { top: Math.round(rect.top * 100) / 100, height: Math.round(rect.height * 100) / 100 };
    };
    const observer = new MutationObserver((records) => {
      for (const record of records) (window as any).__mutations.push({ removed: record.removedNodes.length, added: record.addedNodes.length });
    });
    observer.observe(root, { childList: true });
    (window as any).__observers = [observer];
    const probe = setInterval(() => {
      const loading = flag.classList.contains("is-refreshing");
      if (loading && !(window as any).__timing.loadingAt) (window as any).__timing.loadingAt = performance.now();
      if (!loading && (window as any).__timing.loadingAt && !(window as any).__timing.doneAt) (window as any).__timing.doneAt = performance.now();
    }, 2);
    (window as any).__timers = [probe];
    const tick = () => {
      frames.push({ rows: root.querySelectorAll(rowSelector).length, root: box(root), summary: box(summary), dialog: box(dialog), scroll: scroller.scrollTop, loading: flag.classList.contains("is-refreshing") });
      if ((window as any).__gen === gen && frames.length < 150) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, kind);
}

async function collect(page: any) {
  return page.evaluate(() => {
    for (const observer of (window as any).__observers) observer.disconnect();
    for (const timer of (window as any).__timers) clearInterval(timer);
    const timing = (window as any).__timing;
    return { frames: (window as any).__frames, mutations: (window as any).__mutations, timing: { visible: timing.doneAt - timing.loadingAt } };
  });
}

async function geometry(page: any, kind: "files" | "tasks") {
  return page.evaluate((panel: string) => {
    const box = (selector: string) => {
      const rect = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
      return { top: Math.round(rect.top * 100) / 100, height: Math.round(rect.height * 100) / 100 };
    };
    return panel === "files"
      ? { root: box("#fileList"), summary: box("#filesSummary"), dialog: box("#filesDialog") }
      : { root: box("#taskGroups"), summary: box("#tasksSummary"), dialog: box("#tasksDialog") };
  }, kind);
}

// Layout boxes stay put within a subpixel; the modal centers on fractional scrollbars.
const near = (left: number, right: number) => Math.abs(left - right) <= 2;
function sameBox(frames: any[], key: string) {
  return frames.every((frame) => near(frame[key].top, frames[0][key].top) && near(frame[key].height, frames[0][key].height));
}
function sameGeometry(left: any, right: any) {
  return ["root", "summary", "dialog"].every((key) => near(left[key].top, right[key].top) && near(left[key].height, right[key].height));
}

function seedTasks(api: TaskApi, roomId: string, ownerSession: string) {
  const task = (title: string, status: "todo" | "done", stamp: number) => ({
    id: randomUUID(), roomId, title, description: "", assignee: null, status,
    creatorName: ownerName, creatorSessionID: ownerSession, dueDate: "", participants: [],
    conclusion: "", steps: [], createdAt: stamp, updatedAt: stamp,
  });
  const stamp = Date.now();
  api.tasks.push(task("Refresh todo", "todo", stamp), task("Refresh done", "done", stamp + 1));
}

async function uploadResource(origin: string, roomId: string, sessionID: string, name: string, body: Buffer) {
  const response = await fetch(`${origin}/rooms/${roomId}/resources`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "X-Session-ID": sessionID,
      "X-File-Name": encodeURIComponent(name),
      "X-Resource-ID": randomUUID(),
    },
    body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
  });
  expect(response.status).toBe(201);
  return (await response.json()).resource;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function unusedPort() {
  const listener = createServer();
  return new Promise<number>((resolve) => listener.listen(0, "127.0.0.1", () => {
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No local port");
    listener.close(() => resolve(address.port));
  }));
}

function isolatedEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(stateDir, "home"), XDG_STATE_HOME: path.join(stateDir, "state"), XDG_CONFIG_HOME: path.join(stateDir, "config"), CHAT_ROOM_STATE_DIR: stateDir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}

async function waitForServer(origin: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`${origin}/chat`)).ok) return; } catch { /* Server is starting. */ }
    await sleep(100);
  }
  throw new Error("Local isolated chat server did not start");
}
