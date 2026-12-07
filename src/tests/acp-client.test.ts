import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runAcp } from "../acp/client.ts";

const directory = mkdtempSync(path.join(tmpdir(), "chat-room-acp-"));
const agentFile = path.join(directory, "agent.mjs");
const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const AGENT = [
  'import { spawn } from "node:child_process";',
  'import { appendFileSync, writeFileSync } from "node:fs";',
  'import readline from "node:readline";',
  'const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");',
  'const version = process.env.FAKE_ACP_VERSION || "1";',
  'const v2 = process.env.FAKE_ACP_V2 === "1";',
  'let initializes = 0;',
  'const badFrame = process.env.FAKE_ACP_BAD_FRAME;',
  'process.stderr.write("secret-agent-stderr\\n");',
  'if (process.env.FAKE_ACP_PID_FILE) writeFileSync(process.env.FAKE_ACP_PID_FILE, String(process.pid));',
  'const pending = new Map();',
  'let nextId = 100;',
  'function waitFor(id) { return new Promise((resolve) => pending.set(id, resolve)); }',
  'function note(key, value) { if (process.env[key]) appendFileSync(process.env[key], JSON.stringify(value) + "\\n"); }',
  'async function callMcp(spec) {',
  '  const env = { ...process.env };',
  '  for (const item of spec.env || []) env[item.name] = item.value;',
  '  const child = spawn(spec.command, spec.args, { stdio: ["pipe", "pipe", "ignore"], env });',
  '  const replies = new Map();',
  '  let next = 1;',
  '  const lines = [];',
  '  const input = readline.createInterface({ input: child.stdout });',
  '  input.on("line", (line) => {',
  '    const msg = JSON.parse(line);',
  '    const reply = replies.get(msg.id);',
  '    if (reply) { replies.delete(msg.id); reply(msg); }',
  '  });',
  '  const request = (method, params) => new Promise((resolve, reject) => {',
  '    const id = next++;',
  '    const timer = setTimeout(() => reject(new Error("mcp timeout")), 4000);',
  '    replies.set(id, (msg) => { clearTimeout(timer); resolve(msg); });',
  '    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");',
  '  });',
  '  try {',
  '    lines.push(await request("src/server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }));',
  '    lines.push(await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } }));',
  '    lines.push(await request("tools/list", {}));',
  '    lines.push(await request("tools/call", { name: "room_list", arguments: { action: "list" } }));',
  '  } catch (error) { lines.push({ error: String(error) }); }',
  '  child.stdin.end();',
  '  child.kill("SIGKILL");',
  '  await new Promise((resolve) => child.once("close", resolve));',
  '  input.close();',
  '  return lines;',
  '}',
  'const input = readline.createInterface({ input: process.stdin });',
  'input.on("line", async (line) => {',
  '  let msg;',
  '  try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.id !== undefined && !msg.method) {',
  '    const reply = pending.get(msg.id);',
  '    if (reply) { pending.delete(msg.id); reply(msg); }',
  '    return;',
  '  }',
  '  if (msg.method === "initialize") {',
  '    if (badFrame === "json") { process.stdout.write("{bad\\n"); return; }',
  '    initializes += 1;',
  '    if (process.env.FAKE_ACP_INIT_COUNT) writeFileSync(process.env.FAKE_ACP_INIT_COUNT, String(initializes));',
  '    const result = v2 ? { protocolVersion: 2, capabilities: { session: { mcp: { stdio: {} } } }, info: { name: "fake", version: "2" }, authMethods: [] } : { protocolVersion: Number(version), agentInfo: { name: "fake", version: "1" }, agentCapabilities: {}, authMethods: [] };',
  '    if (badFrame === "jsonrpc") { process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n"); return; }',
  '    if (badFrame === "response") { send({ jsonrpc: "2.0", id: msg.id, result, error: { code: -1, message: "bad" } }); return; }',
  '    if (badFrame === "response-id") { send({ jsonrpc: "2.0", id: "nope", result }); return; }',
  '    if (badFrame === "unknown") { send({ jsonrpc: "2.0", id: 999, result }); return; }',
  '    if (badFrame === "neither") { send({ jsonrpc: "2.0", id: msg.id }); return; }',
  '    if (badFrame === "id") { send({ jsonrpc: "2.0", id: null, method: "session/request_permission", params: {} }); return; }',
  '    send({ jsonrpc: "2.0", id: msg.id, result });',
  '  } else if (msg.method === "session/new") {',
  '    if (process.env.FAKE_ACP_CAPTURE) writeFileSync(process.env.FAKE_ACP_CAPTURE, JSON.stringify(msg.params));',
  '    let mcp = [];',
  '    if (process.env.FAKE_ACP_MCP_CAPTURE) mcp = await callMcp(msg.params.mcpServers[0]);',
  '    if (process.env.FAKE_ACP_MCP_CAPTURE) writeFileSync(process.env.FAKE_ACP_MCP_CAPTURE, JSON.stringify(mcp));',
  '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-fake" } });',
  '  } else if (msg.method === "session/prompt") {',
  '    if (v2) {',
  '      send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m-user" } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message", messageId: "m-agent", content: [{ type: "text", text: "v2 " }] } } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m-agent", content: { type: "text", text: "hello" } } } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });',
  '      return;',
  '    }',
  '    if (process.env.FAKE_ACP_PERMISSION === "1") {',
  '      const id = nextId++;',
  '      const response = waitFor(id);',
  '      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: "call-1" }, options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }] } });',
  '      note("FAKE_ACP_PERMISSION_CAPTURE", await response);',
  '    }',
  '    if (process.env.FAKE_ACP_AGENT_REQUEST === "1") {',
  '      const id = nextId++;',
  '      const response = waitFor(id);',
  '      send({ jsonrpc: "2.0", id, method: "fs/read_text_file", params: { sessionId: msg.params.sessionId, path: "/tmp/secret" } });',
  '      note("FAKE_ACP_REQUEST_CAPTURE", await response);',
  '    }',
  '    if (process.env.FAKE_ACP_HANG === "1") return;',
  '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello \\u001b[31mworld\\u001b[0m" } } } });',
  '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
  '  } else if (msg.method === "session/cancel") {',
  '    note("FAKE_ACP_CANCEL_CAPTURE", msg.params);',
  '  } else if (msg.id !== undefined) {',
  '    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });',
  '  }',
  '});',
].join("\n");
writeFileSync(agentFile, AGENT);

