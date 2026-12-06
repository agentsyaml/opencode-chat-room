/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-scroll-bottom-test-token";

test.skipIf(!browserModule)("physical scroll reaches a stable zero-gap thread bottom", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-scroll-bottom-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const measurements: unknown[] = [];
    if (process.env.CHAT_UI_SCREENSHOT_DIR) await mkdir(process.env.CHAT_UI_SCREENSHOT_DIR, { recursive: true });
    for (const [width, height, scale] of [[1280, 850, 1], [768, 900, 1.25], [390, 844, 2]]) {
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale }), page = await context.newPage();
      await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
      await page.goto(`${origin}/chat`); await page.locator("#inName").fill("__Test_ScrollOwner");
      await page.locator("#inRoomName").fill(`__Test_ScrollBottom_${width}`); await page.locator("#btnCreate").click();
      await page.locator("#chatView").waitFor({ state: "visible" });
      const roomInfo = await page.evaluate(async (url: string) => { const { app } = await import(url); return { roomId: app.state.room.id, sessionID: app.LS.sessionID }; }, "/assets/chat/state.js");
      expect(await page.locator("#btnJump").isVisible()).toBe(false);
      await api(origin, `/rooms/${roomInfo.roomId}/join`, "POST", { sessionID: "__Test_ScrollPeer", participantId: "__Test_ScrollPeer", participantName: "__Test_ScrollPeer" });
      for (let index = 0; index < 24; index++) await api(origin, `/rooms/${roomInfo.roomId}/messages`, "POST", { sessionID: roomInfo.sessionID, text: `__Test_scroll ${index}\n${"A line of conversation content.\n".repeat(3)}` });
      // Read everything first, so the reload is not expected to land on an unread message.
      await page.locator("#msgList .msg").nth(23).waitFor();
      await page.evaluate(async (url: string) => {
        const { app } = await import(url);
        app.jumpToBottom(); await app.markActiveRoomRead(true);
      }, "/assets/chat/state.js");
      await page.reload(); await page.locator("#msgList .msg").nth(23).waitFor();
      const staleUnread = await page.evaluate(async (url: string) => {
        const { app } = await import(url), entry = app.state.rooms.get(app.state.room.id);
        entry.unreadIds.set("__Test_stale_unread", { id: "__Test_stale_unread", createdAt: Date.now() });
        app.state.unread = 1; app.updateBadge(); app.updateJump();
        app.renderRoomOptions(document.querySelector("#roomList"), app.state.availableRooms || []);
        return { hidden: document.querySelector<HTMLElement>("#btnJump")!.hidden, unread: app.state.unread,
          activeBadges: document.querySelectorAll(`#roomList [data-room-id="${app.state.room.id}"] .r-badge`).length };
      }, "/assets/chat/state.js");
      expect(staleUnread).toEqual({ hidden: true, unread: 1, activeBadges: 0 });
      const thread = page.locator("#thread"), box = await thread.boundingBox();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2); await page.mouse.wheel(0, -10000);
      // Wheel scrolling lands on a compositor frame; a fixed sleep is a coin flip.
      await page.waitForFunction(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollTop < node.scrollHeight - node.clientHeight; });
      const scrolledUp = await page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollTop < node.scrollHeight - node.clientHeight; });
      expect(scrolledUp).toBe(true);
      const wheelAwayFromEdge = await page.evaluate(() => {
        const event = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
        document.querySelector<HTMLElement>("#thread")!.dispatchEvent(event);
        return event.defaultPrevented;
      });
      expect(wheelAwayFromEdge).toBe(false);
      await page.locator("#btnJump").waitFor({ state: "visible" });
      expect(await page.locator("#jumpBadge").textContent()).toBe("1");
      const jump = await page.evaluate(() => { const button = document.querySelector<HTMLElement>("#btnJump")!, icon = button.firstElementChild!.getBoundingClientRect(), box = button.getBoundingClientRect(); return { width: box.width, height: box.height, radius: getComputedStyle(button).borderRadius, centered: Math.abs(icon.left + icon.width / 2 - (box.left + box.width / 2)) < 1 && Math.abs(icon.top + icon.height / 2 - (box.top + box.height / 2)) < 1, badgePosition: getComputedStyle(document.querySelector("#jumpBadge")!).position }; });
      expect(jump).toEqual({ width: 44, height: 44, radius: "50%", centered: true, badgePosition: "absolute" });
      if (process.env.CHAT_UI_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.CHAT_UI_SCREENSHOT_DIR, `scroll-jump-${width}-dpr-${scale}.png`), fullPage: true });
      await page.mouse.wheel(0, 10000);
      await page.waitForTimeout(180);
      const metrics = await page.evaluate(async () => {
        const thread = document.querySelector<HTMLElement>("#thread")!;
        const samples: number[] = [];
        for (let index = 0; index < 5; index++) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          samples.push(thread.scrollHeight - thread.clientHeight - thread.scrollTop);
        }
        const root = document.scrollingElement!;
        const rect = (selector: string) => { const { top, bottom, height } = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect(); return { top, bottom, height }; };
        return { threadGaps: samples, pageX: root.scrollWidth - root.clientWidth, pageY: root.scrollHeight - root.clientHeight, jumpHidden: (document.querySelector<HTMLElement>("#btnJump")!).hidden, app: rect("#app"), chat: rect("#chatView"), thread: rect("#thread"), viewport: innerHeight };
      });
      if (!metrics.threadGaps.every((gap: number) => Math.abs(gap) < 1)) throw new Error(JSON.stringify({ width, height, scale, metrics }));
      expect(metrics.pageX).toBe(0); expect(metrics.pageY).toBe(0); expect(metrics.jumpHidden).toBe(true);
      const edgeWheel = await page.evaluate(() => {
        const thread = document.querySelector<HTMLElement>("#thread")!;
        const fire = (deltaY: number) => { const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }); thread.dispatchEvent(event); return event.defaultPrevented; };
        const gap = thread.scrollHeight - thread.clientHeight - thread.scrollTop;
        return { gap, down: fire(120), up: fire(-120), top: thread.scrollTop };
      });
      expect(edgeWheel.gap).toBeLessThan(1);
      expect(edgeWheel.down).toBe(true);
      expect(edgeWheel.up).toBe(false);
      await api(origin, `/rooms/${roomInfo.roomId}/messages`, "POST", { sessionID: "__Test_ScrollPeer", text: `__Test_new_tail_${width}` });
      await page.locator("#msgList").getByText(`__Test_new_tail_${width}`).waitFor(); await page.waitForTimeout(180);
      const afterTail = await page.evaluate(() => { const thread = document.querySelector<HTMLElement>("#thread")!, root = document.scrollingElement!; return { gap: thread.scrollHeight - thread.clientHeight - thread.scrollTop, pageY: root.scrollHeight - root.clientHeight }; });
      expect(Math.abs(afterTail.gap)).toBeLessThan(1); expect(afterTail.pageY).toBe(0);
      measurements.push({ width, height, deviceScaleFactor: scale, ...metrics, afterTail });
      if (process.env.CHAT_UI_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.CHAT_UI_SCREENSHOT_DIR, `scroll-bottom-${width}-dpr-${scale}.png`), fullPage: true });
      await context.close();
    }
    if (process.env.CHAT_UI_SCREENSHOT_DIR) await writeFile(path.join(process.env.CHAT_UI_SCREENSHOT_DIR, "scroll-bottom-metrics.json"), JSON.stringify(measurements, null, 2));
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

