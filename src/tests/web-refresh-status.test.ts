/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-refresh-status-token";
const STATE = "/assets/chat/state.js";
const reminders = [
  { id: "r1", text: "First reminder", schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" }, paused: false, nextRunAt: "2027-01-01T09:00:00.000Z" },
  { id: "r2", text: "Second reminder", schedule: { type: "cron", expression: "30 8 * * *", timezone: "UTC" }, paused: false, nextRunAt: "2027-01-01T08:30:00.000Z" },
];
const questions = [
  { id: "q1", text: "First question?", senderId: "Alice", senderSessionID: "session-a" },
  { id: "q2", text: "Second question?", senderId: "Alice", senderSessionID: "session-a" },
];
let reminderDelay = 0, holdReminders = false, questionDelay = 0, holdQuestions = false;
let delayNextRead = 0, saveDelay = 0, nextSave: any = null;
let heldRoom = "", releaseHeld: (() => void) | null = null, heldStarted: (() => void) | null = null;
let integration: any = integrationPayload([]);

test.skipIf(!browserModule)("reminders, questions, and integrations spin in place through a refresh", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const dir = await mkdtemp(path.join(os.tmpdir(), "chat-refresh-status-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], {
    cwd: process.cwd(), env: { ...isolatedEnv(dir, port), CHATROOM_ALLOW_ADMIN: "true" }, stdio: "ignore",
  });
  const errors: string[] = [];
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.route("**/rooms/*/reminders**", async (route: any) => {
      if (route.request().method() !== "GET") return route.continue();
      if (reminderDelay) await sleep(reminderDelay);
      return route.fulfill({ json: { reminders: holdReminders ? [reminders[0]] : reminders } });
    });
    await page.route("**/rooms/*/questions", async (route: any) => {
      if (route.request().method() !== "GET") return route.continue();
      const room = decodeURIComponent(new URL(route.request().url()).pathname.split("/")[2] || "");
      if (heldRoom && room === heldRoom) {
        heldStarted?.();
        await new Promise<void>((resolve) => { releaseHeld = resolve; });
        return route.fulfill({ json: { questions } });
      }
      if (questionDelay) await sleep(questionDelay);
      return route.fulfill({ json: { questions: holdQuestions ? [questions[0]] : questions } });
    });
    await page.route("**/channeld/integration", async (route: any) => {
      const method = route.request().method();
      if (method === "PUT") {
        if (saveDelay) await sleep(saveDelay);
        if (nextSave) { integration = nextSave; nextSave = null; }
        return route.fulfill({ json: integration });
      }
      if (method !== "GET") return route.continue();
      const body = integration, delay = delayNextRead;
      delayNextRead = 0;
      if (delay) await sleep(delay);
      return route.fulfill({ json: body });
    });
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("Refresh owner");
    await page.locator("#inRoomName").fill("__Test_RefreshStatus");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const roomA = await currentRoom(page);
    const roomB = await createRoom(page, "__Test_RefreshStatusB");
    await page.evaluate(async ({ url, id }: any) => (await import(url)).app.activateRoom(id), { url: STATE, id: roomA });
    await page.waitForFunction(async ({ url, id }: any) => (await import(url)).app.state.room.id === id, { url: STATE, id: roomA });

    await remindersRefresh(page, () => { holdReminders = true; reminderDelay = 0; });
    await questionsRefresh(page, () => { holdQuestions = true; questionDelay = 0; });
    await staleQuestionsBusy(page, roomA, roomB);
    await integrationsRefresh(page, (count) => {
      integration = integrationPayload(Array.from({ length: count }, (_, index) => account(`acct-${index + 1}`)));
    });
    await saveRace(page);

    expect(errors).toEqual([]);
    await page.close();
  } finally {
    await browser?.close();
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM"); await stopped;
    await rm(dir, { recursive: true, force: true });
  }
}, 150000);

