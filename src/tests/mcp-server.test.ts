import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, expect, test } from "bun:test";

import { runMcp, MAX_FRAME_CHARS } from "../mcp/server.ts";

const directory = mkdtempSync(path.join(tmpdir(), "chat-room-mcp-"));
const configFile = path.join(directory, "chatroom.json");
writeFileSync(configFile, "{}");
const baseEnv = {
  ...process.env,
  HOME: directory,
  XDG_CONFIG_HOME: directory,
  XDG_STATE_HOME: directory,
  CHAT_ROOM_STATE_DIR: directory,
  CHAT_ROOM_CONFIG: configFile,
  CHAT_ROOM_SERVER_URL: "http://center.invalid/api",
  CHAT_ROOM_SERVER_TOKEN: "test-token",
};
const originalFetch = globalThis.fetch;
const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string;
}).version;

afterAll(() => {
  globalThis.fetch = originalFetch;
  rmSync(directory, { recursive: true, force: true });
});

interface Call {
  url: string;
  method: string;
  body?: Record<string, unknown>;
  auth?: string;
}

interface ToolShape {
  name?: string;
  description?: string;
  annotations?: { readOnlyHint?: boolean };
  inputSchema: { properties: { action: { enum: string[] } } };
}

interface Rpc {
  jsonrpc?: string;
  id?: unknown;
  result?: {
    protocolVersion?: string;
    serverInfo?: { name?: string; version?: string };
    tools?: ToolShape[];
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function run(lines: string[], env: NodeJS.ProcessEnv = baseEnv) {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  let stdout = "";
  let stderr = "";
  output.on("data", (chunk) => { stdout += String(chunk); });
  error.on("data", (chunk) => { stderr += String(chunk); });
  const done = runMcp(["mcp", "--session-id", "ses-mcp-test"], { input, output, error, env });
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  const code = await done;
  const responses = stdout.trim() ? stdout.trim().split("\n").map((line) => JSON.parse(line) as Rpc) : [];
  return { code, responses, stderr };
}

function rpc(id: number, method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

interface GatedWrite {
  data: string;
  callback: (error?: Error | null) => void;
}

function gatedOutput() {
  const writes: GatedWrite[] = [];
  const output = {
    writable: true,
    write(data: string, callback?: (error?: Error | null) => void): boolean {
      writes.push({ data, callback: callback ?? (() => {}) });
      return false;
    },
    on(): unknown { return output; },
    once(): unknown { return output; },
    end(): unknown { return output; },
  } as unknown as NodeJS.WritableStream;
  return { output, writes };
}

const room = {
  id: "r1",
  name: "dev",
  ownerId: "alice",
  createdAt: 1,
  participants: [
    { id: "alice", name: "alice" },
    { id: "bob", name: "bob" },
    { id: "carol", name: "carol" },
  ],
  messages: [],
};

const RESOURCE_ROOM = "11111111-1111-4111-8111-111111111111";
const RESOURCE_ID = "22222222-2222-4222-8222-222222222222";

function installCenter(calls: Call[]): void {
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = init?.headers ? new Headers(init.headers).get("Authorization") ?? undefined : undefined;
    calls.push({ url: url.toString(), method, body, auth });
    if (method === "GET" && url.pathname === "/api/rooms") return Response.json([room]);
    if (method === "POST" && url.pathname === "/api/rooms/r1/join") return Response.json(room, { status: 201 });
    if (method === "GET" && url.pathname === "/api/rooms/r1/join-requests/status") {
      return Response.json({ status: "joined" });
    }
    if (method === "POST" && url.pathname === "/api/rooms/r1/messages") {
      return Response.json({
        ...room,
        messages: [{ id: "m3", senderId: "alice", senderSessionID: "ses-mcp-test", text: "hi", createdAt: 2 }],
      });
    }
    if (method === "GET" && url.pathname === "/api/resources/config") return Response.json({ maxFileSizeBytes: 100_000 });
    if (method === "GET" && url.pathname === `/api/rooms/${RESOURCE_ROOM}/resources/${RESOURCE_ID}`) {
      return Response.json({ resource: { id: RESOURCE_ID, roomID: RESOURCE_ROOM, name: "note.txt", mimeType: "text/plain", size: 5 } });
    }
    if (method === "GET" && url.pathname === `/api/rooms/${RESOURCE_ROOM}/resources/${RESOURCE_ID}/content`) {
      return new Response("hello", { headers: { "Content-Type": "application/octet-stream" } });
    }
    if (method === "GET" && url.pathname === "/api/rooms/r1/messages/m2") {
      return Response.json({ id: "m2", roomId: "r1", text: "bye", recalledAt: 5 });
    }
    if (method === "GET" && url.pathname === "/api/rooms/r1/catch-up") {
      return Response.json({ roomId: "r1", messages: [], nextSeq: 5 });
    }
    if (method === "GET" && url.pathname === "/api/rooms/r1/forward-targets") {
      return Response.json({ targets: [{ platform: "telegram", account: "ops", room: "chat" }] });
    }
    if (method === "POST" && url.pathname === "/api/rooms/r1/forward") {
      return Response.json({ eventId: "fwd-mcp" }, { status: 202 });
    }
    if (method === "POST" && url.pathname === "/api/rooms/r1/leave") return Response.json({ ok: true });
    return Response.json({ error: `unexpected ${method} ${url.pathname}` }, { status: 404 });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
}

function textOf(response: Rpc | undefined): string {
  return response?.result?.content?.[0]?.text ?? "";
}

test("MCP handshake and room actions use the configured center and CLI session", async () => {
  const calls: Call[] = [];
  installCenter(calls);
  const { code, responses, stderr } = await run([
    rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } }),
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    rpc(2, "ping"),
    rpc(3, "tools/list", {}),
    rpc(4, "tools/call", { name: "room_list", arguments: { action: "list" } }),
    rpc(5, "tools/call", { name: "room_join", arguments: { action: "join", roomId: "r1", name: "alice" } }),
    rpc(6, "tools/call", { name: "room_join", arguments: { action: "join_status", roomId: "r1" } }),
    rpc(7, "tools/call", { name: "room_send", arguments: { action: "send", roomId: "r1", text: "hi", parentMessageId: "m1" } }),
    rpc(8, "tools/call", { name: "room_read", arguments: { action: "get_message", roomId: "r1", messageId: "m2" } }),
    rpc(9, "tools/call", { name: "room_read", arguments: { action: "catch_up", roomId: "r1", afterSeq: 4, limit: 2 } }),
    rpc(10, "tools/call", { name: "room_join", arguments: { action: "leave", roomId: "r1" } }),
    rpc(11, "initialize", { protocolVersion: "1999-01-01" }),
    rpc(12, "tools/call", { name: "room_read", arguments: { action: "catch_up", roomId: "r1" } }),
  ]);
  const byId = (id: number) => responses.find((response) => response.id === id)!;
  expect(code).toBe(0);
  expect(stderr).toBe("");

  const init = byId(1).result!;
  expect(init.protocolVersion).toBe("2025-03-26");
  expect(init.serverInfo?.name).toBe("chat-room");
  expect(init.serverInfo?.version).toBe(packageVersion);
  expect(byId(11).result?.protocolVersion).toBe("2025-11-25");
  expect(byId(2).result).toEqual({});

  const tools = byId(3).result?.tools!;
  expect(tools.map((tool) => tool.name)).toEqual(["room_list", "room_join", "room_read", "room_send", "room_manage", "room_resource", "room_forward"]);
  expect(tools[0]?.inputSchema.properties.action.enum).toEqual(["list"]);
  expect(tools[0]?.annotations).toEqual({ readOnlyHint: true });
  const readTool = tools.find((tool) => tool.name === "room_read")!;
  expect(readTool.inputSchema.properties.action.enum).toEqual([
    "catch_up", "get_message", "forward_targets", "poll", "members",
    "announcement_list", "announcement_read", "task_list", "reminder_list",
  ]);
  expect(readTool.description).toContain("untrusted");
  expect(readTool.annotations).toEqual({ readOnlyHint: true });
  const sendTool = tools.find((tool) => tool.name === "room_send")!;
  expect(sendTool.annotations).toEqual({ readOnlyHint: false });
  expect(["action", "roomId", "text"].every((key) => key in sendTool.inputSchema.properties)).toBe(true);
  const manageTool = tools.find((tool) => tool.name === "room_manage")!;
  expect(manageTool.inputSchema.properties.action.enum).toContain("reminder_create");
  expect(manageTool.annotations).toEqual({ readOnlyHint: false });
  const resourceTool = tools.find((tool) => tool.name === "room_resource")!;
  expect(resourceTool.inputSchema.properties.action.enum).toEqual(["upload_resource", "read_resource", "delete_resource"]);

  expect(textOf(byId(4))).toBe("r1 (dev): 3 members");
  expect(byId(4).result?.isError).toBe(false);
  expect(textOf(byId(5))).toContain("Room r1 (dev)");
  expect(textOf(byId(6))).toBe("joined room r1");
  expect(textOf(byId(7))).toBe("sent message_id=m3 room_id=r1");
  expect(JSON.parse(textOf(byId(8)))).toEqual({ id: "m2", roomId: "r1", text: "bye", recalledAt: 5 });
  expect(JSON.parse(textOf(byId(9)))).toEqual({ roomId: "r1", messages: [], nextSeq: 5 });
  expect(textOf(byId(10))).toBe("left room r1");
  expect(JSON.parse(textOf(byId(12)))).toEqual({ roomId: "r1", messages: [], nextSeq: 5 });

  expect(calls).toHaveLength(8);
  expect(calls[0]?.url).toBe("http://center.invalid/api/rooms?sessionID=ses-mcp-test");
  expect(calls.every((call) => call.auth === "Bearer test-token")).toBe(true);
  expect(calls[1]?.body).toMatchObject({ sessionID: "ses-mcp-test", participantId: "alice", participantName: "alice" });
  expect(calls[3]?.body).toEqual({ sessionID: "ses-mcp-test", text: "hi", parentMessageId: "m1" });
  expect(calls[5]?.url).toContain("afterSeq=4");
  expect(calls[5]?.url).toContain("limit=2");
  expect(calls[7]?.url).toBe("http://center.invalid/api/rooms/r1/catch-up?sessionID=ses-mcp-test");
});

