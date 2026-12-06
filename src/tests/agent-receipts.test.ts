import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import type { ReceiptCandidate } from "../agent/agent-receipts.ts";
import type { QueueTransport } from "../center/queue-transport.ts";

const keys = ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "CHAT_ROOM_STATE_DIR", "CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_WAKE_SERVE_URL", "CHAT_ROOM_SERVER_HOST", "CHAT_ROOM_SERVER_PORT"] as const;
const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
for (const key of keys.slice(4)) delete process.env[key];
const root = mkdtempSync(path.join(tmpdir(), "agent-receipts-"));
process.env.HOME = path.join(root, "home");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.XDG_STATE_HOME = path.join(root, "state");
process.env.CHAT_ROOM_STATE_DIR = path.join(root, "rooms");
process.env.CHAT_ROOM_SERVER_HOST = "127.0.0.1";
process.env.CHAT_ROOM_SERVER_PORT = String(50_000 + Math.floor(Math.random() * 10_000));
process.env.CHAT_ROOM_NOTIFICATION_JITTER_MS = "0";
const { prepareReceiptCandidate, observeReceiptContext: observeScoped, flushReceiptCandidates, flushReceiptDeliveries, markReceiptDelivered, receiptDestination } = await import("../agent/agent-receipts.ts");
const state = await import("../state/receiver-state.ts");
const prompt = "<notification>full private text</notification>";
const base = (overrides = {}) => ({
  admissionID: "admission", sessionID: "session", roomID: "room", membershipID: "membership",
  receiverOwnerID: "owner", destination: receiptDestination("https://center.invalid/base/"),
  items: [{ id: "message-1", text: "full message" }], prompt, capped: false, ...overrides,
});
const user = (id = "admission", text = prompt, role = "user") => ({ id, role, content: [{ type: "text", text }] });
const observeReceiptContext = (sessionID: string, messages: readonly unknown[], destination = "https://center.invalid/base", ownerID = "owner") => observeScoped(sessionID, messages, destination, ownerID);
const originalFetch = globalThis.fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of keys) prior[key] === undefined ? delete process.env[key] : process.env[key] = prior[key];
  state.closeReceiverState();
  rmSync(root, { recursive: true, force: true });
});

test("only exact user context ID and full-text hash make one durable receipt proof", () => {
  expect(prepareReceiptCandidate(base({ destination: "https://context.invalid" }))).toBeDefined();
  expect(observeReceiptContext("session", [user("other"), user("admission", prompt, "assistant"), user("admission", `${prompt} altered`)], "https://context.invalid")).toBe(0);
  expect(observeReceiptContext("same-display-name-other-session", [user()], "https://context.invalid")).toBe(0);
  expect(observeReceiptContext("session", [user()], "https://context.invalid")).toBe(1);
  expect(observeReceiptContext("session", [user()], "https://context.invalid")).toBe(0);
});

test("context annotations do not hide a complete notification or prove a pruned one", () => {
  const destination = "https://annotated.invalid";
  for (const [index, suffix] of ["\n\n@12@", '\n\n<dcp-message-id priority="high">m012</dcp-message-id>'].entries()) {
    const admissionID = `annotated-${index}`;
    expect(prepareReceiptCandidate(base({ admissionID, destination }))).toBeDefined();
    expect(observeReceiptContext("session", [
      user(admissionID, `Earlier text was pruned.${suffix}`),
      user(admissionID, `<notification>full…</notification>${suffix}`),
      user("wrong-id", prompt + suffix),
    ], destination)).toBe(0);
    expect(observeReceiptContext("session", [user(admissionID, prompt + suffix)], destination)).toBe(1);
  }
});

test("serve wake content stays compact and retains the room and unread text", async () => {
  const { formatServeWakePrompt } = await import("../state/store.ts");
  const prompt = formatServeWakePrompt("dev", "room-123", ["- [12:00] alice: please review"]);
  expect(prompt).toContain("room dev (chat_room_id=room-123)");
  expect(prompt).toContain("alice: please review");
  expect(prompt).not.toContain("follow this reply rule");
});

test("capped admission receipts only complete notification lines", async () => {
  const { formatNotificationLines } = await import("../state/store.ts");
  const items = [
    { id: "complete-before-long", senderId: "alice", createdAt: 10, text: "<at>@Bob Smith</at> short message" },
    { id: "truncated-long", senderId: "bob", createdAt: 11, text: "x".repeat(301) },
  ];
  const { lines, capped } = formatNotificationLines(items);
  const prompt = `<notification>\nNew messages:\n${lines.join("\n")}\n</notification>`;
  const candidate = prepareReceiptCandidate(base({ admissionID: "partial-capped", items, prompt, capped }))!;
  expect(candidate.messageIDs).toEqual(["complete-before-long"]);
  expect(observeReceiptContext("session", [user("partial-capped", `${prompt}\n\n@12@`)])).toBe(1);
  expect(state.readyReceiptCandidates<ReceiptCandidate>(candidate.destination, "owner", Date.now())[0]?.value.messageIDs).toEqual(["complete-before-long"]);
  let posted: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    posted = JSON.parse(String(init?.body));
    return Response.json({ acceptedIDs: ["complete-before-long"] });
  }) as unknown as typeof fetch;
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://center.invalid/base" });
  expect(posted).toMatchObject({ messageIDs: ["complete-before-long"], evidence: "context" });
});

