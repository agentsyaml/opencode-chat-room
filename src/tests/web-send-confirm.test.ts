/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-send-confirm-test-token";

// A confirmed send keeps its optimistic bubble: the same node loses its pending
// style instead of re-entering the list. Correlation is exact (the server's
// sentMessageID, or the retry key on the sender's own poll echo), never the body.
test.skipIf(!browserModule)("a confirmed send keeps its bubble node and scroll position", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-send-confirm-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    page.setDefaultTimeout(20000);
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_ConfirmOwner");
    await page.locator("#inRoomName").fill("__Test_SendConfirm");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const room = await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      return { id: app.state.room.id };
    }, "/assets/chat/state.js");
    await api(origin, `/rooms/${room.id}/join`, "POST", { sessionID: "__Test_ConfirmPeer", participantId: "__Test_ConfirmPeer", participantName: "__Test_ConfirmPeer" });
    // Enough history that the thread scrolls and a jump would show.
    for (let index = 0; index < 30; index++) {
      await api(origin, `/rooms/${room.id}/messages`, "POST", { sessionID: "__Test_ConfirmPeer", text: `__Test_filler_${String(index).padStart(2, "0")}` });
    }
    await page.locator("#msgList").getByText("__Test_filler_29").waitFor();

    let active: Blocker | null = null, mode: "before" | "after" | "abort" = "before";
    await page.route("**/rooms/*/messages", async (route: any) => {
      if (route.request().method() !== "POST") return route.continue();
      const blocker = active;
      if (!blocker) return route.continue();
      blocker.reached();
      if (mode === "before") { await blocker.wait; return route.continue(); }
      // The server has stored the message while this response is held, so polling
      // can echo it back before the HTTP send resolves.
      const response = await route.fetch();
      await blocker.wait;
      if (mode === "abort") return route.abort();
      return route.fulfill({ response });
    });

    // 1. POST path: a peer and a concurrent writer on this very session both send
    // the identical body while the send is stalled; only the stored message id may
    // confirm our row.
    active = blocker(); mode = "before";
    await fillAndSend(page, "__Test_same_body");
    await active.entered;
    await page.locator("#msgList .msg.pending").waitFor();
    const peerID = await sendPeer(origin, room.id, "__Test_same_body");
    const sessionID = await page.evaluate(async (url: string) => (await import(url)).app.LS.sessionID, "/assets/chat/state.js") as string;
    const concurrentID = await sendAs(origin, room.id, sessionID, "__Test_same_body");
    await page.waitForFunction((text: string) => [...document.querySelectorAll<HTMLElement>("#msgList .msg .msg-text")]
      .filter((node) => node.textContent?.includes(text)).length === 3, "__Test_same_body");
    expect(await page.locator("#msgList .msg.pending").count()).toBe(1);
    await page.waitForTimeout(350);
    const once = await mark(page, "#msgList .msg.pending", "a");
    active.release(); active = null;
    await page.waitForFunction(() => !document.querySelector("#msgList .msg.pending"));
    await expectKept(page, "a", once);
    const settled = await probeState(page, "a");
    expect(settled!.id).not.toBe(peerID);
    expect(settled!.id).not.toBe(concurrentID);
    const roomPayload = await api(origin, `/rooms/${room.id}`, "GET") as { messages: Array<{ id: string }> };
    expect(roomPayload.messages.some((message) => message.id === settled!.id)).toBe(true);

    // 2. Reply body + reply metadata unchanged keeps the same bubble too.
    active = blocker(); mode = "before";
    await page.locator(`#msgList [data-msg-id="${peerID}"] .message-reply`).click();
    await fillAndSend(page, "__Test_reply_body");
    await active.entered;
    await page.locator("#msgList .msg.pending").waitFor();
    await page.waitForTimeout(350);
    const reply = await mark(page, "#msgList .msg.pending", "b");
    active.release(); active = null;
    await page.waitForFunction(() => !document.querySelector("#msgList .msg.pending"));
    await expectKept(page, "b", reply);
    const stored = await page.evaluate(async ([url, id]: [string, string]) => {
      const { app } = await import(url);
      const message = app.state.room.messages.find((item: { id: string }) => item.id === id);
      return { answerTo: message?.answerToMessageID ?? "", text: message?.text ?? "" };
    }, ["/assets/chat/state.js", (await probeState(page, "b"))!.id] as [string, string]);
    expect(stored.answerTo).toBe(peerID);
    expect(stored.text).toBe("__Test_reply_body");

    // 3. The sender's own poll echo confirms the row before the response lands.
    active = blocker(); mode = "after";
    await fillAndSend(page, "__Test_echo_body");
    await active.entered;
    await page.locator("#msgList .msg.pending").waitFor();
    await page.waitForTimeout(350);
    const echoed = await mark(page, "#msgList .msg.pending", "c");
    await page.waitForFunction(() => !document.querySelector("#msgList .msg.pending"));
    await expectKept(page, "c", echoed);
    expect(await page.locator("#msgList .msg").filter({ hasText: "__Test_echo_body" }).count()).toBe(1);
    active.release(); active = null;
    await page.waitForTimeout(500);
    const keptAfterAck = await probeState(page, "c");
    expect(keptAfterAck?.same).toBe(true);
    expect(Math.abs((keptAfterAck?.scrollTop ?? 0) - echoed.scrollTop)).toBeLessThanOrEqual(1);

    // 4. A reader who scrolled away during the round trip keeps their place.
    active = blocker(); mode = "before";
    await fillAndSend(page, "__Test_scroll_body");
    await active.entered;
    await page.locator("#msgList .msg.pending").waitFor();
    await page.waitForTimeout(350);
    await mark(page, "#msgList .msg.pending", "d");
    const threadBox = (await page.locator("#thread").boundingBox())!;
    await page.mouse.move(threadBox.x + threadBox.width / 2, threadBox.y + threadBox.height / 2);
    await page.mouse.wheel(0, -250);
    await page.waitForTimeout(250);
    const parked = await threadScroll(page);
    expect(parked).toBeLessThan(await page.evaluate(() => {
      const thread = document.querySelector<HTMLElement>("#thread")!;
      return thread.scrollHeight - thread.clientHeight;
    }));
    active.release(); active = null;
    await page.waitForFunction(() => !document.querySelector("#msgList .msg.pending"));
    await page.waitForTimeout(300);
    const scrolled = await probeState(page, "d");
    expect(scrolled?.same).toBe(true);
    expect(scrolled?.pending).toBe(false);
    expect(Math.abs(await threadScroll(page) - parked)).toBeLessThanOrEqual(1);
    await page.evaluate(() => { const thread = document.querySelector<HTMLElement>("#thread")!; thread.scrollTop = thread.scrollHeight; });
    await page.waitForTimeout(200);

    // 5. A later send of the same body confirms its own row and leaves the old one.
    active = blocker(); mode = "before";
    await fillAndSend(page, "__Test_same_body");
    await active.entered;
    await page.locator("#msgList .msg.pending").waitFor();
    await page.waitForTimeout(350);
    const again = await mark(page, "#msgList .msg.pending", "e");
    active.release(); active = null;
    await page.waitForFunction(() => !document.querySelector("#msgList .msg.pending"));
    await expectKept(page, "e", again);
    const first = await probeState(page, "a");
    expect(first?.same).toBe(true);
    expect(first?.id).toBe(settled!.id);
    const sameBodyIDs = await page.evaluate((text: string) => [...document.querySelectorAll<HTMLElement>("#msgList .msg")]
      .filter((row) => row.querySelector(".msg-text")?.textContent?.includes(text)).map((row) => row.dataset.msgId), "__Test_same_body");
    expect(new Set(sameBodyIDs).size).toBe(4);

    // 6. A lost response after the echo must not mark the proven message failed.
    active = blocker(); mode = "abort";
    await fillAndSend(page, "__Test_lost_body");
    await active.entered;
    await page.locator("#msgList .msg.pending").waitFor();
    await page.waitForTimeout(350);
    await mark(page, "#msgList .msg.pending", "f");
    await page.waitForFunction(() => !document.querySelector("#msgList .msg.pending"));
    active.release(); active = null;
    await page.waitForTimeout(800);
    const lost = await probeState(page, "f");
    expect(lost?.same).toBe(true);
    expect(lost?.pending).toBe(false);
    expect(await page.locator("#msgList .msg").filter({ hasText: "__Test_lost_body" }).count()).toBe(1);
    expect(await page.locator(".failed-message").count()).toBe(0);
  } finally {
    await browser?.close();
    server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
    await rm(stateDir, { recursive: true, force: true });
  }
}, 120000);

