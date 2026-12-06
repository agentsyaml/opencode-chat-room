/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-history-cache-test-token";

test.skipIf(!browserModule)("windowed history paginates upward, caches locally, and copy keeps the room ID", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-history-cache-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const seedContext = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    const seed = await seedContext.newPage();
    await seed.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await seed.goto(`${origin}/chat`);
    await seed.locator("#inName").fill("__Test_CacheOwner");
    await seed.locator("#inRoomName").fill("__Test_HistoryCache");
    await seed.locator("#btnCreate").click();
    await seed.locator("#chatView").waitFor({ state: "visible" });
    const room = await seed.evaluate(async (url: string) => { const { app } = await import(url); return { id: app.state.room.id }; }, "/assets/chat/state.js");
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "__Test_CachePeer", participantId: "__Test_CachePeer", participantName: "__Test_CachePeer" });
    for (let index = 0; index < 250; index++) await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_CachePeer", text: `__Test_page ${index}\n${"Filler line for height.\n".repeat(3)}` });
    // The server hands back only the newest window plus a pagination cursor.
    const opened = await api(origin, `/rooms/${room.id}`);
    expect(opened.messages).toHaveLength(100);
    expect(opened.hasMore).toBe(true);
    expect(typeof opened.nextBeforeSeq).toBe("number");
    // A fresh profile (empty IndexedDB) joins and renders just that window.
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_CacheReader");
    await page.evaluate(async ({ url, id }: { url: string; id: string }) => { const { app } = await import(url); await app.joinRoom(id, "__Test_CacheReader"); }, { url: "/assets/chat/state.js", id: room.id });
    await page.locator("#chatView").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelectorAll("#msgList .msg").length >= 50);
    const initial = await page.evaluate(async (url: string) => (await import(url)).app.state.room.messages.length, "/assets/chat/state.js");
    expect(initial).toBeLessThanOrEqual(100);
    // Copy must not overwrite the ID span with "undefined".
    await page.locator("#btnCopyId").click();
    await page.waitForTimeout(1400);
    expect(await page.locator("#roomIdShort").textContent()).toBe(room.id.slice(0, 8));
    // Scrolling to the top pages older history in without teleporting the viewport. The
    // reader reaches the top with real input, which is what ends following the bottom.
    // The page answers fast, yet the loading pill must stay for the minimum and must
    // not move the rows it covers.
    await page.route("**/history?**", async (route: any) => { await new Promise((resolve) => setTimeout(resolve, 20)); return route.continue(); });
    await page.evaluate(() => {
      const list = document.querySelector<HTMLElement>("#msgList")!;
      const target = Array.from(list.querySelectorAll<HTMLElement>("[data-msg-id]"))[3];
      const probe: any = { id: target?.dataset.msgId ?? "", first: 0, gone: 0, top: 0, bottom: 0, anchorHeight: -1, position: "" };
      (window as any).__historyProbe = probe;
      const rowTop = () => {
        const row = probe.id ? document.querySelector<HTMLElement>(`#msgList [data-msg-id="${CSS.escape(probe.id)}"]`) : null;
        return row?.getBoundingClientRect().top ?? 0;
      };
      new MutationObserver(() => {
        const pill = document.querySelector("#msgList .history-loading");
        const anchor = document.querySelector<HTMLElement>("#msgList .history-anchor");
        if (pill && !probe.first) {
          probe.first = performance.now();
          probe.top = rowTop();
          probe.anchorHeight = anchor?.getBoundingClientRect().height ?? -1;
          probe.position = anchor ? getComputedStyle(anchor).position : "";
        }
        if (!pill && probe.first && !probe.gone) {
          probe.gone = performance.now();
          probe.bottom = rowTop();
        }
      }).observe(list, { childList: true, subtree: true });
    });
    const threadBox = await page.locator("#thread").boundingBox();
    await page.mouse.move(threadBox!.x + threadBox!.width / 2, threadBox!.y + threadBox!.height / 2);
    await page.mouse.wheel(0, -20000);
    await page.waitForFunction(() => document.querySelectorAll("#msgList [data-msg-id]").length > 100);
    await page.waitForFunction(() => ((window as any).__historyProbe?.gone ?? 0) > 0);
    const probe = await page.evaluate(() => (window as any).__historyProbe);
    expect(probe.first).toBeGreaterThan(0);
    expect(probe.gone - probe.first).toBeGreaterThanOrEqual(140);
    expect(probe.anchorHeight).toBe(0);
    expect(probe.position).toBe("sticky");
    expect(Math.abs(probe.bottom - probe.top)).toBeLessThanOrEqual(1);
    await page.unroute("**/history?**");
    const after = await page.evaluate(() => { const t = document.querySelector<HTMLElement>("#thread")!; return { scrollTop: t.scrollTop, rows: document.querySelectorAll("#msgList [data-msg-id]").length }; });
    expect(after.scrollTop).toBeGreaterThan(0);
    expect(after.rows).toBeGreaterThan(100);
    // Let the debounced snapshot land, then prove a reopen renders from cache
    // before the (deliberately delayed) room list round trip completes.
    await page.waitForTimeout(1200);
    await page.route("**/rooms*", async (route: any) => { await new Promise((resolve) => setTimeout(resolve, 1500)); return route.continue(); });
    await page.reload();
    await page.locator("#chatView").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelectorAll("#msgList .msg").length > 0, undefined, { timeout: 900 });
    const cached = await page.evaluate(async (url: string) => (await import(url)).app.state.room.messages.length, "/assets/chat/state.js");
    expect(cached).toBeGreaterThan(100);
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 90000);