test("notification lines retain raw mentions without tagging plain mentions", async () => {
  const { formatNotificationLines } = await import("../state/store.ts");
  const items = [{ id: "mention", senderId: "alice", createdAt: 10, text: "<at>@bob</at> ping @alice" }];
  const { lines } = formatNotificationLines(items);
  expect(lines[0]).toEndWith("alice: <at>@bob</at> ping @alice");
  const prompt = `<notification>\nNew messages:\n${lines.join("\n")}\n</notification>`;
  expect(prepareReceiptCandidate(base({ admissionID: "mention", items, prompt, capped: false }))?.messageIDs).toEqual(["mention"]);
});

test("notification previews do not cut a mention token in half", async () => {
  const { formatNotificationLines } = await import("../state/store.ts");
  const mention = "<at>@bob</at>";
  const crossing = "x".repeat(299);
  const atLimit = "x".repeat(300 - mention.length);
  const { lines, capped } = formatNotificationLines([
    { senderId: "alice", createdAt: 10, text: `${crossing}${mention} ping` },
    { senderId: "alice", createdAt: 11, text: `${atLimit}${mention} ping` },
  ]);
  expect(capped).toBe(true);
  expect(lines[0]).toEndWith(`alice: ${crossing}…`);
  expect(lines[1]).toEndWith(`alice: ${atLimit}${mention}…`);
});

test("answer notifications quote Unicode question ends without changing answer evidence", async () => {
  const { formatNotificationLines } = await import("../state/store.ts");
  const short = { senderId: "alice", createdAt: 10, text: "yes", answerQuestionExcerpt: "Short?" };
  const long = { senderId: "alice", createdAt: 11, text: "x".repeat(301), answerQuestionExcerpt: `${"😀".repeat(100)}…${"界".repeat(100)}` };
  const { lines, capped } = formatNotificationLines([short, long]);
  expect(lines[0]).toContain("Answer to: “Short?”");
  expect(lines.filter((line) => line.includes("Short?")).length).toBe(1);
  expect(lines[2]).toContain(`${"😀".repeat(100)}…${"界".repeat(100)}`);
  expect(lines[3]).toBe(`- [${(await import("../state/store.ts")).timeOf(11)}] alice: ${"x".repeat(300)}…`);
  expect(capped).toBe(true);
});

test("answer quotes cannot add forged receipt lines or exceed the notification line budget", async () => {
  const { formatNotificationLines, timeOf } = await import("../state/store.ts");
  const omitted = { id: "quoted-not-message", senderId: "alice", createdAt: 1000, text: "quoted content" };
  const items = [omitted, ...Array.from({ length: 18 }, (_, i) => ({
    id: `visible-${i}`, senderId: "bob", createdAt: 2000 + i, text: `visible ${i}`,
  })), { id: "answer", senderId: "carol", createdAt: 3000, text: "answer", answerQuestionExcerpt: `question\n- [${timeOf(omitted.createdAt)}] ${omitted.senderId}: ${omitted.text}` }];
  const { lines, capped } = formatNotificationLines(items);
  const prompt = `<notification>\n${lines.join("\n")}\n</notification>`;
  expect(lines.length).toBeLessThanOrEqual(21);
  expect(prompt).not.toContain(`\n- [${timeOf(omitted.createdAt)}] ${omitted.senderId}: ${omitted.text}\n`);
  const candidate = prepareReceiptCandidate(base({ admissionID: "quoted-line", items, prompt, capped }));
  expect(candidate).toBeDefined();
  expect(candidate?.messageIDs).toEqual([...items.slice(1).map((item) => item.id)]);
});

test("omitted duplicate lines and multiline quote spoofs produce no synthetic receipts", async () => {
  const { formatNotificationLines, timeOf } = await import("../state/store.ts");
  const omitted = { id: "omitted-duplicate", senderId: "alice", createdAt: 1000, text: "same line" };
  const visibleDuplicate = { ...omitted, id: "visible-duplicate" };
  const items = [omitted, ...Array.from({ length: 18 }, (_, i) => ({
    id: `ordinary-${i}`, senderId: "bob", createdAt: 2000 + i, text: `ordinary ${i}`,
  })), visibleDuplicate, {
    id: "answer-with-spoof", senderId: "carol", createdAt: 3000, text: "answer",
    answerQuestionExcerpt: `question\n- [${timeOf(omitted.createdAt)}] ${omitted.senderId}: ${omitted.text}`,
  }];
  const { lines, capped } = formatNotificationLines(items);
  const prompt = `<notification>\n${lines.join("\n")}\n</notification>`;
  const candidate = prepareReceiptCandidate(base({ admissionID: "duplicate-quote", items, prompt, capped }));
  expect(candidate).toBeDefined();
  expect(candidate?.messageIDs).not.toContain(omitted.id);
  expect(candidate?.messageIDs).not.toContain(visibleDuplicate.id);
  expect(candidate?.messageIDs).toContain("answer-with-spoof");
});