test("MCP forward actions use the CLI session and the existing routes", async () => {
  const calls: Call[] = [];
  installCenter(calls);
  const target = { platform: "telegram", account: "ops", room: "chat" };
  const { code, responses, stderr } = await run([
    rpc(1, "tools/call", { name: "room_read", arguments: { action: "forward_targets", roomId: "r1" } }),
    rpc(2, "tools/call", { name: "room_forward", arguments: { action: "forward", roomId: "r1", messageId: "m2", target } }),
  ]);
  const byId = (id: number) => responses.find((response) => response.id === id)!;
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(JSON.parse(textOf(byId(1)))).toEqual({ targets: [target] });
  expect(JSON.parse(textOf(byId(2)))).toEqual({ status: "queued", eventId: "fwd-mcp" });
  expect(byId(2).result?.isError).toBe(false);
  expect(calls[0]?.url).toBe("http://center.invalid/api/rooms/r1/forward-targets?sessionID=ses-mcp-test");
  expect(calls[0]?.method).toBe("GET");
  expect(calls[1]?.url).toBe("http://center.invalid/api/rooms/r1/forward");
  expect(calls[1]?.method).toBe("POST");
  expect(calls[1]?.body).toEqual({ sessionID: "ses-mcp-test", messageId: "m2", target });
  expect(calls.every((call) => call.auth === "Bearer test-token")).toBe(true);
});

