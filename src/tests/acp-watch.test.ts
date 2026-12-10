import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runAcp } from "../acp/client.ts";
import { receiverStateDirectory } from "../state/receiver-state.ts";

const directory = mkdtempSync(path.join(tmpdir(), "chat-room-acp-watch-"));
const agentFile = path.join(directory, "agent.mjs");
const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const AGENT = [
  'import { appendFileSync } from "node:fs";',
  'import readline from "node:readline";',
  'const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");',
  'const log = (x) => { if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(x) + "\\n"); };',
  'const v2 = process.env.FAKE_ACP_V2 === "1";',
  'const v1NoLoad = process.env.FAKE_ACP_V1_NO_LOAD === "1";',
  'const resumeError = process.env.FAKE_ACP_RESUME_ERROR || "";',
  'const resumeFails = Number(process.env.FAKE_ACP_RESUME_FAILS || (resumeError ? "999" : "0"));',
  'let resumeCalls = 0;',
  'const hang = process.env.FAKE_ACP_HANG === "1";',
  'const delay = Number(process.env.FAKE_ACP_DELAY_MS || 0);',
  'const exitAfter = Number(process.env.FAKE_ACP_EXIT_AFTER_PROMPTS || 0);',
  'const stops = (process.env.FAKE_ACP_STOP_SEQUENCE || "").split(",").filter(Boolean);',
  'let count = 0;',
  'let active = 0;',
  'if (process.env.FAKE_ACP_EXIT_AFTER_MS) setTimeout(() => process.exit(0), Number(process.env.FAKE_ACP_EXIT_AFTER_MS));',
  'const input = readline.createInterface({ input: process.stdin });',
  'input.on("line", async (line) => {',
  '  let msg;',
  '  try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.method === "initialize") {',
  '    send({ jsonrpc: "2.0", id: msg.id, result: v2 ? { protocolVersion: 2, capabilities: { session: { mcp: { stdio: {} } } }, info: { name: "watch-fake", version: "2" }, authMethods: [] } : { protocolVersion: 1, agentInfo: { name: "watch-fake", version: "1" }, agentCapabilities: v1NoLoad ? {} : { loadSession: true }, authMethods: [] } });',
  '    return;',
  '  }',
  '  if (msg.method === "session/load" || msg.method === "session/resume") {',
  '    log({ type: msg.method === "session/resume" ? "resume" : "load", params: msg.params });',
  '    resumeCalls += 1;',
  '    if (resumeError && resumeCalls <= resumeFails) { send({ jsonrpc: "2.0", id: msg.id, error: { code: Number(resumeError), message: "resume refused" } }); return; }',
  '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });',
  '    return;',
  '  }',
  '  if (msg.method === "session/new") {',
  '    log({ type: "session", id: process.env.FAKE_ACP_SESSION_ID || "sess-watch", params: msg.params });',
  '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: process.env.FAKE_ACP_SESSION_ID || "sess-watch" } });',
  '    return;',
  '  }',
  '  if (msg.method === "session/prompt") {',
  '    count += 1;',
  '    if (active > 0) log({ type: "overlap" });',
  '    active += 1;',
  '    log({ type: "prompt", count, sessionId: msg.params.sessionId, text: msg.params.prompt?.[0]?.text ?? "" });',
  '    if (hang) return;',
  '    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));',
  '    if (v2) {',
  '      send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m-user-" + count } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message", messageId: "m-agent-" + count, content: [{ type: "text", text: "v2 reply " + count }] } } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });',
  '      active -= 1;',
  '      if (exitAfter && count >= exitAfter) setTimeout(() => process.exit(0), 20);',
  '      return;',
  '    }',
  '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply " + count } } } });',
  '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: stops[count - 1] || "end_turn" } });',
  '    active -= 1;',
  '    if (exitAfter && count >= exitAfter) setTimeout(() => process.exit(0), 20);',
  '    return;',
  '  }',
  '  if (msg.method === "session/cancel") { log({ type: "cancel", count }); return; }',
  '  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });',
  '});',
].join("\n");
writeFileSync(agentFile, AGENT);
const watchChild = path.join(directory, "child.mjs");
writeFileSync(watchChild, [
  `import { runAcpWatch } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../acp/watch.ts")).href)};`,
  'const timer = setTimeout(() => process.kill(process.pid, "SIGTERM"), 1500);',
  'const code = await runAcpWatch(JSON.parse(process.env.WATCH_ARGS), process.env.WATCH_CLI);',
  'clearTimeout(timer);',
  'process.exit(code);',
].join("\n"));