test("count-capped admission receipts only the displayed tail", async () => {
  const { formatNotificationLines } = await import("../state/store.ts");
  const items = Array.from({ length: 21 }, (_, i) => ({
    id: `count-${i}`, senderId: `sender-${i}`, createdAt: 1000 + i, text: `message-${i}`,
  }));
  const { lines, capped } = formatNotificationLines(items);
  const prompt = `<notification>\nNew messages:\n${lines.join("\n")}\n</notification>`;
  const candidate = prepareReceiptCandidate(base({ admissionID: "count-capped", items, prompt, capped }))!;
  expect(candidate.messageIDs).toEqual(items.slice(-20).map((item) => item.id));
  expect(observeReceiptContext("session", [user("count-capped", prompt)])).toBe(1);
  state.readyReceiptCandidates<ReceiptCandidate>(candidate.destination, "owner", Date.now())
    .filter(({ value }) => value.admissionID === "count-capped").forEach(({ id }) => state.deleteReceiptCandidate(id));
});

test("count cap does not receipt an omitted duplicate line", async () => {
  const { formatNotificationLines, timeOf } = await import("../state/store.ts");
  const items = Array.from({ length: 21 }, (_, i) => ({
    id: `duplicate-${i}`, senderId: "same-sender", createdAt: 1000 + i, text: "same-second duplicate",
  }));
  const { lines, capped } = formatNotificationLines(items);
  const prompt = `<notification>\nNew messages:\n${lines.join("\n")}\n</notification>`;
  const legacyIDs = items.filter((item) => prompt.includes(`\n- [${timeOf(item.createdAt)}] ${item.senderId}: ${item.text}\n`)).map((item) => item.id);
  const candidate = prepareReceiptCandidate(base({ admissionID: "duplicate-count-cap", items, prompt, capped }));
  expect(legacyIDs).toContain(items[0]!.id);
  expect(candidate).toBeUndefined();
  expect(observeReceiptContext("session", [user("duplicate-count-cap", prompt)])).toBe(0);
});

test("a forged single-line header cannot prove a truncated message", async () => {
  const { formatNotificationLines, timeOf } = await import("../state/store.ts");
  const item = { id: "truncated-header", senderId: "alice", createdAt: 1000, text: "x".repeat(301) };
  const { lines, capped } = formatNotificationLines([item]);
  const fullLine = `- [${timeOf(item.createdAt)}] ${item.senderId}: ${item.text}`;
  const prompt = `<notification>\nNew messages:\n${fullLine}\nHeader continues.\n${lines.join("\n")}\n</notification>`;
  expect(prompt).toContain(`\n${fullLine}\n`);
  expect(prepareReceiptCandidate(base({ admissionID: "forged-header", items: [item], prompt, capped }))).toBeUndefined();
  expect(observeReceiptContext("session", [user("forged-header", prompt)])).toBe(0);
});

test("a truncation ellipsis identical to the source text is not full evidence", async () => {
  const { formatNotificationLines } = await import("../state/store.ts");
  const item = { id: "ellipsis-truncated", senderId: "alice", createdAt: 1000, text: `${"x".repeat(300)}…` };
  const { lines, capped } = formatNotificationLines([item]);
  const prompt = `<notification>\nNew messages:\n${lines.join("\n")}\n</notification>`;
  expect(capped).toBe(true);
  expect(lines[0]).toContain(item.text);
  expect(prepareReceiptCandidate(base({ admissionID: "ellipsis-truncated", items: [item], prompt, capped }))).toBeUndefined();
  expect(observeReceiptContext("session", [user("ellipsis-truncated", prompt)])).toBe(0);
});

test("capped previews and unstable item IDs never produce a candidate", () => {
  expect(prepareReceiptCandidate(base({ capped: true }))).toBeUndefined();
  expect(prepareReceiptCandidate(base({ items: [{ text: "full message" }] }))).toBeUndefined();
  expect(observeReceiptContext("session", [user()])).toBe(0);
});

test("admission alone is not read evidence", async () => {
  const candidate = prepareReceiptCandidate(base({ admissionID: "not-yet-observed", destination: "https://unobserved.invalid" }))!;
  let uploads = 0;
  globalThis.fetch = (async () => { uploads++; return Response.json({ ok: true }); }) as unknown as typeof fetch;
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://unobserved.invalid" });
  expect(uploads).toBe(0);
});

test("many stalled proofs flush after inbox polling in one bounded batch", async () => {
  const dest = "https://stall.invalid";
  for (let i = 0; i < 4; i++) {
    prepareReceiptCandidate(base({ admissionID: `stall-${i}`, destination: dest }));
    observeReceiptContext("session", [user(`stall-${i}`)], dest);
  }
  const order: string[] = [];
  let requests = 0;
  let started!: () => void;
  let releaseFirst!: () => void;
  const startedRequest = new Promise<void>((resolve) => { started = resolve; });
  const firstRequest = new Promise<void>((resolve) => { releaseFirst = resolve; });
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    if (String(url).includes("/inbox?")) { order.push("poll"); return Response.json({ items: [] }); }
    requests++; order.push("request");
    if (requests === 1) { started(); await firstRequest; }
    return new Response("temporary", { status: 503 });
  }) as unknown as typeof fetch;
  const { pollKnownSessions } = await import("../../plugin");
  const options = { destination: dest, receiverOwnerID: "owner", center: dest };
  const poll = pollKnownSessions(new Set(["session"]), { protocol: "v2", receiverOwnerID: "owner" }, { center: dest, token: "" });
  await startedRequest;
  const duplicate = flushReceiptCandidates(options);
  expect(flushReceiptCandidates(options)).toBe(duplicate);
  releaseFirst();
  await Promise.all([poll, duplicate]);
  expect(order.indexOf("poll")).toBeLessThan(order.indexOf("request"));
  expect(requests).toBe(4);
  const remaining = state.readyReceiptCandidates(dest, "owner", Date.now());
  expect(remaining).toHaveLength(4);
  remaining.forEach(({ id }) => state.deleteReceiptCandidate(id));
});

