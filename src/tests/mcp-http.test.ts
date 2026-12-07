import { afterAll, expect, test } from "bun:test";

import { mcpHttpRoutes } from "../../src/server/mcp-http.ts";

const originalFetch = globalThis.fetch;
const center = "http://center.invalid/api";
const token = "test-token";
const options = { sessionID: "ses-mcp-http", center, token };

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function request(path: string, body: unknown, auth?: string, method = "POST"): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth) headers.authorization = `Bearer ${auth}`;
  return new Request(`http://chat.invalid${path}`, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

async function call(path: string, body: unknown, auth?: string) {
  const response = await mcpHttpRoutes(request(path, body, auth), new URL(`http://chat.invalid${path}`), options);
  return response!;
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };

test("requires the bearer token or the secret path", async () => {
  expect((await call("/mcp", initialize)).status).toBe(401);
  expect((await call("/mcp/wrong", initialize)).status).toBe(401);
  expect((await call("/mcp", initialize, token)).status).toBe(200);
  expect((await call(`/mcp/${token}`, initialize)).status).toBe(200);
});

test("initialize answers with a session header and the room tool", async () => {
  const response = await call("/mcp", initialize, token);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("mcp-session-id")).toBeTruthy();
  const body = await response.json() as { result: { protocolVersion: string } };
  expect(body.result.protocolVersion).toBe("2025-03-26");

  const tools = await (await call("/mcp", list, token)).json() as {
    result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
  };
  expect(tools.result.tools.map((tool) => tool.name)).toEqual(["room_list", "room_join", "room_read", "room_send", "room_manage", "room_resource", "room_forward"]);
  expect(tools.result.tools[0]?.annotations).toEqual({ readOnlyHint: true });
});

test("a host may name its agent with the session header", async () => {
  const withHeader = (session: string) => new Request("http://chat.invalid/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-chatroom-session": session },
    body: JSON.stringify(initialize),
  });
  const named = await mcpHttpRoutes(withHeader("ses-antigravity-1"), new URL("http://chat.invalid/mcp"), options);
  expect(named?.status).toBe(200);
  const invalid = await mcpHttpRoutes(withHeader("bad session"), new URL("http://chat.invalid/mcp"), options);
  expect(invalid?.status).toBe(400);
});

test("tool calls run against the configured center", async () => {
  const calls: string[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    if (url.pathname === "/api/rooms") {
      return Response.json([{ id: "r1", name: "dev", ownerId: "alice", createdAt: 1, participants: [], messages: [] }]);
    }
    return Response.json({ error: "unexpected" }, { status: 404 });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const response = await call("/mcp", {
    jsonrpc: "2.0", method: "notifications/initialized",
  }, token);
  expect(response.status).toBe(202);

  const result = await call("/mcp", {
    jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "room_list", arguments: { action: "list" } },
  }, token);
  const body = await result.json() as { result: { content: Array<{ text: string }>; isError: boolean } };
  expect(body.result.isError).toBe(false);
  expect(body.result.content[0]?.text).toBe("r1 (dev): 0 members");
  expect(calls[0]).toBe("http://center.invalid/api/rooms?sessionID=ses-mcp-http");
});

test("batches answer in order and GET is rejected", async () => {
  const response = await call("/mcp", [
    { jsonrpc: "2.0", id: "a", method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: "b", method: "ping" },
  ], token);
  const body = await response.json() as Array<{ id: string }>;
  expect(body.map((item) => item.id)).toEqual(["a", "b"]);

  const get = await mcpHttpRoutes(
    new Request(`http://chat.invalid/mcp/${token}`, { method: "GET" }),
    new URL(`http://chat.invalid/mcp/${token}`),
    options,
  );
  expect(get?.status).toBe(405);
  const del = await mcpHttpRoutes(
    new Request(`http://chat.invalid/mcp/${token}`, { method: "DELETE" }),
    new URL(`http://chat.invalid/mcp/${token}`),
    options,
  );
  expect(del?.status).toBe(204);
});
