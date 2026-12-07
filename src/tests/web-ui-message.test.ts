// @ts-nocheck
/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-ui-message-token";

test.skipIf(!browserModule)("a UI message renders in the room and its action becomes a reply", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-ui-message-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], {
    cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore",
  });
  let browser: any;
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("UI host");
    await page.locator("#inRoomName").fill("__Test_UiMessage");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    const roomId = await page.evaluate(async (url: string) => (await import(url)).app.state.room.id, "/assets/chat/state.js");
    const sessionID = await page.evaluate(async (url: string) => (await import(url)).app.LS.sessionID, "/assets/chat/state.js");

    const ui = {
      version: "v1", component: "confirm",
      props: { title: "Deploy ready", body: "Ship 0.9.0 now?" },
      fallbackText: "Deploy ready: ship 0.9.0 now?",
      actions: [{ id: "ship", label: "Ship it", style: "primary" }],
    };
    const posted = await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID, ui });
    const messageId = posted.messages.at(-1).id;
    expect(posted.messages.at(-1).text).toBe("Deploy ready: ship 0.9.0 now?");
    expect(posted.messages.at(-1).ui).toEqual(ui);
    const fetched = await api(origin, `/rooms/${roomId}/catch-up?sessionID=${sessionID}&afterSeq=0&limit=50`);
    expect(fetched.messages.find((message: any) => message.id === messageId)?.ui).toEqual(ui);

    const uiRow = page.locator(`[data-msg-id="${messageId}"]`);
    await uiRow.waitFor();
    await page.locator(".msg-ui .ui-title").waitFor();
    expect(await page.locator(".msg-ui .ui-title").textContent()).toBe("Deploy ready");
    expect(await page.locator(".msg-ui .ui-body").textContent()).toBe("Ship 0.9.0 now?");
    const button = page.locator(".msg-ui .ui-action", { hasText: "Ship it" });
    await button.click();
    await page.locator('[data-msg-id]:not([data-msg-id^="pending-"])', { hasText: "[ui] Ship it (ship)" }).waitFor();
    const history = await api(origin, `/rooms/${roomId}/catch-up?sessionID=${sessionID}&afterSeq=0&limit=50`);
    const actionMessage = history.messages.find((message: any) => message.text === "[ui] Ship it (ship)");
    expect(actionMessage?.parentMessageId).toBe(messageId);
    // Reopening the room must not offer an action that was already spent.
    expect(history.messages.find((message: any) => message.id === messageId)?.ui?.actions).toEqual([]);

    // A form collects its fields and sends them with the action id.
    const form = {
      version: "v1", component: "form",
      props: {
        title: "Deploy",
        fields: [
          { name: "env", label: "Environment", type: "select", required: true,
            options: [{ value: "staging", label: "Staging" }, { value: "prod", label: "Production" }] },
          { name: "note", label: "Note", type: "text", required: true },
        ],
      },
      fallbackText: "Deploy form",
      actions: [{ id: "deploy", label: "Deploy", style: "primary" }],
    };
    const formPosted = await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID, ui: form });
    const formId = formPosted.messages.at(-1).id;
    const formRow = page.locator(`[data-msg-id="${formId}"]`);
    await formRow.locator(".ui-select").waitFor();
    expect(await formRow.locator(".ui-select option").allTextContents()).toEqual(["Staging", "Production"]);
    const deploy = formRow.locator(".ui-action", { hasText: "Deploy" });
    expect(await deploy.isDisabled()).toBe(true);
    await formRow.locator(".ui-input").fill("ship it");
    await deploy.click();
    await page.locator('[data-msg-id]:not([data-msg-id^="pending-"])', { hasText: '[ui] Deploy (deploy)' }).waitFor();
    const formHistory = await api(origin, `/rooms/${roomId}/catch-up?sessionID=${sessionID}&afterSeq=0&limit=50`);
    const formAction = formHistory.messages.find((message: any) => message.text.startsWith("[ui] Deploy (deploy)"));
    expect(formAction?.text).toBe('[ui] Deploy (deploy) {"env":"staging","note":"ship it"}');
    expect(formHistory.messages.find((message: any) => message.id === formId)?.ui?.actions).toEqual([]);

    // A table renders its columns and every cell as text, never as markup.
    const table = {
      version: "v1", component: "table",
      props: {
        columns: [{ key: "name", label: "Name" }, { key: "runs", label: "Runs", align: "right" }],
        rows: [{ name: "alpha", runs: 3 }, { name: "beta", runs: 5 }],
      },
      fallbackText: "Runs table",
    };
    const tablePosted = await api(origin, `/rooms/${roomId}/messages`, "POST", { sessionID, ui: table });
    const tableRow = page.locator(`[data-msg-id="${tablePosted.messages.at(-1).id}"]`);
    await tableRow.locator(".ui-table-grid").waitFor();
    expect(await tableRow.locator("th").allTextContents()).toEqual(["Name", "Runs"]);
    expect(await tableRow.locator("td").allTextContents()).toEqual(["alpha", "3", "beta", "5"]);
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    server.kill();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 120_000);

async function api(origin: string, route: string, method = "GET", body?: unknown) {
  const response = await fetch(`${origin}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${route} failed (${response.status}): ${await response.text()}`);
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
