import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-paste-undo-token";

test.skipIf(!browserModule)("native undo reverts clipboard pastes in the composer", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-paste-undo-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: Browser | undefined;
  try {
    await waitForServer(origin);
    const launched: Browser = await chromium.launch({ headless: true });
    browser = launched;
    const context = await launched.newContext({ viewport: { width: 1000, height: 760 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const page = await context.newPage();
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("Undo tester");
    await page.locator("#inRoomName").fill("Undo room");
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });

    const input = page.locator("#msgInput");
    await input.click();
    await page.keyboard.type("alpha beta");

    // Single-line real clipboard paste, then native undo.
    await writeClipboard(page, " PASTE");
    await page.keyboard.press("ControlOrMeta+v");
    expect(await editorText(page)).toBe("alpha beta PASTE");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("alpha beta");

    // Multi-line real clipboard paste, then native undo.
    await writeClipboard(page, "one\n\ntwo");
    await page.keyboard.press("ControlOrMeta+v");
    expect(await editorText(page)).toBe("alpha betaone\n\ntwo");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("alpha beta");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    expect(await editorText(page)).toBe("alpha betaone\n\ntwo");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("alpha beta");

    // Typing after a multiline paste still undoes step by step.
    await page.keyboard.press("ControlOrMeta+v");
    await page.keyboard.type("!");
    expect(await editorText(page)).toBe("alpha betaone\n\ntwo!");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("alpha betaone\n\ntwo");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("alpha beta");

    // Marked mention paste keeps its chip and stays undoable.
    await page.evaluate(() => {
      const editor = document.querySelector("#msgInput")!, transfer = new DataTransfer();
      transfer.setData("text/plain", "x <at>@all</at> y");
      transfer.setData("text/html", "<div data-chatroom-mentions>x &lt;at&gt;@all&lt;/at&gt; y</div>");
      const range = document.createRange(), selection = getSelection()!;
      range.selectNodeContents(editor); range.collapse(false); selection.removeAllRanges(); selection.addRange(range);
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    expect(await editorText(page)).toBe("alpha betax <at>@all</at> y");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("alpha beta");

    // Pasting over a full selection is undoable too.
    await page.evaluate(() => {
      const editor = document.querySelector("#msgInput")!, range = document.createRange(), selection = getSelection()!;
      range.selectNodeContents(editor); selection.removeAllRanges(); selection.addRange(range);
    });
    await writeClipboard(page, "replaced");
    await page.keyboard.press("ControlOrMeta+v");
    expect(await editorText(page)).toBe("replaced");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("alpha beta");

    // Pasting into an empty composer and undoing leaves it empty.
    await page.evaluate(() => { document.querySelector("#msgInput")!.replaceChildren(); });
    await input.click();
    await writeClipboard(page, "fresh");
    await page.keyboard.press("ControlOrMeta+v");
    expect(await editorText(page)).toBe("fresh");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("");

    // Paste -> mention -> undo -> redo keeps the mention on the pasted line.
    await page.evaluate(() => { document.querySelector("#msgInput")!.replaceChildren(); });
    await input.click();
    await writeClipboard(page, "line one\nline two");
    await page.keyboard.press("ControlOrMeta+v");
    await page.keyboard.type(" @a");
    await page.locator("#mentionPicker .mention-opt", { hasText: "Everyone" }).click();
    expect(await editorText(page)).toBe("line one\nline two <at>@all</at>");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("line one\nline two @a");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    expect(await editorText(page)).toBe("line one\nline two <at>@all</at>");

    // A chip at the start of a genuine next line stays on that line.
    await page.evaluate(() => { document.querySelector("#msgInput")!.replaceChildren(); });
    await input.click();
    await page.keyboard.type("hello");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("@a");
    expect(await editorText(page)).toBe("hello\n@a");
    await page.locator("#mentionPicker .mention-opt", { hasText: "Everyone" }).click();
    expect(await editorText(page)).toBe("hello\n<at>@all</at>");

    // Unmarked literal tokens stay text and never become chips.
    await page.evaluate(() => { document.querySelector("#msgInput")!.replaceChildren(); });
    await input.click();
    await writeClipboard(page, "<at>@all</at>");
    await page.keyboard.press("ControlOrMeta+v");
    expect(await page.locator("#msgInput .editor-mention").count()).toBe(0);
    expect(await editorText(page)).toBe("<at>@all</at>");

    // A trailing blank line from the clipboard keeps typing after it, and the
    // paste and the typing undo/redo as separate native steps.
    await page.evaluate(() => { document.querySelector("#msgInput")!.replaceChildren(); });
    await input.click();
    await writeClipboard(page, "Paste end\n");
    await page.keyboard.press("ControlOrMeta+v");
    expect(await editorText(page)).toBe("Paste end\n");
    await page.keyboard.insertText("after");
    expect(await editorText(page)).toBe("Paste end\nafter");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("Paste end\n");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editorText(page)).toBe("");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    expect(await editorText(page)).toBe("Paste end\n");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    expect(await editorText(page)).toBe("Paste end\nafter");
  } finally {
    await browser?.close();
    if (server.exitCode === null) { server.kill("SIGTERM"); await new Promise((resolve) => server.once("exit", resolve)); }
    await rm(stateDir, { recursive: true, force: true });
  }
}, 90000);

async function editorText(page: Page): Promise<string> {
  return page.evaluate(async (modulePath: string) => { const { editorText } = await import(modulePath); return editorText(document.querySelector("#msgInput")!); }, "/assets/chat/editor.js");
}
async function writeClipboard(page: Page, text: string) {
  await page.evaluate(async (value: string) => { await navigator.clipboard.writeText(value); }, text);
}
async function unusedPort() {
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No local port");
  await new Promise<void>((resolve) => server.close(() => resolve())); return address.port;
}
function isolatedEnv(dir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env }; for (const key of ["CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL"]) delete env[key];
  return { ...env, HOME: path.join(dir, "home"), XDG_STATE_HOME: path.join(dir, "state"), XDG_CONFIG_HOME: path.join(dir, "config"), CHAT_ROOM_STATE_DIR: dir, CHAT_ROOM_SERVER_HOST: "127.0.0.1", CHAT_ROOM_SERVER_PORT: String(port), CHAT_ROOM_SERVER_TOKEN: token };
}
async function waitForServer(origin: string) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${origin}/chat`)).ok) return; } catch {} await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error("Local isolated chat server did not start");
}
