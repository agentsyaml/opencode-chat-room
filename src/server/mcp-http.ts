// Streamable HTTP transport for the MCP room tool (MCP 2025-03-26).
// Stateless: every POST carries one JSON-RPC message or a batch; SSE is not
// offered, so requests answer with application/json and notifications get 202.
import { randomUUID, timingSafeEqual } from "node:crypto";

import { createMcpHandler } from "../mcp/server.ts";

const MAX_BODY_BYTES = 1_048_576;

export type McpHttpOptions = {
  sessionID: string;
  center: string;
  token?: string;
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sameSecret(given: string, secret: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(req: Request, token: string): boolean {
  const header = req.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") && sameSecret(header.slice("Bearer ".length), token);
}

function allowed(req: Request, url: URL, token: string | undefined): boolean {
  if (url.pathname === "/mcp") return !token || bearer(req, token);
  // A secret path lets clients that only offer "no authentication" connect.
  const secret = url.pathname.slice("/mcp/".length);
  return Boolean(token) && !secret.includes("/") && sameSecret(secret, token!);
}

function notify(): Response {
  return new Response(null, { status: 202 });
}

export async function mcpHttpRoutes(
  req: Request,
  url: URL,
  options: McpHttpOptions,
): Promise<Response | undefined> {
  if (url.pathname !== "/mcp" && !url.pathname.startsWith("/mcp/")) return undefined;
  if (!allowed(req, url, options.token)) return json({ error: "unauthorized" }, 401);
  if (req.method === "GET") {
    return new Response("SSE stream not supported; use POST", { status: 405, headers: { allow: "POST, DELETE" } });
  }
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
  }
  if (!req.headers.get("content-type")?.includes("application/json")) {
    return json({ error: "content-type must be application/json" }, 415);
  }
  const body = await req.text();
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) return json({ error: "request body too large" }, 413);
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
  }

  // A host that runs several agents can name each one; a header keeps one
  // shared endpoint without giving every client the server's fixed identity.
  const requested = req.headers.get("x-chatroom-session")?.trim();
  if (requested && !/^[A-Za-z0-9._:-]{1,128}$/.test(requested)) {
    return json({ error: "x-chatroom-session is invalid" }, 400);
  }
  const handler = createMcpHandler(options.center, requested || options.sessionID, options.token);
  const initialize = !Array.isArray(message) && Boolean(message) && typeof message === "object" &&
    (message as { method?: unknown }).method === "initialize";
  const headers: Record<string, string> = initialize ? { "mcp-session-id": randomUUID() } : {};

  if (Array.isArray(message)) {
    if (!message.length) return notify();
    const responses: unknown[] = [];
    for (const item of message) {
      const response = await handler(item);
      if (response) responses.push(response);
    }
    return responses.length ? json(responses, 200, headers) : notify();
  }

  const response = await handler(message);
  return response ? json(response, 200, headers) : notify();
}