test.skipIf(!browserModule)("reopening a room with unread messages lands on the live bottom", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-scroll-unread-"));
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
    await page.locator("#inName").fill("__Test_ReadOwner");
    await page.locator("#inRoomName").fill("__Test_ReadRestore");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const first = await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      return { id: app.state.room.id, name: app.state.myName };
    }, "/assets/chat/state.js");
    const second = await page.evaluate(async ({ url, name }: any) => {
      const { app } = await import(url);
      const room = await app.api("/rooms", { method: "POST", body: JSON.stringify({ name, ownerId: app.state.myName, sessionID: app.LS.sessionID }) });
      await app.joinRoom(room.id, app.state.myName);
      return app.state.room.id;
    }, { url: "/assets/chat/state.js", name: "__Test_ReadSecond" });
    expect(second).not.toBe(first.id);
    const measured = await page.evaluate(async ({ url, roomId }: any) => {
      const { app } = await import(url), entry = app.state.rooms.get(roomId), base = Date.now();
      const messages = Array.from({ length: 30 }, (_, index) => ({
        id: `m${index}`, roomId, senderId: "peer", createdAt: base - 60_000 + index,
        text: `__Test_row ${index}\n${"Filler line for height.\n".repeat(3)}`,
      }));
      entry.room.messages = messages;
      entry.readTs = messages[19]!.createdAt;
      entry.unreadIds = new Map(messages.slice(20).map((message) => [message.id, message]));
      app.state.positions.set(roomId, { messageId: "m29", offset: 0, atBottom: true });
      app.activateRoom(roomId);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const thread = document.querySelector<HTMLElement>("#thread")!;
      const rows = document.querySelectorAll<HTMLElement>("#msgList [data-msg-id]");
      const last = rows[rows.length - 1];
      return { lastVisible: last ? last.getBoundingClientRect().bottom <= thread.getBoundingClientRect().bottom + 1 : false, gap: thread.scrollHeight - thread.scrollTop - thread.clientHeight, active: app.state.room.id };
    }, { url: "/assets/chat/state.js", roomId: first.id });
    expect(measured.active).toBe(first.id);
    expect(measured.lastVisible).toBe(true);
    expect(measured.gap).toBeLessThanOrEqual(2);
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 60000);

