// Central-mode HTTP app: page serving, auth gate and ordered route wiring.
import { RoomError } from "../rooms/room-service.ts";
import { adminRoutes } from "./admin-routes.ts";
import { addressingRoutes } from "./addressing-routes.ts";
import { publishStream, type ChannelController } from "./channels.ts";
import { historyRoute } from "./history-route.ts";
import { joinRequestRoutes } from "./join-requests.ts";
import { mcpHttpRoutes } from "./mcp-http.ts";
import { capabilityRoutes } from "./capabilities.ts";
import { identityRoutes } from "./identity-routes.ts";
import { memberRoutes } from "./member-routes.ts";
import { messageRecallRoutes } from "./message-recall-routes.ts";
import { roomManagement } from "./newrooms.ts";
import { operatorRoutes } from "./operator-routes.ts";
import { resolveOperatorToken } from "./operator-auth.ts";
import { resourceRoutes } from "./resource-routes.ts";
import { roomReminderRoutes } from "./room-reminders.ts";
import { inboxRoutes } from "./routes/inbox.ts";
import { pageRoutes } from "./routes/pages.ts";
import { questionRoutes } from "./routes/questions.ts";
import { roomActionRoutes } from "./routes/room-actions.ts";
import { streamRoutes } from "./routes/streams.ts";
import { roomCreateRoute, roomDetailRoutes, roomListRoutes } from "./routes/rooms.ts";
import { skillRoutes } from "./skill-routes.ts";

export type AppOptions = {
  here: string;
  token?: string;
  operatorToken?: string;
  serveWakeUrl: string;
  channeld: () => ChannelController | undefined;
  mcp?: { center: string; sessionID: string };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export function createApp(options: AppOptions): (req: Request) => Promise<Response> {
  // Resolve the opt-in operator token once; identity can change here only.
  const operatorToken = resolveOperatorToken(options.operatorToken, options.token);
  // Database callbacks finish synchronously before any HTTP or long-poll wait.
  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    // The operator panel owns /system before any page, asset or shared-token path.
    if (p === "/system" || p.startsWith("/system/")) {
      return operatorRoutes(req, url, { here: options.here, token: operatorToken });
    }
    if (options.mcp) {
      const mcp = await mcpHttpRoutes(req, url, { ...options.mcp, token: options.token });
      if (mcp) return mcp;
    }
    const page = await pageRoutes(req, url, options.here, options.channeld()?.enabled ?? false);
    if (page) return page;
    // Liveness must not require the bearer token: a monitor that gets `401`
    // cannot tell "healthy" from "broken", and treating it as broken is what
    // restarts the center in a loop.
    if (url.pathname === "/health" || url.pathname === "/healthz") {
      return json({ ok: true }, 200);
    }
    // ponytail: F1 — reject non-JSON POSTs; a text/plain simple request from a
    // malicious page would otherwise mutate rooms cross-origin (no preflight)
    if (
      ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
      !req.headers.get("content-type")?.includes("application/json") &&
      !(/^\/rooms\/[^/]+\/resources$/.test(p) && req.method === "POST")
    ) {
      return json({ error: "content-type must be application/json" }, 415);
    }
    if (options.token && req.headers.get("authorization") !== `Bearer ${options.token}`) {
      return json({ error: "unauthorized" }, 401);
    }
    try {
      const capabilities = await capabilityRoutes(req, url, {
        center: options.mcp?.center,
        token: options.token,
      });
      if (capabilities) return capabilities;
      const skills = await skillRoutes(req, url);
      if (skills) return skills;
      const identities = await identityRoutes(req, url);
      if (identities) return identities;
      const reminders = await roomReminderRoutes(req, url);
      if (reminders) return reminders;
      const admin = await adminRoutes(req, url); if (admin) return admin;
      const resource = await resourceRoutes(req, url);
      if (resource) return resource;
      const history = await historyRoute(url);
      if (history) return history;
      const addressing = await addressingRoutes(req, url);
      if (addressing) return addressing;
      const recall = await messageRecallRoutes(req, url);
      if (recall) return recall;
      const channel = await options.channeld()?.handle(req, url);
      if (channel) return channel;
      const listed = await roomListRoutes(req, url);
      if (listed) return listed;
      const members = await memberRoutes(req, url);
      if (members) return members;
      const joinRequests = await joinRequestRoutes(req, url);
      if (joinRequests) return joinRequests;
      const management = await roomManagement(req, url);
      if (management) return management;
      const created = await roomCreateRoute(req, url);
      if (created) return created;
      const inbox = await inboxRoutes(req, url);
      if (inbox) return inbox;
      const streamed = await streamRoutes(req, url, options.serveWakeUrl, (args) => {
        const runtime = options.channeld()?.runtime;
        if (runtime) void publishStream(runtime, args).catch(() => {});
      });
      if (streamed) return streamed;
      const actions = await roomActionRoutes(req, url, options.serveWakeUrl);
      if (actions) return actions;
      const questions = await questionRoutes(req, url, options.serveWakeUrl);
      if (questions) return questions;
      const detail = await roomDetailRoutes(req, url);
      if (detail) return detail;
      return json({ error: "not found" }, 404);
    } catch (err) {
      if (err instanceof SyntaxError) return json({ error: "invalid JSON body" }, 400);
      if (err instanceof RoomError) {
        return json(
          { error: err.message },
          err.code === "ROOM_NOT_FOUND" ? 404 : err.code === "NOT_OWNER" ? 403 : 409,
        );
      }
      // A 500 must leave a trace. Without this line a failed write is invisible:
      // the error only reaches the caller, and the operator sees "it failed"
      // with no stack, no route and no time.
      process.stderr.write(
        `[chat-room] ${req.method} ${url.pathname} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };
}