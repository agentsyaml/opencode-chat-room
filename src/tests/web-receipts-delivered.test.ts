/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-receipts-delivered-local-token";
const receiverOwnerID = "7d0b8f5e-1c2a-4e3f-8a9b-0c1d2e3f4a5b";
const STATE = "/assets/chat/state.js";

test.skipIf(!browserModule)("delivered evidence stays distinct from read, localizes, and moves no layout", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-receipts-delivered-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    const page = await context.newPage();
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("Delivery host");
    await page.locator("#inRoomName").fill("__Test_DeliveredReceipts");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const roomId = await page.evaluate(async (url: string) => (await import(url)).app.state.room.id, STATE);
    const hostSessionID = await page.evaluate(async (url: string) => (await import(url)).app.LS.sessionID, STATE);
    await api(origin, `/rooms/${roomId}/join`, "POST", {
      sessionID: "agent-peer", participantId: "Agent Peer", participantName: "Agent Peer",
      protocol: "v2", receiverOwnerID,
    });
    await page.locator("#msgInput").fill("Delivery target message");
    await page.locator("#btnSend").click();
    const row = page.locator('#msgList [data-msg-id]:not([data-msg-id^="pending-"])').filter({ hasText: "Delivery target message" }).last();
    await row.waitFor();
    const messageID = (await row.getAttribute("data-msg-id"))!;
    const button = row.locator(".message-readers");
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      app.stopPolling();
      clearTimeout(app.state.memberRefreshTimer);
      clearTimeout(app.state.receiptRefreshTimer);
      await app.loadManageableMembers();
    }, STATE);
    await page.waitForFunction(async (url: string) => {
      const { app } = await import(url);
      return (app.state.memberSessions.get(app.state.room?.id) || []).some((member: any) => member.sessionID === "agent-peer");
    }, STATE);

    const render = (receipt: any) => page.evaluate(async ({ url, roomId, receipt }: any) => {
      const { app } = await import(url);
      app.renderReceiptData(roomId, [receipt]);
    }, { url: STATE, roomId, receipt });
    const layout = () => row.evaluate((node: HTMLElement) => {
      const badge = node.querySelector<HTMLElement>(".message-readers")!.getBoundingClientRect();
      return { top: node.offsetTop, height: node.offsetHeight, size: [badge.width, badge.height] };
    });

    // Unknown data is not delivery evidence and never the green check.
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      app.state.receipts.clear();
      app.rerenderMessages();
    }, STATE);
    expect(await button.getAttribute("data-reader-state")).toBe("unknown");
    expect(await button.locator("svg.message-read-check").count()).toBe(0);

    // An old server that omits deliveredTo proves no delivery.
    await render({ messageID, readers: [] });
    expect(await button.getAttribute("data-reader-state")).toBe("empty");
    expect(await button.textContent()).toBe("0");

    // A delivery addressed only to the author is not evidence about anyone else.
    await render({ messageID, readers: [], deliveredTo: [{ sessionID: hostSessionID, name: "Delivery host" }] });
    expect(await button.getAttribute("data-reader-state")).toBe("empty");

    // A synthetic fixture proves the client defensively drops identities the
    // backend should not send: the viewer, a known channel account, and anyone
    // already read. A missing roster entry stays because the backend validates
    // current recipients and a stale roster must not hide one.
    await page.evaluate(async ({ url, roomId }: any) => {
      const { app } = await import(url);
      const members = app.state.memberSessions.get(roomId) || [];
      app.state.memberSessions.set(roomId, [...members, { sessionID: "channel-peer", name: "Channel Peer", type: "channel" }]);
    }, { url: STATE, roomId });
    const synthetic = {
      messageID, readers: [],
      deliveredTo: [
        { sessionID: "agent-peer", name: "Agent Peer", deliveredAt: 1 },
        { sessionID: hostSessionID, name: "Delivery host", deliveredAt: 2 },
        { sessionID: "channel-peer", name: "Channel Peer", deliveredAt: 3 },
        { sessionID: "unknown-peer", name: "Unknown Peer", deliveredAt: 4 },
      ],
    };
    await page.route(`**/rooms/${roomId}/receipts*`, async (route: any) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ receipts: [synthetic], semantics: "per-message" }) });
    });
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      await app.loadVisibleReceipts(app.state.room.id);
    }, STATE);
    await page.waitForFunction((id: string) => document.querySelector(`[data-msg-id="${id}"] .message-readers`)?.getAttribute("data-reader-state") === "delivered", messageID);
    expect(await button.getAttribute("aria-label")).toBe("Delivered to 2 agents; read not confirmed");
    await button.click();
    await page.locator("#readerPanel").waitFor({ state: "visible" });
    await page.locator('#deliveredList [data-delivered-session-id="agent-peer"]').waitFor();
    expect(await page.locator("#deliveredList li").count()).toBe(2);
    expect(await page.locator('#deliveredList [data-delivered-session-id="unknown-peer"]').count()).toBe(1);
    expect(await page.locator('#deliveredList [data-delivered-session-id="channel-peer"]').count()).toBe(0);
    expect(await page.locator(`#deliveredList [data-delivered-session-id="${hostSessionID}"]`).count()).toBe(0);
    await page.keyboard.press("Escape");
    await page.locator("#readerPanel").waitFor({ state: "hidden" });
    await page.unroute(`**/rooms/${roomId}/receipts*`);
    await page.evaluate(async ({ url, roomId }: any) => {
      const { app } = await import(url);
      app.state.memberSessions.set(roomId, (app.state.memberSessions.get(roomId) || []).filter((member: any) => member.sessionID !== "channel-peer"));
    }, { url: STATE, roomId });
    await render({ messageID, readers: [] });

    await row.scrollIntoViewIfNeeded();
    const before = await layout();
    const members = await api(origin, `/rooms/${roomId}/members`);
    const agent = members.find((member: any) => member.sessionID === "agent-peer");
    expect(agent?.membershipID).toBeTruthy();
    const deliveredWrite = await api(origin, `/rooms/${roomId}/deliveries`, "POST", {
      sessionID: "agent-peer", membershipID: agent.membershipID, receiverOwnerID, messageIDs: [messageID],
    });
    expect(deliveredWrite.acceptedIDs).toEqual([messageID]);
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      await app.loadVisibleReceipts(app.state.room.id);
    }, STATE);
    await page.waitForFunction((id: string) => document.querySelector(`[data-msg-id="${id}"] .message-readers`)?.getAttribute("data-reader-state") === "delivered", messageID);
    expect(await button.getAttribute("aria-label")).toBe("Delivered to 1 agent; read not confirmed");
    expect(await button.locator("svg.message-read-check").count()).toBe(0);
    expect(await button.textContent()).toBe("");
    const after = await layout();
    expect(after).toEqual(before);

    await button.click();
    await page.locator("#readerPanel").waitFor({ state: "visible" });
    await page.locator('#deliveredList [data-delivered-session-id="agent-peer"]').waitFor();
    expect(await page.locator("#readerCount").textContent()).toBe("No readers yet");
    expect(await page.locator("#readerList li").count()).toBe(0);
    expect(await page.locator("#deliveredList li").count()).toBe(1);
    expect(await page.locator("#deliveredCount").textContent()).toBe("Delivered to 1 agent; read not confirmed");
    expect(await page.locator("#deliveredList").getAttribute("aria-label")).toBe("Delivered to 1 agent; read not confirmed");
    expect(await page.locator('#deliveredList [data-delivered-session-id="agent-peer"]').textContent()).toContain("Read not confirmed");
    expect(await layout()).toEqual(before);
    const enHeight = await panelHeight(page);

    await page.keyboard.press("Escape");
    await page.locator("#readerPanel").waitFor({ state: "hidden" });
    await page.evaluate(async (url: string) => (await import(url)).app.setLocale("zh-CN"), STATE);
    expect(await button.getAttribute("aria-label")).toBe("已投递 1 个 Agent，尚未确认已读");
    await button.click();
    await page.locator("#readerPanel").waitFor({ state: "visible" });
    expect(await page.locator("#deliveredCount").textContent()).toBe("已投递 1 个 Agent，尚未确认已读");
    expect(await page.locator("#deliveredList").getAttribute("aria-label")).toBe("已投递 1 个 Agent，尚未确认已读");
    const zhHeight = await panelHeight(page);
    expect(Math.abs(enHeight - zhHeight)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await page.locator("#readerPanel").waitFor({ state: "hidden" });
    await page.evaluate(async (url: string) => (await import(url)).app.setLocale("en"), STATE);

    // A real read still upgrades the same member and only reads can turn the check green.
    const readWrite = await api(origin, `/rooms/${roomId}/receipts`, "POST", {
      sessionID: "agent-peer", membershipID: agent.membershipID, receiverOwnerID, messageIDs: [messageID], evidence: "displayed",
    });
    expect(readWrite.acceptedIDs).toEqual([messageID]);
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      await app.loadVisibleReceipts(app.state.room.id);
    }, STATE);
    await page.waitForFunction((id: string) => document.querySelector(`[data-msg-id="${id}"] .message-readers`)?.getAttribute("data-reader-state") === "all", messageID);
    expect(await button.locator("svg.message-read-check").count()).toBe(1);
    await button.click();
    await page.locator("#readerPanel").waitFor({ state: "visible" });
    expect(await page.locator("#readerCount").textContent()).toBe("Read by 1");
    expect(await page.locator("#readerList li").count()).toBe(1);
    expect(await page.locator("#deliveredList li").count()).toBe(0);
    await context.close();
  } finally {
    await new Promise<void>((resolve) => { server.once("exit", () => resolve()); server.kill("SIGTERM"); });
    await browser?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 60000);

function panelHeight(page: any): Promise<number> {
  return page.locator("#readerPanel").evaluate((node: HTMLElement) => node.getBoundingClientRect().height);
}

async function api(origin: string, route: string, method = "GET", body?: unknown) {
  const response = await fetch(`${origin}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${route} failed (${response.status})`);
  return response.json();
}

async function unusedPort() {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a port");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return address.port;
}

function isolatedEnv(dir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(dir, "home"), XDG_STATE_HOME: path.join(dir, "state"), XDG_CONFIG_HOME: path.join(dir, "config"), CHAT_ROOM_STATE_DIR: dir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}

async function waitForServer(origin: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`${origin}/chat`)).ok) return; } catch { /* Server is starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Local isolated chat server did not start");
}
