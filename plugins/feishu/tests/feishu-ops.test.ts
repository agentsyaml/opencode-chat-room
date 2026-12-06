import { afterEach, describe, expect, test } from "bun:test";
import { runOp, type OpResult } from "../src/feishu-ops.ts";
import type { FeishuConfig, TokenState } from "../src/feishu-send.ts";

const config: FeishuConfig = {
  appId: "cli_test",
  appSecret: "secret",
  baseUrl: "https://feishu.test",
  timeoutMs: 2000,
  cardVersion: "2.0",
  inbound: false,
  inboundChats: new Set(),
};
const state: TokenState = { accountId: "main", tokenExpiresAt: 0 };

interface Call {
  method: string;
  url: string;
  body?: string;
}

const realFetch = globalThis.fetch;
const calls: Call[] = [];

function stub(response: unknown, status = 200): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }), { status: 200 });
    }
    calls.push({ method: init?.method ?? "GET", url, body: typeof init?.body === "string" ? init.body : undefined });
    return new Response(JSON.stringify(response), { status });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  calls.length = 0;
});

async function run(op: string, params: Record<string, unknown>): Promise<OpResult> {
  const result = runOp(config, state, op, params);
  if (!result) throw new Error(`missing op ${op}`);
  return result;
}

describe("feishu ops", () => {
  test("history passes the chat, time window and page", async () => {
    stub({ code: 0, data: { items: [] } });
    const result = await run("message.history", { chatId: "oc_1", startTime: 100, endTime: 200, pageSize: 50 });
    expect(result.ok).toBe(true);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/open-apis/im/v1/messages");
    expect(url.searchParams.get("container_id")).toBe("oc_1");
    expect(url.searchParams.get("start_time")).toBe("100");
    expect(url.searchParams.get("page_size")).toBe("50");
  });

  test("streams one card by sending once and patching the rest", async () => {
    stub({ code: 0, data: { message_id: "om_stream" } });
    const first = await run("message.stream", { chatId: "oc_1", streamId: "s-1", text: "hello" });
    expect(first.ok).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toContain('"receive_id":"oc_1"');
    expect(calls[0]!.body).toContain('"msg_type":"interactive"');

    const second = await run("message.stream", { chatId: "oc_1", streamId: "s-1", text: "hello world" });
    expect(second.ok).toBe(true);
    expect(calls[1]!.method).toBe("PATCH");
    expect(calls[1]!.url).toContain("/im/v1/messages/om_stream");
    expect(calls[1]!.body).toContain("hello world");

    await run("message.stream", { chatId: "oc_1", streamId: "s-1", text: "hello world!", done: true });
    expect(calls.length).toBe(3);
    await run("message.stream", { chatId: "oc_1", streamId: "s-1", text: "again" });
    expect(calls[3]!.method).toBe("POST");
  });

  test("stream without a chat id cannot start", async () => {
    const result = await run("message.stream", { streamId: "s-2", text: "x" });
    expect(result.ok).toBe(false);
    expect(calls.length).toBe(0);
  });

  test("members add posts an id list", async () => {
    stub({ code: 0, data: {} });
    await run("chat.members", { chatId: "oc_1", action: "add", ids: ["ou_a", "ou_b"] });
    expect(calls[0]!.method).toBe("POST");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ id_list: ["ou_a", "ou_b"] });
  });

  test("announcement set issues a PATCH", async () => {
    stub({ code: 0, data: {} });
    await run("chat.announcement", { chatId: "oc_1", action: "set", requests: [] });
    expect(calls[0]!.method).toBe("PATCH");
  });

  test("edit and recall target one message", async () => {
    stub({ code: 0, data: {} });
    await run("message.edit", { messageId: "om_1", content: "{\"text\":\"hi\"}" });
    await run("message.recall", { messageId: "om_1" });
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[1]!.method).toBe("DELETE");
    expect(calls[0]!.url).toContain("/messages/om_1");
  });

  test("card update sends card content", async () => {
    stub({ code: 0, data: {} });
    await run("message.card.update", { messageId: "om_1", card: { schema: "2.0" } });
    expect(calls[0]!.method).toBe("PATCH");
    expect(JSON.parse(calls[0]!.body!).content).toBe(JSON.stringify({ schema: "2.0" }));
  });

  test("a provider error is reported instead of thrown", async () => {
    stub({ code: 99991672, msg: "no permission" });
    const result = await run("message.recall", { messageId: "om_1" });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.detail).toContain("99991672");
  });
});