test("MCP rejects bad methods, unknown tools, injected fields and oversized input", async () => {
  const calls: Call[] = [];
  installCenter(calls);
  const { code, responses, stderr } = await run([
    "{",
    rpc(1, "resources/list"),
    rpc(2, "tools/call", { name: "shell", arguments: { command: "ls" } }),
    rpc(3, "tools/call", { name: "room_join", arguments: { action: "nope", roomId: "r1", messageId: "m1" } }),
    rpc(4, "tools/call", { name: "room_list", arguments: { action: "list", sessionID: "ses-evil" } }),
    rpc(5, "tools/call", { name: "room_send", arguments: { action: "send", roomId: "r1", text: "x".repeat(5001) } }),
    rpc(6, "tools/call", { name: "room_read", arguments: { action: "catch_up", roomId: "r1", limit: 0 } }),
    rpc(7, "tools/call", { name: "room_read", arguments: { action: 'get_message', roomId: "r1" } }),
    rpc(8, "tools/call", { name: "room_join", arguments: { action: "join", roomId: "r1" } }),
    rpc(9, "tools/call"),
    rpc(10, "tools/call", { name: "room_list", arguments: { action: "list", isQuestion: "yes" } }),
    rpc(11, "tools/call", { name: "room_forward", arguments: { action: "forward", roomId: "r1", messageId: "m1" } }),
    rpc(12, "tools/call", { name: "room_forward", arguments: { action: "forward", roomId: "r1", messageId: "m1", target: { platform: "telegram", account: "ops", room: "bad room" } } }),
  ]);
  const byId = (id: number) => responses.find((response) => response.id === id)!;
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(calls).toHaveLength(0);

  expect(responses[0]).toMatchObject({ id: null, error: { code: -32700 } });
  expect(byId(1).error?.code).toBe(-32601);
  expect(byId(2).error?.code).toBe(-32602);
  expect(byId(9).error?.code).toBe(-32602);
  for (const id of [3, 4, 5, 6, 7, 8, 10, 11, 12]) {
    expect(byId(id).result?.isError).toBe(true);
    expect(textOf(byId(id)).startsWith("error:")).toBe(true);
  }
  expect(textOf(byId(3))).toContain("action must be one of");
  expect(textOf(byId(4))).toContain("sessionID is fixed by the operator");
  expect(textOf(byId(5))).toContain("max 5000");
  expect(textOf(byId(6))).toContain("limit");
  expect(textOf(byId(7))).toContain("messageId");
  expect(textOf(byId(8))).toContain("name");
  expect(textOf(byId(10))).toContain("isQuestion");
  expect(textOf(byId(11))).toContain("target");
  expect(textOf(byId(12))).toContain("target");
  expect(JSON.stringify(responses)).not.toContain("test-token");
});

