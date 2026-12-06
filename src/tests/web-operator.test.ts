/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const browserModule = process.env.CHAT_UI_BROWSER_MODULE;
const root = path.resolve(import.meta.dir, "../..");
const htmlPath = path.join(root, "src/server/system.html");
const cssPath = path.join(root, "src/server/operator.css");
const jsPath = path.join(root, "src/server/assets/chat/operator.js");
const token = "operator-test-token_0123456789abcdefghijklmnopqrstuvwxyzABCD";
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

type Room = { id: string; name: string; ownerId: string };
type Candidate = { name: string; membershipID: string };
type Audit = { createdAt: number; previousOwner: string; targetName: string; reason: string };
type Detail = { room: { id: string; name: string; ownerId: string; ownerMembershipID: string | null }; candidates: Candidate[]; audit: Audit[] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});
const html = () => new Response(readFileSync(htmlPath, "utf8"), {
  headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": CSP, "Referrer-Policy": "no-referrer" },
});
const asset = (file: string, type: string) => new Response(readFileSync(file), {
  headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});

function harness() {
  const rooms: Room[] = [
    { id: "room-alpha", name: "Alpha <b>Room</b>", ownerId: "Alice" },
    { id: "room-beta", name: "Beta Room", ownerId: "" },
  ];
  const details: Record<string, Detail> = {
    "room-alpha": {
      room: { id: "room-alpha", name: "Alpha <b>Room</b>", ownerId: "Alice", ownerMembershipID: "m-alice" },
      candidates: [{ name: "Bob", membershipID: "m-bob" }, { name: "Carol", membershipID: "m-carol" }],
      audit: [{ createdAt: 1700000000000, previousOwner: "Zoe", targetName: "Alice", reason: "Original recovery" }],
    },
    "room-beta": {
      room: { id: "room-beta", name: "Beta Room", ownerId: "", ownerMembershipID: null },
      candidates: [],
      audit: [],
    },
  };
  const state = {
    rooms,
    details,
    requests: [] as Array<{ method: string; path: string; authorization: string | null; body: any }>,
    noOptIn: false,
    rejectNext: false,
    conflict: false,
    postMode: "ok" as "ok" | "written500",
    failDetail: false,
    listDelay: 0,
    listHold: null as Promise<void> | null,
    rejectList: false,
    hold: null as Promise<void> | null,
  };
  const apply = (detail: Detail, candidate: Candidate, reason: string) => {
    const previousOwner = detail.room.ownerId;
    detail.room.ownerId = candidate.name;
    detail.room.ownerMembershipID = candidate.membershipID;
    detail.audit.unshift({ createdAt: Date.now(), previousOwner, targetName: candidate.name, reason });
    const summary = state.rooms.find((room) => room.id === detail.room.id);
    if (summary) summary.ownerId = candidate.name;
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/system") return html();
      if (url.pathname === "/system/operator.css") return asset(cssPath, "text/css");
      if (url.pathname === "/system/operator.js") return asset(jsPath, "text/javascript");
      const operatorModule = url.pathname.match(/^\/system\/(operator-[a-z0-9-]+\.js)$/);
      if (operatorModule) return asset(path.join(root, "src/server/assets/chat", operatorModule[1]!), "text/javascript");
      if (!url.pathname.startsWith("/system/rooms")) return new Response("Not found", { status: 404 });
      if (state.noOptIn) return json({ error: "not found" }, 404);
      const authorization = request.headers.get("authorization");
      if (state.rejectNext) { state.rejectNext = false; return json({ error: "unauthorized" }, 401); }
      if (authorization !== `Bearer ${token}`) return json({ error: "unauthorized" }, 401);
      const detailMatch = url.pathname.match(/^\/system\/rooms\/([^/]+)$/);
      const ownerMatch = url.pathname.match(/^\/system\/rooms\/([^/]+)\/owner$/);
      const joinMatch = url.pathname.match(/^\/system\/rooms\/([^/]+)\/join-requests$/);
      if (joinMatch && request.method === "GET") return json({ requests: [] });
      if (url.pathname === "/system/rooms" && request.method === "GET") {
        state.requests.push({ method: "GET", path: url.pathname, authorization, body: null });
        const reject = state.rejectList;
        state.rejectList = false;
        if (state.listHold) { const held = state.listHold; state.listHold = null; await held; }
        if (state.listDelay) await Bun.sleep(state.listDelay);
        if (reject) return json({ error: "unauthorized" }, 401);
        return json({ rooms: state.rooms });
      }
      if (detailMatch && request.method === "GET") {
        const id = decodeURIComponent(detailMatch[1]!);
        state.requests.push({ method: "GET", path: url.pathname, authorization, body: null });
        if (state.failDetail) { state.failDetail = false; return json({ error: "unavailable" }, 500); }
        const detail = state.details[id];
        return detail ? json(detail) : json({ error: "not found" }, 404);
      }
      if (ownerMatch && request.method === "POST") {
        const id = decodeURIComponent(ownerMatch[1]!);
        const body = await request.json() as { membershipID?: string; expectedOwnerId?: string; expectedOwnerMembershipID?: string | null; reason?: string };
        state.requests.push({ method: "POST", path: url.pathname, authorization, body });
        if (state.hold) await state.hold;
        if (state.conflict) return json({ error: "conflict" }, 409);
        const detail = state.details[id];
        const candidate = detail?.candidates.find((item) => item.membershipID === body.membershipID);
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        if (!detail || !candidate || body.expectedOwnerId !== detail.room.ownerId ||
          body.expectedOwnerMembershipID !== detail.room.ownerMembershipID || !reason || reason.length > 200) {
          return json({ error: "invalid recovery" }, 400);
        }
        if (state.postMode === "written500") { apply(detail, candidate, reason); return json({ error: "unknown" }, 500); }
        apply(detail, candidate, reason);
        return json({ changed: true });
      }
      return json({ error: "not found" }, 404);
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, state, stop: () => server.stop(true) };
}