type Item = {
  id: string;
  roomId: string;
  roomName: string;
  roomKind: "group" | "direct";
  senderId: string;
  text: string;
  createdAt: number;
};

type CenterState = {
  member: boolean;
  membershipID: string;
  sessionID: string;
  lastQueued: number;
  hasMore: boolean;
  malformed: boolean;
  ackFailures: number;
  messages: Item[];
  calls: Array<{ method: string; path: string; body?: unknown }>;
  joinRequests: Array<Record<string, unknown>>;
  onQueued?: (ts: number) => void;
  onInbox?: () => void;
};

function item(id: string, createdAt: number, text: string): Item {
  return { id, roomId: "room-1", roomName: "dev", roomKind: "group", senderId: "peer", text, createdAt };
}

function startCenter(): { state: CenterState; url: string; stop: () => void } {
  const state: CenterState = {
    member: true,
    membershipID: "membership-1",
    sessionID: "",
    lastQueued: 0,
    hasMore: false,
    malformed: false,
    ackFailures: 0,
    messages: [],
    calls: [],
    joinRequests: [],
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.headers.get("content-type") ? await request.json().catch(() => undefined) : undefined;
      state.calls.push({ method: request.method, path: `${url.pathname}${url.search}`, body });
      if (request.method === "GET" && url.pathname === "/inbox") {
        if (!state.member) return Response.json({ member: false, items: [], queuedTs: {} });
        const sessionID = url.searchParams.get("sessionID") ?? "";
        state.sessionID = sessionID || state.sessionID;
        if (state.malformed) return Response.json({ member: true, membershipID: state.membershipID, items: [{ id: 1 }] });
        const items = state.messages.filter((entry) => entry.createdAt > state.lastQueued);
        if (!items.length) await Bun.sleep(50);
        state.onInbox?.();
        state.onInbox = undefined;
        return Response.json({
          member: true,
          membershipID: state.membershipID,
          items,
          queuedTs: { "room-1": state.lastQueued },
          hasMore: state.hasMore,
        });
      }
      if (request.method === "POST" && url.pathname === "/rooms/room-1/join") {
        state.joinRequests.push(body as Record<string, unknown>);
        state.member = true;
        return Response.json({ room: { id: "room-1" } });
      }
      if (request.method === "POST" && url.pathname === "/queued/member") {
        const input = body as { roomId?: unknown; sessionID?: unknown; membershipID?: unknown; ts?: unknown } | undefined;
        if (input?.roomId !== "room-1" || input.sessionID !== state.sessionID ||
          input.membershipID !== state.membershipID) {
          return Response.json({ error: "membership generation mismatch" }, { status: 409 });
        }
        if (state.ackFailures < 0) return Response.json({}, { status: 200 });
        if (state.ackFailures > 0) {
          state.ackFailures -= 1;
          return Response.json({ error: "temporary" }, { status: 500 });
        }
        const ts = Number(input.ts);
        if (Number.isFinite(ts)) {
          state.lastQueued = Math.max(state.lastQueued, ts);
          state.onQueued?.(ts);
        }
        return Response.json({ ok: true });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return { state, url: server.url.origin, stop: () => server.stop(true) };
}

const keys = [
  "CHAT_ROOM_CONFIG", "CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN",
  "CHAT_ROOM_ACP_TURN_TIMEOUT_MS", "FAKE_ACP_LOG", "FAKE_ACP_HANG",
  "FAKE_ACP_DELAY_MS", "FAKE_ACP_EXIT_AFTER_PROMPTS", "FAKE_ACP_EXIT_AFTER_MS",
  "FAKE_ACP_SESSION_ID", "FAKE_ACP_STOP_SEQUENCE", "FAKE_ACP_V2",
  "FAKE_ACP_V1_NO_LOAD", "FAKE_ACP_RESUME_ERROR", "FAKE_ACP_RESUME_FAILS",
  "CHAT_ROOM_ACP_RESUME_RETRY_MS",
] as const;
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof keys)[number], string>>): void {
  for (const key of keys) delete process.env[key];
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
}