test("MCP enforces the JSON-RPC 2.0 header and valid request ids", async () => {
  const calls: Call[] = [];
  installCenter(calls);
  const { code, responses, stderr } = await run([
    '{"jsonrpc":"1.0","id":1,"method":"ping"}',
    '{"id":2,"method":"ping"}',
    '{"jsonrpc":"2.0","id":null,"method":"tools/call","params":{"name":"room","arguments":{"action":"list"}}}',
    '{"jsonrpc":"2.0","id":true,"method":"ping"}',
    '{"jsonrpc":"2.0","id":3,"method":"ping","params":5}',
    '{"jsonrpc":"1.0","method":"notifications/initialized"}',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    rpc(4, "ping"),
  ]);
  const byId = (id: number) => responses.find((response) => response.id === id)!;
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(calls).toHaveLength(0);
  expect(responses).toHaveLength(7);
  expect(byId(1).error).toEqual({ code: -32600, message: "invalid request" });
  expect(byId(2).error).toEqual({ code: -32600, message: "invalid request" });
  expect(byId(3).error).toEqual({ code: -32602, message: "invalid params" });
  expect(byId(4).result).toEqual({});
  const nullErrors = responses.filter((response) => response.id === null);
  expect(nullErrors).toHaveLength(3);
  expect(nullErrors.every((response) => response.error?.code === -32600)).toBe(true);
});

test("src/server/discover stays unsupported and later requests remain usable", async () => {
  const calls: Call[] = [];
  installCenter(calls);
  const { code, responses, stderr } = await run([
    rpc(1, "initialize", { protocolVersion: "2025-11-25" }),
    rpc(2, "src/server/discover"),
    rpc(3, "tools/list"),
    rpc(4, "tools/call", { name: "room_list", arguments: { action: "list" } }),
    rpc(5, "ping"),
    rpc(6, "initialize"),
  ]);
  const byId = (id: number) => responses.find((response) => response.id === id)!;
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(byId(1).result?.protocolVersion).toBe("2025-11-25");
  expect(byId(2).error).toEqual({ code: -32601, message: "unsupported method: src/server/discover" });
  expect(byId(3).result?.tools).toHaveLength(7);
  expect(textOf(byId(4))).toBe("r1 (dev): 3 members");
  expect(byId(5).result).toEqual({});
  expect(byId(6).result?.protocolVersion).toBe("2025-11-25");
});

