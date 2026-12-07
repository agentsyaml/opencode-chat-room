/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-room-list-refresh-token";

test.skipIf(!browserModule)("a room deleted elsewhere leaves the sidebar without a manual refresh", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-room-list-refresh-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any;
  let keepRoom = "";
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1100, height: 820 } });
    page.setDefaultTimeout(15000);
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_RefreshOwner");
    await page.locator("#inRoomName").fill("__Test_RefreshKeep");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    keepRoom = (await page.locator("#roomListChat .room-row").first().getAttribute("data-room-id"))!;

    await page.locator("#btnNewRoom").click();
    await page.locator("#inRoomNameChat").fill("__Test_RefreshGone");
    await page.locator("#btnCreateChatRoom").click();
    const goneRow = page.locator("#roomListChat .room-row").filter({ hasText: "__Test_RefreshGone" });
    await goneRow.waitFor();
    const goneRoom = (await goneRow.getAttribute("data-room-id"))!;

    // Back to the other room: only the active room is polled, so the sidebar
    // alone has to notice the missing room.
    await page.locator("#roomListChat .room-row").filter({ hasText: "__Test_RefreshKeep" }).click();
    expect(await page.locator("#roomListChat .room-row.selected").getAttribute("data-room-id")).toBe(keepRoom);

    const sessionID = await page.evaluate(() => sessionStorage.getItem("chat.sessionID"));
    const deleted = await fetch(`${origin}/rooms/${encodeURIComponent(goneRoom)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionID }),
    });
    expect(deleted.ok).toBe(true);

    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForFunction((id: string) => !document.querySelector(`#roomListChat .room-row[data-room-id="${id}"]`), goneRoom);
    expect(await page.locator("#roomListChat .room-row").filter({ hasText: "__Test_RefreshKeep" }).count()).toBe(1);
  } finally {
    if (keepRoom) await fetch(`${origin}/rooms/${encodeURIComponent(keepRoom)}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ sessionID: "__Test_RefreshOwner" }) }).catch(() => undefined);
    await browser?.close().catch(() => undefined);
    server.kill();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 90000);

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
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const response = await fetch(`${origin}/chat`);
      if (response.ok) return;
    } catch { /* the server is still binding */ }
    await Bun.sleep(100);
  }
  throw new Error("server did not start");
}