async function indicatorStyles(page: any) {
  const spinning = await probeIndicator(page);
  expect(spinning.content).not.toBe("none");
  expect(spinning.animation).toBe("spin");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const still = await probeIndicator(page);
  expect(still.content).not.toBe("none");
  expect(still.animation).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
}

function probeIndicator(page: any) {
  return page.evaluate(() => {
    const button = document.querySelector<HTMLElement>("#btnRefreshReminders")!;
    button.setAttribute("aria-busy", "true");
    const style = getComputedStyle(button, "::before");
    const result = { content: style.content, animation: style.animationName, position: style.position };
    button.removeAttribute("aria-busy");
    return result;
  });
}

async function remindersRefresh(page: any, mutate: () => void) {
  await page.locator("#btnRoomOptions").click();
  await page.locator("#btnReminders").click();
  await page.locator("#remindersDialog[open]").waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#reminderList li").length === 2);
  await indicatorStyles(page);
  mutate();
  await watch(page, { list: "#reminderList", status: "#reminderStatus", refresh: "#btnRefreshReminders" });
  await page.locator("#btnRefreshReminders").click();
  await page.waitForFunction(() => document.querySelectorAll("#reminderList li").length === 1);
  const frame = await read(page);
  expectHeld(frame, 2, 1);
  // The loading line stays up long enough to read on a fast answer.
  expect(commitAt(frame) - frame.start).toBeGreaterThan(100);
  expect(await page.locator("#reminderStatus").textContent()).toBe("");
  expect(await page.locator("#btnRefreshReminders").getAttribute("aria-busy")).toBeNull();

  // A slow answer commits as soon as it lands instead of adding another wait.
  reminderDelay = 400; holdReminders = false;
  await watch(page, { list: "#reminderList", status: "#reminderStatus", refresh: "#btnRefreshReminders" });
  await page.locator("#btnRefreshReminders").click();
  await page.waitForFunction(() => document.querySelectorAll("#reminderList li").length === 2);
  const slow = await read(page);
  expectHeld(slow, 1, 2);
  expect(commitAt(slow) - slow.start).toBeGreaterThan(360);
  expect(commitAt(slow) - slow.start).toBeLessThan(560);
  reminderDelay = 0;

  // A failed refresh keeps the settled rows and clears the loading state.
  await page.route("**/rooms/*/reminders**", (route: any) => route.request().method() === "GET"
    ? route.fulfill({ status: 500, json: { error: "boom" } })
    : route.continue());
  await watch(page, { list: "#reminderList", status: "#reminderStatus", refresh: "#btnRefreshReminders" });
  await page.locator("#btnRefreshReminders").click();
  await page.waitForFunction(() => {
    const node = document.querySelector("#reminderStatus");
    return Boolean(node && !document.querySelector("#btnRefreshReminders")?.getAttribute("aria-busy") && (node.textContent || "").trim());
  });
  const failed = await read(page);
  expect(failed.rows.every((item: any) => item.rows === 2)).toBe(true);
  expect(await page.locator("#btnRefreshReminders").getAttribute("aria-busy")).toBeNull();
  expect(await page.locator("#reminderList").getAttribute("aria-busy")).toBeNull();
  await page.unroute("**/rooms/*/reminders**");

  // Closing the panel drops the spinner of a request that is still in flight.
  await page.route("**/rooms/*/reminders**", async (route: any) => {
    if (route.request().method() !== "GET") return route.continue();
    await sleep(400);
    return route.fulfill({ json: { reminders } });
  });
  await page.locator("#btnRefreshReminders").click();
  await page.waitForFunction(() => document.querySelector("#btnRefreshReminders")?.getAttribute("aria-busy") === "true");
  await page.locator("#btnCloseReminders").click();
  await page.locator("#remindersDialog").waitFor({ state: "hidden" });
  // The close event is queued after close(); it must still drop the stale spinner.
  await page.waitForFunction(() => document.querySelector("#btnRefreshReminders")?.getAttribute("aria-busy") === null);
}