const calls: Array<{ path: string; auth: string | undefined }> = [];
const center = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    calls.push({ path: `${url.pathname}${url.search}`, auth: request.headers.get("authorization") ?? undefined });
    if (request.method === "GET" && url.pathname === "/rooms") {
      return Response.json([{
        id: "r1",
        name: "dev",
        participants: [{ id: "a", name: "a" }, { id: "b", name: "b" }],
      }]);
    }
    return Response.json({ error: "not found" }, { status: 404 });
  },
});

const keys = [
  "CHAT_ROOM_CONFIG", "CHAT_ROOM_SERVER_URL", "CHAT_ROOM_SERVER_TOKEN", "CHAT_ROOM_ACP_TIMEOUT_MS",
  "FAKE_ACP_VERSION", "FAKE_ACP_HANG", "FAKE_ACP_PERMISSION", "FAKE_ACP_AGENT_REQUEST",
  "FAKE_ACP_BAD_FRAME", "FAKE_ACP_V2", "FAKE_ACP_INIT_COUNT",
  "FAKE_ACP_CAPTURE", "FAKE_ACP_MCP_CAPTURE", "FAKE_ACP_PID_FILE", "FAKE_ACP_PERMISSION_CAPTURE",
  "FAKE_ACP_REQUEST_CAPTURE", "FAKE_ACP_CANCEL_CAPTURE",
] as const;
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof keys)[number], string>>): void {
  for (const key of keys) delete process.env[key];
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
}

async function call(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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
  center.stop(true);
  rmSync(directory, { recursive: true, force: true });
});

