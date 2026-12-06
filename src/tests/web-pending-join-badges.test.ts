import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-pending-badges-token";

// A room administrator sees one accessible marker on the matching joined room
// row while requests wait, beside a pending question, and it clears on decision.
test.skipIf(!browserModule)("admins see a pending join request marker on the room row", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-pending-badges-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], {
    cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore",
  });
  let browser: any, releaseCatalog: (() => void) | undefined;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true });
    const owner = await openPage(browser, origin, "Owner");
    await owner.locator("#inRoomName").fill("Badge room");
    await owner.locator("#inApprovalRequired").check();
    await owner.locator("#btnCreate").click();
    await owner.locator("#chatView").waitFor({ state: "visible" });
    const roomId = await owner.evaluate(async (url: string) => (await import(url)).app.state.room.id, "/assets/chat/state.js");
    const ownerSession = await sessionOf(owner);
    const row = `#roomListChat [data-room-id="${roomId}"]`;
    expect(await owner.locator(`${row} .r-badge-requests`).count()).toBe(0);

    // The first request must surface without opening the member panel.
    const first = await openPage(browser, origin, "First");
    await first.locator("#inRoomId").fill(roomId);
    await first.locator("#btnJoin").click();
    await first.locator("#joinPending").waitFor({ state: "visible" });
    const firstSession = await sessionOf(first);
    const badge = owner.locator(`${row} .r-badge-requests`);
    await badge.waitFor({ timeout: 15000 });
    expect((await badge.textContent())?.trim()).toBe("!");
    expect(await badge.getAttribute("aria-label")).toBe("Join requests pending");

    // Leave the room so a member message counts as unread/question work, then
    // approve the first request through the same API the app uses.
    await owner.locator("#btnNewRoom").click();
    await owner.locator("#inRoomNameChat").fill("Other room");
    await owner.locator("#btnCreateChatRoom").click();
    await owner.waitForFunction(async (url: string) => (await import(url)).app.state.room?.name === "Other room", "/assets/chat/state.js");
    expect((await api(origin, `/rooms/${roomId}/join-requests/${firstSession}/approve`, "POST", { sessionID: ownerSession })).status).toBe(200);
    await first.locator("#chatView").waitFor({ state: "visible", timeout: 10000 });
    expect((await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID: firstSession, text: "open question", isQuestion: true })).status).toBe(201);

    const second = await openPage(browser, origin, "Second");
    await second.locator("#inRoomId").fill(roomId);
    await second.locator("#btnJoin").click();
    await second.locator("#joinPending").waitFor({ state: "visible" });

    // The exact question mark and attention mark coexist on the same joined row.
    await owner.waitForFunction((id: string) => {
      const node = document.querySelector(`#roomListChat [data-room-id="${id}"]`);
      return node?.querySelector(".r-badge-question")?.textContent === "?" && node?.querySelector(".r-badge-requests")?.textContent === "!";
    }, roomId, { timeout: 20000 });

    // An ordinary member in the same room never gets the attention marker while
    // the second request is still pending. Wait for their own watcher answer.
    await first.locator(row).waitFor();
    await first.waitForResponse((response: any) => response.url().includes("/rooms/pending-join-requests") && response.status() === 200, { timeout: 12000 });
    expect(await first.locator(`${row} .r-badge-requests`).count()).toBe(0);

    // A collapsed rail must still fit two markers without covering the name.
    await owner.setViewportSize({ width: 1350, height: 316 });
    await owner.waitForFunction((id: string) => getComputedStyle(document.querySelector(`#roomListChat [data-room-id="${id}"] .r-badges`)!).flexDirection === "row-reverse", roomId);
    const geometry = await owner.evaluate((id: string) => {
      const rowNode = document.querySelector(`#roomListChat [data-room-id="${id}"]`)!;
      const box = (node: Element) => { const rect = node.getBoundingClientRect(); return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left }; };
      const badges = rowNode.querySelector(".r-badges")!;
      return { row: box(rowNode), badges: box(badges), name: box(rowNode.querySelector(".r-name")!), marks: [...badges.children].map(box) };
    }, roomId);
    expect(geometry.marks.length).toBe(2);
    for (const mark of geometry.marks) {
      expect(mark.top).toBeGreaterThanOrEqual(geometry.row.top - 0.5);
      expect(mark.bottom).toBeLessThanOrEqual(geometry.row.bottom + 0.5);
      expect(mark.left).toBeGreaterThanOrEqual(geometry.row.left - 0.5);
      expect(mark.right).toBeLessThanOrEqual(geometry.row.right + 0.5);
    }
    const [left, right] = geometry.marks;
    expect(Math.min(left!.right, right!.right) <= Math.max(left!.left, right!.left) || Math.min(left!.bottom, right!.bottom) <= Math.max(left!.top, right!.top)).toBe(true);
    expect(geometry.name.right).toBeLessThanOrEqual(geometry.badges.left + 0.5);
    await owner.setViewportSize({ width: 1280, height: 850 });

    // Handling the request in the app clears one marker without waiting for a poll.
    await owner.evaluate(async ({ url, id }: { url: string; id: string }) => { (await import(url)).app.activateRoom(id); }, { url: "/assets/chat/state.js", id: roomId });
    await owner.locator(`${row}.selected`).waitFor();
    await owner.locator("#btnMembers").click();
    await owner.locator("#joinRequests").waitFor({ state: "visible" });
    const request = owner.locator("#joinRequestList li").filter({ hasText: "Second" });
    await request.waitFor();
    await request.locator('[data-request-action="deny"]').click();
    await owner.locator("#joinRequestList li").waitFor({ state: "detached" });
    await badge.waitFor({ state: "detached", timeout: 3000 });
    expect(await owner.locator(`${row} .r-badge-question`).textContent()).toBe("?");

    // The catalog must render while the optional marker request is still stalled.
    const catalog = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    const gate = new Promise<void>((resolve) => { releaseCatalog = resolve; });
    await catalog.route("**/rooms/pending-join-requests**", async (route: any) => {
      await gate;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ roomIDs: [] }) });
    });
    await catalog.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    const badgeStarted = catalog.waitForRequest((request: any) => request.url().includes("/rooms/pending-join-requests"), { timeout: 8000 });
    await catalog.goto(`${origin}/chat`);
    await badgeStarted;
    expect(await catalog.locator("#roomList .room-row").count()).toBeGreaterThan(0);
    releaseCatalog?.(); releaseCatalog = undefined;
  } finally {
    releaseCatalog?.();
    await browser?.close();
    await stopServer(server);
    await rm(stateDir, { recursive: true, force: true });
  }
}, 90000);

