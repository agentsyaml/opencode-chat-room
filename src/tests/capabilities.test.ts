import { afterAll, beforeEach, expect, test } from "bun:test";

import { capabilityRoutes, CHATROOM_FEATURES } from "../../src/server/capabilities.ts";

const originalFetch = globalThis.fetch;
const calls: string[] = [];

beforeEach(() => { calls.length = 0; });

afterAll(() => { globalThis.fetch = originalFetch; });

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  calls.push(url);
  const body = url.includes("/forward-targets")
    ? { targets: [] }
    : url.includes("/forward")
      ? { status: "queued", eventId: "fwd-1" }
      : { rooms: [{ id: "r1", name: "room" }] };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const opts = { center: "http://center.invalid", token: "secret" };

function call(path: string, method: string, body?: unknown) {
  return capabilityRoutes(
    new Request(`http://chat.invalid${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    new URL(`http://chat.invalid${path}`),
    opts,
  );
}

test("declares ChatRoom's own features", async () => {
  const response = (await call("/capabilities", "GET"))!;
  expect(response.status).toBe(200);
  const body = await response.json() as { platform: string; features: Record<string, unknown> };
  expect(body.platform).toBe("chatroom");
  expect(Object.keys(body.features).sort()).toEqual(Object.keys(CHATROOM_FEATURES).sort());
  expect(body.features["message.text"]).toEqual([{ version: "v1", direction: "both" }]);
});

test("runs a declared operation through the center", async () => {
  const response = (await call("/capabilities/op", "POST", { op: "chat.list", sessionID: "s1" }))!;
  expect(response.status).toBe(200);
  const body = await response.json() as { ok: boolean; data: unknown };
  expect(body.ok).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("/rooms?sessionID=s1");
});

test("rejects undeclared operations and missing arguments", async () => {
  const undeclared = (await call("/capabilities/op", "POST", { op: "message.card", sessionID: "s1" }))!;
  expect(undeclared.status).toBe(400);
  expect((await undeclared.json() as { detail: string }).detail).toContain("not declared");

  const missing = (await call("/capabilities/op", "POST", { op: "message.text", sessionID: "s1", params: { roomId: "r1" } }))!;
  expect(missing.status).toBe(400);
  expect(calls).toHaveLength(0);
});

test("forward capabilities map to the room forward endpoints", async () => {
  const targets = (await call("/capabilities/op", "POST", { op: "message.forward_targets", sessionID: "s1", params: { roomId: "r1" } }))!;
  expect(targets.status).toBe(200);
  expect(calls.at(-1)).toContain("/rooms/r1/forward-targets");

  const bad = (await call("/capabilities/op", "POST", { op: "message.forward", sessionID: "s1", params: { roomId: "r1", messageId: "m1" } }))!;
  expect(bad.status).toBe(400);
  expect((await bad.json() as { detail: string }).detail).toContain("target");

  const forward = (await call("/capabilities/op", "POST", { op: "message.forward", sessionID: "s1", params: { roomId: "r1", messageId: "m1", target: { platform: "feishu", account: "main", room: "oc_1" } } }))!;
  expect(forward.status).toBe(200);
  expect(calls.at(-1)).toContain("/rooms/r1/forward");
});