test("run registers the exact stdio MCP server and completes one turn", async () => {
  calls.length = 0;
  const captureFile = path.join(directory, "session.json");
  const mcpFile = path.join(directory, "mcp.json");
  setEnv({
    CHAT_ROOM_SERVER_URL: center.url.origin,
    CHAT_ROOM_SERVER_TOKEN: "acp-test-token",
    FAKE_ACP_CAPTURE: captureFile,
    FAKE_ACP_MCP_CAPTURE: mcpFile,
  });
  const result = await call([
    "run", "--session-id", "ses-acp-test", "--prompt", "hello",
    "--cwd", directory, "--", process.execPath, agentFile,
  ]);
  expect(result).toEqual({ code: 0, stdout: "hello world\n", stderr: "" });

  const declaration = JSON.parse(readFileSync(captureFile, "utf8")) as {
    cwd: string;
    mcpServers: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
  };
  expect(declaration).toEqual({
    cwd: directory,
    mcpServers: [{
      name: "chatroom",
      command: process.execPath,
      args: [cliEntry, "mcp", "--session-id", "ses-acp-test"],
      env: [
        { name: "CHAT_ROOM_SERVER_URL", value: center.url.origin },
        { name: "CHAT_ROOM_SERVER_TOKEN", value: "acp-test-token" },
      ],
    }],
  });

  const mcp = JSON.parse(readFileSync(mcpFile, "utf8")) as Array<{
    result?: { protocolVersion?: string; tools?: Array<{ name?: string }>; content?: Array<{ text?: string }>; isError?: boolean };
    error?: unknown;
  }>;
  expect(mcp[0]?.error).toMatchObject({ code: -32601 });
  expect(mcp[1]?.result?.protocolVersion).toBe("2025-11-25");
  expect(mcp[2]?.result?.tools?.map((tool) => tool.name)).toEqual([
    "room_list", "room_join", "room_read", "room_send", "room_manage", "room_resource", "room_forward",
  ]);
  expect(mcp[3]?.result?.content?.[0]?.text).toContain("r1 (dev): 2 members");
  expect(mcp[3]?.result?.isError).toBe(false);
  expect(calls).toEqual([{ path: "/rooms?sessionID=ses-acp-test", auth: "Bearer acp-test-token" }]);
});