async function unlockOnly(page: any, origin: string) {
  await page.goto(`${origin}/system`);
  await page.locator("#tokenInput").fill(token);
  await page.keyboard.press("Enter");
  await page.locator("#roomsView").waitFor({ state: "visible" });
}

async function openUnlocked(page: any, origin: string) {
  await unlockOnly(page, origin);
  await page.locator(".room-row").first().click();
  await page.locator("#detailView").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.activeElement?.id === "detailHeading");
}

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };
async function waitFor(check: () => boolean, timeout = 3000) {
  const deadline = Date.now() + timeout;
  for (;;) { if (check()) return; if (Date.now() > deadline) throw new Error("condition not met in time"); await Bun.sleep(5); }
}
const measureList = (page: any) => page.evaluate(() => {
  const list = document.querySelector<HTMLElement>("#roomList")!;
  const slot = document.querySelector<HTMLElement>("#roomsStatusSlot")!;
  const sweep = getComputedStyle(slot, "::after");
  return {
    top: list.getBoundingClientRect().top, slotHeight: slot.getBoundingClientRect().height,
    rows: document.querySelectorAll(".room-row").length, marked: document.querySelectorAll('.room-row[data-stable="yes"]').length,
    busy: list.getAttribute("aria-busy"), slotBusy: slot.dataset.busy ?? "",
    status: document.querySelector("#roomsStatus")?.textContent ?? "", focused: document.activeElement?.id ?? "",
    sweepDisplay: sweep.display, sweepAnimation: sweep.animationName,
  };
});
const resetMarks = (page: any) => page.evaluate(() => { const marks = (window as any).__marks; marks.click = 0; marks.headers = 0; marks.responses = 0; marks.renders.length = 0; });
const instrument = (page: any) => page.evaluate(() => {
  const marks = { click: 0, headers: 0, responses: 0, renders: [] as number[] };
  (window as any).__marks = marks;
  window.addEventListener("click", () => { marks.click = performance.now(); }, true);
  const nativeFetch = window.fetch.bind(window);
  (window as any).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await nativeFetch(input, init);
    marks.headers = performance.now();
    marks.responses += 1;
    return response;
  };
  new MutationObserver(() => marks.renders.push(performance.now())).observe(document.querySelector("#roomList")!, { childList: true });
});

