/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import type { Browser, BrowserContext, Page } from "playwright";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-markdown-links-token";
// Dummy operator key so the /system shell answers; it is never sent anywhere.
const operatorToken = "operator-links-test_0123456789abcdefghijklmnopqrstuvwxyzABC";

test.skipIf(!browserModule)("markdown screen links open while API links stay blocked", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-markdown-links-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], {
    cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore",
  });
  let browser: Browser | undefined;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true });
    const context = await browser!.newContext();
    const page = await context.newPage();
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.waitForFunction(() => Boolean((window as any).marked && (window as any).DOMPurify));

    await page.evaluate(async ({ source, moduleUrl }: { source: string; moduleUrl: string }) => {
      const { renderMarkdown } = await import(moduleUrl);
      const host = document.createElement("div");
      host.id = "linkFixture";
      document.body.append(host);
      renderMarkdown(host, source, { state: {}, t: (key: string) => key });
    }, { source: [
      `[system absolute](${origin}/system)`,
      "[system relative](/system)",
      "[chat relative](/chat)",
      "[home relative](/)",
      "[api relative](/rooms/demo)",
      "[ref][^note]",
      "",
      "[^note]: Footnote body.",
    ].join("\n\n"), moduleUrl: "/assets/chat/markdown.js" });

    const shapes = await page.evaluate(() => {
      const find = (text: string) => Array.from(document.querySelectorAll<HTMLAnchorElement>("#linkFixture a"))
        .find((anchor) => anchor.textContent === text)!;
      const shape = (anchor: HTMLAnchorElement) => ({
        target: anchor.getAttribute("target"), rel: anchor.getAttribute("rel"),
      });
      return {
        absolute: shape(find("system absolute")),
        relative: shape(find("system relative")),
        chat: shape(find("chat relative")),
        home: shape(find("home relative")),
        api: shape(find("api relative")),
      };
    });
    expect(shapes.absolute.target).toBe("_blank");
    expect(shapes.absolute.rel).toBe("noopener noreferrer");
    expect(shapes.relative.target).toBe("_blank");
    expect(shapes.relative.rel).toBe("noopener noreferrer");
    expect(shapes.chat.target).toBe("_blank");
    expect(shapes.home.target).toBe("_blank");
    expect(shapes.api.target).toBeNull();

    const pageBefore = page.url();
    const absolute = await openPopup(context, page, "system absolute");
    expect(new URL(absolute.url()).pathname).toBe("/system");
    expect(await absolute.evaluate(() => document.querySelector("#gateView") !== null)).toBe(true);
    await absolute.close();
    expect(page.url()).toBe(pageBefore);

    const relative = await openPopup(context, page, "system relative");
    expect(new URL(relative.url()).pathname).toBe("/system");
    await relative.close();
    expect(page.url()).toBe(pageBefore);

    // On macOS Chromium treats Ctrl+click as the context menu; the open-in-new
    // modifier is Command, so use the platform's real modifier.
    const modified = await openPopup(context, page, "system relative", [process.platform === "darwin" ? "Meta" : "Control"]);
    expect(new URL(modified.url()).pathname).toBe("/system");
    await modified.close();
    expect(page.url()).toBe(pageBefore);

    const pagesBefore = context.pages().length;
    await page.locator("#linkFixture a", { hasText: "api relative" }).click();
    await page.waitForTimeout(300);
    expect(context.pages().length).toBe(pagesBefore);
    expect(page.url()).toBe(pageBefore);

    const footnote = await page.locator("#linkFixture .footnote-ref a").evaluate((anchor) => ({
      href: anchor.getAttribute("href"), target: anchor.getAttribute("target"),
    }));
    expect(footnote.href).toMatch(/^#fn-[0-9a-f-]+-1$/);
    expect(footnote.target).toBeNull();
    await page.locator("#linkFixture .footnote-ref a").click();
    expect(new URL(page.url()).hash).toBe(footnote.href!);
    expect(page.url().startsWith(pageBefore)).toBe(true);
    await context.close();
  } finally {
    await browser?.close();
    if (server.exitCode === null) { server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); }
    await rm(stateDir, { recursive: true, force: true });
  }
}, 120000);

async function openPopup(context: BrowserContext, page: Page, text: string, modifiers: Array<"Alt" | "Control" | "Meta" | "Shift"> = []) {
  const link = page.locator("#linkFixture a", { hasText: text });
  const [popup] = await Promise.all([context.waitForEvent("page"), link.click({ modifiers })]);
  await popup.waitForLoadState("domcontentloaded");
  return popup;
}

function isolatedEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return {
    ...env, HOME: path.join(stateDir, "home"), XDG_STATE_HOME: path.join(stateDir, "state"),
    XDG_CONFIG_HOME: path.join(stateDir, "config"), CHAT_ROOM_STATE_DIR: stateDir,
    CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token,
    CHAT_ROOM_OPERATOR_TOKEN: operatorToken,
  };
}

async function unusedPort() {
  const listener = createServer();
  return await new Promise<number>((resolve) => {
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      const port = address && typeof address !== "string" ? address.port : 0;
      listener.close(() => resolve(port));
    });
  });
}

async function waitForServer(origin: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`${origin}/chat`)).ok) return; } catch { /* Server is starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Local chat server did not start");
}
