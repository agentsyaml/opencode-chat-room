/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-code-block-token";
const longLine = `const url = "https://example.invalid/${"segment-".repeat(22)}end";`;
const message = [
  "Code sample:",
  "",
  "```js",
  "// greeting",
  'const greet = "<hello> & \'world\'";',
  "if (greet) { console.log(greet, 42); }",
  longLine,
  "```",
  "",
  "```notalang",
  'plain <tag> & "quoted"',
  "```",
  "",
  "```",
  "no language fence",
  "```",
].join("\n");
const expectedJS = ["// greeting", 'const greet = "<hello> & \'world\'";', "if (greet) { console.log(greet, 42); }", longLine].join("\n");
const expectedPlain = 'plain <tag> & "quoted"';

test.skipIf(!browserModule)("code blocks highlight, wrap, and copy without native controls", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-code-block-"));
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
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    const page = await context.newPage();
    const pageErrors: string[] = [], nativeDialogs: string[] = [];
    page.on("pageerror", (error: Error) => pageErrors.push(String(error)));
    page.on("dialog", (dialog: any) => { nativeDialogs.push(dialog.type()); void dialog.dismiss(); });
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("Code tester");
    await page.locator("#inRoomName").fill("__Test_CodeBlock");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const roomId = await page.evaluate(async (modulePath: string) => (await import(modulePath)).app.state.room.id, "/assets/chat/state.js");
    await page.evaluate(async (modulePath: string) => (await import(modulePath)).app.stopPolling(), "/assets/chat/state.js");
    await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID: await sessionID(page), text: message });
    await page.evaluate(async ({ url, id }: { url: string; id: string }) => {
      const { app } = await import(url), updated = await app.api(`/rooms/${encodeURIComponent(id)}`);
      app.state.room.messages = updated.messages;
      app.rerenderMessages();
    }, { url: "/assets/chat/state.js", id: roomId });
    const blocks = page.locator(".msg-text .code-block");
    await blocks.first().waitFor();
    expect(await blocks.count()).toBe(3);
    // The bundle loads lazily; wait for the enhancer instead of the first paint.
    await page.evaluate(async (modulePath: string) => (await import(modulePath)).whenShikiIdle(), "/assets/chat/shiki.js");

    const first = blocks.nth(0), second = blocks.nth(1);
    // Language labels are gone; the highlighter keeps its own language metadata.
    expect(await page.locator(".msg-text .code-language").count()).toBe(0);
    // Every fence, with or without a language, keeps the compact baseline padding
    // and starts its first line right below it: no reserved strip.
    const spacing: { paddingTop: number; lineGap: number }[] = await blocks.evaluateAll((nodes: Element[]) => nodes.map((node) => {
      const pre = node.querySelector<HTMLElement>("pre")!;
      const walker = document.createTreeWalker(pre.querySelector("code")!, NodeFilter.SHOW_TEXT);
      const text = walker.nextNode() as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, Math.min(1, text.data.length));
      return {
        paddingTop: parseFloat(getComputedStyle(pre).paddingTop),
        lineGap: range.getBoundingClientRect().top - pre.getBoundingClientRect().top,
      };
    }));
    expect(spacing.map((item) => item.paddingTop)).toEqual([11, 11, 11]);
    for (const item of spacing) {
      expect(item.lineGap).toBeGreaterThanOrEqual(11);
      expect(item.lineGap).toBeLessThan(18);
    }
    const firstCode = first.locator("pre > code"), secondCode = second.locator("pre > code");
    const firstText = await firstCode.evaluate((node: HTMLElement) => node.textContent!);
    const secondText = await secondCode.evaluate((node: HTMLElement) => node.textContent!);
    expect(firstText.replace(/\n$/, "")).toBe(expectedJS);
    expect(secondText.replace(/\n$/, "")).toBe(expectedPlain);
    expect(await firstCode.evaluate((node: Element) => node.classList.contains("shiki"))).toBe(true);
    expect(await firstCode.locator("span[style*='--shiki-token']").count()).toBeGreaterThan(0);
    expect(await secondCode.locator("span").count()).toBe(0);
    expect(await secondCode.evaluate((node: Element) => node.classList.contains("shiki"))).toBe(false);

    const contrast = await first.evaluate((block: Element) => {
      const parse = (value: string) => {
        const numbers = value.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        return (value.startsWith("color(") ? numbers.slice(0, 3).map((channel) => channel * 255) : numbers.slice(0, 3));
      };
      const luminance = (color: number[]) => color.map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
      const root = document.documentElement, original = root.dataset.theme;
      const tokens = Array.from(block.querySelectorAll('span[style*="--shiki-token"]'));
      const ratios: Record<string, number> = {};
      for (const theme of ["light", "dark", "forest", "sand"]) {
        root.dataset.theme = theme;
        const background = luminance(parse(getComputedStyle(block).backgroundColor));
        tokens.forEach((node, index) => {
          const foreground = luminance(parse(getComputedStyle(node).color));
          ratios[`${theme} ${index}`] = (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
        });
      }
      root.dataset.theme = original;
      return ratios;
    });
    expect(Object.keys(contrast).length).toBeGreaterThanOrEqual(4);
    expect(Object.entries(contrast).filter(([, ratio]) => Number(ratio) < 4.5)).toEqual([]);

    const toolbar = first.locator(".code-toolbar");
    expect(await toolbar.locator("button").count()).toBe(2);
    const iconOnly = await toolbar.locator("button").evaluateAll((buttons: Element[]) => buttons.map((button) => ({
      text: button.textContent?.trim(), icon: Boolean(button.querySelector("svg")),
      label: button.getAttribute("aria-label"), title: button.getAttribute("title"),
    })));
    expect(iconOnly).toHaveLength(2);
    for (const button of iconOnly) {
      expect(button.text).toBe("");
      expect(button.icon).toBe(true);
      expect(button.label).toBeTruthy();
      expect(button.title).toBeTruthy();
    }
    expect(iconOnly[0].label).toBe("Wrap code");
    expect(iconOnly[0].title).toBe("Wrap code");
    expect(iconOnly[1].label).toBe("Copy");
    // The header floats in on hover; touch screens keep it visible.
    const head = first.locator(".code-block-head");
    expect(await head.evaluate((node: Element) => getComputedStyle(node).opacity)).toBe("0");
    await first.hover();
    expect(await head.evaluate((node: Element) => getComputedStyle(node).opacity)).toBe("1");
    await page.screenshot({ path: path.join(artifactDir, "code-block-desktop.png") });

    const wrap = first.locator(".code-wrap-toggle");
    const whiteSpace = () => firstCode.evaluate((node: Element) => getComputedStyle(node).whiteSpace);
    const overflowWrap = () => firstCode.evaluate((node: Element) => getComputedStyle(node).overflowWrap);
    expect(await whiteSpace()).toBe("pre");
    const pre = first.locator("pre");
    await pre.evaluate((node: HTMLElement) => { node.scrollLeft = 40; });
    await wrap.click();
    expect(await wrap.getAttribute("aria-pressed")).toBe("true");
    expect(await whiteSpace()).toBe("pre-wrap");
    expect(await overflowWrap()).toBe("anywhere");
    await wrap.click();
    expect(await wrap.getAttribute("aria-pressed")).toBe("false");
    expect(await whiteSpace()).toBe("pre");
    expect(await pre.evaluate((node: HTMLElement) => node.scrollLeft)).toBe(40);

    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { (window as any).__copiedCode = value; } } });
    });
    const copy = first.locator(".code-copy-button");
    await copy.click();
    await page.waitForFunction(() => typeof (window as any).__copiedCode === "string");
    expect(await page.evaluate(() => (window as any).__copiedCode)).toBe(firstText);
    expect(await copy.getAttribute("aria-label")).toBe("Copied");
    expect(await copy.evaluate((node: Element) => node.classList.contains("is-copied"))).toBe(true);
    expect(await copy.locator(".code-check-icon").isVisible()).toBe(true);
    expect(nativeDialogs).toEqual([]);

    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mobile = await mobileContext.newPage();
    const mobileErrors: string[] = [];
    mobile.on("pageerror", (error: Error) => mobileErrors.push(String(error)));
    await mobile.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await mobile.goto(`${origin}/chat`);
    await mobile.locator("#inName").fill("Mobile tester");
    await mobile.locator("#inRoomId").fill(roomId);
    await mobile.locator("#btnJoin").click();
    await mobile.locator("#chatView").waitFor({ state: "visible" });
    const mobileBlock = mobile.locator(".msg-text .code-block").first();
    const mobileToolbar = mobileBlock.locator(".code-block-head");
    await mobileBlock.waitFor();
    await mobileBlock.scrollIntoViewIfNeeded();
    // Touch screens get the same persistent header instead of a hidden hover toolbar.
    expect(await mobileToolbar.evaluate((node: Element) => getComputedStyle(node).opacity)).toBe("1");
    expect(await mobile.locator(".msg-text .code-language").count()).toBe(0);
    const mobileSpacing = await mobileBlock.evaluate((node: Element) => {
      const pre = node.querySelector<HTMLElement>("pre")!;
      const walker = document.createTreeWalker(pre.querySelector("code")!, NodeFilter.SHOW_TEXT);
      const text = walker.nextNode() as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, Math.min(1, text.data.length));
      return {
        paddingTop: parseFloat(getComputedStyle(pre).paddingTop),
        lineGap: range.getBoundingClientRect().top - pre.getBoundingClientRect().top,
      };
    });
    expect(mobileSpacing.paddingTop).toBe(11);
    expect(mobileSpacing.lineGap).toBeLessThan(18);
    await mobile.screenshot({ path: path.join(artifactDir, "code-block-mobile-at-rest.png") });
    await mobileBlock.tap({ position: { x: 12, y: 20 } });
    expect(await mobileToolbar.evaluate((node: Element) => getComputedStyle(node).opacity)).toBe("1");
    await mobile.screenshot({ path: path.join(artifactDir, "code-block-mobile-tapped.png") });
    await mobile.locator(".msg-text p").first().tap();
    expect(await mobileToolbar.evaluate((node: Element) => getComputedStyle(node).opacity)).toBe("1");
    await mobile.screenshot({ path: path.join(artifactDir, "code-block-mobile-dismissed.png") });
    await mobileContext.close();
    expect(mobileErrors).toEqual([]);

    expect(pageErrors).toEqual([]);
    await context.close();
  } finally {
    await browser?.close(); server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
    await rm(stateDir, { recursive: true, force: true });
  }
}, 180000);

async function sessionID(page: any) {
  return page.evaluate(async (modulePath: string) => (await import(modulePath)).app.LS.sessionID, "/assets/chat/state.js");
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