async function questionsRefresh(page: any, mutate: () => void) {
  if (!(await page.locator("#questionPanel").isVisible())) await page.locator("#btnQuestions").click();
  // Let the anchored panel finish its opening transition before measuring geometry.
  await page.waitForTimeout(250);
  await page.waitForFunction(() => document.querySelectorAll("#questionList .question-item").length === 2);
  mutate();
  await watch(page, { list: "#questionList", status: "#questionStatus", refresh: "#btnRefreshQuestions" });
  await page.locator("#btnRefreshQuestions").click();
  await page.waitForFunction(() => document.querySelectorAll("#questionList .question-item").length === 1);
  const frame = await read(page);
  expectHeld(frame, 2, 1);
  // The cached list never collapses, and the loading text never replaces it.
  expect(frame.rows.every((item: any) => item.rows >= 1)).toBe(true);
  expect(commitAt(frame) - frame.start).toBeGreaterThan(100);
  expect(await page.locator("#btnRefreshQuestions").getAttribute("aria-busy")).toBeNull();

  questionDelay = 350; holdQuestions = false;
  await watch(page, { list: "#questionList", status: "#questionStatus", refresh: "#btnRefreshQuestions" });
  await page.locator("#btnRefreshQuestions").click();
  await page.waitForFunction(() => document.querySelectorAll("#questionList .question-item").length === 2);
  const slow = await read(page);
  expectHeld(slow, 1, 2);
  expect(commitAt(slow) - slow.start).toBeGreaterThan(310);
  expect(commitAt(slow) - slow.start).toBeLessThan(510);
  questionDelay = 0;
  await page.locator("#btnQuestions").click();
  await page.locator("#questionPanel").waitFor({ state: "hidden" });
}

async function staleQuestionsBusy(page: any, roomA: string, roomB: string) {
  if (!(await page.locator("#questionPanel").isVisible())) await page.locator("#btnQuestions").click();
  await page.waitForTimeout(250);
  await page.waitForFunction(() => document.querySelectorAll("#questionList .question-item").length >= 1);
  heldRoom = roomA;
  const started = new Promise<void>((resolve) => { heldStarted = resolve; });
  await page.locator("#btnRefreshQuestions").click();
  await started;
  expect(await page.locator("#btnRefreshQuestions").getAttribute("aria-busy")).toBe("true");

  // Switching rooms clears the old room's spinner instead of leaving it spinning.
  await page.evaluate(async ({ url, id }: any) => (await import(url)).app.activateRoom(id), { url: STATE, id: roomB });
  await page.waitForFunction(async (id: string) => (await import("/assets/chat/state.js" as string)).app.state.room.id === id, roomB);
  expect(await page.locator("#btnRefreshQuestions").getAttribute("aria-busy")).toBeNull();

  // A new refresh starts; the stale answer lands mid-flight and must not hide its spinner.
  questionDelay = 300;
  await page.locator("#btnRefreshQuestions").click();
  await page.waitForFunction(() => document.querySelector("#btnRefreshQuestions")?.getAttribute("aria-busy") === "true");
  releaseHeld?.(); heldRoom = "";
  await sleep(120);
  expect(await page.locator("#btnRefreshQuestions").getAttribute("aria-busy")).toBe("true");
  await page.waitForFunction(() => document.querySelector("#btnRefreshQuestions")?.getAttribute("aria-busy") === null);
  questionDelay = 0;
  await page.locator("#btnQuestions").click();
  await page.locator("#questionPanel").waitFor({ state: "hidden" });
}