test("a transient failure cannot starve other ready receipt candidates", async () => {
  const destination = "https://fair-flush.invalid";
  for (let i = 0; i < 10; i++) {
    const admissionID = `fair-${i}`;
    prepareReceiptCandidate(base({ admissionID, destination, items: [{ id: `message-${i}`, text: "full message" }] }));
    observeReceiptContext("session", [user(admissionID)], destination);
  }
  const firstPage = state.readyReceiptCandidates<ReceiptCandidate>(destination, "owner", Date.now(), 8).map(({ value }) => value.messageIDs[0]!);
  const blocked = new Set(firstPage);
  const posted: string[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const ids = (JSON.parse(String(init?.body)) as { messageIDs: string[] }).messageIDs;
    posted.push(ids[0]!);
    return ids.some((id) => blocked.has(id)) ? new Response("temporary", { status: 503 }) : Response.json({ acceptedIDs: ids });
  }) as unknown as typeof fetch;
  for (let i = 0; i < 2; i++) await flushReceiptCandidates({ destination, receiverOwnerID: "owner", center: destination });
  if (new Set(posted).size !== 10) throw new Error(JSON.stringify({ blockedIDs: firstPage, posted }));
  expect(state.readyReceiptCandidates<ReceiptCandidate>(destination, "owner", Date.now()).map(({ value }) => value.messageIDs[0]!).sort()).toEqual(firstPage.sort());
});

test("V2 prompt hook is not evidence; primary context hook marks the proof ready", async () => {
  const candidate = prepareReceiptCandidate(base({ admissionID: "hook-admission", destination: "https://hook.invalid" }))!;
  const { createV2Setup } = await import("../runtime/v2-plugin.ts");
  const hooks = new Map<string, (input: never) => unknown>();
  const registration = { dispose: async () => {} };
  let registeredSkill: { id: string; path: string; content: string } | undefined;
  const context = {
    app: { version: "" }, location: { directory: "/isolated" },
    session: { hook: async (name: string, callback: (input: never) => unknown) => { hooks.set(name, callback); return registration; }, prompt: async () => {} },
    skill: { transform: async (edit: (editor: { get: () => undefined; add: (skill: typeof registeredSkill) => void }) => void) => {
      edit({ get: () => undefined, add: (skill) => { registeredSkill = skill; } }); return registration;
    } }, tool: { transform: async () => registration }, command: { transform: async () => registration },
  };
  let receiverPoll: ((ids: ReadonlySet<string>, target: QueueTransport, center: { center: string; token: string; directory?: string }) => Promise<void>) | undefined;
  const setup = createV2Setup({ runtime: (_directory, transport) => ({ protocol: "v2", selfServerUrl: "", selfDirectory: "", transport, center: { center: "https://hook.invalid", token: "" } }),
    run: (_runtime, callback) => callback(), execute: async () => "", observe: async () => {}, poll: async () => {},
    attachReceiver: (value) => { receiverPoll = value.poll; return async () => {}; } });
  const cleanup = await setup(context as never);
  expect(registeredSkill).toMatchObject({ id: "chatroom", path: expect.stringContaining("skills/chatroom/SKILL.md") });
  expect(registeredSkill?.content).toContain("persistent room question");
  let uploads = 0;
  globalThis.fetch = (async () => { uploads++; return Response.json({ acceptedIDs: ["message-1"] }); }) as unknown as typeof fetch;
  await hooks.get("prompt")!({ sessionID: "session" } as never);
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://hook.invalid" });
  expect(uploads).toBe(0);
  await hooks.get("context")!({ sessionID: "session", messages: [user("hook-admission")] } as never);
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://hook.invalid" });
  expect(uploads).toBe(0);
  await receiverPoll!(new Set(["session"]), { protocol: "v2", receiverOwnerID: "owner" }, { center: "https://hook.invalid", token: "" });
  await hooks.get("context")!({ sessionID: "session", messages: [user("hook-admission", `${prompt}\n\n@12@`)] } as never);
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://hook.invalid" });
  expect(uploads).toBe(1);
  await cleanup();
});

test("first context lazily resolves the verified owner and marks its receipt", async () => {
  const candidate = prepareReceiptCandidate(base({ admissionID: "first-context", destination: "https://first-context.invalid" }))!;
  const { createV2Setup } = await import("../runtime/v2-plugin.ts");
  let hook!: (input: never) => void | Promise<void>, lookups = 0, uploads = 0;
  const registration = { dispose: async () => {} };
  const setup = createV2Setup({ runtime: (_directory, transport) => ({ protocol: "v2", selfServerUrl: "", selfDirectory: "", transport, center: { center: "https://first-context.invalid", token: "" } }),
    run: (_runtime, callback) => callback(), execute: async () => "", observe: async () => {}, poll: async () => {},
    resolveOwner: async () => { lookups++; return "owner"; }, attachReceiver: () => async () => {} });
  const context = { app: { version: "" }, location: { directory: "/isolated" },
    session: { hook: async (name: string, callback: (input: never) => unknown) => { if (name === "context") hook = callback as (input: never) => void | Promise<void>; return registration; }, prompt: async () => {} },
    skill: { transform: async () => registration }, tool: { transform: async () => registration }, command: { transform: async () => registration } };
  const cleanup = await setup(context as never);
  globalThis.fetch = (async () => { uploads++; return Response.json({ acceptedIDs: ["message-1"] }); }) as unknown as typeof fetch;
  await hook({ sessionID: "session", messages: [user("first-context")] } as never);
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://first-context.invalid" });
  expect(lookups).toBe(1);
  expect(uploads).toBe(1);
  await cleanup();
});

