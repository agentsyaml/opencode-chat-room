/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-receipts-incoming-local-token";
const receiverOwnerID = "f6b1c4d2-2b4a-4f1e-9c3d-5a7e8b9c0d1e";

test.skipIf(!browserModule)("an incoming agent message becomes all-read only when every other member really read it", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-receipts-incoming-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, serviceWorkers: "block" });
    const page = await context.newPage();
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("Host");
    await page.locator("#inRoomName").fill("__Test_IncomingReceipts");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      return { id: app.state.room.id, sessionID: app.LS.sessionID };
    }, "/assets/chat/state.js");

    // This fixture writes and renders receipts explicitly. Intercept browser
    // traffic before the message exists, including during automatic restore.
    await page.route(`${origin}/rooms/${room.id}/receipts**`, (route: import("playwright").Route) =>
      route.fulfill({ json: { receipts: [], acceptedIDs: [] } }));

    // A second human and an agent join, so the author is only one of three members.
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "twin-human", participantId: "Twin", participantName: "Twin" });
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "agent-peer", participantId: "Agent", participantName: "Agent", protocol: "v2", receiverOwnerID });
    const sent = await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "agent-peer", text: "Incoming receipt target" });
    const messageID = sent.messages.at(-1).id as string;

    // Reload with the roster and traffic already in place, then stop polling.
    await page.reload();
    await openRoom(page, room.id);
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      app.stopPolling();
      clearTimeout(app.state.memberRefreshTimer);
      clearTimeout(app.state.receiptRefreshTimer);
      await app.loadManageableMembers();
    }, "/assets/chat/state.js");
    await page.waitForFunction(async (url: string) => {
      const { app } = await import(url);
      return (app.state.memberSessions.get(app.state.room?.id) || []).length >= 3;
    }, "/assets/chat/state.js");
    const members = await api(origin, `/rooms/${room.id}/members`);
    const host = members.find((member: any) => member.sessionID === room.sessionID);
    const twin = members.find((member: any) => member.sessionID === "twin-human");
    const agent = members.find((member: any) => member.sessionID === "agent-peer");
    expect(agent.type).toBe("agent");

    const row = page.locator(`#msgList [data-msg-id="${messageID}"]`);
    await row.waitFor();
    const button = row.locator(".message-readers");

    // No receipt data for this id yet: an incoming bubble stays hidden rather
    // than claiming a fake all-read state.
    await page.evaluate(async ({ url, roomId }: any) => {
      const { app } = await import(url);
      app.state.receipts.clear();
      app.renderReceiptData(roomId, []);
    }, { url: "/assets/chat/state.js", roomId: room.id });
    expect(await button.isVisible()).toBe(false);
    expect(await button.getAttribute("data-reader-state")).toBe("unknown");

    // One of two eligible members read: a number, never the check.
    await api(origin, `/rooms/${room.id}/receipts`, "POST", { sessionID: "twin-human", membershipID: twin.membershipID, messageIDs: [messageID], evidence: "displayed" });
    const partial = await renderReceipts(page, origin, room.id);
    expect(partial.receipts.find((receipt: { messageID: string }) => receipt.messageID === messageID)
      ?.readers.map((reader: { sessionID: string }) => reader.sessionID)).toEqual(["twin-human"]);
    expect(await button.isVisible()).toBe(true);
    expect(await button.textContent()).toBe("1");
    expect(await button.getAttribute("data-reader-state")).toBe("read");
    expect(await button.locator("svg.message-read-check").count()).toBe(0);
    await button.click();
    expect(await page.locator("#readerCount").textContent()).toBe("Read by 1");
    expect(await page.locator("#readerList li").count()).toBe(1);
    expect(await page.locator('#readerList [data-reader-session-id="twin-human"]').count()).toBe(1);
    expect(await page.locator('#readerList [data-reader-session-id="agent-peer"]').count()).toBe(0);

    // The author's own receipt cannot be counted as someone else reading it.
    await api(origin, `/rooms/${room.id}/receipts`, "POST", { sessionID: "agent-peer", membershipID: agent.membershipID, messageIDs: [messageID], evidence: "context", receiverOwnerID });
    await renderReceipts(page, origin, room.id);
    expect(await button.textContent()).toBe("1");
    expect(await button.getAttribute("data-reader-state")).toBe("read");
    expect(await page.locator('#readerList [data-reader-session-id="agent-peer"]').count()).toBe(0);

    // A known non-human/agent row (test-only fixture) is not a reader type the
    // check waits for: it must not keep the badge grey once real members read.
    await page.evaluate(async ({ url, roomId }: any) => {
      const { app } = await import(url);
      app.state.memberSessions.set(roomId, [...(app.state.memberSessions.get(roomId) || []), { sessionID: "channel-account", name: "Channel Account", type: "channel" }]);
    }, { url: "/assets/chat/state.js", roomId: room.id });
    await renderReceipts(page, origin, room.id);
    expect(await button.getAttribute("data-reader-state")).toBe("read");
    expect(await button.textContent()).toBe("1");

    // The remaining human/agent member reads: the check is correct even though
    // the agent author never read its own message and the channel row never can.
    await api(origin, `/rooms/${room.id}/receipts`, "POST", { sessionID: room.sessionID, membershipID: host.membershipID, messageIDs: [messageID], evidence: "displayed" });
    await renderReceipts(page, origin, room.id);
    expect(await button.getAttribute("data-reader-state")).toBe("all");
    expect(await button.textContent()).toBe("");
    expect(await button.locator("svg.message-read-check").count()).toBe(1);
    expect(await button.getAttribute("aria-label")).toBe("Everyone has read this message");
    expect(await page.locator("#readerList li").count()).toBe(2);
    expect(await page.locator('#readerList [data-reader-session-id="agent-peer"]').count()).toBe(0);

    // A legacy member with no type is a real member and still required: ignore
    // it and an otherwise partial roster would falsely turn green.
    await page.evaluate(async ({ url, roomId }: any) => {
      const { app } = await import(url);
      app.state.memberSessions.set(roomId, [...(app.state.memberSessions.get(roomId) || []), { sessionID: "legacy-member", name: "Legacy" }]);
    }, { url: "/assets/chat/state.js", roomId: room.id });
    await renderReceipts(page, origin, room.id);
    expect(await button.getAttribute("data-reader-state")).toBe("read");
    expect(await button.textContent()).toBe("2");
    await page.evaluate(async ({ url, roomId }: any) => {
      const { app } = await import(url);
      const members = app.state.memberSessions.get(roomId) || [];
      app.state.memberSessions.set(roomId, members.filter((member: any) => member.sessionID !== "legacy-member"));
    }, { url: "/assets/chat/state.js", roomId: room.id });
    await renderReceipts(page, origin, room.id);
    expect(await button.getAttribute("data-reader-state")).toBe("all");
    await page.keyboard.press("Escape");
    await page.locator("#readerPanel").waitFor({ state: "hidden" });
    await context.close();
  } finally {
    await browser?.close(); server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
    await rm(stateDir, { recursive: true, force: true });
  }
}, 90000);