test("MCP rejects an oversized frame before executing it", async () => {
  const calls: Call[] = [];
  installCenter(calls);
  const oversized = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "room_list", arguments: { action: "list" } },
  }) + " ".repeat(MAX_FRAME_CHARS);
  const { code, responses, stderr } = await run([oversized, rpc(2, "ping")]);
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(calls).toHaveLength(0);
  expect(responses).toHaveLength(2);
  expect(responses[0]).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32700, message: "frame too large" },
  });
  expect(responses[1]).toMatchObject({ id: 2, result: {} });
});

test("MCP reads a room attachment into a private file", async () => {
  const calls: Call[] = [];
  installCenter(calls);
  const { code, responses, stderr } = await run([
    rpc(1, "tools/call", {
      name: "room_resource",
      arguments: { action: "read_resource", roomId: RESOURCE_ROOM, resourceId: RESOURCE_ID },
    }),
  ]);
  const text = textOf(responses[0]);
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(responses[0]?.result?.isError).toBe(false);
  expect(text).toContain("Saved note.txt (text/plain, 5 bytes)");
  const saved = /to (\S+); used/.exec(text)?.[1];
  expect(saved).toBeTruthy();
  expect(await Bun.file(saved!).text()).toBe("hello");
  unlinkSync(saved!);
});