test.skipIf(!browserModule)("sending while reading history keeps the position and the read watermark", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-send-history-"));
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
    await page.locator("#inName").fill("__Test_SendOwner");
    await page.locator("#inRoomName").fill("__Test_SendHistory");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => { const { app } = await import(url); return { id: app.state.room.id, sessionID: app.LS.sessionID }; }, "/assets/chat/state.js");
    for (let index = 0; index < 24; index++) await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: room.sessionID, text: `__Test_history ${index}\n${"Filler line for height.\n".repeat(3)}` });
    await page.reload(); await page.locator("#msgList .msg").nth(23).waitFor();
    // Restore lands at the bottom and acknowledges the watermark asynchronously;
    // wait for it to settle so the baseline is the post-restore read position.
    await page.waitForFunction(async (url: string) => {
      const { app } = await import(url), entry = app.state.rooms.get(app.state.room.id);
      return entry.readTs >= entry.room.messages.at(-1).createdAt;
    }, "/assets/chat/state.js");
    // Scroll with real input: a reader's own scrolling is what the position must follow.
    const historyBox = await page.locator("#thread").boundingBox();
    await page.mouse.move(historyBox!.x + historyBox!.width / 2, historyBox!.y + historyBox!.height / 2);
    await page.mouse.wheel(0, -10000);
    await page.waitForFunction(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollHeight - node.clientHeight - node.scrollTop > 200; });
    const before = await page.evaluate(async (url: string) => {
      const { app } = await import(url), thread = document.querySelector<HTMLElement>("#thread")!;
      app.captureReadingPosition();
      return { scrollTop: thread.scrollTop, readTs: app.state.rooms.get(app.state.room.id).readTs, rows: document.querySelectorAll("#msgList [data-msg-id]").length };
    }, "/assets/chat/state.js");
    await page.locator("#msgInput").fill("__Test_sent_from_history");
    await page.locator("#btnSend").click();
    await page.waitForFunction((count: number) => document.querySelectorAll("#msgList [data-msg-id]").length > count, before.rows);
    await page.waitForTimeout(200);
    const after = await page.evaluate(async (url: string) => {
      const { app } = await import(url), thread = document.querySelector<HTMLElement>("#thread")!;
      return { scrollTop: thread.scrollTop, readTs: app.state.rooms.get(app.state.room.id).readTs, unread: app.state.unread };
    }, "/assets/chat/state.js");
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThan(60);
    expect(after.readTs).toBe(before.readTs);
    expect(after.unread).toBe(0);
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 60000);

