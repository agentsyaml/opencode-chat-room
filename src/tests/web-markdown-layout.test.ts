/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-markdown-layout-token";
const longToken = "averylongunbrokenwordthatmustwrapinsidethebubblewithoutwideningthepage";
const longLine = `const veryLongLine = "${"segment-".repeat(16)}end";`;
const reminderText = "Standup reminder: review the renderer rhythm, the table scroll frame, and the event-row hierarchy before the release window closes.";
const feishuNotice = "[Feishu feishu-main] message_id=om_x100 room_id=oc_abc open_id=ou_alice: Permission list: im:chat.members:read granted, im:chat:read granted, im:message:readonly granted, im:resource granted, im:message granted. ".repeat(3);
const longNotice = "**Release checklist**\n\n- Verify the renderer rhythm\n- Check the table frame\n- Confirm the event-row hierarchy\n- Review the date ordering and muted timestamp before the release window closes.";
const CONTENT = [
  "# Release review",
  "",
  `A long [reference page](https://example.invalid/docs/reference/components/markdown/rendering/very-long-path) and a long token ${longToken}.`,
  "",
  "> Quoted guidance with **emphasis** and `inline code`.",
  "",
  "## Checklist",
  "",
  "- [x] headings",
  "- [ ] tables",
  "  - nested list item",
  "",
  "### Table",
  "",
  "| MarkdownRenderingComponent | RequestedVisualBehavior | VerificationSurface | DesktopReadingWidth | MobileReadingWidth | NotesForReviewers |",
  "| --- | --- | --- | --- | --- | --- |",
  "| Headings | Clear hierarchy | Browser test | 1440 | 390 | Checked |",
  "| Tables | Scroll inside frame | Browser test | 1440 | 390 | Checked |",
  "",
  "```ts",
  longLine,
  "export function render(value: string) { return value; }",
  "```",
].join("\n");