test.skipIf(!browserModule)("operator console lists rooms, recovers ownership, and handles conflict/401", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  if (!existsSync(jsPath)) throw new Error("Run `bun run build:web` before `bun test src/tests/web-operator.test.ts`");
  const { origin, state, stop } = harness();
  let browser: any;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: "light" });
    page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    page.on("console", (message: any) => {
      if (message.type() !== "error") return;
      const text = message.text();
      // Expected 401/409 responses show in the console as resource failures.
      if (!/Failed to load resource:.*\b(?:401|409)\b/.test(text)) errors.push(text);
    });
    await page.goto(`${origin}/system`);
    await page.locator("#gateView").waitFor({ state: "visible" });
    expect(state.requests.length).toBe(0);
    expect(await page.locator("#tokenInput").inputValue()).toBe("");

    // Unlock clears the field immediately, and every API call carries the key.
    await page.locator("#tokenInput").fill(token);
    await page.keyboard.press("Enter");
    await page.locator("#roomsView").waitFor({ state: "visible" });
    expect(await page.locator("#tokenInput").inputValue()).toBe("");
    expect(await page.locator(".room-row").count()).toBe(2);
    expect(await page.locator(".room-name").first().textContent()).toBe("Alpha <b>Room</b>");
    expect(await page.locator(".room-name b").count()).toBe(0);
    expect(state.requests.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    expect(await page.content()).not.toContain(token);
    expect(page.url()).not.toContain(token);

    const listMetrics = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth <= innerWidth,
      row: document.querySelector<HTMLElement>(".room-row")!.getBoundingClientRect().height,
    }));
    expect(listMetrics.overflow).toBe(true);
    expect(listMetrics.row).toBeGreaterThanOrEqual(44);

    // Open the room, read the returned metadata, and cancel the final confirmation.
    await page.locator(".room-row").first().click();
    await page.locator("#detailView").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.activeElement?.id === "detailHeading");
    expect(await page.locator("#detailHeading").textContent()).toBe("Alpha <b>Room</b>");
    expect(await page.locator("#detailMeta").textContent()).toContain("Owner: Alice");
    expect(await page.locator(".candidate").count()).toBe(2);
    expect(await page.locator(".audit-row").count()).toBe(1);
    const controls = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth <= innerWidth,
      back: document.querySelector<HTMLElement>("#btnBack")!.getBoundingClientRect().height,
      review: document.querySelector<HTMLElement>("#btnReview")!.getBoundingClientRect().height,
    }));
    expect(controls.overflow).toBe(true);
    expect(controls.back).toBeGreaterThanOrEqual(40);
    expect(controls.review).toBeGreaterThanOrEqual(44);

    await page.locator(".candidate").first().click();
    const reason = "  Owner unavailable  ";
    await page.locator("#reasonInput").fill(reason);
    expect(await page.locator("#reasonCount").textContent()).toBe(String(reason.length));
    await page.locator("#btnReview").click();
    await page.locator("#confirmDialog[open]").waitFor();
    expect(await page.locator("#confirmFrom").textContent()).toBe("Alice");
    expect(await page.locator("#confirmTo").textContent()).toBe("Bob");
    expect(await page.locator("#confirmReason").textContent()).toBe("Owner unavailable");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("btnCancelConfirm");
    const dialogFit = await page.evaluate(() => {
      const rect = document.querySelector<HTMLElement>("#confirmDialog")!.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight };
    });
    expect(dialogFit.left).toBeGreaterThanOrEqual(0);
    expect(dialogFit.right).toBeLessThanOrEqual(dialogFit.width);
    expect(dialogFit.top).toBeGreaterThanOrEqual(0);
    expect(dialogFit.bottom).toBeLessThanOrEqual(dialogFit.height);
    await page.keyboard.press("Escape");
    await page.locator("#confirmDialog").waitFor({ state: "hidden" });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("btnReview");
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(0);

    // A double click during a held POST sends one request only.
    let release!: () => void;
    state.hold = new Promise<void>((resolve) => { release = resolve; });
    await page.locator("#btnReview").click();
    await page.locator("#confirmDialog[open]").waitFor();
    await page.evaluate(() => { const button = document.querySelector<HTMLButtonElement>("#btnConfirm")!; button.click(); button.click(); });
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>("#btnConfirm")?.disabled === true);
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(1);
    state.hold = null;
    release();
    await page.locator("#confirmDialog").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.querySelector("#detailStatus")?.textContent?.includes("Ownership recovered"));
    expect(await page.locator("#detailStatus").textContent()).toBe("Ownership recovered.");
    expect(await page.locator("#detailMeta").textContent()).toContain("Owner: Bob");
    expect(await page.locator(".audit-row").count()).toBe(2);
    expect(await page.locator(".candidate").count()).toBe(1);
    const post = state.requests.find((request) => request.method === "POST")!;
    expect(post.body).toEqual({ membershipID: "m-bob", expectedOwnerId: "Alice", expectedOwnerMembershipID: "m-alice", reason: "Owner unavailable" });

    // Conflict: reload the stale snapshot once, show a notice, and never retry by itself.
    state.details["room-alpha"]!.room.ownerId = "Dana";
    state.details["room-alpha"]!.room.ownerMembershipID = "m-dana";
    state.conflict = true;
    const postsBefore = state.requests.filter((request) => request.method === "POST").length;
    await page.locator(".candidate").filter({ hasText: "Carol" }).click();
    await page.locator("#reasonInput").fill("Second attempt");
    await page.locator("#btnReview").click();
    await page.locator("#confirmDialog[open]").waitFor();
    await page.locator("#btnConfirm").click();
    await page.waitForFunction(() => /changed while you were reviewing/i.test(document.querySelector("#detailStatus")?.textContent ?? ""));
    expect(await page.locator("#detailMeta").textContent()).toContain("Owner: Dana");
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(postsBefore + 1);
    await page.waitForTimeout(250);
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(postsBefore + 1);

    // 401 locks the page and drops the previous view and key.
    state.conflict = false;
    state.rejectNext = true;
    await page.locator("#btnBack").click();
    await page.locator("#btnRefresh").click();
    await page.locator("#gateView").waitFor({ state: "visible" });
    expect(await page.locator("#gateError").textContent()).toContain("rejected");
    expect(await page.locator(".room-row").count()).toBe(0);
    expect(await page.locator("#tokenInput").inputValue()).toBe("");
    expect(await page.locator("#roomsView").isVisible()).toBe(false);
    expect(await page.locator("#detailView").isVisible()).toBe(false);
    const callsBefore = state.requests.length;
    await page.locator("#btnUnlock").click();
    expect(state.requests.length).toBe(callsBefore);
    expect(await page.locator("#gateError").textContent()).toContain("Enter the server access key");
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    stop();
  }
}, 90000);

