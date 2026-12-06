/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-palette-token";

test.skipIf(!browserModule)("Alt+Space palette searches messages, switches scope, and runs commands", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-palette-"));
  const screenshotDir = process.env.CHAT_UI_SCREENSHOT_DIR || stateDir;
  await import("node:fs/promises").then(({ mkdir }) => mkdir(screenshotDir, { recursive: true }));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, colorScheme: "light", reducedMotion: "no-preference" });
    page.setDefaultTimeout(15000);
    const pageErrors: string[] = [];
    page.on("pageerror", (error: Error) => pageErrors.push(error.message));
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_PaletteOwner");
    await page.locator("#inRoomName").fill("__Test_PaletteRoom");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const firstRoom = await page.evaluate(() => sessionStorage.getItem("chat.roomId") || "");

    await page.locator("#msgInput").fill("The lantern code is violet-orchid-42.");
    await page.locator("#btnSend").click();
    await page.locator("#msgList .msg-text").filter({ hasText: "violet-orchid-42" }).waitFor();

    // Alt+Space opens one dialog from the composer and focuses the search field.
    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("paletteInput");
    expect(await page.locator("#paletteCombo").textContent()).toContain("Ctrl + P");
    // Empty input is search: no command wall until the user types "/".
    expect(await page.locator("#paletteList .palette-command").count()).toBe(0);
    expect(await page.locator("#paletteStatus").textContent()).toBe("Search messages, or type / for commands");
    await page.locator("#paletteInput").fill("/");
    const commands = await page.locator("#paletteList .palette-command .palette-label").allTextContents();
    expect(commands).toEqual([
      "Refresh rooms", "Create room", "Settings", "Members", "Questions",
      "Announcements", "Tasks", "Reminders", "Leave room", "Jump to latest",
    ]);
    // Only the selected row advertises Enter, and Alt+number moves that selection.
    expect(await page.locator("#paletteList .palette-enter:visible").count()).toBe(1);
    await page.keyboard.press("Alt+Digit3");
    const altSelection = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll("#paletteList .palette-row")) as HTMLElement[];
      return {
        selected: rows.findIndex((row) => row.getAttribute("aria-selected") === "true"),
        visibleBadges: rows.filter((row) => {
          const badge = row.querySelector(".palette-enter") as HTMLElement | null;
          return Boolean(badge && !badge.hidden);
        }).length,
        selectedHasBadge: Boolean(rows[2]?.querySelector(".palette-enter")),
      };
    });
    expect(altSelection).toEqual({ selected: 2, visibleBadges: 1, selectedHasBadge: true });
    await page.keyboard.press("Alt+Digit1");
    expect(await page.locator("#paletteScopeLabel").textContent()).toBe("This room");
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(screenshotDir, "web-palette-desktop-commands-1280.png") });

    // Escape closes and returns focus to the composer, not to the opener button.
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.id === "msgInput");
    await page.keyboard.type("after palette");
    expect(await page.evaluate(() => (document.querySelector("#msgInput") as HTMLTextAreaElement | null)?.value)).toContain("after palette");
    await page.evaluate(() => { const input = document.querySelector("#msgInput") as HTMLTextAreaElement | null; if (input) input.value = ""; });
    await page.locator("#btnRefreshRooms").focus();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.id === "msgInput");
    expect(await page.evaluate(() => document.activeElement?.id)).not.toBe("btnRefreshRooms");

    // Ctrl+P is an equivalent opening shortcut.
    await page.keyboard.press("Control+p");
    await page.locator("#paletteDialog[open]").waitFor();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("paletteInput");
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });

    // Non-slash text is always message search, even when it matches a command name.
    await page.locator("#msgInput").fill("A foo marker for palette search.");
    await page.locator("#btnSend").click();
    await page.locator("#msgList .msg-text").filter({ hasText: "foo marker" }).waitFor();
    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    await page.locator("#paletteInput").fill("foo");
    await page.locator("#paletteList .palette-result").filter({ hasText: "foo marker" }).waitFor();
    expect(await page.locator("#paletteList .palette-command").count()).toBe(0);
    expect(await page.locator("#paletteDialog").getAttribute("data-mode")).toBe("search");
    // "settings" names a command but is still a message query with no hits.
    await page.locator("#paletteInput").fill("settings");
    await page.locator("#paletteStatus").filter({ hasText: "No messages found." }).waitFor();
    expect(await page.locator("#paletteList .palette-command").count()).toBe(0);
    // Results arrive from typing alone; Tab only changes the search scope.
    await page.locator("#paletteInput").fill("violet");
    await page.locator("#paletteList .palette-result").filter({ hasText: "violet-orchid-42" }).waitFor();
    expect(await page.locator("#paletteList .palette-command").count()).toBe(0);
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });

    // A pending search reports its state; the app.searchMessages hook is used when present.
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      (app as any).__originalSearch = app.searchMessages;
      (app as any).searchMessages = () => new Promise((resolve) => setTimeout(() => resolve([]), 450));
    }, "/assets/chat/state.js");
    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    await page.locator("#paletteInput").fill("violet");
    await page.locator("#paletteStatus").filter({ hasText: "Searching…" }).waitFor();
    await page.locator("#paletteStatus").filter({ hasText: "No messages found." }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      (app as any).searchMessages = (app as any).__originalSearch;
      delete (app as any).__originalSearch;
    }, "/assets/chat/state.js");

    // Message search shows room, sender, time, and the matching snippet.
    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    await page.locator("#paletteInput").fill("violet-orchid-42");
    const result = page.locator("#paletteList .palette-result").filter({ hasText: "violet-orchid-42" });
    await result.waitFor();
    expect(await result.count()).toBe(1);
    const meta = await result.evaluate((row: Element) => ({
      room: row.querySelector(".palette-room")?.textContent || "",
      sender: row.querySelector(".palette-sender")?.textContent || "",
      time: row.querySelector(".palette-time")?.textContent || "",
      snippet: row.querySelector(".palette-snippet")?.textContent || "",
    }));
    expect(meta.room).toBe("__Test_PaletteRoom");
    expect(meta.sender).toBe("__Test_PaletteOwner");
    expect(meta.time.length).toBeGreaterThan(0);
    expect(meta.snippet).toContain("violet-orchid-42");

    // Typing a further character keeps the current hits visible until the
    // debounce settles, and a burst of keystrokes runs only one search.
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      const original = (app as any).searchMessages;
      (app as any).__searchCalls = 0;
      (app as any).searchMessages = (...args: unknown[]) => {
        (app as any).__searchCalls += 1;
        return original.apply(app, args);
      };
    }, "/assets/chat/state.js");
    const duringTyping = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>("#paletteInput")!;
      const list = document.querySelector<HTMLElement>("#paletteList")!;
      input.value = "violet-orchid-42x";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return {
        results: list.querySelectorAll(".palette-result").length,
        state: document.querySelector<HTMLElement>("#paletteDialog")!.dataset.state,
      };
    });
    expect(duringTyping.results).toBe(1);
    expect(duringTyping.state).toBe("searching");
    await page.locator("#paletteStatus").filter({ hasText: "No messages found." }).waitFor();
    await page.locator("#paletteInput").fill("");
    await page.evaluate(async (url: string) => { const { app } = await import(url); (app as any).__searchCalls = 0; }, "/assets/chat/state.js");
    await page.locator("#paletteInput").pressSequentially("violet", { delay: 30 });
    await result.waitFor();
    expect(await page.evaluate(async (url: string) => { const { app } = await import(url); return (app as any).__searchCalls; }, "/assets/chat/state.js")).toBe(1);
    await page.screenshot({ path: path.join(screenshotDir, "web-palette-desktop-results-1280.png") });

    // Arrow selection and Enter open the hit and leave it highlighted.
    // A stale hit must not activate while a newer query is still debouncing.
    await page.locator("#paletteInput").fill("violet-orchid-42");
    await page.locator("#paletteList .palette-result").first().waitFor();
    await page.locator("#paletteInput").fill("violet-orchid-43");
    await page.keyboard.press("Enter");
    expect(await page.locator("#paletteDialog").isVisible()).toBe(true);
    expect(await page.locator("#paletteInput").inputValue()).toBe("violet-orchid-43");
    await page.keyboard.press("ArrowDown");
    expect(await result.getAttribute("aria-selected")).toBe("true");
    expect(await page.locator("#paletteInput").getAttribute("aria-activedescendant")).toBe(await result.getAttribute("id"));
    await page.keyboard.press("Enter");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });
    await page.locator("#msgList [data-msg-id].palette-hit").waitFor();
    expect(await page.locator("#msgList [data-msg-id].palette-hit").textContent()).toContain("violet-orchid-42");

    // Tab switches to all joined rooms, finds the other room's message, and switches back.
    await page.evaluate(async (url: string) => {
      const { app } = await import(url);
      await app.createRoom({ name: "__Test_PaletteOwner", roomName: "__Test_PaletteOther", joinPolicy: "open", fromChat: true });
    }, "/assets/chat/state.js");
    await page.waitForFunction(() => document.querySelector("#roomName")?.textContent === "__Test_PaletteOther");
    await page.locator("#msgInput").fill("A separate needle lives only in the other room 77.");
    await page.locator("#btnSend").click();
    await page.locator("#msgList .msg-text").filter({ hasText: "separate needle" }).waitFor();
    await page.evaluate(async ({ url, id }: { url: string; id: string }) => { const { app } = await import(url); app.activateRoom(id); }, { url: "/assets/chat/state.js", id: firstRoom });
    await page.waitForFunction(() => document.querySelector("#roomName")?.textContent === "__Test_PaletteRoom");

    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    await page.locator("#paletteInput").fill("separate needle");
    await page.locator("#paletteStatus").filter({ hasText: "No messages found." }).waitFor();
    expect(await page.locator("#paletteScopeLabel").textContent()).toBe("This room");
    await page.keyboard.press("Tab");
    expect(await page.locator("#paletteScopeLabel").textContent()).toBe("All rooms");
    const otherResult = page.locator("#paletteList .palette-result").filter({ hasText: "separate needle" });
    await otherResult.waitFor();
    expect(await otherResult.first().locator(".palette-room").textContent()).toBe("__Test_PaletteOther");
    await page.keyboard.press("Tab");
    expect(await page.locator("#paletteScopeLabel").textContent()).toBe("This room");
    await page.locator("#paletteStatus").filter({ hasText: "No messages found." }).waitFor();

    // A backdrop click closes and restores the composer too.
    await page.mouse.click(4, 4);
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.id === "msgInput");

    // The dialog's own edge is inside: a click there, or a drag from it onto the
    // backdrop, stays open. Only a press and release on the backdrop dismisses.
    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    const edge = await page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>("#paletteDialog")!;
      const box = dialog.getBoundingClientRect();
      for (let y = box.top + 2; y < box.bottom - 2; y += 4) {
        for (let x = box.left + 2; x < box.right - 2; x += 4) {
          if (document.elementFromPoint(x, y) === dialog) return { x, y };
        }
      }
      return null;
    });
    expect(edge).not.toBeNull();
    await page.mouse.click(edge!.x, edge!.y);
    await page.waitForTimeout(100);
    expect(await page.locator("#paletteDialog").isVisible()).toBe(true);
    await page.mouse.move(edge!.x, edge!.y);
    await page.mouse.down();
    await page.mouse.move(4, 4, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(100);
    expect(await page.locator("#paletteDialog").isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });

    // A leading slash enters command mode: the rest filters commands,
    // case-insensitively, instead of searching message text.
    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    await page.locator("#paletteInput").fill("/LEAVE");
    const filtered = await page.locator("#paletteList .palette-command .palette-label").allTextContents();
    expect(filtered).toEqual(["Leave room"]);
    expect(await page.evaluate(() => (document.querySelector<HTMLElement>("#paletteDialog")!).dataset.mode)).toBe("commands");
    // Command filtering matches the localized label and the English alias in any UI language.
    await page.evaluate(async (url: string) => { const { app } = await import(url); (app as any).setLocale("zh-CN"); }, "/assets/chat/state.js");
    await page.locator("#paletteInput").fill("/设置");
    expect(await page.locator("#paletteList .palette-command .palette-label").allTextContents()).toEqual(["设置"]);
    await page.locator("#paletteInput").fill("/leave");
    expect(await page.locator("#paletteList .palette-command .palette-label").allTextContents()).toEqual(["离开房间"]);
    // IME commits can end without a plain input event; compositionend must filter too.
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>("#paletteInput")!;
      input.value = "/成员";
      input.dispatchEvent(new Event("compositionend", { bubbles: true }));
    });
    expect(await page.locator("#paletteList .palette-command .palette-label").allTextContents()).toEqual(["成员"]);
    await page.evaluate(async (url: string) => { const { app } = await import(url); (app as any).setLocale("en"); }, "/assets/chat/state.js");
    // A bare slash lists every command.
    await page.locator("#paletteInput").fill("/");
    expect(await page.locator("#paletteList .palette-command .palette-label").allTextContents()).toEqual([
      "Refresh rooms", "Create room", "Settings", "Members", "Questions",
      "Announcements", "Tasks", "Reminders", "Leave room", "Jump to latest",
    ]);
    // Slash commands never reach the message search hook, even after the debounce.
    await page.evaluate(async (url: string) => { const { app } = await import(url); (app as any).__searchCalls = 0; }, "/assets/chat/state.js");
    await page.locator("#paletteInput").fill("/violet");
    await page.waitForTimeout(400);
    expect(await page.evaluate(async (url: string) => { const { app } = await import(url); return (app as any).__searchCalls; }, "/assets/chat/state.js")).toBe(0);
    expect(await page.locator("#paletteStatus").textContent()).toBe("No matching commands.");
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });

    // Mobile keeps the list inside the dialog with no horizontal overflow.
    await page.setViewportSize({ width: 390, height: 740 });
    await page.locator("#msgInput").click();
    await page.keyboard.press("Alt+Space");
    await page.locator("#paletteDialog[open]").waitFor();
    const mobile = await page.evaluate(() => {
      const dialog = document.querySelector<HTMLDialogElement>("#paletteDialog")!;
      const list = dialog.querySelector<HTMLElement>("#paletteList")!;
      const box = dialog.getBoundingClientRect();
      const rows = Array.from(list.querySelectorAll<HTMLElement>(".palette-row")).map((row) => {
        const rect = row.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      });
      return {
        pageOverflow: document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth,
        dialogOverflow: dialog.scrollWidth - dialog.clientWidth,
        listOverflow: list.scrollWidth - list.clientWidth,
        listOverflowY: getComputedStyle(list).overflowY,
        dialog: { left: box.left, right: box.right },
        rows,
      };
    });
    expect(mobile.pageOverflow).toBe(0);
    expect(mobile.dialogOverflow).toBe(0);
    expect(mobile.listOverflow).toBe(0);
    expect(mobile.listOverflowY).toBe("auto");
    for (const row of mobile.rows) {
      expect(row.left).toBeGreaterThanOrEqual(mobile.dialog.left - 0.5);
      expect(row.right).toBeLessThanOrEqual(mobile.dialog.right + 0.5);
    }
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(screenshotDir, "web-palette-mobile-390.png") });
    await page.keyboard.press("Escape");
    await page.locator("#paletteDialog").waitFor({ state: "hidden" });

    expect(pageErrors).toEqual([]);
  } finally {
    await browser?.close();
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM"); await stopped;
    await rm(stateDir, { recursive: true, force: true });
  }
}, 120000);

function isolatedEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(stateDir, "home"), XDG_STATE_HOME: path.join(stateDir, "state"), CHAT_ROOM_STATE_DIR: stateDir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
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