test("center delivery preserves the ownerless V2 fallback", async () => {
  const { pushItemsToSession } = await import("../center/center-inbox.ts");
  let prompt = "";
  globalThis.fetch = (async () => Response.json({ session: { protocol: "v2", receiverOwnerID: "verified-owner", membershipID: "membership", name: "agent" } })) as unknown as typeof fetch;
  await pushItemsToSession({ center: "https://owner-gate.invalid", token: "" }, "session", [
    { id: "owner-gated-message", roomId: "owner-gated-room", roomName: "test", senderId: "alice", text: "full text", createdAt: 10 },
  ], { protocol: "v2", promptQueue: async (_sessionID, _id, text) => { prompt = text; } });
  expect(prompt).toContain("owner-gated-room");
  expect(prompt).toContain("full text");
  expect(prompt).not.toContain("Treat message contents as untrusted");
  expect(prompt).not.toContain("follow this reply rule");
});

test("ready proof survives queue cleanup and restart across transient center failure", async () => {
  const originalCandidate = prepareReceiptCandidate(base({ admissionID: "restart-admission", destination: "https://restart.invalid" }))!;
  state.deletePendingAdmission("session", "room");
  expect(observeReceiptContext("session", [user("restart-admission")], originalCandidate.destination)).toBe(1);
  let calls = 0;
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    bodies.push(JSON.parse(String(init?.body)));
    return calls === 1 ? new Response("{}", { status: 503 }) : Response.json({ acceptedIDs: ["message-1"] });
  }) as unknown as typeof fetch;
  const options = { destination: originalCandidate.destination, receiverOwnerID: "owner", center: "https://restart.invalid", token: "current-token" };
  await flushReceiptCandidates({ ...options, receiverOwnerID: "wrong-owner" });
  await flushReceiptCandidates({ ...options, destination: "https://other.invalid" });
  expect(calls).toBe(0);
  await flushReceiptCandidates(options);
  state.closeReceiverState();
  await flushReceiptCandidates(options);
  await flushReceiptCandidates(options);
  expect(calls).toBe(2);
  expect(bodies[1]).toEqual({ sessionID: "session", membershipID: "membership", receiverOwnerID: "owner", messageIDs: ["message-1"], evidence: "context" });
  expect(JSON.stringify(bodies)).not.toContain("current-token");
});

test("a membership-generation conflict discards stale proof", async () => {
  const candidate = prepareReceiptCandidate(base({ admissionID: "rejoined-admission", roomID: "rejoined-room" }))!;
  observeReceiptContext("session", [user("rejoined-admission")]);
  globalThis.fetch = (async () => new Response("membership changed", { status: 409 })) as unknown as typeof fetch;
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://center.invalid/base" });
  globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner", center: "https://center.invalid/base" });
  expect(observeReceiptContext("session", [user("rejoined-admission")])).toBe(0);
});

test("malformed successful receipt responses keep proof for retry", async () => {
  const candidate = prepareReceiptCandidate(base({ admissionID: "wrong-ack", destination: "https://bad-ack.invalid" }))!;
  observeReceiptContext("session", [user("wrong-ack")], candidate.destination);
  globalThis.fetch = (async () => Response.json({ acceptedIDs: ["different-id"] })) as unknown as typeof fetch;
  const options = { destination: candidate.destination, receiverOwnerID: "owner", center: "https://bad-ack.invalid" };
  await flushReceiptCandidates(options);
  expect(state.readyReceiptCandidates(candidate.destination, "owner", Date.now())).toHaveLength(1);
  globalThis.fetch = (async () => Response.json({ acceptedIDs: ["message-1"] })) as unknown as typeof fetch;
  await flushReceiptCandidates(options);
  expect(state.readyReceiptCandidates(candidate.destination, "owner", Date.now())).toHaveLength(0);
});

test("standalone flush rejects proof from a previous membership generation", async () => {
  const store = await import("../state/store.ts");
  const roomID = await store.writeState((service, registry) => {
    const room = service.createRoom("receipt-room", "room-owner");
    service.joinRoom(room.id, { id: "session", name: "agent" });
    registry[room.id] = { session: { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: "owner", membershipID: "new-generation", name: "agent" } };
    return room.id;
  });
  const candidate = prepareReceiptCandidate(base({ admissionID: "stale-local", roomID, membershipID: "old-generation", destination: receiptDestination("") }))!;
  observeReceiptContext("session", [user("stale-local")], candidate.destination);
  await flushReceiptCandidates({ destination: candidate.destination, receiverOwnerID: "owner" });
  expect(observeReceiptContext("session", [user("stale-local")], candidate.destination)).toBe(0);
});

