import { afterAll, expect, test } from "bun:test";

const requests: Array<{ method: string; path: string; body: unknown }> = [];
let messages: unknown[] = [];
let catchUpCalls = 0;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => undefined) : undefined;
    requests.push({ method: req.method, path: url.pathname + url.search, body });
    if (url.pathname.endsWith("/join")) return Response.json({ id: "room-1", kind: "group" });
    if (url.pathname.endsWith("/catch-up")) {
      catchUpCalls += 1;
      const after = Number(url.searchParams.get("afterSeq") ?? 0);
      if (!url.pathname.startsWith("/rooms/remote-room/")) {
        return Response.json({ messages: [], nextCursor: after, hasMore: false });
      }
      if (catchUpCalls === 1) return Response.json({ messages: [], nextCursor: 42, hasMore: false });
      return Response.json({ messages, nextCursor: after, hasMore: false });
    }
    if (url.pathname.endsWith("/messages")) return Response.json({ id: "sent-1" });
    if (url.pathname === "/rooms/summary") return Response.json([{ id: "remote-room", name: "Remote", kind: "group" }]);
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => server.stop(true));

function adapterEnv() {
  return {
    ...process.env,
    CHANNELD_ACCOUNT_ID: "link",
    CHANNELD_PLATFORM: "chatroom",
    CHATROOM_BASEURL: server.url.origin,
    CHATROOM_BASE_URL: server.url.origin,
    CHATROOM_TOKEN: "token",
    CHATROOM_ROOMS: "remote-room,remote-two",
    CHATROOM_NAME: "Bridge",
    CHATROOM_POLL_MS: "50",
  };
}

test("joins, sends and relays remote room messages", async () => {
  const child = Bun.spawn(["bun", `${import.meta.dir}/../src/chatroom-adapter.ts`], {
    env: adapterEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const writer = child.stdin as import("bun").FileSink;
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pending = new Map<string, (value: Record<string, unknown>) => void>();
  const ingests: Array<Record<string, unknown>> = [];

  const pump = (async () => {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line.trim()) continue;
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (frame.method === "ingest") {
          ingests.push(frame.params as Record<string, unknown>);
          writer.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { accepted: true } })}\n`);
        } else if (typeof frame.id === "string") {
          pending.get(frame.id)?.(frame);
        }
      }
    }
  })();

  const call = async (id: string, method: string, params: unknown) => {
    const reply = new Promise<Record<string, unknown>>((resolve) => pending.set(id, resolve));
    writer.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  };

  const init = await call("1", "initialize", { platform: "chatroom", accounts: ["link"] });
  const account = (init.result as { accounts: Record<string, { features: Record<string, unknown> }> }).accounts.link!;
  expect(account.features["message.text"]).toEqual([{ version: "v1", direction: "both" }]);

  const started = await call("2", "start", { accounts: ["link"] });
  expect(started.result).toEqual({ ready: true });
  const joins = requests.filter((request) => request.path.endsWith("/join")).map((request) => request.path);
  expect(joins.some((path) => path.startsWith("/rooms/remote-room/join"))).toBe(true);
  expect(joins.some((path) => path.startsWith("/rooms/remote-two/join"))).toBe(true);

  const listed = await call("op-1", "op", { op: "chat.list" });
  expect(listed.result).toEqual({ ok: true, data: { rooms: [{ id: "remote-room", name: "Remote", kind: "group" }] } });

  const sent = await call("3", "send", {
    deliveryId: "d1",
    idempotencyKey: "key-1",
    target: { platform: "chatroom", accountId: "link", roomId: "remote-two" },
    payload: { text: "hello remote" },
  });
  expect((sent.result as { state: string }).state).toBe("sent");
  const post = requests.find((request) => request.path.startsWith("/rooms/remote-two/messages"));
  expect(post).toBeDefined();
  expect((post?.body as { text: string }).text).toBe("hello remote");
  expect((post?.body as { clientMessageID: string }).clientMessageID).toBe("key-1");

  messages = [{
    id: "msg-1",
    seq: 43,
    senderId: "someone",
    senderName: "Alex",
    text: "hello bridge",
    createdAt: 1_796_300_000_000,
  }];
  for (let attempt = 0; attempt < 40 && ingests.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(ingests).toHaveLength(1);
  const event = ingests[0]!;
  expect((event.content as { text: string }).text).toBe("hello bridge");
  expect((event.source as { roomId: string }).roomId).toBe("remote-room");
  expect(event.sourceDedupKey).toBe("chatroom:remote-room:msg-1");

  writer.write(`${JSON.stringify({ jsonrpc: "2.0", id: "9", method: "stop", params: {} })}\n`);
  await child.exited.catch(() => 0);
  await pump;
}, 20_000);
