import { afterEach, expect, test } from "bun:test";
import { catchUp, centerAction, getMessage, type CenterOpts } from "../center/center-client.ts";

const opts: CenterOpts = { center: "https://center.example", token: "secret-token" };
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

function stubFetch(reply: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) as unknown : undefined,
    };
    calls.push(call);
    const { status = 200, body } = reply(call);
    return Response.json(body, { status });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  return calls;
}

const liveView = {
  id: "m1", roomId: "r 1", seq: 7, senderId: "alice", senderName: "Alice", text: "hello",
  createdAt: 1, isQuestion: false, parentMessageId: null, answeredByMessageId: null,
  recalled: false, resourceIDs: [],
};
const tombstone = {
  id: "m2", roomId: "r1", seq: 8, senderId: "bob", createdAt: 2, recalled: true,
  recalledAt: 3, recalledBy: "bob", text: null, unavailable: "recalled", resourceIDs: [],
};
const page = {
  messages: [tombstone], nextCursor: 8, hasMore: true,
  unreadMentions: [{ id: "m1", seq: 7 }], unreadMentionCount: 1,
  unansweredQuestions: [], unansweredQuestionCount: 0,
};

test("getMessage fetches one message with auth and keeps the server view", async () => {
  const calls = stubFetch(() => ({ body: liveView }));
  expect(await getMessage(opts, "r 1", "m/1", "s 1")).toEqual(liveView);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://center.example/rooms/r%201/messages/m%2F1?sessionID=s%201");
  expect(calls[0]!.method).toBe("GET");
  expect(calls[0]!.headers.Authorization).toBe("Bearer secret-token");
});

test("getMessage returns the recalled tombstone instead of dropping the message", async () => {
  stubFetch(() => ({ body: tombstone }));
  expect(await getMessage(opts, "r1", "m2", "s1")).toEqual(tombstone);
});

test("a cross-room or non-member 404 passes through unchanged", async () => {
  stubFetch(() => ({ status: 404, body: { error: "not found" } }));
  const error = await getMessage(opts, "other-room", "m1", "s1")
    .then(() => null, (reason) => reason as Error & { status?: number });
  expect(error?.status).toBe(404);
  expect(error?.message).toBe("not found");
});

test("catchUp forwards the cursor and limit as reads only", async () => {
  const calls = stubFetch(() => ({ body: page }));
  expect(await catchUp(opts, "r 1", { sessionID: "s 1", afterSeq: 5, limit: 10 })).toEqual(page);
  const url = new URL(calls[0]!.url);
  expect(url.pathname).toBe("/rooms/r%201/catch-up");
  expect(url.searchParams.get("sessionID")).toBe("s 1");
  expect(url.searchParams.get("afterSeq")).toBe("5");
  expect(url.searchParams.get("limit")).toBe("10");
  expect(calls.every((call) => call.method === "GET")).toBe(true);
  expect(calls.some((call) => /\/read$/.test(call.url))).toBe(false);
});

test("catchUp omits absent paging fields and rejects out-of-range limits", async () => {
  const calls = stubFetch(() => ({ body: page }));
  await catchUp(opts, "r1", { sessionID: "s1" });
  const url = new URL(calls[0]!.url);
  expect(url.searchParams.has("afterSeq")).toBe(false);
  expect(url.searchParams.has("limit")).toBe(false);
  await expect(catchUp(opts, "r1", { sessionID: "s1", limit: 201 })).rejects.toThrow("limit");
  await expect(catchUp(opts, "r1", { sessionID: "s1", afterSeq: -1 })).rejects.toThrow("afterSeq");
  expect(calls).toHaveLength(1);
});