function readLog(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function runWatch(
  sessionId: string,
  roomId: string,
  prompt?: string,
  steer = false,
  joinName?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const outDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "write");
  const errDescriptor = Object.getOwnPropertyDescriptor(process.stderr, "write");
  if (!outDescriptor || !errDescriptor) throw new Error("missing write descriptors");
  Object.defineProperty(process.stdout, "write", {
    configurable: true,
    value: (chunk: unknown) => { stdout.push(String(chunk)); return true; },
  });
  Object.defineProperty(process.stderr, "write", {
    configurable: true,
    value: (chunk: unknown) => { stderr.push(String(chunk)); return true; },
  });
  try {
    const args = [
      "watch", "--session-id", sessionId, "--room-id", roomId,
      ...(prompt === undefined ? [] : ["--prompt", prompt]),
      ...(steer ? ["--steer"] : []),
      ...(joinName === undefined ? [] : ["--join", joinName]),
      "--cwd", directory, "--", process.execPath, agentFile,
    ];
    const code = await runAcp(args, cliEntry);
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    Object.defineProperty(process.stdout, "write", outDescriptor);
    Object.defineProperty(process.stderr, "write", errDescriptor);
  }
}

afterAll(() => {
  for (const key of keys) {
    const value = original[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});
test("a stale membership at atomic ACK does not advance the queue", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "stale.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "race"));
    center.state.onInbox = () => setTimeout(() => { center.state.membershipID = "membership-2"; }, 50);
    setEnv({ CHAT_ROOM_SERVER_URL: center.url, CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile, FAKE_ACP_DELAY_MS: "300" });
    const result = await runWatch("ses-watch-stale", "room-1");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("membership changed");
    expect(center.state.calls.filter((call) => call.path === "/queued/member")).toHaveLength(1);
    expect(center.state.lastQueued).toBe(0);
  } finally {
    center.stop();
  }
});
test("old centers and ambiguous pagination fail closed before prompting", async () => {
  const oldCenter = startCenter();
  try {
    oldCenter.state.membershipID = "";
    oldCenter.state.messages.push(item("m1", 1000, "old"));
    setEnv({ CHAT_ROOM_SERVER_URL: oldCenter.url, CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: path.join(directory, "old.jsonl") });
    const old = await runWatch("ses-watch-old", "room-1");
    expect(old.code).toBe(1);
    expect(old.stderr).toContain("membershipID");
    expect(readLog(path.join(directory, "old.jsonl")).filter((event) => event.type === "prompt")).toHaveLength(0);
  } finally {
    oldCenter.stop();
  }
  const paged = startCenter();
  try {
    paged.state.messages.push(item("m1", 1000, "paged"));
    paged.state.hasMore = true;
    setEnv({ CHAT_ROOM_SERVER_URL: paged.url, CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: path.join(directory, "paged.jsonl") });
    const result = await runWatch("ses-watch-paged", "room-1");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("paginated");
    expect(paged.state.calls.some((call) => call.path === "/queued/member")).toBe(false);
    expect(readLog(path.join(directory, "paged.jsonl")).filter((event) => event.type === "prompt")).toHaveLength(0);
  } finally {
    paged.stop();
  }
});
test("formatter omissions and malformed inbox pages never prompt or hot-loop", async () => {
  const omitted = startCenter();
  try {
    omitted.state.messages.push(...Array.from({ length: 21 }, (_, index) => item(`m${index}`, 1000, `text ${index}`)));
    setEnv({ CHAT_ROOM_SERVER_URL: omitted.url, CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: path.join(directory, "omitted.jsonl") });
    const result = await runWatch("ses-watch-omitted", "room-1");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("formatter");
  } finally {
    omitted.stop();
  }
  const malformed = startCenter();
  try {
    malformed.state.malformed = true;
    setEnv({
      CHAT_ROOM_SERVER_URL: malformed.url, CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: path.join(directory, "malformed.jsonl"), FAKE_ACP_EXIT_AFTER_MS: "1200",
    });
    const result = await runWatch("ses-watch-malformed", "room-1");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("invalid");
    expect(malformed.state.calls.filter((call) => call.path.startsWith("/inbox?")).length).toBeLessThan(5);
    expect(readLog(path.join(directory, "malformed.jsonl")).filter((event) => event.type === "prompt")).toHaveLength(0);
  } finally {
    malformed.stop();
  }
});
test("a completed result recovers a lost ACK without a second prompt", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "recover.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "recover"));
    center.state.ackFailures = 5;
    setEnv({ CHAT_ROOM_SERVER_URL: center.url, CHAT_ROOM_SERVER_TOKEN: "watch-token", FAKE_ACP_LOG: logFile });
    const first = await runWatch("ses-watch-recover", "room-1");
    expect(first.code).toBe(1);
    expect(center.state.lastQueued).toBe(0);
    expect(readLog(logFile).filter((event) => event.type === "prompt")).toHaveLength(1);

    center.state.ackFailures = -1;
    setEnv({ CHAT_ROOM_SERVER_URL: center.url, CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile, FAKE_ACP_SESSION_ID: "acp-recover-2", FAKE_ACP_EXIT_AFTER_MS: "800" });
    const second = await runWatch("ses-watch-recover", "room-1");
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("queue acknowledgement failed");
    expect(center.state.lastQueued).toBe(0);
    expect(readLog(logFile).filter((event) => event.type === "prompt")).toHaveLength(1);

    center.state.ackFailures = 0;
    const third = await runWatch("ses-watch-recover", "room-1");
    expect(third.code).toBe(1);
    expect(center.state.lastQueued).toBe(1000);
    expect(readLog(logFile).filter((event) => event.type === "prompt")).toHaveLength(1);
  } finally {
    center.stop();
  }
});
test("an ambiguous attempt is delivered once more with a repeat notice", async () => {
  const center = startCenter();
  const firstLog = path.join(directory, "fence-first.jsonl");
  const secondLog = path.join(directory, "fence-second.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "do not repeat"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: firstLog,
      FAKE_ACP_HANG: "1",
      FAKE_ACP_SESSION_ID: "acp-first",
      CHAT_ROOM_ACP_TURN_TIMEOUT_MS: "800",
    });
    const first = await runWatch("ses-watch-fence", "room-1");
    expect(first.code).toBe(3);
    const firstPrompts = readLog(firstLog).filter((event) => event.type === "prompt");
    expect(firstPrompts).toHaveLength(1);
    expect(firstPrompts[0]!.sessionId).toBe("acp-first");
    expect(center.state.calls.some((call) => call.path === "/queued/member")).toBe(false);

    // A restart must not stall: the same message is asked again, marked as a
    // possible repeat, and the agent decides whether it already answered.
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: secondLog,
      FAKE_ACP_SESSION_ID: "acp-second",
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
    });
    const second = await runWatch("ses-watch-fence", "room-1");
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("asking once more");
    const prompts = readLog(secondLog).filter((event) => event.type === "prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.text as string).toContain("may have reached you before");
    expect(center.state.lastQueued).toBe(1000);
  } finally {
    center.stop();
  }
});
test("SIGTERM cancels an in-flight turn and exits cleanly", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "cancel.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "cancel me"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_HANG: "1",
    });
    const args = [
      "--session-id", "ses-watch-cancel", "--room-id", "room-1",
      "--cwd", directory, "--", process.execPath, agentFile,
    ];
    const child = Bun.spawn([process.execPath, watchChild], {
      env: { ...process.env, WATCH_ARGS: JSON.stringify(args), WATCH_CLI: cliEntry },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(readLog(logFile).some((event) => event.type === "cancel")).toBe(true);
    expect(center.state.lastQueued).toBe(0);
  } finally {
    center.stop();
  }
});
test("a cancelled result is not acknowledged or replayed", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "cancelled.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "cancel"));
    setEnv({ CHAT_ROOM_SERVER_URL: center.url, CHAT_ROOM_SERVER_TOKEN: "watch-token", FAKE_ACP_LOG: logFile, FAKE_ACP_STOP_SEQUENCE: "cancelled" });
    const result = await runWatch("ses-watch-cancelled", "room-1");
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("cancelled");
    expect(center.state.lastQueued).toBe(0);
    expect(center.state.calls.some((call) => call.path === "/queued/member")).toBe(false);
  } finally {
    center.stop();
  }
});
test("a restart resumes the agent's previous session", async () => {
  const center = startCenter();
  const firstLog = path.join(directory, "resume-first.jsonl");
  const secondLog = path.join(directory, "resume-second.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: firstLog,
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
      FAKE_ACP_SESSION_ID: "acp-resume",
    });
    await runWatch("ses-watch-resume", "room-1");
    const session = readLog(firstLog).find((event) => event.type === "session");
    expect(session?.id).toBe("acp-resume");

    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: secondLog,
      FAKE_ACP_EXIT_AFTER_MS: "600",
    });
    await runWatch("ses-watch-resume", "room-1");
    const load = readLog(secondLog).find((event) => event.type === "load");
    expect(load).toBeDefined();
    expect((load?.params as { sessionId?: string }).sessionId).toBe("acp-resume");
    expect(readLog(secondLog).filter((event) => event.type === "session")).toHaveLength(0);
  } finally {
    center.stop();
  }
});