test.skipIf(!browserModule)("an ambiguous recovery reads the latest owner and never repeats the POST", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  if (!existsSync(jsPath)) throw new Error("Run `bun run build:web` before `bun test src/tests/web-operator.test.ts`");
  const { origin, state, stop } = harness();
  state.postMode = "written500";
  let browser: any;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    page.setDefaultTimeout(15000);
    await openUnlocked(page, origin);
    await page.locator(".candidate").filter({ hasText: "Bob" }).click();
    await page.locator("#reasonInput").fill("Ambiguous write");
    await page.locator("#btnReview").click();
    await page.locator("#confirmDialog[open]").waitFor();
    await page.locator("#btnConfirm").click();
    await page.locator("#confirmDialog").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.querySelector("#detailMeta")?.textContent?.includes("Owner: Bob"));
    const status = await page.locator("#detailStatus").textContent();
    expect(status).toContain("did not confirm");
    expect(status).not.toContain("Nothing changed");
    expect(status).not.toContain("already owned");
    expect(await page.locator("#detailError").isHidden()).toBe(true);
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(1);
    expect(state.requests.filter((request) => request.method === "GET" && request.path === "/system/rooms/room-alpha").length).toBe(2);
    expect(await page.locator(".candidate").count()).toBe(1);
    expect(await page.locator(".audit-row").count()).toBe(2);
    // A manual retry is a fresh action; the page never repeated the POST on its own.
    await page.locator(".candidate").first().click();
    await page.locator("#reasonInput").fill("Retry manually");
    await page.locator("#btnReview").click();
    await page.locator("#confirmDialog[open]").waitFor();
    await page.locator("#btnCancelConfirm").click();
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(1);
  } finally {
    await browser?.close();
    stop();
  }
}, 60000);