async function integrationsRefresh(page: any, mutate: (count: number) => void) {
  await page.locator("#btnSettings").click();
  await page.locator("#chatSettings[open]").waitFor();
  await page.locator("#settingsTabIntegrations").click();
  await page.waitForFunction(() => (document.querySelector("#integrationBody") as HTMLElement | null)?.hidden === false);
  expect(await page.locator("#integrationAccounts li").count()).toBe(0);
  mutate(1);
  await watch(page, { list: "#integrationAccounts", status: "#integrationStatus", refresh: "#btnRefreshIntegrations" });
  await page.locator("#btnRefreshIntegrations").click();
  await page.waitForFunction(() => document.querySelectorAll("#integrationAccounts li").length === 1);
  const frame = await read(page);
  expectHeld(frame, 0, 1);
  expect(commitAt(frame) - frame.start).toBeGreaterThan(100);
  expect(await page.locator("#btnRefreshIntegrations").getAttribute("aria-busy")).toBeNull();
  expect(await page.locator("#integrationBody").getAttribute("aria-busy")).toBeNull();
  expect(await page.locator("#integrationAccounts").getByText("acct-1").isVisible()).toBe(true);

  mutate(2); delayNextRead = 350;
  await watch(page, { list: "#integrationAccounts", status: "#integrationStatus", refresh: "#btnRefreshIntegrations" });
  await page.locator("#btnRefreshIntegrations").click();
  await page.waitForFunction(() => document.querySelectorAll("#integrationAccounts li").length === 2);
  const slow = await read(page);
  expectHeld(slow, 1, 2);
  // A slow answer lands without an extra blank frame after it.
  expect(commitAt(slow) - slow.start).toBeGreaterThan(310);
  expect(commitAt(slow) - slow.start).toBeLessThan(510);
}

async function saveRace(page: any) {
  expect(await page.locator("#integrationAccounts li").count()).toBe(2);
  nextSave = integrationPayload([account("acct-1"), account("acct-2"), account("acct-3")]);
  saveDelay = 80;
  delayNextRead = 500;
  await watch(page, { list: "#integrationAccounts", status: "#integrationStatus", refresh: "#btnRefreshIntegrations" });
  await page.locator("#btnRefreshIntegrations").click();
  await page.waitForFunction(() => document.querySelector("#btnRefreshIntegrations")?.getAttribute("aria-busy") === "true");
  // Saving while that slow read is in flight: the save's own read must be the one that lands.
  await page.locator("#btnSaveIntegrations").click();
  await page.waitForFunction(() => document.querySelector("#integrationStatus")?.textContent === "Saved. Integrations are enabled.");
  const frame = await read(page);
  const firstNew = frame.rows.findIndex((item: any) => item.rows === 3);
  expect(firstNew).toBeGreaterThan(-1);
  // The stale two-account snapshot never rolls the list back after the save.
  expect(frame.rows.slice(firstNew).every((item: any) => item.rows === 3)).toBe(true);
  expect(await page.locator("#integrationAccounts").getByText("acct-3").isVisible()).toBe(true);

  // A read queued before the save must not publish its pre-save snapshot while the PUT is in flight.
  delayNextRead = 150;
  await watch(page, { list: "#integrationAccounts", status: "#integrationStatus", refresh: "#btnRefreshIntegrations" });
  await page.locator("#btnRefreshIntegrations").click();
  await page.evaluate(async (url: string) => (await import(url)).app.loadIntegrations(), STATE);
  integration = integrationPayload([account("acct-1")]);
  nextSave = integrationPayload([account("acct-1"), account("acct-2"), account("acct-3"), account("acct-4")]);
  saveDelay = 300;
  await page.locator("#btnSaveIntegrations").click();
  await page.waitForFunction(() => document.querySelectorAll("#integrationAccounts li").length === 4);
  await page.waitForFunction(() => document.querySelector("#btnRefreshIntegrations")?.getAttribute("aria-busy") === null);
  const queued = await read(page);
  expect(queued.rows.every((item: any) => item.rows === 3 || item.rows === 4)).toBe(true);
  const settled = queued.rows.findIndex((item: any) => item.rows === 4);
  expect(settled).toBeGreaterThan(-1);
  expect(queued.rows.slice(settled).every((item: any) => item.rows === 4)).toBe(true);
  expect(await page.locator("#integrationAccounts").getByText("acct-4").isVisible()).toBe(true);
}