test("--join takes the agent into a room it was not a member of", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "join.jsonl");
  try {
    center.state.member = false;
    center.state.messages.push(item("m1", 1000, "hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
    });
    const result = await runWatch("ses-watch-join", "room-1", undefined, false, "Antigravity");
    expect(center.state.joinRequests).toHaveLength(1);
    expect(center.state.joinRequests[0]).toMatchObject({
      sessionID: "ses-watch-join",
      participantId: "Antigravity",
      participantName: "Antigravity",
      directory,
    });
    expect(readLog(logFile).filter((event) => event.type === "prompt")).toHaveLength(1);
    expect(result.stderr).toContain("joined room room-1 as Antigravity");
  } finally {
    center.stop();
  }
});
test("a pending or absent membership waits without prompting or joining", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "member.jsonl");
  try {
    center.state.member = false;
    setEnv({ CHAT_ROOM_SERVER_URL: center.url, CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile, FAKE_ACP_EXIT_AFTER_MS: "1200" });
    const result = await runWatch("ses-watch-member", "room-1");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not a member");
    expect(readLog(logFile).filter((event) => event.type === "prompt")).toHaveLength(0);
  } finally {
    center.stop();
  }
});
test("messages that arrive during a turn wait without overlapping, including with a trailing center slash", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "busy.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "first"));
    setEnv({
      CHAT_ROOM_SERVER_URL: `${center.url}/`,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_DELAY_MS: "300",
      FAKE_ACP_EXIT_AFTER_PROMPTS: "2",
      FAKE_ACP_SESSION_ID: "acp-busy",
    });
    const pending = runWatch("ses-watch-busy", "room-1");
    await Bun.sleep(100);
    center.state.messages.push(item("m2", 1100, "second"));
    const result = await pending;
    expect(result.code).toBe(1);
    const events = readLog(logFile);
    const prompts = events.filter((event) => event.type === "prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts.every((event) => event.sessionId === "acp-busy")).toBe(true);
    expect(prompts.map((event) => (event.text as string).includes("(chat_message_id=m1)"))).toEqual([true, false]);
    expect(events.filter((event) => event.type === "overlap")).toHaveLength(0);
    expect(center.state.lastQueued).toBe(1100);
  } finally {
    center.stop();
  }
});
test("steer starts the next message before the running turn finishes", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "steer.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "first"));
    center.state.messages.push(item("m2", 2000, "second"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_DELAY_MS: "600",
      FAKE_ACP_EXIT_AFTER_PROMPTS: "2",
    });
    const result = await runWatch("ses-watch-steer", "room-1", undefined, true);
    // The one-shot fake exits after the second prompt, so watch ends with 1.
    expect(result.code).toBe(1);
    const events = readLog(logFile);
    expect(events.filter((event) => event.type === "prompt")).toHaveLength(2);
    expect(events.filter((event) => event.type === "overlap")).toHaveLength(1);
    expect(center.state.lastQueued).toBe(2000);
  } finally {
    center.stop();
  }
});