async function openPage(browser: any, origin: string, name: string) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
  await page.goto(`${origin}/chat`);
  await page.locator("#inName").fill(name);
  return page;
}

async function sessionOf(page: any) {
  return page.evaluate(() => sessionStorage.getItem("chat.sessionID")) as Promise<string>;
}

async function api(origin: string, route: string, method = "GET", body?: unknown) {
  return fetch(`${origin}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function unusedPort() {
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No local port");
  await new Promise<void>((resolve) => server.close(() => resolve())); return address.port;
}

function isolatedEnv(dir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env }; for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  const options = env.BUN_OPTIONS ?? "";
  return { ...env, BUN_OPTIONS: options.includes("--no-env-file") ? options : `${options} --no-env-file`.trim(),
    HOME: path.join(dir, "home"), XDG_STATE_HOME: path.join(dir, "state"), XDG_CONFIG_HOME: path.join(dir, "config"),
    CHAT_ROOM_STATE_DIR: dir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}

async function stopServer(server: any) {
  const exited = new Promise<void>((resolve) => {
    if (server.exitCode !== null || server.signalCode !== null) { resolve(); return; }
    server.once("exit", () => resolve());
  });
  server.kill("SIGTERM");
  await exited;
}

async function waitForServer(origin: string) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${origin}/chat`)).ok) return; } catch {} await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error("Local isolated chat server did not start");
}