function integrationPayload(accounts: any[]) {
  return {
    enabled: true, source: "managed", editable: true, accounts, rules: [], inbound: [],
    plugins: [{ pluginId: "plugin-1", name: "telegram.js", platform: "telegram" }],
  };
}
function account(id: string) {
  return { id, platform: "telegram", pluginId: "plugin-1", envKeys: [], storedKeys: [], envSet: {}, envDelete: [], envClear: false, state: "connected", lastError: "" };
}

async function watch(page: any, spec: { list: string; status: string; refresh: string }) {
  await page.evaluate(({ list, refresh }: any) => {
    const target = document.querySelector<HTMLElement>(list)!;
    const button = document.querySelector<HTMLButtonElement>(refresh)!;
    const state: any = { start: performance.now(), rows: [], commits: [] };
    (window as any).__watch?.observer?.disconnect();
    const observer = new MutationObserver((records) => {
      for (const record of records) state.commits.push({ at: performance.now(), added: record.addedNodes.length, removed: record.removedNodes.length });
    });
    observer.observe(target, { childList: true });
    const tick = () => {
      const box = target.getBoundingClientRect(), control = button.getBoundingClientRect();
      state.rows.push({
        at: performance.now(), rows: target.children.length,
        busy: button.getAttribute("aria-busy") === "true" || target.getAttribute("aria-busy") === "true",
        listTop: Math.round(box.top * 100) / 100, listHeight: Math.round(box.height * 100) / 100,
        buttonWidth: Math.round(control.width * 100) / 100, buttonLeft: Math.round(control.left * 100) / 100,
      });
      if (state.rows.length < 240) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    (window as any).__watch = { state, observer };
  }, spec);
}

async function read(page: any) {
  return page.evaluate(() => {
    const watch = (window as any).__watch;
    watch.observer.disconnect();
    return watch.state;
  });
}

function commitAt(frame: any) {
  return frame.commits.find((item: any) => item.added || item.removed)?.at ?? 0;
}

function expectHeld(frame: any, oldRows: number, newRows: number) {
  const at = commitAt(frame);
  expect(at).toBeGreaterThan(0);
  const before = frame.rows.filter((item: any) => item.at <= at);
  expect(before.every((item: any) => item.rows === oldRows)).toBe(true);
  expect(before.some((item: any) => item.busy)).toBe(true);
  // The indicator overlays the control: rows, list box, and button box never move.
  expect(new Set(before.map((item: any) => `${item.listTop}/${item.listHeight}/${item.buttonLeft}/${item.buttonWidth}`)).size).toBe(1);
  expect(frame.rows.at(-1).rows).toBe(newRows);
}

async function createRoom(page: any, name: string) {
  await page.locator("#btnNewRoom").click();
  await page.locator("#inRoomNameChat").fill(name);
  await page.locator("#btnCreateChatRoom").click();
  await page.waitForFunction((roomName: string) => document.querySelector("#roomName")?.textContent === roomName, name);
  return currentRoom(page);
}
function currentRoom(page: any) {
  return page.evaluate(async (url: string) => (await import(url)).app.state.room.id, STATE);
}

function isolatedEnv(dir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(dir, "home"), XDG_STATE_HOME: path.join(dir, "state"), XDG_CONFIG_HOME: path.join(dir, "config"), CHAT_ROOM_STATE_DIR: dir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function unusedPort() {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a local port");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return address.port;
}
async function waitForServer(origin: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`${origin}/chat`)).ok) return; } catch { /* Server is starting. */ }
    await sleep(100);
  }
  throw new Error("Local chat server did not start");
}