test("a v2 agent finishes the turn from an idle state update", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "v2.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "v2 hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_V2: "1",
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
    });
    const result = await runWatch("ses-watch-v2", "room-1");
    // The one-shot fake agent exits after its turn, so watch ends with 1.
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("v2 reply 1\n");
    const declaration = (readLog(logFile).find((event) => event.type === "session")?.params as {
      mcpServers: Array<{ type?: string; name?: string }>;
    }).mcpServers[0]!;
    expect(declaration).toMatchObject({ type: "stdio", name: "chatroom" });
    expect(center.state.lastQueued).toBe(1000);
  } finally {
    center.stop();
  }
});

test("a later message is delivered to the same ACP session after idle", async () => {
  const center = startCenter();
  const logFile = path.join(directory, "later.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "first"));
    center.state.ackFailures = 1;
    center.state.onQueued = (ts) => {
      if (ts === 1000) center.state.messages.push(item("m2", 2000, "second"));
      if (ts === 2000) center.state.messages.push(item("m3", 3000, "third"));
    };
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_EXIT_AFTER_PROMPTS: "3",
      FAKE_ACP_SESSION_ID: "acp-later",
      FAKE_ACP_STOP_SEQUENCE: "max_tokens,refusal,max_turn_requests",
    });
    const result = await runWatch("ses-watch-later", "room-1");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("reply 1\nreply 2\nreply 3\n");
    const events = readLog(logFile);
    const sessions = events.filter((event) => event.type === "session");
    expect(sessions).toHaveLength(1);
    const declaration = (sessions[0]!.params as { mcpServers: Array<{ command: string; args: string[] }> })
      .mcpServers[0]!;
    expect(declaration.command).toBe(process.execPath);
    expect(declaration.args).toEqual([cliEntry, "mcp", "--session-id", "ses-watch-later"]);
    const prompts = events.filter((event) => event.type === "prompt");
    expect(prompts).toHaveLength(3);
    expect(prompts.every((event) => event.sessionId === "acp-later")).toBe(true);
    expect(center.state.lastQueued).toBe(3000);
    const acks = center.state.calls.filter((call) => call.path === "/queued/member");
    expect(acks.map((call) => (call.body as { ts: number }).ts)).toEqual([1000, 1000, 2000, 3000]);
    expect(acks.at(-1)?.body).toEqual({
      roomId: "room-1", sessionID: "ses-watch-later", membershipID: "membership-1", ts: 3000,
    });
    expect(center.state.calls.some((call) => call.path === "/queued")).toBe(false);
    expect(center.state.calls.filter((call) => call.path.includes("/read") || call.path.includes("/messages") ||
      call.path.includes("/active") || call.path.includes("/wake-claim"))).toHaveLength(0);
    const inboxCalls = center.state.calls.filter((call) => call.path.startsWith("/inbox?"));
    expect(inboxCalls.length).toBeGreaterThan(0);
    expect(inboxCalls.every((call) => call.path.includes("excludeSelf=1") && call.path.includes("roomId=room-1")))
      .toBe(true);
  } finally {
    center.stop();
  }
});