test("send forwards parentMessageId and clientMessageID to /messages", async () => {
  const room = {
    id: "r1", name: "dev", ownerId: "Alice", createdAt: 1, kind: "group",
    participants: [{ id: "Alice", name: "Alice" }],
    messages: [{ id: "m9", roomId: "r1", senderId: "Alice", senderSessionID: "s1", text: "answer", createdAt: 10 }],
  };
  const calls = stubFetch(() => ({ body: room }));
  const output = await centerAction(opts,
    { action: "send", roomId: "r1", text: " answer ", parentMessageId: "m1", clientMessageID: "c1" }, "s1");
  expect(output).toBe("sent message_id=m9 room_id=r1");
  expect(calls[0]!.url).toBe("https://center.example/rooms/r1/messages");
  expect(calls[0]!.method).toBe("POST");
  expect(calls[0]!.body).toEqual({
    sessionID: "s1", text: "answer", parentMessageId: "m1", clientMessageID: "c1",
  });

  await centerAction(opts, { action: "send", roomId: "r1", text: "old", replyToMessageID: "m1" }, "s1");
  expect(calls[1]!.body).toEqual({ sessionID: "s1", text: "old", replyToMessageID: "m1" });
});

test("send reports target as a mistake instead of dropping the forward", async () => {
  const room = {
    id: "r1", name: "dev", ownerId: "Alice", createdAt: 1, kind: "group",
    participants: [{ id: "Alice", name: "Alice" }],
    messages: [{ id: "m9", roomId: "r1", senderId: "Alice", senderSessionID: "s1", text: "answer", createdAt: 10 }],
  };
  const calls = stubFetch(() => ({ body: room }));
  const out = await centerAction(
    opts,
    { action: "send", roomId: "r1", text: "answer", target: { platform: "feishu", account: "main", room: "chat" } },
    "s1",
  );
  expect(out).toContain("use forward (not target)");
  expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/rooms/r1/messages"]);
});

test("send with forward queues the reply in the same call", async () => {
  const room = {
    id: "r1", name: "dev", ownerId: "Alice", createdAt: 1, kind: "group",
    participants: [{ id: "Alice", name: "Alice" }],
    messages: [{ id: "m9", roomId: "r1", senderId: "Alice", senderSessionID: "s1", text: "answer", createdAt: 10 }],
  };
  const calls = stubFetch((call) => call.url.endsWith("/forward")
    ? { status: 202, body: { eventId: "fwd-9" } }
    : { body: room });
  const output = await centerAction(opts, {
    action: "send", roomId: "r1", target,
    forward: target, text: "answer",
  }, "s1");
  expect(output).toBe('sent message_id=m9 room_id=r1\n{"status":"queued","eventId":"fwd-9"}');
  expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/rooms/r1/messages", "/rooms/r1/forward"]);
  expect(calls[1]!.body).toEqual({ sessionID: "s1", messageId: "m9", target });
});

test("send rejects a malformed forward target before calling the center", async () => {
  const room = {
    id: "r1", name: "dev", ownerId: "Alice", createdAt: 1, kind: "group",
    participants: [{ id: "Alice", name: "Alice" }],
    messages: [{ id: "m9", roomId: "r1", senderId: "Alice", senderSessionID: "s1", text: "answer", createdAt: 10 }],
  };
  const calls = stubFetch(() => ({ body: room }));
  const output = await centerAction(opts, {
    action: "send", roomId: "r1", text: "answer",
    forward: { platform: "telegram", account: "ops" },
  }, "s1");
  expect(output).toContain("error: forward must be the relayed message id being answered, or one target from forward_targets");
  expect(calls).toHaveLength(1);
});

test("centerAction exposes get_message and catch_up without extra calls", async () => {
  const calls = stubFetch((call) => ({ body: call.url.includes("/catch-up") ? page : tombstone }));
  expect(JSON.parse(await centerAction(opts, { action: "get_message", roomId: "r1", messageId: "m2" }, "s1")))
    .toEqual(tombstone);
  const result = JSON.parse(await centerAction(opts, { action: "catch_up", roomId: "r1", afterSeq: 4, limit: 2 }, "s1"));
  expect(result).toEqual(page);
  expect(calls.every((call) => call.method === "GET")).toBe(true);
  expect(await centerAction(opts, { action: "get_message", roomId: "r1" }, "s1"))
    .toBe("error: messageId is required; use the full message ID returned by send, poll, or catch_up");
});