test.skipIf(!browserModule)("markdown rhythm and room notices hold at desktop and phone widths", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-markdown-layout-"));
  const artifactDir = process.env.CHAT_UI_SCREENSHOT_DIR || stateDir;
  await mkdir(artifactDir, { recursive: true });
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], {
    cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore",
  });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error: Error) => pageErrors.push(String(error)));
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("Markdown tester");
    await page.locator("#inRoomName").fill("__Test_MarkdownLayout");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const roomId = await page.evaluate(async (modulePath: string) => (await import(modulePath)).app.state.room.id, "/assets/chat/state.js");
    const sessionID = await page.evaluate(async (modulePath: string) => (await import(modulePath)).app.LS.sessionID, "/assets/chat/state.js");
    await page.evaluate(async (modulePath: string) => (await import(modulePath)).app.stopPolling(), "/assets/chat/state.js");
    await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID, text: CONTENT });
    await api(origin, `/rooms/${roomId}/join`, "POST", {
      sessionID: "markdown-peer-session", participantId: "MarkdownPeer", participantName: "MarkdownPeer",
    });
    await page.evaluate(async ({ url, id, text, notice, long }: { url: string; id: string; text: string; notice: string; long: string }) => {
      const { app } = await import(url), updated = await app.api(`/rooms/${encodeURIComponent(id)}`);
      let createdAt = (updated.messages.at(-1)?.createdAt ?? Date.now()) + 1;
      updated.messages.push({ id: "reminder:layout-test", roomId: id, senderId: "system", text, createdAt });
      createdAt += 1;
      updated.messages.push({ id: "relay:layout-test", roomId: id, senderId: "system", text: notice, createdAt });
      createdAt += 1;
      updated.messages.push({ id: "notice:layout-test", roomId: id, senderId: "system", text: "A short room notice", createdAt });
      createdAt += 1;
      updated.messages.push({ id: "long-notice:layout-test", roomId: id, senderId: "system", text: long, createdAt });
      app.state.room = updated;
      app.rerenderMessages();
    }, { url: "/assets/chat/state.js", id: roomId, text: reminderText, notice: feishuNotice, long: longNotice });

    const message = page.locator("#msgList .msg-text").last();
    await message.locator("h1").waitFor();
    await message.locator(".markdown-table").waitFor();
    await page.evaluate(async (modulePath: string) => (await import(modulePath)).whenShikiIdle(), "/assets/chat/shiki.js");

    const typography = await message.evaluate((root: HTMLElement) => {
      const size = (selector: string) => parseFloat(getComputedStyle(root.querySelector(selector)!).fontSize);
      const quote = root.querySelector("blockquote")!;
      const code = root.querySelector(":not(pre) > code")!;
      const list = root.querySelector("ul")!;
      return {
        h1: size("h1"), h2: size("h2"), paragraph: size("p"),
        h1Margin: parseFloat(getComputedStyle(root.querySelector("h1")!).marginTop),
        quoteBorder: getComputedStyle(quote).borderLeftWidth,
        quoteBackground: getComputedStyle(quote).backgroundColor,
        inlineCodeBackground: getComputedStyle(code).backgroundColor,
        inlineCodeFamily: getComputedStyle(code).fontFamily,
        listPadding: parseFloat(getComputedStyle(list).paddingLeft),
      };
    });
    expect(typography.h1).toBeGreaterThan(typography.h2);
    expect(typography.h2).toBeGreaterThan(typography.paragraph);
    expect(typography.h1Margin).toBe(0);
    expect(typography.quoteBorder).toBe("3px");
    expect(typography.quoteBackground).not.toBe("rgba(0, 0, 0, 0)");
    expect(typography.inlineCodeBackground).not.toBe("rgba(0, 0, 0, 0)");
    expect(typography.inlineCodeFamily.toLowerCase()).toContain("mono");
    expect(typography.listPadding).toBeGreaterThan(20);

    const table = message.locator(".markdown-table");
    const tableBox = await table.evaluate((node: HTMLElement) => ({
      overflowX: getComputedStyle(node).overflowX,
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
    }));
    expect(tableBox.overflowX).toBe("auto");
    expect(tableBox.scrollWidth).toBeGreaterThan(tableBox.clientWidth + 10);

    const block = message.locator(".code-block").first();
    expect(await page.locator(".msg-text .code-language").count()).toBe(0);
    const codeHead = block.locator(".code-block-head");
    expect(await codeHead.evaluate((node: Element) => getComputedStyle(node).opacity)).toBe("0");
    await block.hover();
    expect(await codeHead.evaluate((node: Element) => getComputedStyle(node).opacity)).toBe("1");
    expect(await block.locator(".code-toolbar button").count()).toBe(2);
    const codeScroll = await block.locator("pre").evaluate((node: HTMLElement) => ({
      scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
    }));
    expect(codeScroll.scrollWidth).toBeGreaterThan(codeScroll.clientWidth + 10);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { (window as any).__copiedMarkdownCode = value; } } });
    });
    await block.hover();
    await block.locator(".code-copy-button").click();
    await page.waitForFunction(() => typeof (window as any).__copiedMarkdownCode === "string");
    expect(await page.evaluate(() => (window as any).__copiedMarkdownCode)).toContain("veryLongLine");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

    const join = page.locator('#msgList li.sys[data-kind="join"]').last();
    await join.waitFor();
    const joinEvent = await join.evaluate((row: HTMLElement) => {
      const event = row.querySelector<HTMLElement>(".sys-event")!;
      const time = row.querySelector<HTMLTimeElement>(".sys-time")!;
      const timeBox = time.getBoundingClientRect();
      const textBox = event.querySelector<HTMLElement>(".sys-text")!.getBoundingClientRect();
      return {
        role: event.getAttribute("role"),
        background: getComputedStyle(event).backgroundColor,
        border: getComputedStyle(event).borderTopColor,
        iconHidden: event.querySelector("svg")?.getAttribute("aria-hidden"),
        iconWidth: event.querySelector("svg")?.getBoundingClientRect().width || 0,
        text: event.querySelector(".sys-text")?.textContent,
        time: time.textContent,
        dateTime: time.dateTime,
        timeCenterGap: Math.abs((timeBox.top + timeBox.bottom) / 2 - (textBox.top + textBox.bottom) / 2),
        timeFontSize: getComputedStyle(time).fontSize,
        textFontSize: getComputedStyle(event.querySelector<HTMLElement>(".sys-text")!).fontSize,
        fits: event.getBoundingClientRect().right <= innerWidth + 1 && event.getBoundingClientRect().left >= -1,
      };
    });
    expect(joinEvent.role).toBe("note");
    expect(joinEvent.background).not.toBe("rgba(0, 0, 0, 0)");
    expect(joinEvent.border).not.toBe("rgba(0, 0, 0, 0)");
    expect(joinEvent.iconHidden).toBe("true");
    expect(joinEvent.iconWidth).toBeGreaterThan(6);
    expect(joinEvent.text?.trim()).toBe("MarkdownPeer joined the room");
    expect(joinEvent.time).toBeTruthy();
    expect(joinEvent.dateTime).toBeTruthy();
    expect(joinEvent.timeCenterGap).toBeLessThan(1.5);
    expect(joinEvent.timeFontSize).toBe("11px");
    expect(joinEvent.textFontSize).toBe("12.5px");
    expect(joinEvent.fits).toBe(true);

    const reminder = page.locator('#msgList li.sys[data-kind="reminder"]').last();
    await reminder.waitFor();
    const reminderEvent = await reminder.evaluate((row: HTMLElement) => {
      const event = row.querySelector<HTMLElement>(".sys-event")!;
      const box = event.getBoundingClientRect();
      return {
        text: event.querySelector(".sys-text")?.textContent,
        height: box.height,
        fits: box.right <= innerWidth + 1 && box.left >= -1,
        wraps: (event.querySelector(".sys-text") as HTMLElement).scrollWidth <= (event.querySelector(".sys-text") as HTMLElement).clientWidth + 1,
      };
    });
    expect(reminderEvent.text?.trim()).toBe(reminderText);
    expect(reminderEvent.height).toBeGreaterThan(30);
    expect(reminderEvent.fits).toBe(true);
    expect(reminderEvent.wraps).toBe(true);

    const notice = page.locator('#msgList li.sys[data-kind="relay"]').last();
    await notice.waitFor();
    const noticeEvent = await notice.evaluate((row: HTMLElement) => {
      const event = row.querySelector<HTMLElement>(".sys-event")!;
      const style = getComputedStyle(event), box = event.getBoundingClientRect();
      const list = document.querySelector<HTMLElement>("#msgList")!.getBoundingClientRect();
      const time = event.querySelector<HTMLElement>(".sys-time")!;
      const icon = event.querySelector<HTMLElement>(".sys-icon")!;
      return {
        radius: parseFloat(style.borderTopLeftRadius),
        background: style.backgroundColor,
        textAlign: style.textAlign,
        leftGap: box.left - list.left,
        width: box.width,
        fits: box.right <= innerWidth + 1 && box.left >= -1,
        wraps: (event.querySelector(".sys-text") as HTMLElement).scrollWidth <= (event.querySelector(".sys-text") as HTMLElement).clientWidth + 1,
        timeFirst: time.getBoundingClientRect().left < icon.getBoundingClientRect().left,
        timeMuted: parseFloat(getComputedStyle(time).opacity) < 1,
        timeText: time.textContent,
      };
    });
    expect(noticeEvent.radius).toBeLessThanOrEqual(16);
    expect(noticeEvent.background).not.toBe("rgba(0, 0, 0, 0)");
    expect(noticeEvent.textAlign).toBe("left");
    expect(noticeEvent.leftGap).toBeLessThan(40);
    expect(noticeEvent.width).toBeLessThan(800);
    expect(noticeEvent.fits).toBe(true);
    expect(noticeEvent.wraps).toBe(true);
    expect(noticeEvent.timeFirst).toBe(true);
    expect(noticeEvent.timeMuted).toBe(true);
    expect(noticeEvent.timeText).toBeTruthy();

    const shortNotice = await page.locator('#msgList li.sys[data-kind="notice"]').filter({ hasText: "A short room notice" }).last().evaluate((row: HTMLElement) => {
      const event = row.querySelector<HTMLElement>(".sys-event")!;
      const time = row.querySelector<HTMLElement>(".sys-time")!;
      const icon = row.querySelector<HTMLElement>(".sys-icon")!;
      return {
        radius: parseFloat(getComputedStyle(event).borderTopLeftRadius),
        textAlign: getComputedStyle(event).textAlign,
        timeFirst: time.getBoundingClientRect().left < icon.getBoundingClientRect().left,
        timeMuted: parseFloat(getComputedStyle(time).opacity) < 1,
        iconBackground: getComputedStyle(icon).backgroundColor,
        iconBorder: getComputedStyle(icon).borderTopWidth,
        iconPointer: getComputedStyle(icon).pointerEvents,
      };
    });
    expect(shortNotice.radius).toBeGreaterThan(100);
    expect(shortNotice.textAlign).toBe("left");
    expect(shortNotice.timeFirst).toBe(true);
    expect(shortNotice.timeMuted).toBe(true);
    // The glyph is decorative: no chip fill, border, or hit target.
    expect(shortNotice.iconBackground).toBe("rgba(0, 0, 0, 0)");
    expect(shortNotice.iconBorder).toBe("0px");
    expect(shortNotice.iconPointer).toBe("none");

    await page.waitForFunction(() => Boolean(document.querySelector('#msgList li.sys[data-long="true"]')));
    const longNoticeShape = await page.locator('#msgList li.sys[data-kind="notice"]').filter({ hasText: "Release checklist" }).last().evaluate((row: HTMLElement) => {
      const event = row.querySelector<HTMLElement>(".sys-event")!;
      const time = row.querySelector<HTMLElement>(".sys-time")!;
      const icon = row.querySelector<HTMLElement>(".sys-icon")!;
      const text = row.querySelector<HTMLElement>(".sys-text")!;
      const rect = event.getBoundingClientRect();
      return {
        long: row.dataset.long,
        radius: parseFloat(getComputedStyle(event).borderTopLeftRadius),
        textAlign: getComputedStyle(event).textAlign,
        strong: Boolean(text.querySelector("strong")),
        list: Boolean(text.querySelector("ul")),
        timeFirst: time.getBoundingClientRect().left < icon.getBoundingClientRect().left,
        timeMuted: parseFloat(getComputedStyle(time).opacity) < 1,
        timeTopGap: Math.abs(time.getBoundingClientRect().top - text.getBoundingClientRect().top),
        timeFontSize: getComputedStyle(time).fontSize,
        textFontSize: getComputedStyle(text).fontSize,
        fits: rect.left >= 0 && rect.right <= innerWidth,
      };
    });
    expect(longNoticeShape.long).toBe("true");
    expect(longNoticeShape.radius).toBeLessThanOrEqual(16);
    expect(longNoticeShape.textAlign).toBe("left");
    expect(longNoticeShape.strong).toBe(true);
    expect(longNoticeShape.list).toBe(true);
    expect(longNoticeShape.timeFirst).toBe(true);
    expect(longNoticeShape.timeMuted).toBe(true);
    expect(longNoticeShape.timeTopGap).toBeLessThan(1.5);
    expect(longNoticeShape.timeFontSize).toBe("11px");
    expect(longNoticeShape.textFontSize).toBe("12.5px");
    expect(longNoticeShape.fits).toBe(true);
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      app.cancelThreadScrollAnimation?.();
      document.querySelector<HTMLElement>("#thread")!.scrollTop = 0;
    }, "/assets/chat/state.js");
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(artifactDir, "markdown-layout-desktop-1440.png") });
    await message.screenshot({ path: path.join(artifactDir, "markdown-message-desktop.png") });
    await page.evaluate(() => { const thread = document.querySelector<HTMLElement>("#thread")!; thread.scrollTop = thread.scrollHeight; });
    await page.screenshot({ path: path.join(artifactDir, "markdown-layout-desktop-events.png") });

    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mobile = await mobileContext.newPage();
    const mobileErrors: string[] = [];
    mobile.on("pageerror", (error: Error) => mobileErrors.push(String(error)));
    await mobile.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await mobile.goto(`${origin}/chat`);
    await mobile.locator("#inName").fill("Phone reader");
    await mobile.locator("#inRoomId").fill(roomId);
    await mobile.locator("#btnJoin").click();
    await mobile.locator("#chatView").waitFor({ state: "visible" });
    const mobileMessage = mobile.locator("#msgList .msg-text").first();
    await mobileMessage.locator("h1").waitFor();
    await mobileMessage.locator(".markdown-table").waitFor();
    await mobileMessage.scrollIntoViewIfNeeded();
    const mobileLayout = await mobile.evaluate(() => {
      const table = document.querySelector<HTMLElement>("#msgList .markdown-table")!;
      const block = document.querySelector<HTMLElement>("#msgList .code-block")!;
      const event = document.querySelector<HTMLElement>("#msgList .sys-event")!;
      return {
        pageOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        tableScrolls: table.scrollWidth > table.clientWidth + 10,
        headerVisible: getComputedStyle(block.querySelector<HTMLElement>(".code-block-head")!).opacity === "1",
        codeLabels: block.querySelectorAll(".code-language").length,
        codeTopPadding: parseFloat(getComputedStyle(block.querySelector<HTMLElement>("pre")!).paddingTop),
        eventFits: event.getBoundingClientRect().right <= innerWidth + 1,
        eventText: event.querySelector(".sys-text")?.textContent,
      };
    });
    expect(mobileLayout.pageOverflow).toBe(false);
    expect(mobileLayout.tableScrolls).toBe(true);
    expect(mobileLayout.headerVisible).toBe(true);
    expect(mobileLayout.codeLabels).toBe(0);
    expect(mobileLayout.codeTopPadding).toBe(11);
    expect(mobileLayout.eventFits).toBe(true);
    expect(mobileLayout.eventText.trim()).toBe("MarkdownPeer joined the room");
    await mobileMessage.screenshot({ path: path.join(artifactDir, "markdown-message-mobile.png") });
    await mobile.evaluate(() => { const thread = document.querySelector<HTMLElement>("#thread")!; thread.scrollTop = thread.scrollHeight; });
    await mobile.screenshot({ path: path.join(artifactDir, "markdown-layout-mobile-events.png") });
    expect(mobileErrors).toEqual([]);
    await mobileContext.close();

    expect(pageErrors).toEqual([]);
    await context.close();
  } finally {
    await browser?.close();
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await stopped;
    await rm(stateDir, { recursive: true, force: true });
  }
}, 180000);

async function api(origin: string, route: string, method = "GET", body?: unknown) {
  const response = await fetch(`${origin}${route}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${route} failed (${response.status})`);
  return response.json();
}

function isolatedEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return {
    ...env, HOME: path.join(stateDir, "home"), XDG_STATE_HOME: path.join(stateDir, "state"),
    XDG_CONFIG_HOME: path.join(stateDir, "config"), CHAT_ROOM_STATE_DIR: stateDir,
    CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token,
  };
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
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Local chat server did not start");
}