test("a v2 agent resumes with session/resume and never calls session/load", async () => {
  const center = startCenter();
  const firstLog = path.join(directory, "v2-resume-first.jsonl");
  const secondLog = path.join(directory, "v2-resume-second.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: firstLog,
      FAKE_ACP_V2: "1",
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
      FAKE_ACP_SESSION_ID: "acp-v2-resume",
    });
    await runWatch("ses-watch-v2-resume", "room-1");
    expect(readLog(firstLog).find((event) => event.type === "session")?.id).toBe("acp-v2-resume");

    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: secondLog,
      FAKE_ACP_V2: "1",
      FAKE_ACP_EXIT_AFTER_MS: "600",
    });
    await runWatch("ses-watch-v2-resume", "room-1");
    const events = readLog(secondLog);
    const resume = events.find((event) => event.type === "resume");
    expect((resume?.params as { sessionId?: string } | undefined)?.sessionId).toBe("acp-v2-resume");
    expect(events.filter((event) => event.type === "load")).toHaveLength(0);
    expect(events.filter((event) => event.type === "session")).toHaveLength(0);
  } finally {
    center.stop();
  }
});

test("a v1 agent that does not advertise loadSession starts a new session", async () => {
  const center = startCenter();
  const firstLog = path.join(directory, "v1-noload-first.jsonl");
  const secondLog = path.join(directory, "v1-noload-second.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: firstLog,
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
      FAKE_ACP_SESSION_ID: "acp-v1-first",
    });
    await runWatch("ses-watch-v1-noload", "room-1");

    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: secondLog,
      FAKE_ACP_V1_NO_LOAD: "1",
      FAKE_ACP_EXIT_AFTER_MS: "600",
      FAKE_ACP_SESSION_ID: "acp-v1-second",
    });
    await runWatch("ses-watch-v1-noload", "room-1");
    const events = readLog(secondLog);
    expect(events.filter((event) => event.type === "load")).toHaveLength(0);
    expect(events.find((event) => event.type === "session")?.id).toBe("acp-v1-second");
  } finally {
    center.stop();
  }
});

