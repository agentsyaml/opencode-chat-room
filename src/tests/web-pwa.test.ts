/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-pwa-token";
const operatorPaths = ["/system", "/system/operator.css", "/system/operator.js"];

test.skipIf(!browserModule)("installs as an app and starts from the shell while offline", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-pwa-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const assetHits: string[] = [];
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: ["ignore", "pipe", "ignore"] });
  let serverOut = "";
  server.stdout!.setEncoding("utf8");
  server.stdout!.on("data", (chunk: string) => {
    serverOut += chunk;
    for (let end = serverOut.indexOf("\n"); end >= 0; end = serverOut.indexOf("\n")) {
      const line = serverOut.slice(0, end);
      serverOut = serverOut.slice(end + 1);
      const hit = /^\[asset\] (\S+)/.exec(line);
      if (hit) assetHits.push(hit[1]!);
    }
  });
  let browser: any;
  try {
    await waitForServer(origin);
    // Link probes use HEAD; it must read the same public pages as GET, not hit the auth gate.
    for (const pathname of ["/chat", "/sw.js", "/manifest.webmanifest", "/assets/base.css"]) {
      expect((await fetch(`${origin}${pathname}`, { method: "HEAD" })).status).toBe(200);
    }
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    // The app keeps a worker out of automated browsers; this is the one test that wants it.
    await page.addInitScript(() => Object.defineProperty(navigator, "webdriver", { get: () => false }));
    await page.goto(`${origin}/chat`);
    await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLElement>("#joinView, #restoreView, #chatView")).some((node) => !node.hidden));
    const manifest = await page.evaluate(async () => (await fetch("/manifest.webmanifest")).json());
    expect(manifest.start_url).toBe("/chat");
    expect(manifest.display).toBe("standalone");
    expect(manifest.display_override).toEqual(["window-controls-overlay", "standalone"]);
    expect(manifest.theme_color).toBe(manifest.background_color);
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    expect(await page.locator('link[rel="manifest"]').getAttribute("href")).toBe("/manifest.webmanifest");
    expect(await page.locator('meta[name="mobile-web-app-capable"]').getAttribute("content")).toBe("yes");
    expect(await page.locator('meta[name="apple-mobile-web-app-capable"]').getAttribute("content")).toBe("yes");
    const worker = await (await fetch(`${origin}/sw.js`)).text();
    expect(worker).not.toContain("{{version}}");
    expect(worker).toContain('const VERSION = "v');
    expect(worker).toMatch(/if \(!self\.registration\.active\)\s+await self\.skipWaiting\(\);/);
    expect(worker).toContain('event.data?.type === "SKIP_WAITING"');
    expect((worker.match(/self\.skipWaiting\(\)/g) ?? []).length).toBe(2);
    expect((await fetch(`${origin}/assets/icons/icon-192.png`)).headers.get("content-type")).toBe("image/png");
    await page.evaluate(() => navigator.serviceWorker.ready.then((ready) => Boolean(ready.active)));
    // A warm open must serve every asset from the worker, not re-hit the server.
    expect(assetHits.length).toBeGreaterThan(0);
    const coldAssetHits = assetHits.length;
    // The second visit is the one a worker controls, which is what an offline start runs.
    await page.reload();
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await page.waitForTimeout(400);
    expect(assetHits.length).toBe(coldAssetHits);
    // Install progress is reported to every open page: downloading, ready (with the
    // number of optional cache gaps), and failed. No worker is waiting here, so the
    // update button stays disabled until one exists.
    const precache = async (data: Record<string, unknown>) => {
      await page.evaluate((payload: Record<string, unknown>) => {
        navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: payload }));
      }, data);
    };
    await precache({ type: "OC_PRECACHE", phase: "downloading" });
    expect(await page.locator("#pwaUpdate").isVisible()).toBe(true);
    expect(await page.locator("#pwaUpdateTitle").textContent()).toBe("Downloading the new version…");
    expect(await page.locator("#btnPwaRetry").isHidden()).toBe(true);
    await precache({ type: "OC_PRECACHE", phase: "ready", pending: 2 });
    expect(await page.locator("#pwaUpdateTitle").textContent()).toBe("Update ready — 2 items not cached");
    expect(await page.locator("#btnPwaUpdate").isVisible()).toBe(true);
    expect(await page.locator("#btnPwaUpdate").isDisabled()).toBe(true);
    await precache({ type: "OC_PRECACHE", phase: "failed" });
    expect(await page.locator("#pwaUpdateTitle").textContent()).toBe("Update failed");
    expect(await page.locator("#btnPwaRetry").isVisible()).toBe(true);
    expect(await page.locator("#btnPwaUpdate").isHidden()).toBe(true);
    const version = /const VERSION = "([^"]+)"/.exec(worker)?.[1] ?? "";
    expect(version).not.toBe("");
    for (const pathname of operatorPaths) {
      const response = await page.evaluate(async (url: string) => {
        const result = await fetch(url);
        return [result.status, result.headers.get("cache-control")];
      }, pathname);
      expect(response).toEqual([200, "no-store"]);
    }
    expect(await page.evaluate(async () => (await fetch("/assets/chat/operator.js")).status)).toBe(404);
    const cached = await page.evaluate(async () => {
      const urls: string[] = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          const url = new URL(request.url);
          urls.push(`${url.pathname}${url.search}`);
        }
      }
      return urls;
    });
    const assets = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLLinkElement | HTMLScriptElement>("link[rel=stylesheet], script[src]"))
      .map((node) => node instanceof HTMLLinkElement ? node.href : node.src)
      .map((url) => { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}`; })
      .filter((url) => url.startsWith("/assets/")));
    expect(assets.length).toBeGreaterThan(0);
    for (const asset of assets) {
      const pathname = asset.split("?")[0] ?? asset;
      const versioned = asset === pathname ? `${pathname}?v=${version}` : asset;
      expect(cached.some((url: string) => url === asset || url === versioned)).toBe(true);
    }
    for (const module of ["/assets/chat/index.js", "/assets/chat/locales/index.js", "/assets/chat/locales/de.js", "/assets/chat/locales/ja.js", "/assets/chat/tasks.js", "/assets/chat/task-form.js", "/assets/chat/task-row.js"]) {
      expect(cached).toContain(module);
    }
    expect(cached.filter((url: string) => /^\/system(?:\/|$)|\/operator\.(?:js|css)(?:\?|$)/.test(url))).toEqual([]);
    // Every asset on this reload must come from the worker's cache, not the network.
    const offlineAssets: { url: string; fromWorker: boolean }[] = [];
    page.on("response", (response: any) => {
      const parsed = new URL(response.url());
      if (parsed.pathname.startsWith("/assets/")) offlineAssets.push({ url: `${parsed.pathname}${parsed.search}`, fromWorker: response.fromServiceWorker() });
    });
    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLElement>("#joinView, #restoreView, #chatView")).some((node) => !node.hidden), undefined, { timeout: 20000 });
    expect(offlineAssets.length).toBeGreaterThan(0);
    expect(offlineAssets.filter((asset) => !asset.fromWorker)).toEqual([]);
    // A cached shell must keep local settings usable when the network is gone.
    await page.evaluate(() => document.querySelector<HTMLElement>("#btnSettings")?.click());
    await page.locator("#chatSettings").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await page.locator("#chatSettings").waitFor({ state: "hidden" });
    // A cold start with no saved session has no room to restore. It must still
    // expose local settings from the cached shell instead of trapping the user
    // on the restore error with only a Retry button.
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.waitForFunction(() => {
      const restore = document.querySelector<HTMLElement>("#restoreView");
      const join = document.querySelector<HTMLElement>("#joinView");
      return Boolean((restore && !restore.hidden) || (join && !join.hidden));
    }, undefined, { timeout: 20000 });
    const coldSettings = page.locator("#btnRestoreSettings:visible, #btnJoinSettings:visible").first();
    await coldSettings.waitFor({ state: "visible" });
    await coldSettings.click();
    await page.locator("#chatSettings").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await page.locator("#chatSettings").waitFor({ state: "hidden" });
    // Chat data must never come from a cache: a stale answer would show deleted rooms.
    expect(await page.evaluate(() => fetch("/rooms/summary").then(() => "served", () => "blocked"))).toBe("blocked");
    for (const pathname of operatorPaths) {
      expect(await page.evaluate((url: string) => fetch(url).then(() => "served", () => "blocked"), pathname)).toBe("blocked");
    }
    await context.setOffline(false);
    await context.close();
  } finally {
    await browser?.close();
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM"); await stopped;
    await rm(stateDir, { recursive: true, force: true });
  }
}, 90000);

function isolatedEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(stateDir, "home"), XDG_STATE_HOME: path.join(stateDir, "state"), CHAT_ROOM_STATE_DIR: stateDir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token, CHAT_ROOM_OPERATOR_TOKEN: "x".repeat(43), CHAT_ROOM_TEST_ACCESS_LOG: "1" };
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