async function renderReceipts(page: any, origin: string, roomId: string) {
  const result = await api(origin, `/rooms/${roomId}/receipts`);
  await page.evaluate(async ({ url, id, receipts }: any) => {
    const { app } = await import(url);
    app.renderReceiptData(id, receipts);
  }, { url: "/assets/chat/state.js", id: roomId, receipts: result.receipts });
  return result;
}

async function openRoom(page: any, roomId: string) {
  await page.locator(`#roomListChat [data-room-id="${roomId}"]`).waitFor();
  await page.locator(`#roomListChat [data-room-id="${roomId}"]`).click();
  await page.waitForFunction((id: string) => document.querySelector("#btnCopyId")?.getAttribute("title")?.endsWith(id), roomId);
}

async function api(origin: string, route: string, method = "GET", body?: unknown) {
  const response = await fetch(`${origin}${route}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${route} failed (${response.status})`);
  return response.json();
}

function isolatedEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(stateDir, "home"), XDG_STATE_HOME: path.join(stateDir, "state"), XDG_CONFIG_HOME: path.join(stateDir, "config"), CHAT_ROOM_STATE_DIR: stateDir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}

async function unusedPort() {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a port");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return address.port;
}

async function waitForServer(origin: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`${origin}/chat`)).ok) return; } catch { /* Server is starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Local chat server did not start");
}