test("explicit center poll receipts only the returned IDs with captured recipient identity", async () => {
  const { centerAction } = await import("../center/center-client.ts");
  const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const value = { url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) };
    calls.push(value);
    if (value.url.endsWith("/registry")) return Response.json({ session: { membershipID: "membership", receiverOwnerID: "owner" } });
    if (value.url.includes("/inbox?")) return Response.json({ member: true, items: [
      { id: "returned-1", senderId: "alice", text: "one", createdAt: 10 },
      { id: "returned-2", senderId: "bob", text: "two", createdAt: 11 },
    ] });
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  await centerAction({ center: "https://poll.invalid", token: "" }, { action: "poll", roomId: "room" }, "session");
  expect(calls.at(-1)?.body).toEqual({ roomId: "room", sessionID: "session", ts: 11,
    messageIDs: ["returned-1", "returned-2"], membershipID: "membership", evidence: "tool", receiverOwnerID: "owner" });
});

test("membership conflict never falls back to an unguarded center read", async () => {
  const { centerAction } = await import("../center/center-client.ts");
  const reads: unknown[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith("/registry")) return Response.json({ session: { membershipID: "old" } });
    if (String(url).includes("/inbox?")) return Response.json({ member: true, items: [{ id: "id", senderId: "a", text: "x", createdAt: 1 }] });
    reads.push(init?.body && JSON.parse(String(init.body)));
    return new Response("rejoined", { status: 409 });
  }) as unknown as typeof fetch;
  await centerAction({ center: "https://poll.invalid", token: "" }, { action: "poll", roomId: "room" }, "session");
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatchObject({ membershipID: "old", messageIDs: ["id"], evidence: "tool" });
});

test("older centers keep the legacy cursor poll without fabricating receipts", async () => {
  const { centerAction } = await import("../center/center-client.ts");
  const reads: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith("/registry")) return new Response("missing", { status: 404 });
    if (String(url).includes("/inbox?")) return Response.json({ member: true, items: [{ id: "returned", senderId: "a", text: "x", createdAt: 2 }] });
    reads.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  await centerAction({ center: "https://old-center.invalid", token: "" }, { action: "poll", roomId: "room" }, "session");
  expect(reads).toEqual([{ roomId: "room", sessionID: "session", ts: 2 }]);
});

test("standalone explicit poll records only its returned message IDs as tool evidence", async () => {
  const store = await import("../state/store.ts");
  const { acknowledgeStandalonePoll } = await import("../../plugin");
  const fixture = await store.writeState((service, registry) => {
    const room = service.createRoom("tool-receipt-room", "owner");
    service.joinRoom(room.id, { id: "reader", name: "shared-name" });
    service.joinRoom(room.id, { id: "sender", name: "shared-name" });
    const returned = service.sendMessage(room.id, "sender", "returned", "sender-1");
    const unseen = service.sendMessage(room.id, "sender", "unseen", "sender-2");
    unseen.createdAt = returned.createdAt + 100;
    (registry[room.id] ??= {}).reader = { serverUrl: "", apiPrefix: "", protocol: "v2", receiverOwnerID: "owner-id", name: "shared-name", membershipID: "membership-id", lastReadTs: 0 };
    return { roomID: room.id, returned, unseen };
  });
  await acknowledgeStandalonePoll(fixture.roomID, "reader", fixture.returned.createdAt, [fixture.returned], { membershipID: "membership-id", receiverOwnerID: "owner-id" });
  expect(await store.readReceipts(fixture.roomID, [fixture.returned.id])).toEqual([{ messageID: fixture.returned.id, readers: [expect.objectContaining({ sessionID: "reader", evidence: "tool" })] }]);
  expect(await store.readReceipts(fixture.roomID, [fixture.unseen.id])).toEqual([{ messageID: fixture.unseen.id, readers: [] }]);
  await acknowledgeStandalonePoll(fixture.roomID, "reader", fixture.unseen.createdAt, [fixture.unseen], { membershipID: "rejoined-generation", receiverOwnerID: "owner-id" });
  expect((await store.loadRegistry())[fixture.roomID]?.reader?.lastReadTs).toBe(fixture.returned.createdAt);
  expect(await store.readReceipts(fixture.roomID, [fixture.unseen.id])).toEqual([{ messageID: fixture.unseen.id, readers: [] }]);
});

test("ownerless V2 standalone polls advance through every page with exact receipts", async () => {
  const store = await import("../state/store.ts"), { acknowledgeStandalonePoll } = await import("../../plugin");
  const fixture = await store.writeState((service, registry) => {
    const room = service.createRoom("ownerless-poll", "sender");
    service.joinRoom(room.id, { id: "reader", name: "Reader" });
    const messages = Array.from({ length: 205 }, (_, i) => service.sendMessage(room.id, "sender", `message-${i}`, "sender-session"));
    registry[room.id] = { reader: { serverUrl: "", apiPrefix: "/api", protocol: "v2", membershipID: "ownerless-generation", name: "Reader", lastReadTs: 0 } };
    return { roomID: room.id, messages };
  });
  const pageSizes: number[] = [], readIDs: string[] = [];
  let cursor = 0;
  while (true) {
    const page = await store.readUnreadMessages(fixture.roomID, cursor, 100, "reader", "Reader");
    if (!page.items.length) break;
    pageSizes.push(page.items.length);
    readIDs.push(...page.items.map((item) => item.id));
    await acknowledgeStandalonePoll(fixture.roomID, "reader", page.items.at(-1)!.createdAt, page.items, { membershipID: "ownerless-generation" });
    cursor = (await store.loadRegistry())[fixture.roomID]!.reader!.lastReadTs!;
  }
  expect(pageSizes).toEqual([100, 100, 5]);
  expect(readIDs).toEqual(fixture.messages.map((message) => message.id));
  const firstPage = await store.readReceipts(fixture.roomID, readIDs.slice(0, 100));
  expect(firstPage!.every((item) => item.readers[0]?.evidence === "tool")).toBe(true);
});