test.skipIf(!browserModule)("reading to the bottom then reopening returns to the bottom", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-reopen-bottom-"));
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
    await page.locator("#inName").fill("__Test_ReopenOwner");
    await page.locator("#inRoomName").fill("__Test_ReopenBottom");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => { const { app } = await import(url); return { id: app.state.room.id, sessionID: app.LS.sessionID }; }, "/assets/chat/state.js");
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "__Test_ReopenPeer", participantId: "__Test_ReopenPeer", participantName: "__Test_ReopenPeer" });
    for (let index = 0; index < 24; index++) await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_ReopenPeer", text: `__Test_reopen ${index}\n${"Filler line for height.\n".repeat(3)}` });
    await page.locator("#msgList .msg").nth(23).waitFor();
    await page.evaluate(async (url: string) => { const { app } = await import(url); app.jumpToBottom(); await app.markActiveRoomRead(true); }, "/assets/chat/state.js");
    await page.waitForFunction(async ({ url, id }: any) => { const { app } = await import(url); const e = app.state.rooms.get(id); const latest = e.room.messages.at(-1); return e.readTs >= latest.createdAt; }, { url: "/assets/chat/state.js", id: room.id });
    const before = await page.evaluate(() => { const t = document.querySelector<HTMLElement>("#thread")!; return { gap: t.scrollHeight - t.scrollTop - t.clientHeight }; });
    expect(before.gap).toBeLessThan(8);
    await page.reload(); await page.locator("#msgList .msg").nth(23).waitFor();
    await page.waitForTimeout(300);
    const after = await page.evaluate(async (url: string) => { const { app } = await import(url); const t = document.querySelector<HTMLElement>("#thread")!; const e = app.state.rooms.get(app.state.room.id); return { gap: t.scrollHeight - t.scrollTop - t.clientHeight, unread: e.unreadIds.size, readTs: e.readTs, latest: e.room.messages.at(-1).createdAt }; }, "/assets/chat/state.js");
    expect(after.unread).toBe(0);
    expect(after.readTs).toBeGreaterThanOrEqual(after.latest);
    expect(after.gap).toBeLessThan(8);
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 60000);

test.skipIf(!browserModule)("a late-loading image stays pinned to the bottom without yanking a reader in history", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const { createServer: createHttpServer } = await import("node:http");
  const tall = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#cccccc"/></svg>');
  const slow = createHttpServer((_req, res) => setTimeout(() => { res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" }); res.end(tall); }, 900));
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const slowPort = (slow.address() as any).port;
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-scroll-image-"));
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
    await page.locator("#inName").fill("__Test_ImageOwner");
    await page.locator("#inRoomName").fill("__Test_ImageBottom");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => { const { app } = await import(url); return { id: app.state.room.id, sessionID: app.LS.sessionID }; }, "/assets/chat/state.js");
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "__Test_ImagePeer", participantId: "__Test_ImagePeer", participantName: "__Test_ImagePeer" });
    for (let index = 0; index < 30; index++) await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_ImagePeer", text: `__Test_image_filler ${index}\n${"Filler.\n".repeat(3)}` });
    await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_ImagePeer", text: `__Test_late_image\n\n![slow](http://127.0.0.1:${slowPort}/slow.png)` });
    await page.locator("#msgList img").waitFor();
    await page.waitForFunction(() => { const img = document.querySelector<HTMLImageElement>("#msgList img"); return Boolean(img?.complete && img.naturalWidth); });
    const thread = page.locator("#thread"), box = await thread.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, 30000);
    await page.waitForFunction(async (url: string) => { const { app } = await import(url), entry = app.state.rooms.get(app.state.room.id); return entry.readTs >= entry.room.messages.at(-1)!.createdAt; }, "/assets/chat/state.js");
    const atBottom = await page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollHeight - node.scrollTop - node.clientHeight; });
    expect(Math.abs(atBottom)).toBeLessThan(8);
    // Reopening while the tall image reloads must still land on the bottom.
    await page.reload();
    await page.locator("#msgList img").waitFor();
    await page.waitForFunction(() => { const img = document.querySelector<HTMLImageElement>("#msgList img"); return Boolean(img?.complete && img.naturalWidth); });
    await page.waitForTimeout(300);
    const reopened = await page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollHeight - node.scrollTop - node.clientHeight; });
    expect(Math.abs(reopened)).toBeLessThan(8);
    // A reader who scrolled into history must not be yanked to the bottom. Real input is
    // what a reader uses, and it is what ends following.
    const historyBox = await thread.boundingBox();
    await page.mouse.move(historyBox!.x + historyBox!.width / 2, historyBox!.y + historyBox!.height / 2);
    await page.mouse.wheel(0, -4000);
    await page.waitForFunction(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollHeight - node.clientHeight - node.scrollTop > 1000; });
    const anchorBefore = await visibleAnchor(page);
    await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_ImagePeer", text: `__Test_history_image\n\n![slow](http://127.0.0.1:${slowPort}/slow.png?second)` });
    await page.locator("#msgList").getByText("__Test_history_image").waitFor();
    await page.waitForTimeout(1400);
    const afterHistoryImage = await page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollHeight - node.scrollTop - node.clientHeight; });
    const anchorAfter = await visibleAnchor(page);
    expect(anchorAfter.id).toBe(anchorBefore.id);
    expect(afterHistoryImage).toBeGreaterThan(1000);
  } finally { await browser?.close(); server.kill("SIGTERM"); slow.close(); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

test.skipIf(!browserModule)("reopening with nothing unread lands on the live bottom even from a near-bottom anchor", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-near-bottom-"));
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
    await page.locator("#inName").fill("__Test_NearOwner");
    await page.locator("#inRoomName").fill("__Test_NearBottom");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => { const { app } = await import(url); return { id: app.state.room.id, sessionID: app.LS.sessionID }; }, "/assets/chat/state.js");
    for (let index = 0; index < 19; index++) await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: room.sessionID, text: `__Test_near ${index}\n${"Filler.\n".repeat(3)}` });
    await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: room.sessionID, text: `__Test_near_tall\n${"Tall closing line.\n".repeat(12)}` });
    await page.locator("#msgList").getByText("__Test_near_tall").waitFor();
    await page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; node.scrollTop = node.scrollHeight; });
    await page.waitForTimeout(120);
    // A 60px gap counts as the bottom for read receipts and the jump button.
    const captured = await page.evaluate(async (url: string) => {
      const { app } = await import(url), node = document.querySelector<HTMLElement>("#thread")!;
      node.scrollTop = node.scrollHeight - node.clientHeight - 60;
      node.dispatchEvent(new Event("scroll"));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      return app.state.positions.get(app.state.room.id);
    }, "/assets/chat/state.js");
    expect(captured?.atBottom).toBe(true);
    const second = await page.evaluate(async ({ url, name }: any) => {
      const { app } = await import(url);
      const created = await app.api("/rooms", { method: "POST", body: JSON.stringify({ name, ownerId: app.state.myName, sessionID: app.LS.sessionID }) });
      await app.joinRoom(created.id, app.state.myName);
      return app.state.room.id;
    }, { url: "/assets/chat/state.js", name: "__Test_NearBottomB" });
    // Force a stale non-bottom anchor; with nothing unread the room must still open at the bottom.
    await page.evaluate(async ({ url, id }: any) => {
      const { app } = await import(url), entry = app.state.rooms.get(id), last = entry.room.messages.at(-1);
      app.state.positions.set(id, { messageId: last.id, offset: -60, atBottom: false });
    }, { url: "/assets/chat/state.js", id: room.id });
    await page.evaluate(async ({ url, id }: any) => { const { app } = await import(url); app.activateRoom(id); }, { url: "/assets/chat/state.js", id: room.id });
    await page.locator("#msgList").getByText("__Test_near_tall").waitFor();
    await page.waitForTimeout(120);
    const gap = await page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; return node.scrollHeight - node.scrollTop - node.clientHeight; });
    expect(gap).toBeLessThanOrEqual(2);
    void second;
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