interface Blocker { wait: Promise<void>; release: () => void; entered: Promise<void>; reached: () => void }

function blocker(): Blocker {
  let release!: () => void, reached!: () => void;
  return { wait: new Promise<void>((resolve) => { release = resolve; }),
    release: () => release(), entered: new Promise<void>((resolve) => { reached = resolve; }), reached: () => reached() };
}

interface Bubble { top: number; height: number; scrollTop: number }

async function fillAndSend(page: any, text: string) {
  await page.locator("#msgInput").fill(text);
  await page.keyboard.press("Enter");
}

async function threadScroll(page: any): Promise<number> {
  return page.evaluate(() => document.querySelector<HTMLElement>("#thread")!.scrollTop);
}

// Probe the row and its bubble node, so a replaced content node is detectable.
async function mark(page: any, selector: string, probe: string): Promise<Bubble> {
  return page.evaluate(([where, name]: [string, string]) => {
    const row = document.querySelector<HTMLElement>(where)!;
    row.dataset.probe = name;
    row.querySelector<HTMLElement>(".msg-text")!.dataset.probe = name;
    const box = row.getBoundingClientRect();
    return { top: box.top, height: box.height, scrollTop: document.querySelector<HTMLElement>("#thread")!.scrollTop };
  }, [selector, probe] as [string, string]);
}