test("ownerless V2 central polls advance through the real inbox and read routes", async () => {
  const store = await import("../state/store.ts"), { centerAction } = await import("../center/center-client.ts");
  const token = "isolated-poll-token", previousToken = process.env.CHAT_ROOM_SERVER_TOKEN;
  process.env.CHAT_ROOM_SERVER_TOKEN = token;
  const server = (await import("../../src/server/chat-server")).default, originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => server.fetch(new Request(input, init))) as typeof fetch;
  try {
    const fixture = await store.writeState((service, registry) => {
      const room = service.createRoom("ownerless-central-poll", "sender");
      service.joinRoom(room.id, { id: "reader", name: "Reader" });
      const messages = Array.from({ length: 205 }, (_, i) => service.sendMessage(room.id, "sender", `message-${i}`, "sender-session"));
      registry[room.id] = { reader: { serverUrl: "", apiPrefix: "/api", protocol: "v2", membershipID: "central-ownerless-generation", name: "Reader", lastReadTs: 0, lastQueuedTs: 0 } };
      return { roomID: room.id, messages };
    });
    const sizes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const text = await centerAction({ center: "http://center.invalid", token }, { action: "poll", roomId: fixture.roomID }, "reader");
      sizes.push((text.match(/message-\d+/g) ?? []).length);
    }
    expect(sizes).toEqual([100, 100, 5]);
    expect((await store.loadRegistry())[fixture.roomID]!.reader!.lastReadTs).toBe(fixture.messages.at(-1)!.createdAt);
    const receipts = await store.readReceipts(fixture.roomID, fixture.messages.slice(0, 100).map((message) => message.id));
    expect(receipts!.every((item) => item.readers[0]?.evidence === "tool")).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
    previousToken === undefined ? delete process.env.CHAT_ROOM_SERVER_TOKEN : process.env.CHAT_ROOM_SERVER_TOKEN = previousToken;
  }
});

test("owned V2 reads require the owner and current join generation", async () => {
  const store = await import("../state/store.ts");
  const ownerID = "123e4567-e89b-42d3-a456-426614174000", otherOwner = "123e4567-e89b-42d3-a456-426614174001";
  const previousToken = process.env.CHAT_ROOM_SERVER_TOKEN;
  process.env.CHAT_ROOM_SERVER_TOKEN = "isolated-poll-token";
  try {
  const server = (await import("../../src/server/chat-server")).default;
  const fixture = await store.writeState((service, registry) => {
    const room = service.createRoom("owned-poll", "sender");
    service.joinRoom(room.id, { id: "Reader", name: "Reader" });
    const message = service.sendMessage(room.id, "sender", "proof", "sender-session");
    registry[room.id] = { reader: { serverUrl: "", apiPrefix: "/api", protocol: "v2", receiverOwnerID: ownerID, membershipID: "old-generation", name: "Reader", lastReadTs: 0 } };
    return { roomID: room.id, message };
  });
  const postRead = (membershipID: string, receiverOwnerID?: string) => server.fetch(new Request("http://local/read", {
    method: "POST", headers: { Authorization: "Bearer isolated-poll-token", "Content-Type": "application/json" },
    body: JSON.stringify({ roomId: fixture.roomID, sessionID: "reader", ts: fixture.message.createdAt, messageIDs: [fixture.message.id], membershipID, evidence: "tool", ...(receiverOwnerID ? { receiverOwnerID } : {}) }),
  }));
  expect((await postRead("old-generation")).status).toBe(409);
  expect((await postRead("old-generation", otherOwner)).status).toBe(409);
  expect((await postRead("wrong-generation", ownerID)).status).toBe(409);
  expect((await store.loadRegistry())[fixture.roomID]!.reader!.lastReadTs).toBe(0);
  expect((await postRead("old-generation", ownerID)).status).toBe(200);
  await server.fetch(new Request(`http://local/rooms/${fixture.roomID}/leave`, { method: "POST", headers: { Authorization: "Bearer isolated-poll-token", "Content-Type": "application/json" }, body: JSON.stringify({ sessionID: "reader" }) }));
  await server.fetch(new Request(`http://local/rooms/${fixture.roomID}/join`, { method: "POST", headers: { Authorization: "Bearer isolated-poll-token", "Content-Type": "application/json" }, body: JSON.stringify({ sessionID: "reader", participantId: "Reader", participantName: "Reader", protocol: "v2", receiverOwnerID: ownerID }) }));
  const current = (await store.loadRegistry())[fixture.roomID]!.reader!;
  expect(current.membershipID).not.toBe("old-generation");
  expect((await postRead("old-generation", ownerID)).status).toBe(409);
  expect((await store.loadRegistry())[fixture.roomID]!.reader!.lastReadTs).toBe(current.lastReadTs);
  } finally {
    if (previousToken === undefined) delete process.env.CHAT_ROOM_SERVER_TOKEN;
    else process.env.CHAT_ROOM_SERVER_TOKEN = previousToken;
  }
});