test.skipIf(!browserModule)("the snapshot keeps confirmed rows while optimistic and legacy pending rows stay out", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-cache-pending-"));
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
    await page.locator("#inName").fill("__Test_PendingOwner");
    await page.locator("#inRoomName").fill("__Test_PendingCache");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    await page.locator("#msgInput").fill("__Test_confirmed");
    await page.locator("#btnSend").click();
    const confirmed = page.locator('#msgList [data-msg-id]:not([data-msg-id^="pending-"])').filter({ hasText: "__Test_confirmed" }).last();
    await confirmed.waitFor();
    const confirmedId = (await confirmed.getAttribute("data-msg-id"))!;
    const roomId = await page.evaluate(async (url: string) => (await import(url)).app.state.room.id, "/assets/chat/state.js");
    const written = await page.evaluate(async ({ url, roomId, confirmedId }: { url: string; roomId: string; confirmedId: string }) => {
      const { app } = await import(url);
      const room = app.state.room;
      const optimistic = { id: "pending-live", roomId, text: "__Test_live_pending", senderId: "pending", senderSessionID: app.LS.sessionID, createdAt: Date.now() + 1, pending: true, clientMessageID: "live" };
      const read = () => new Promise<any>((resolve) => {
        const request = indexedDB.open("chat-room-history", 1);
        request.onsuccess = () => {
          const db = request.result;
          const get = db.transaction("rooms", "readonly").objectStore("rooms").get(roomId);
          get.onsuccess = () => { db.close(); resolve(get.result); };
          get.onerror = () => { db.close(); resolve(null); };
        };
        request.onerror = () => resolve(null);
      });
      const baseline = Number((await read())?.savedAt || 0);
      room.messages.push(optimistic);
      app.cacheRoomSoon(roomId);
      // A post-injection write must prove the confirmed row is present; a missing
      // or stale record cannot pass.
      const deadline = Date.now() + 10000;
      let record = await read();
      while (Date.now() < deadline && !((record?.room?.messages || []).some((message: any) => message.id === confirmedId) && Number(record?.savedAt || 0) > baseline)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        record = await read();
      }
      if (!record?.room) return { persisted: false, ids: [], liveInMemory: false, legacyWritten: false };
      // Write a record an older client could have left behind, then read it back.
      const legacy = { id: "pending-legacy", roomId, text: "__Test_legacy_pending", senderId: "pending", senderSessionID: app.LS.sessionID, createdAt: Date.now() + 2, pending: true, clientMessageID: "legacy" };
      await new Promise<void>((resolve) => {
        const request = indexedDB.open("chat-room-history", 1);
        request.onsuccess = () => {
          const db = request.result, tx = db.transaction("rooms", "readwrite");
          tx.objectStore("rooms").put({ ...record, room: { ...record.room, messages: [...record.room.messages, legacy] } });
          tx.oncomplete = tx.onerror = () => { db.close(); resolve(); };
        };
        request.onerror = () => resolve();
      });
      const afterLegacy = await read();
      return {
        persisted: true,
        ids: (record.room.messages || []).map((message: any) => message.id),
        liveInMemory: room.messages.some((message: any) => message.id === "pending-live"),
        legacyWritten: (afterLegacy?.room?.messages || []).some((message: any) => message.id === "pending-legacy"),
      };
    }, { url: "/assets/chat/state.js", roomId, confirmedId });
    expect(written.persisted).toBe(true);
    expect(written.liveInMemory).toBe(true);
    expect(written.ids).toContain(confirmedId);
    expect(written.ids).not.toContain("pending-live");
    expect(written.legacyWritten).toBe(true);
    await page.route(/\/rooms(?:\?|\/)/, (route: any) => route.abort());
    await page.route(/\/inbox(?:\?|$)/, (route: any) => route.abort());
    await page.reload();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const restored = await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      return { ids: app.state.room.messages.map((message: any) => message.id), text: document.querySelector("#msgList")?.textContent || "" };
    }, "/assets/chat/state.js");
    expect(restored.ids).toContain(confirmedId);
    expect(restored.ids).not.toContain("pending-live");
    expect(restored.ids).not.toContain("pending-legacy");
    expect(restored.text).toContain("__Test_confirmed");
    expect(restored.text).not.toContain("__Test_live_pending");
    expect(restored.text).not.toContain("__Test_legacy_pending");
    // A debounced write that loses its room must not recreate the removed cache row.
    await page.evaluate(async ({ url, cacheUrl, roomId }: { url: string; cacheUrl: string; roomId: string }) => {
      const { app } = await import(url);
      app.cacheRoomSoon(roomId);
      app.state.rooms.delete(roomId);
      await (await import(cacheUrl)).deleteCachedRoom(roomId);
    }, { url: "/assets/chat/state.js", cacheUrl: "/assets/chat/message-cache.js", roomId });
    await page.waitForTimeout(1200); // negative control: let the 800ms debounce fire
    const resurrected = await page.evaluate(async (roomId: string) => {
      const record = await new Promise<any>((resolve) => {
        const request = indexedDB.open("chat-room-history", 1);
        request.onsuccess = () => {
          const db = request.result;
          const get = db.transaction("rooms", "readonly").objectStore("rooms").get(roomId);
          get.onsuccess = () => { db.close(); resolve(get.result); };
          get.onerror = () => { db.close(); resolve(null); };
        };
        request.onerror = () => resolve(null);
      });
      return Boolean(record);
    }, roomId);
    expect(resurrected).toBe(false);
  } finally { await browser?.close(); server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); await rm(stateDir, { recursive: true, force: true }); }
}, 60000);

async function api(origin: string, route: string, method = "GET", body?: unknown) {
  const response = await fetch(`${origin}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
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