async function probeState(page: any, probe: string) {
  return page.evaluate((name: string) => {
    const row = document.querySelector<HTMLElement>(`#msgList .msg[data-probe="${name}"]`);
    if (!row) return null;
    const id = row.dataset.msgId ?? "";
    const box = row.getBoundingClientRect();
    return {
      id, pending: row.classList.contains("pending"),
      same: row.querySelector(".msg-text")?.getAttribute("data-probe") === name,
      top: box.top, height: box.height, scrollTop: document.querySelector<HTMLElement>("#thread")!.scrollTop,
      // Reply, recall and receipts must address the confirmed id, not the placeholder.
      wired: row.querySelector<HTMLElement>(".message-reply")?.dataset.replyMessage === id
        && row.querySelector<HTMLElement>(".message-recall")?.dataset.recallMessage === id
        && row.querySelector<HTMLElement>(".message-readers")?.dataset.messageId === id,
    };
  }, probe);
}

async function expectKept(page: any, probe: string, before: Bubble) {
  const after = await probeState(page, probe);
  expect(after).not.toBeNull();
  expect(after?.same).toBe(true);
  expect(after?.pending).toBe(false);
  expect(after?.id.startsWith("pending-")).toBe(false);
  expect(after?.wired).toBe(true);
  expect(Math.abs((after?.top ?? 0) - before.top)).toBeLessThanOrEqual(1);
  expect(Math.abs((after?.height ?? 0) - before.height)).toBeLessThanOrEqual(1);
  expect(Math.abs((after?.scrollTop ?? 0) - before.scrollTop)).toBeLessThanOrEqual(1);
}

async function sendPeer(origin: string, roomId: string, text: string): Promise<string> {
  const payload = await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID: "__Test_ConfirmPeer", text }) as { messages: Array<{ id: string; text: string }> };
  return [...payload.messages].reverse().find((message) => message.text === text)!.id;
}

// A concurrent writer on the very same session, without the send's retry key.
async function sendAs(origin: string, roomId: string, sessionID: string, text: string): Promise<string> {
  const payload = await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID, text }) as { sentMessageID?: string };
  return payload.sentMessageID ?? "";
}

async function api(origin: string, route: string, method: string, body?: unknown) {
  const response = await fetch(`${origin}${route}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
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