test("V1 and V2 schemas expose get_message, catch_up and the send parent", async () => {
  const { roomArgs } = await import("../../src/plugin.ts");
  const { roomSchema } = await import("../runtime/v2-plugin.ts");
  for (const schema of [roomArgs, roomSchema()]) {
    expect(schema.safeParse({ action: "get_message", roomId: "r1", messageId: "m1" }).success).toBe(true);
    expect(schema.safeParse({ action: "catch_up", roomId: "r1", afterSeq: 3, limit: 200 }).success).toBe(true);
    expect(schema.safeParse({ action: "catch_up", roomId: "r1", limit: 201 }).success).toBe(false);
    expect(schema.safeParse({ action: "send", roomId: "r1", text: "answer", parentMessageId: "m1" }).success).toBe(true);
    expect(schema.safeParse({ action: "send", roomId: "r1", text: "answer", forward: target }).success).toBe(true);
    expect(schema.safeParse({ action: "send", roomId: "r1", text: "answer", forward: { platform: "x" } }).success).toBe(false);
  }
});

const target = { platform: "telegram", account: "ops", room: "chat" };

test("centerAction lists exact forward targets and reports queued only", async () => {
  const calls = stubFetch((call) => call.url.includes("/forward-targets")
    ? { body: { targets: [target] } }
    : { status: 202, body: { eventId: "fwd-1" } });
  expect(JSON.parse(await centerAction(opts, { action: "forward_targets", roomId: "r 1" }, "s 1")))
    .toEqual({ targets: [target] });
  expect(JSON.parse(await centerAction(opts, {
    action: "forward", roomId: "r1", messageId: "m9", target,
  }, "s1"))).toEqual({ status: "queued", eventId: "fwd-1" });

  const targetsUrl = new URL(calls[0]!.url);
  expect(targetsUrl.pathname).toBe("/rooms/r%201/forward-targets");
  expect(targetsUrl.searchParams.get("sessionID")).toBe("s 1");
  expect(calls[0]!.method).toBe("GET");
  expect(calls[1]!.url).toBe("https://center.example/rooms/r1/forward");
  expect(calls[1]!.method).toBe("POST");
  expect(calls[1]!.body).toEqual({ sessionID: "s1", messageId: "m9", target });
});

test("forward preserves 404/409 and never upgrades a queue response", async () => {
  stubFetch(() => ({ status: 404, body: { error: "message not found" } }));
  const notFound = await centerAction(opts, { action: "forward", roomId: "r1", messageId: "m1", target }, "s1")
    .then(() => null, (reason) => reason as Error & { status?: number });
  expect(notFound?.status).toBe(404);
  expect(notFound?.message).toBe("message not found");

  stubFetch(() => ({ status: 409, body: { error: "forward target is unavailable" } }));
  const unavailable = await centerAction(opts, { action: "forward", roomId: "r1", messageId: "m1", target }, "s1")
    .then(() => null, (reason) => reason as Error & { status?: number });
  expect(unavailable?.status).toBe(409);
  expect(unavailable?.message).toBe("forward target is unavailable");

  stubFetch(() => ({ status: 202, body: {} }));
  expect(await centerAction(opts, { action: "forward", roomId: "r1", messageId: "m1", target }, "s1"))
    .toBe("error: forward request was not queued");

  const calls = stubFetch(() => ({ status: 202, body: { eventId: "fwd-1" } }));
  expect(await centerAction(opts, {
    action: "forward", roomId: "r1", messageId: "m1",
    target: { platform: "telegram", account: "ops" },
  }, "s1")).toBe("error: pass origin (the relayed message id) or one target from forward_targets");
  expect(calls).toHaveLength(0);
});

test("V1 and V2 schemas expose forward_targets and forward", async () => {
  const { roomArgs } = await import("../../src/plugin.ts");
  const { roomSchema } = await import("../runtime/v2-plugin.ts");
  for (const schema of [roomArgs, roomSchema()]) {
    expect(schema.safeParse({ action: "forward_targets", roomId: "r1" }).success).toBe(true);
    expect(schema.safeParse({ action: "forward", roomId: "r1", messageId: "m1", target }).success).toBe(true);
    expect(schema.safeParse({ action: "forward", roomId: "r1", messageId: "m1" }).success).toBe(false);
    expect(schema.safeParse({ action: "forward", roomId: "r1", target }).success).toBe(false);
    expect(schema.safeParse({
      action: "forward", roomId: "r1", messageId: "m1",
      target: { platform: "telegram", account: "ops", room: "bad room" },
    }).success).toBe(false);
  }
});