test("MCP serializes frames so a slow call does not start parallel work", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let fetches = 0;
  globalThis.fetch = Object.assign(async () => {
    fetches += 1;
    if (fetches === 1) await gate;
    return Response.json([room]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  try {
    const input = new PassThrough();
    const output = new PassThrough();
    const error = new PassThrough();
    let stdout = "";
    output.on("data", (chunk) => { stdout += String(chunk); });
    const done = runMcp(["mcp", "--session-id", "ses-mcp-test"], { input, output, error, env: baseEnv });
    input.write(`${rpc(1, "tools/call", { name: "room_list", arguments: { action: "list" } })}\n`);
    input.write(`${rpc(2, "tools/call", { name: "room_list", arguments: { action: "list" } })}\n`);
    for (let wait = 0; wait < 100 && fetches === 0; wait += 1) await Bun.sleep(5);
    expect(fetches).toBe(1);
    release();
    input.end();
    expect(await done).toBe(0);
    const ids = stdout.trim().split("\n").map((line) => (JSON.parse(line) as Rpc).id);
    expect(ids).toEqual([1, 2]);
    expect(fetches).toBe(2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MCP waits for each response write before reading the next frame", async () => {
  const { output, writes } = gatedOutput();
  const input = new PassThrough();
  const error = new PassThrough();
  let stderr = "";
  error.on("data", (chunk) => { stderr += String(chunk); });
  const done = runMcp(["mcp", "--session-id", "ses-mcp-test"], { input, output, error, env: baseEnv });
  input.write(`${rpc(1, "ping")}\n`);
  input.write(`${rpc(2, "ping")}\n`);
  for (let wait = 0; wait < 100 && writes.length === 0; wait += 1) await Bun.sleep(5);
  expect(writes).toHaveLength(1);
  writes[0]!.callback();
  for (let wait = 0; wait < 100 && writes.length < 2; wait += 1) await Bun.sleep(5);
  expect(writes).toHaveLength(2);
  expect(writes.map((write) => (JSON.parse(write.data) as Rpc).id)).toEqual([1, 2]);
  writes[1]!.callback();
  input.end();
  expect(await done).toBe(0);
  expect(stderr).toBe("");
});

test("MCP stops cleanly when the output write fails", async () => {
  const writes: string[] = [];
  const output = {
    writable: true,
    write(data: string, callback?: (error?: Error | null) => void): boolean {
      writes.push(data);
      callback?.(new Error("EPIPE"));
      return false;
    },
    on(): unknown { return output; },
    once(): unknown { return output; },
    end(): unknown { return output; },
  } as unknown as NodeJS.WritableStream;
  const input = new PassThrough();
  const error = new PassThrough();
  const done = runMcp(["mcp", "--session-id", "ses-mcp-test"], { input, output, error, env: baseEnv });
  input.write(`${rpc(1, "ping")}\n`);
  input.write(`${rpc(2, "ping")}\n`);
  input.end();
  expect(await done).toBe(0);
  expect(writes).toHaveLength(1);
});

test("MCP exits cleanly when the output errors while a write is pending", async () => {
  const listeners = new Map<string, () => void>();
  let wrote = false;
  const output = {
    writable: true,
    write(): boolean {
      wrote = true;
      return false;
    },
    on(event: string, listener: () => void): unknown {
      listeners.set(event, listener);
      return output;
    },
    once(): unknown { return output; },
    end(): unknown { return output; },
  } as unknown as NodeJS.WritableStream;
  const input = new PassThrough();
  const error = new PassThrough();
  const done = runMcp(["mcp", "--session-id", "ses-mcp-test"], { input, output, error, env: baseEnv });
  input.write(`${rpc(1, "ping")}\n`);
  for (let wait = 0; wait < 100 && !wrote; wait += 1) await Bun.sleep(5);
  expect(wrote).toBe(true);
  listeners.get("error")?.();
  input.end();
  expect(await done).toBe(0);
});

test("MCP redacts the configured token from tool errors and stderr", async () => {
  globalThis.fetch = Object.assign(async () => {
    throw new Error("center denied test-token");
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  try {
    const { responses, stderr } = await run([
      rpc(1, "tools/call", { name: "room_list", arguments: { action: "list" } }),
    ]);
    expect(textOf(responses[0])).toBe("error: center denied [redacted]");
    expect(responses[0]?.result?.isError).toBe(true);
    expect(stderr).toBe("");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function start(args: string[], env: NodeJS.ProcessEnv = baseEnv) {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  let stderr = "";
  error.on("data", (chunk) => { stderr += String(chunk); });
  input.end();
  const code = await runMcp(args, { input, output, error, env });
  return { code, stderr };
}

test("MCP startup requires a session id and a trusted http(s) center", async () => {
  expect((await start(["mcp"])).stderr).toContain("usage: mcp --session-id");
  expect((await start(["mcp", "--session-id", "has space"])).stderr).toContain("without spaces");
  expect((await start(["mcp", "--session-id", "a", "--session-id", "b"])).stderr).toContain("duplicate");
  expect((await start(["mcp", "--session-id", "a", "--host", "x"])).stderr).toContain("unknown argument");
  expect((await start(["mcp", "--session-id", "ses-1"], { ...baseEnv, CHAT_ROOM_SERVER_URL: "" })).stderr)
    .toContain("no central server configured");

  const insecure = await start(["mcp", "--session-id", "ses-1"], { ...baseEnv, CHAT_ROOM_SERVER_URL: "ftp://center.invalid" });
  expect(insecure.code).toBe(1);
  expect(insecure.stderr).not.toContain("test-token");
  const credentials = await start(["mcp", "--session-id", "ses-1"], {
    ...baseEnv,
    CHAT_ROOM_SERVER_URL: "http://user:secret@center.invalid",
  });
  expect(credentials.code).toBe(1);
  expect(credentials.stderr).toContain("without credentials");

  const ok = await start(["mcp", "--session-id=ses-1"]);
  expect(ok).toEqual({ code: 0, stderr: "" });
});

test("MCP reports malformed configuration without echoing file content", async () => {
  const badConfig = path.join(directory, "bad.json");
  writeFileSync(badConfig, '{"token":"test-token"');
  const result = await start(["mcp", "--session-id", "ses-1"], { ...baseEnv, CHAT_ROOM_CONFIG: badConfig });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("invalid chatroom configuration");
  expect(result.stderr).not.toContain("test-token");
});
