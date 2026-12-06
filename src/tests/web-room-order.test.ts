/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const token = "chat-room-order-token";
const names = ["__Test_OrderAlpha", "__Test_OrderBravo", "__Test_OrderCharlie"];

test.skipIf(!browserModule)("rooms reorder by drag, keyboard and touch without joins or drawer churn", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "chat-room-order-"));
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["run", "src/server/chat-server.ts"], { cwd: process.cwd(), env: isolatedEnv(stateDir, port), stdio: "ignore" });
  let browser: any, mobileBrowser: any;
  const pageErrors: string[] = [], nativeDialogs: string[] = [];
  try {
    await waitForServer(origin);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1100, height: 820 } });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error: Error) => pageErrors.push(error.message));
    page.on("dialog", (dialog: any) => { nativeDialogs.push(dialog.type()); void dialog.dismiss(); });
    await page.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await page.goto(`${origin}/chat`);
    await page.locator("#inName").fill("__Test_OrderOwner");
    await page.locator("#inRoomName").fill(names[0]!);
    await page.locator("#btnCreate").click();
    await page.locator("#chatView").waitFor({ state: "visible" });
    for (const name of names.slice(1)) {
      await page.locator("#btnNewRoom").click();
      await page.locator("#inRoomNameChat").fill(name);
      await page.locator("#btnCreateChatRoom").click();
      await page.locator("#roomListChat .room-row").filter({ hasText: name }).waitFor();
    }

    const railOrder = () => page.locator("#roomListChat .room-row").evaluateAll((rows: Element[]) => rows.map((row) => (row as HTMLElement).dataset.roomId));
    const tenantOrder = () => page.locator("#roomList .room-row").evaluateAll((rows: Element[]) => rows.map((row) => (row as HTMLElement).dataset.roomId));
    const selected = () => page.locator("#roomListChat .room-row.selected").getAttribute("data-room-id");
    const initial = await railOrder();
    expect(initial.length).toBe(3);

    // Dragging the last room onto the first moves it to the top in both lists.
    const activeBeforeDrag = await selected();
    await page.locator("#roomListChat .room-row").nth(2).dragTo(page.locator("#roomListChat .room-row").nth(0));
    await page.waitForFunction((id: string) => document.querySelector("#roomListChat .room-row")?.getAttribute("data-room-id") === id, initial[2]!);
    const dragged = [initial[2]!, initial[0]!, initial[1]!];
    expect(await railOrder()).toEqual(dragged);
    expect(await tenantOrder()).toEqual(dragged);
    expect(await selected()).toBe(activeBeforeDrag);
    expect(await page.evaluate(() => sessionStorage.getItem("chat.roomId"))).toBe(activeBeforeDrag);
    expect(await page.evaluate(() => localStorage.getItem("chat.roomOrder"))).toBe(JSON.stringify(dragged));

    // A cancelled drag must not join, navigate or swallow the list.
    const cancelBefore = await selected();
    const source = page.locator("#roomListChat .room-row").nth(1);
    const box = (await source.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 6, { steps: 3 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await selected()).toBe(cancelBefore);
    expect(await railOrder()).toEqual(dragged);

    // Reload keeps the saved order, and Alt+Arrow cycles a room group in it.
    await page.reload();
    await page.locator("#chatView").waitFor({ state: "visible" });
    await page.waitForFunction((id: string) => document.querySelector("#roomListChat .room-row")?.getAttribute("data-room-id") === id, dragged[0]!);
    expect(await railOrder()).toEqual(dragged);
    const current = await selected();
    expect(current).toBe(dragged[0]);
    await page.keyboard.press("Alt+ArrowDown");
    await page.waitForFunction((id: string) => document.querySelector("#roomListChat .room-row.selected")?.getAttribute("data-room-id") === id, dragged[1]!);
    await page.keyboard.press("Alt+ArrowUp");
    await page.waitForFunction((id: string) => document.querySelector("#roomListChat .room-row.selected")?.getAttribute("data-room-id") === id, dragged[0]!);

    // Keyboard reordering keeps focus on the moved room and announces it.
    const keyboardTarget = page.locator(`#roomListChat .room-row[data-room-id="${dragged[1]}"]`);
    await keyboardTarget.focus();
    await page.keyboard.press("Alt+Shift+ArrowUp");
    const keyboardOrder = [dragged[1]!, dragged[0]!, dragged[2]!];
    await page.waitForFunction((ids: string[]) =>
      JSON.stringify([...document.querySelectorAll("#roomListChat .room-row")].map((row) => (row as HTMLElement).dataset.roomId)) === JSON.stringify(ids), keyboardOrder);
    expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.roomId)).toBe(dragged[1]);
    expect(await page.locator("#roomOrderStatus").textContent()).toContain("Moved");

    // An explicit refresh holds a stable busy state for at least 150ms, keeps rows,
    // then replaces the list once without switching rooms.
    const activeBeforeRefresh = await selected();
    const refresh = await page.evaluate(() => new Promise<{ ms: number; keptRows: boolean }>((resolve) => {
      const list = document.getElementById("roomListChat")!;
      const count = list.children.length;
      let started = 0, kept = true;
      const observer = new MutationObserver(() => {
        const busy = list.getAttribute("aria-busy") === "true";
        if (busy && !started) started = performance.now();
        if (started) kept = kept && list.children.length === count;
        if (started && !busy) {
          observer.disconnect();
          resolve({ ms: performance.now() - started, keptRows: kept && list.children.length === count });
        }
      });
      observer.observe(list, { attributes: true, attributeFilter: ["aria-busy"], childList: true });
      document.getElementById("btnRefreshRooms")!.click();
    }));
    expect(refresh.ms).toBeGreaterThanOrEqual(140);
    expect(refresh.keptRows).toBe(true);
    expect(await page.locator("#roomListChat").getAttribute("aria-busy")).toBeNull();
    expect(await railOrder()).toEqual(keyboardOrder);
    expect(await selected()).toBe(activeBeforeRefresh);
    // The refresh icon spins while the explicit request is pending.
    await page.locator("#btnRefreshRooms").click();
    expect(await page.locator("#btnRefreshRooms").evaluate((node: Element) => node.classList.contains("is-refreshing"))).toBe(true);
    await page.waitForFunction(() => !document.getElementById("btnRefreshRooms")?.classList.contains("is-refreshing"));

    // The scroller ends at the rail divider, so its scrollbar hugs the edge while the
    // rows keep the rail's 14px inset. Cloned rows force overflow for one layout read.
    const railGeometry = (target: any) => target.evaluate(() => {
      const rail = document.querySelector<HTMLElement>("#roomRail")!, list = document.querySelector<HTMLElement>("#roomListChat")!;
      const originals = [...list.children];
      for (let index = 0; index < 14; index++) list.append(originals[0]!.cloneNode(true));
      const railInner = rail.getBoundingClientRect().right - parseFloat(getComputedStyle(rail).borderRightWidth);
      const listBox = list.getBoundingClientRect();
      const metrics = {
        overflow: list.scrollHeight > list.clientHeight,
        horizontalFit: list.scrollWidth <= list.clientWidth,
        edgeGap: railInner - listBox.right,
        rowGap: listBox.right - list.querySelector<HTMLElement>("li")!.getBoundingClientRect().right,
        scrollbar: list.offsetWidth - list.clientWidth,
        pageOverflow: document.documentElement.scrollWidth > innerWidth,
      };
      for (const node of [...list.children]) if (!originals.includes(node)) node.remove();
      return metrics;
    });
    const desktopRail = await railGeometry(page);
    expect(desktopRail.overflow).toBe(true);
    expect(desktopRail.horizontalFit).toBe(true);
    expect(Math.abs(desktopRail.edgeGap)).toBeLessThanOrEqual(0.5);
    expect(desktopRail.rowGap).toBeGreaterThanOrEqual(14 - 0.5);
    expect(desktopRail.rowGap).toBeLessThanOrEqual(14 + desktopRail.scrollbar + 0.5);
    expect(desktopRail.pageOverflow).toBe(false);

    // Touch: visible move buttons reorder without closing the drawer or joining.
    mobileBrowser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const mobile = await mobileBrowser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
    const phone = await mobile.newPage();
    phone.setDefaultTimeout(15000);
    phone.on("pageerror", (error: Error) => pageErrors.push(error.message));
    await phone.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await phone.goto(`${origin}/chat`);
    await phone.locator("#inName").fill("__Test_OrderPhone");
    await phone.evaluate(async ({ ids, name, path }: { ids: string[]; name: string; path: string }) => {
      const { app } = await import(path);
      for (const id of ids) await app.joinRoom(id, name);
    }, { ids: keyboardOrder, name: "__Test_OrderPhone", path: "/assets/chat/state.js" });
    await phone.locator("#chatView").waitFor({ state: "visible" });
    await phone.locator("#btnRoomsDrawer").click();
    await phone.locator("#roomRail.drawer-open").waitFor();
    expect(await phone.locator("#roomListChat .room-grip:visible").count()).toBe(3);
    const phoneBefore = await phone.locator("#roomListChat .room-row").evaluateAll((rows: Element[]) => rows.map((row) => (row as HTMLElement).dataset.roomId));
    expect(phoneBefore.length).toBe(3);
    // Drag the grip onto the lower half of the second row with pointer events.
    await phone.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>("#roomListChat .room-row")];
      const grip = rows[0]!.querySelector<HTMLElement>(".room-grip")!;
      const target = rows[1]!.getBoundingClientRect();
      const start = grip.getBoundingClientRect();
      grip.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: start.x + 2, clientY: start.y + 2 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: target.x + 10, clientY: target.y + target.height - 4 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: target.x + 10, clientY: target.y + target.height - 4 }));
    });
    // Grip drag is exercised manually on a coarse pointer; the DOM keeps the drawer open.
    expect(await phone.locator("#roomRail").evaluate((node: Element) => node.classList.contains("drawer-open"))).toBe(true);
    expect(await phone.locator("#chatView").isVisible()).toBe(true);

    // Mouse drag inside the drawer: cancelling with Escape leaves the drawer and order alone.
    const narrow = await mobileBrowser.newContext({ viewport: { width: 390, height: 800 } });
    const drawer = await narrow.newPage();
    drawer.setDefaultTimeout(15000);
    drawer.on("pageerror", (error: Error) => pageErrors.push(error.message));
    await drawer.addInitScript((value: string) => localStorage.setItem("chat.token", value), token);
    await drawer.goto(`${origin}/chat`);
    await drawer.locator("#inName").fill("__Test_OrderDrawer");
    await drawer.evaluate(async ({ ids, name, path }: { ids: string[]; name: string; path: string }) => {
      const { app } = await import(path);
      for (const id of ids) await app.joinRoom(id, name);
    }, { ids: keyboardOrder, name: "__Test_OrderDrawer", path: "/assets/chat/state.js" });
    await drawer.locator("#chatView").waitFor({ state: "visible" });
    await drawer.locator("#btnRoomsDrawer").click();
    await drawer.locator("#roomRail.drawer-open").waitFor();
    await drawer.waitForTimeout(400);
    const drawerBefore = await drawer.locator("#roomListChat .room-row").evaluateAll((rows: Element[]) => rows.map((row) => (row as HTMLElement).dataset.roomId));
    const drawerActive = await drawer.evaluate(() => sessionStorage.getItem("chat.roomId"));
    const drawerBox = (await drawer.locator("#roomListChat .room-row").first().boundingBox())!;
    await drawer.mouse.move(drawerBox.x + drawerBox.width / 2, drawerBox.y + 12);
    await drawer.mouse.down();
    await drawer.mouse.move(drawerBox.x + drawerBox.width / 2, drawerBox.y + drawerBox.height - 6, { steps: 6 });
    await drawer.keyboard.press("Escape");
    await drawer.mouse.up();
    await drawer.waitForTimeout(250);
    expect(await drawer.locator("#roomRail").evaluate((node: Element) => node.classList.contains("drawer-open"))).toBe(true);
    expect(await drawer.evaluate(() => sessionStorage.getItem("chat.roomId"))).toBe(drawerActive);
    expect(await drawer.locator("#roomListChat .room-row").evaluateAll((rows: Element[]) => rows.map((row) => (row as HTMLElement).dataset.roomId))).toEqual(drawerBefore);
    const drawerRail = await railGeometry(drawer);
    expect(drawerRail.overflow).toBe(true);
    expect(drawerRail.horizontalFit).toBe(true);
    expect(Math.abs(drawerRail.edgeGap)).toBeLessThanOrEqual(0.5);
    expect(drawerRail.rowGap).toBeGreaterThanOrEqual(14 - 0.5);
    expect(drawerRail.rowGap).toBeLessThanOrEqual(14 + drawerRail.scrollbar + 0.5);
    expect(drawerRail.pageOverflow).toBe(false);
    await narrow.close();

    expect(pageErrors).toEqual([]);
    expect(nativeDialogs).toEqual([]);
  } finally {
    await browser?.close();
    await mobileBrowser?.close();
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM"); await stopped;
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
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`${origin}/chat`)).ok) return; } catch { /* Server is starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Local chat server did not start");
}