test.skipIf(!browserModule)("a failed conflict reread invalidates the stale detail and offers a fresh reopen", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  if (!existsSync(jsPath)) throw new Error("Run `bun run build:web` before `bun test src/tests/web-operator.test.ts`");
  const { origin, state, stop } = harness();
  state.conflict = true;
  let browser: any;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    page.setDefaultTimeout(15000);
    await openUnlocked(page, origin);
    state.failDetail = true;
    await page.locator(".candidate").filter({ hasText: "Bob" }).click();
    await page.locator("#reasonInput").fill("Conflict reload fails");
    await page.locator("#btnReview").click();
    await page.locator("#confirmDialog[open]").waitFor();
    await page.locator("#btnConfirm").click();
    await page.locator("#confirmDialog").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.querySelector("#detailError")?.textContent?.includes("Back to rooms"));
    const error = await page.locator("#detailError").textContent();
    expect(error).toContain("could not be loaded");
    expect(error).not.toContain("refresh");
    expect(await page.locator("#recoverForm").isHidden()).toBe(true);
    expect(await page.locator(".candidate").count()).toBe(0);
    expect(await page.locator(".audit-row").count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("btnBack");
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(1);
    await page.locator("#btnBack").click();
    await page.locator("#roomsView").waitFor({ state: "visible" });
    await page.locator(".room-row").first().click();
    await page.locator("#detailView").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelector("#detailMeta")?.textContent?.includes("Owner: Alice"));
    expect(await page.locator("#recoverForm").isVisible()).toBe(true);
    expect(await page.locator("#detailError").isHidden()).toBe(true);
    expect(state.requests.filter((request) => request.method === "POST").length).toBe(1);
  } finally {
    await browser?.close();
    stop();
  }
}, 60000);