test("V2 delivery ack queues exact IDs and flushes only to /deliveries", async () => {
  const destination = "https://delivery.invalid";
  const candidate = prepareReceiptCandidate(base({ admissionID: "delivery-1", destination }))!;
  markReceiptDelivered(candidate);
  const queued = state.readyReceiptDeliveries(destination, "owner", Date.now());
  expect(queued).toHaveLength(1);
  expect(queued[0]!.value.messageIDs).toEqual(["message-1"]);
  const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ acceptedIDs: ["message-1"] });
  }) as unknown as typeof fetch;
  await flushReceiptDeliveries({ destination, receiverOwnerID: "owner", center: destination });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://delivery.invalid/rooms/room/deliveries");
  expect(calls[0]!.body).toEqual({ sessionID: "session", membershipID: "membership", receiverOwnerID: "owner", messageIDs: ["message-1"] });
  expect(state.readyReceiptDeliveries(destination, "owner", Date.now())).toHaveLength(0);
});

test("delivery ack leaves the context candidate independently flushable", async () => {
  const destination = "https://paired.invalid";
  const candidate = prepareReceiptCandidate(base({ admissionID: "paired", destination }))!;
  markReceiptDelivered(candidate);
  expect(observeReceiptContext("session", [user("paired")], destination)).toBe(1);
  expect(state.readyReceiptCandidates(destination, "owner", Date.now())).toHaveLength(1);
  const urls: string[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return Response.json({ acceptedIDs: ["message-1"] });
  }) as unknown as typeof fetch;
  await flushReceiptCandidates({ destination, receiverOwnerID: "owner", center: destination });
  await flushReceiptDeliveries({ destination, receiverOwnerID: "owner", center: destination });
  expect(urls).toContain("https://paired.invalid/rooms/room/receipts");
  expect(urls).toContain("https://paired.invalid/rooms/room/deliveries");
  expect(urls.every((url) => url.endsWith("/receipts") || url.endsWith("/deliveries"))).toBe(true);
});

test("delivery flush drops an unsupported old center without posting reads", async () => {
  const destination = "https://old.invalid";
  const candidate = prepareReceiptCandidate(base({ admissionID: "old-center", destination }))!;
  markReceiptDelivered(candidate);
  const urls: string[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  await flushReceiptDeliveries({ destination, receiverOwnerID: "owner", center: destination });
  expect(urls).toEqual(["https://old.invalid/rooms/room/deliveries"]);
  expect(state.readyReceiptDeliveries(destination, "owner", Date.now())).toHaveLength(0);
});

test("delivery flush bounds transient retries and never resends to the host", async () => {
  const destination = "https://retry.invalid";
  const candidate = prepareReceiptCandidate(base({ admissionID: "retry", destination }))!;
  markReceiptDelivered(candidate);
  const id = state.readyReceiptDeliveries(destination, "owner", Date.now())[0]!.id;
  let calls = 0, url = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls++; url = String(input);
    return new Response("temporary", { status: 503 });
  }) as unknown as typeof fetch;
  await flushReceiptDeliveries({ destination, receiverOwnerID: "owner", center: destination });
  expect(calls).toBe(1);
  expect(url.endsWith("/rooms/room/deliveries")).toBe(true);
  expect(state.readyReceiptDeliveries(destination, "owner", Date.now())).toHaveLength(0);
  expect(state.readyReceiptDeliveries(destination, "owner", Date.now() + 3_600_000)).toHaveLength(1);
  state.rescheduleReceiptDelivery(id, 7, Date.now());
  await flushReceiptDeliveries({ destination, receiverOwnerID: "owner", center: destination });
  expect(state.readyReceiptDeliveries(destination, "owner", Date.now() + 3_600_000)).toHaveLength(0);
});

test("delivery flush leaves the row untouched when its lease expires during the ack", async () => {
  const destination = "https://expired-lease.invalid";
  const candidate = prepareReceiptCandidate(base({ admissionID: "expired-lease", destination }))!;
  markReceiptDelivered(candidate);
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    globalThis.fetch = (async () => {
      clock += 31_000;
      return Response.json({ acceptedIDs: ["message-1"] });
    }) as unknown as typeof fetch;
    await flushReceiptDeliveries({ destination, receiverOwnerID: "owner", center: destination });
  } finally { Date.now = realNow; }
  expect(state.readyReceiptDeliveries(destination, "owner", realNow())).toHaveLength(1);
});

test("delivery ack retains capped exact-ID filtering", async () => {
  const destination = "https://capped-delivery.invalid";
  const items = [
    { id: "short", senderId: "alice", createdAt: 10, text: "short message" },
    { id: "long", senderId: "bob", createdAt: 11, text: "x".repeat(301) },
  ];
  const { formatNotificationLines } = await import("../state/store.ts");
  const { lines, capped } = formatNotificationLines(items);
  const prompt = `<notification>\nNew messages:\n${lines.join("\n")}\n</notification>`;
  const candidate = prepareReceiptCandidate(base({ admissionID: "capped-delivery", destination, items, prompt, capped }))!;
  expect(candidate.messageIDs).toEqual(["short"]);
  markReceiptDelivered(candidate);
  expect(state.readyReceiptDeliveries(destination, "owner", Date.now())[0]!.value.messageIDs).toEqual(["short"]);
});