test("permissions are refused and unadvertised agent requests get method not found", async () => {
  const permissionFile = path.join(directory, "permission.jsonl");
  const requestFile = path.join(directory, "request.jsonl");
  setEnv({
    CHAT_ROOM_SERVER_URL: center.url.origin,
    FAKE_ACP_PERMISSION: "1",
    FAKE_ACP_AGENT_REQUEST: "1",
    FAKE_ACP_PERMISSION_CAPTURE: permissionFile,
    FAKE_ACP_REQUEST_CAPTURE: requestFile,
  });
  const result = await call([
    "run", "--session-id", "ses-permission", "--prompt", "hello",
    "--cwd", directory, "--", process.execPath, agentFile,
  ]);
  expect(result).toEqual({ code: 0, stdout: "hello world\n", stderr: "" });
  const permission = JSON.parse(readFileSync(permissionFile, "utf8").trim()) as {
    result?: { outcome?: { outcome?: string; optionId?: string } };
  };
  expect(permission.result?.outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
  const request = JSON.parse(readFileSync(requestFile, "utf8").trim()) as { error?: { code?: number } };
  expect(request.error?.code).toBe(-32601);
});

test("check reports negotiated capabilities without creating a session", async () => {
  const captureFile = path.join(directory, "check.json");
  setEnv({ FAKE_ACP_CAPTURE: captureFile });
  const result = await call(["check", "--", process.execPath, agentFile]);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({
    protocolVersion: 1,
    agent: { name: "fake", version: "1" },
    mcp: { stdio: true, http: false, sse: false },
    authMethods: [],
  });
  expect(existsSync(captureFile)).toBe(false);
});

test("check refuses an agent that negotiates neither v1 nor v2", async () => {
  const captureFile = path.join(directory, "mismatch.json");
  setEnv({ FAKE_ACP_VERSION: "3", FAKE_ACP_CAPTURE: captureFile });
  const result = await call(["check", "--", process.execPath, agentFile]);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("version 1 or 2");
  expect(existsSync(captureFile)).toBe(false);
});

test("check reports protocol version 2 for a v2 agent", async () => {
  setEnv({ FAKE_ACP_V2: "1" });
  const result = await call(["check", "--", process.execPath, agentFile]);
  expect(result.code).toBe(0);
  const summary = JSON.parse(result.stdout) as { protocolVersion: number; agent?: { name?: string } };
  expect(summary.protocolVersion).toBe(2);
  expect(summary.agent?.name).toBe("fake");
});

test("a v2 agent completes a turn from state updates and a stdio MCP entry", async () => {
  const captureFile = path.join(directory, "session-v2.json");
  setEnv({ FAKE_ACP_V2: "1", FAKE_ACP_CAPTURE: captureFile, CHAT_ROOM_SERVER_URL: center.url.origin });
  const result = await call([
    "run", "--session-id", "ses-acp-v2", "--prompt", "hello",
    "--cwd", directory, "--", process.execPath, agentFile,
  ]);
  expect(result).toEqual({ code: 0, stdout: "v2 hello\n", stderr: "" });
  const declaration = JSON.parse(readFileSync(captureFile, "utf8")) as {
    mcpServers: Array<{ type?: string; name?: string }>;
  };
  expect(declaration.mcpServers[0]).toMatchObject({ type: "stdio", name: "stdio" === "stdio" ? "chatroom" : "chatroom" });
});

test("a v1 agent sees the handshake repeated with v1 parameters", async () => {
  const countFile = path.join(directory, "init-count.txt");
  setEnv({ FAKE_ACP_INIT_COUNT: countFile, CHAT_ROOM_SERVER_URL: center.url.origin });
  const result = await call([
    "run", "--session-id", "ses-acp-v1", "--prompt", "hello",
    "--cwd", directory, "--", process.execPath, agentFile,
  ]);
  expect(result.code).toBe(0);
  expect(readFileSync(countFile, "utf8")).toBe("2");
});

test("malformed peer frames are rejected as protocol errors", async () => {
  for (const badFrame of ["json", "jsonrpc", "response", "response-id", "unknown", "neither", "id"]) {
    setEnv({ FAKE_ACP_BAD_FRAME: badFrame });
    const result = await call(["check", "--", process.execPath, agentFile]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("invalid protocol data");
  }
});

test("center config errors are generic and bad URLs never spawn", async () => {
  const pidFile = path.join(directory, "bad-center.pid");
  const run = () => call([
    "run", "--session-id", "ses-center", "--prompt", "hello",
    "--cwd", directory, "--", process.execPath, agentFile,
  ]);
  setEnv({ CHAT_ROOM_SERVER_URL: "https://user:pass@center.invalid/path?x=1", FAKE_ACP_PID_FILE: pidFile });
  let result = await run();
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("acp: configured center URL is invalid\n");
  expect(existsSync(pidFile)).toBe(false);

  setEnv({ FAKE_ACP_PID_FILE: pidFile });
  result = await run();
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("acp: no center URL configured\n");
  expect(existsSync(pidFile)).toBe(false);

  const badConfig = path.join(directory, "bad-config.json");
  writeFileSync(badConfig, "{");
  setEnv({ CHAT_ROOM_CONFIG: badConfig, FAKE_ACP_PID_FILE: pidFile });
  result = await run();
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("acp: cannot load chatroom client config\n");
  expect(existsSync(pidFile)).toBe(false);
});

test("a stalled prompt is cancelled and the child is reaped", async () => {
  const pidFile = path.join(directory, "pid.txt");
  const cancelFile = path.join(directory, "cancel.jsonl");
  setEnv({
    CHAT_ROOM_SERVER_URL: center.url.origin,
    FAKE_ACP_HANG: "1",
    FAKE_ACP_PID_FILE: pidFile,
    FAKE_ACP_CANCEL_CAPTURE: cancelFile,
    CHAT_ROOM_ACP_TIMEOUT_MS: "3000",
  });
  const started = Date.now();
  const result = await call([
    "run", "--session-id", "ses-timeout", "--prompt", "hello",
    "--cwd", directory, "--", process.execPath, agentFile,
  ]);
  expect(result.code).toBe(3);
  expect(result.stderr).toContain("timed out");
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(existsSync(cancelFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
});