// Images carry their size inside the bytes, so the row only becomes tall once they arrive.
test.skipIf(!browserModule)("late-loading images keep a followed thread at the bottom", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-late-images-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="700" height="1200"><rect width="700" height="1200" fill="#ccd"/></svg>');
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    page.setDefaultTimeout(15000);
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.route(`${origin}/late-*.svg`, async (route: any) => {
      await new Promise((resolve) => setTimeout(resolve, 250 + Math.random() * 500));
      await route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg });
    });
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_LateImage");
    await page.locator("#inRoomName").fill("__Test_LateImages");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => { const { app } = await import(url); return { id: app.state.room.id, sessionID: app.LS.sessionID }; }, "/assets/chat/state.js");
    for (let index = 0; index < 36; index++) {
      const image = index % 7 === 5 ? `\n\n<img src="${origin}/late-${index}.svg">` : "";
      await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: room.sessionID, text: `__Test_late ${index}\n${"Filler line.\n".repeat(3)}${image}` });
    }
    await page.locator("#msgList .msg").last().waitFor();
    await page.waitForTimeout(2000);
    await page.reload();
    // Sample once per painted frame: timers can observe a growth that the ResizeObserver
    // is about to correct before the browser paints, which the reader never sees.
    await page.evaluate(() => {
      const samples: Array<{ gap: number; height: number }> = []; (window as any).__gapSamples = samples;
      // ResizeObserver corrections land in the same frame as the growth, so read the
      // value after paint: anything else reports a frame the reader never saw. Each
      // sample keeps the list height so a still-growing layout can be told apart.
      const tick = () => requestAnimationFrame(() => setTimeout(() => {
        const node = document.querySelector<HTMLElement>("#thread"), list = document.querySelector<HTMLElement>("#msgList");
        if (node && list) samples.push({ gap: Math.round(node.scrollHeight - node.clientHeight - node.scrollTop), height: list.offsetHeight });
        if (!(window as any).__stopGaps) tick();
      }, 0));
      tick();
    });
    await page.locator(`#roomListChat [data-room-id="${room.id}"]`).click();
    await page.locator("#msgList .msg").last().waitFor();
    await page.waitForTimeout(3000);
    const samples: Array<{ gap: number; height: number }> = await page.evaluate(() => { (window as any).__stopGaps = true; return (window as any).__gapSamples; });
    // While the list is still growing the intermediate position is not what the reader
    // acts on; once the last row settles the thread must be at the bottom and stay there.
    const lastGrowth = samples.reduce((last, sample, index) => index > 0 && sample.height !== samples[index - 1]!.height ? index : last, 0);
    const gaps = samples.slice(lastGrowth).map((sample) => sample.gap);
    const images = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLImageElement>("#msgList .msg-text img")).filter((img) => img.complete && img.naturalHeight > 100).length);
    expect(images).toBeGreaterThan(2);
    const probe = await page.evaluate(async (url: string) => { const { app } = await import(url); const node = document.querySelector<HTMLElement>("#thread")!; const selection = getSelection(); return { follow: app.state.followBottom, pointer: app.state.threadPointerDown, sel: selection ? `${selection.isCollapsed}:${selection.toString().length}` : "none", gap: Math.round(node.scrollHeight - node.clientHeight - node.scrollTop), jump: !(document.querySelector<HTMLElement>("#btnJump")!).hidden }; }, "/assets/chat/state.js");
    if (gaps.some((gap) => gap > 2)) console.log("OFF-BOTTOM", JSON.stringify({ gaps, probe }));
    // One frame can land between the growth and the observer's correction. The stranded
    // room this test guards against keeps every later frame off the bottom.
    expect(gaps.filter((gap) => gap > 2).length).toBeLessThanOrEqual(1);
    expect(gaps.at(-1)).toBeLessThanOrEqual(2);
    // The browser can fire the growth's own scroll event before the observer sees the new
    // height. That event must not erase the baseline the observer compares against.
    await page.evaluate(() => {
      const list = document.querySelector<HTMLElement>("#msgList")!, thread = document.querySelector<HTMLElement>("#thread")!;
      const row = document.createElement("div"); row.className = "msg"; row.id = "growth-probe"; row.style.height = "400px"; list.append(row);
      thread.dispatchEvent(new Event("scroll"));
    });
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; return Math.round(node.scrollHeight - node.clientHeight - node.scrollTop); })).toBeLessThanOrEqual(2);
    await page.evaluate(() => document.querySelector("#growth-probe")!.remove());
    // A resize re-applies the saved position; a capture taken mid-growth must not strand the room.
    const gap = () => page.evaluate(() => { const node = document.querySelector<HTMLElement>("#thread")!; return Math.round(node.scrollHeight - node.clientHeight - node.scrollTop); });
    for (const width of [1180, 1280, 1100]) {
      await page.setViewportSize({ width, height: 850 });
      await page.waitForTimeout(300);
      expect(await gap()).toBeLessThanOrEqual(2);
    }
    // A full re-render restores an anchor row; a follower must end up at the bottom anyway.
    await page.evaluate(async (url: string) => { const { app } = await import(url); app.rerenderMessages(); }, "/assets/chat/state.js");
    await page.waitForTimeout(200);
    expect(await gap()).toBeLessThanOrEqual(2);
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

async function visibleAnchor(page: any) {
  return page.evaluate(() => {
    const thread = document.querySelector<HTMLElement>("#thread")!, edge = thread.getBoundingClientRect();
    const row = Array.from(document.querySelectorAll<HTMLElement>("#msgList .msg")).find((node) => node.getBoundingClientRect().bottom > edge.top)!;
    return { id: row.dataset.msgId, top: Math.round(row.getBoundingClientRect().top - edge.top) };
  });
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