test.skipIf(!browserModule)("explicit refresh holds 150ms, keeps wide and narrow geometry, and ignores stale auth", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  if (!existsSync(jsPath)) throw new Error("Run `bun run build:web` before `bun test src/tests/web-operator.test.ts`");
  const { origin, state, stop } = harness();
  let browser: any;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1024, height: 800 } });
    page.setDefaultTimeout(15000);
    await unlockOnly(page, origin);
    await instrument(page);
    for (const viewport of [{ width: 1024, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const base = await measureList(page);
      await resetMarks(page);
      await page.evaluate(() => document.querySelector(".room-row")!.setAttribute("data-stable", "yes"));
      const release = deferred();
      state.listHold = release.promise;
      const seen = state.requests.length;
      await page.locator("#btnRefresh").click();
      await waitFor(() => state.requests.length > seen);
      await page.waitForFunction(() => document.querySelector("#btnRefresh")?.getAttribute("aria-disabled") === "true");
      const during = await measureList(page);
      expect(during.rows).toBe(base.rows);
      expect(during.marked).toBe(1);
      expect(during.busy).toBe("true");
      expect(during.slotBusy).toBe("true");
      expect(during.status).toContain("Refreshing");
      expect(during.focused).toBe("btnRefresh");
      expect(during.sweepAnimation).toBe("operator-sweep");
      expect(Math.abs(during.top - base.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(during.slotHeight - base.slotHeight)).toBeLessThanOrEqual(1);
      expect(during.slotHeight).toBeGreaterThanOrEqual(18);
      await page.emulateMedia({ reducedMotion: "reduce" });
      expect((await measureList(page)).sweepDisplay).toBe("none");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      release.resolve();
      await page.waitForFunction(() => document.querySelector("#btnRefresh")?.getAttribute("aria-disabled") !== "true");
      const after = await measureList(page);
      expect(after.rows).toBe(base.rows);
      expect(after.marked).toBe(0);
      expect(after.busy).toBe("false");
      expect(after.slotBusy).toBe("");
      expect(after.status).toBe("");
      expect(Math.abs(after.top - base.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(after.slotHeight - base.slotHeight)).toBeLessThanOrEqual(1);
      const marks = await page.evaluate(() => (window as any).__marks);
      expect(marks.renders.length).toBe(1);
      expect(marks.renders[0] - marks.click).toBeGreaterThanOrEqual(148);
    }
    // A slow response replaces as soon as it lands; it never adds another hold.
    state.listDelay = 220;
    await resetMarks(page);
    await page.locator("#btnRefresh").click();
    await page.waitForFunction(() => document.querySelector("#btnRefresh")?.getAttribute("aria-disabled") !== "true");
    const slow = await page.evaluate(() => (window as any).__marks);
    expect(slow.renders.length).toBe(1);
    expect(slow.renders[0] - slow.click).toBeGreaterThanOrEqual(200);
    expect(slow.renders[0] - slow.headers).toBeLessThan(100);
    state.listDelay = 0;
    // A stale 401 must not lock an authorization made with the same key.
    state.rejectList = true;
    const held = deferred();
    state.listHold = held.promise;
    const before = state.requests.length;
    await page.locator("#btnRefresh").click();
    await waitFor(() => state.requests.length > before);
    await page.waitForFunction(() => document.querySelector("#btnRefresh")?.getAttribute("aria-disabled") === "true");
    await page.locator("#btnLock").click();
    await page.locator("#gateView").waitFor({ state: "visible" });
    await page.locator("#tokenInput").fill(token);
    await page.keyboard.press("Enter");
    await page.locator("#roomsView").waitFor({ state: "visible" });
    const responses = await page.evaluate(() => (window as any).__marks.responses);
    held.resolve();
    await page.waitForFunction((count: number) => (window as any).__marks.responses > count, responses);
    expect(await page.locator("#gateView").isVisible()).toBe(false);
    expect(await page.locator("#roomsView").isVisible()).toBe(true);
    expect(await page.locator(".room-row").count()).toBe(2);
  } finally {
    await browser?.close();
    stop();
  }
}, 60000);

test.skipIf(!browserModule)("operator console stays locked when the server does not opt in", async () => {
  const { chromium } = await import(pathToFileURL(browserModule!).href);
  if (!existsSync(jsPath)) throw new Error("Run `bun run build:web` before `bun test src/tests/web-operator.test.ts`");
  const { origin, state, stop } = harness();
  state.noOptIn = true;
  let browser: any;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_UI_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.goto(`${origin}/system`);
    await page.locator("#tokenInput").fill(token);
    await page.locator("#btnUnlock").click();
    await page.waitForFunction(() => document.querySelector("#gateError")?.textContent?.includes("not enabled"));
    expect(await page.locator("#gateView").isVisible()).toBe(true);
    expect(await page.locator("#roomsView").isVisible()).toBe(false);
    expect(await page.locator(".room-row").count()).toBe(0);
    expect(await page.locator("#tokenInput").inputValue()).toBe("");
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    stop();
  }
}, 60000);