test("a permanent resume refusal retires the saved session", async () => {
  const center = startCenter();
  const firstLog = path.join(directory, "resume-perm-first.jsonl");
  const secondLog = path.join(directory, "resume-perm-second.jsonl");
  const thirdLog = path.join(directory, "resume-perm-third.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: firstLog,
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
      FAKE_ACP_SESSION_ID: "acp-gone",
    });
    await runWatch("ses-watch-resume-gone", "room-1");

    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: secondLog,
      FAKE_ACP_RESUME_ERROR: "-32002",
      FAKE_ACP_EXIT_AFTER_MS: "600",
      FAKE_ACP_SESSION_ID: "acp-fresh",
    });
    await runWatch("ses-watch-resume-gone", "room-1");
    const second = readLog(secondLog);
    const refused = second.find((event) => event.type === "load");
    expect((refused?.params as { sessionId?: string } | undefined)?.sessionId).toBe("acp-gone");
    expect(second.find((event) => event.type === "session")?.id).toBe("acp-fresh");

    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: thirdLog,
      FAKE_ACP_EXIT_AFTER_MS: "600",
    });
    await runWatch("ses-watch-resume-gone", "room-1");
    // The retired id is gone: the next start resumes the session created in its place.
    const third = readLog(thirdLog);
    const resumed = third.find((event) => event.type === "load");
    expect((resumed?.params as { sessionId?: string } | undefined)?.sessionId).toBe("acp-fresh");
  } finally {
    center.stop();
  }
});

test("a transient resume failure is retried and keeps the same session", async () => {
  const center = startCenter();
  const firstLog = path.join(directory, "resume-retry-first.jsonl");
  const secondLog = path.join(directory, "resume-retry-second.jsonl");
  try {
    center.state.messages.push(item("m1", 1000, "hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: firstLog,
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
      FAKE_ACP_SESSION_ID: "acp-retry",
    });
    await runWatch("ses-watch-resume-retry", "room-1");

    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: secondLog,
      FAKE_ACP_RESUME_ERROR: "-32603",
      FAKE_ACP_RESUME_FAILS: "2",
      CHAT_ROOM_ACP_RESUME_RETRY_MS: "0,0,0",
      FAKE_ACP_EXIT_AFTER_MS: "600",
    });
    await runWatch("ses-watch-resume-retry", "room-1");
    const events = readLog(secondLog);
    const loads = events.filter((event) => event.type === "load");
    expect(loads).toHaveLength(3);
    expect(loads.every((event) => (event.params as { sessionId?: string }).sessionId === "acp-retry")).toBe(true);
    expect(events.filter((event) => event.type === "session")).toHaveLength(0);
  } finally {
    center.stop();
  }
});

test("a resume that keeps failing starts a new session and keeps the old id aside", async () => {
  const center = startCenter();
  const firstLog = path.join(directory, "resume-lost-first.jsonl");
  const secondLog = path.join(directory, "resume-lost-second.jsonl");
  const staleFile = path.join(receiverStateDirectory(), "acp-sessions-stale.json");
  try {
    center.state.messages.push(item("m1", 1000, "hello"));
    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: firstLog,
      FAKE_ACP_EXIT_AFTER_PROMPTS: "1",
      FAKE_ACP_SESSION_ID: "acp-lost",
    });
    await runWatch("ses-watch-resume-lost", "room-1");

    setEnv({
      CHAT_ROOM_SERVER_URL: center.url,
      CHAT_ROOM_SERVER_TOKEN: "watch-token",
      FAKE_ACP_LOG: secondLog,
      FAKE_ACP_RESUME_ERROR: "-32603",
      FAKE_ACP_RESUME_FAILS: "99",
      CHAT_ROOM_ACP_RESUME_RETRY_MS: "0,0,0",
      FAKE_ACP_EXIT_AFTER_MS: "600",
      FAKE_ACP_SESSION_ID: "acp-replacement",
    });
    await runWatch("ses-watch-resume-lost", "room-1");
    const events = readLog(secondLog);
    // One attempt plus three retries, then a fresh session.
    expect(events.filter((event) => event.type === "load")).toHaveLength(4);
    expect(events.find((event) => event.type === "session")?.id).toBe("acp-replacement");
    const stale = JSON.parse(readFileSync(staleFile, "utf8")) as Record<string, { sessionId?: string }>;
    const kept = Object.values(stale).find((entry) => entry.sessionId === "acp-lost");
    expect(kept).toBeDefined();
  } finally {
    center.stop();
  }
});
