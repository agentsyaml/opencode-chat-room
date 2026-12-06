import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { listChatIds, sweep } from "../src/feishu-backfill.ts";
import type { FeishuConfig } from "../src/feishu-send.ts";

const realFetch = globalThis.fetch;
const dirs: string[] = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true as never, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "feishu-backfill-"));
  dirs.push(dir);
  return path.join(dir, "cursors.json");
}

function config(): FeishuConfig {
  return {
    appId: "cli_test",
    appSecret: "secret",
    baseUrl: "https://feishu.test",
    timeoutMs: 1000,
    cardVersion: "1.0" as unknown as FeishuConfig["cardVersion"],
    inbound: true,
    inboundChats: new Set(["oc_chat"]),
  };
}

function historyItem(messageId: string, createTimeSec: number, senderType = "user") {
  return {
    message_id: messageId,
    chat_id: "oc_chat",
    msg_type: "text",
    create_time: String(createTimeSec),
    body: { content: JSON.stringify({ text: `hello ${messageId}` }) },
    sender: { id: senderType === "app" ? "cli_bot" : "ou_alice", id_type: "open_id", sender_type: senderType },
  };
}

test("a restart replays missed history once and stores the cursor", async () => {
  const file = tempFile();
  const base = Math.floor(Date.now() / 1000) - 60;
  const payloads: string[] = [];
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        code: 0,
        data: {
          items: [historyItem("om_1", base, "user"), historyItem("om_bot", base + 1, "app")],
          has_more: false,
        },
      }),
      { headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;

  const deps = {
    config: config(),
    state: { accountId: "main", token: "t", tokenExpiresAt: Date.now() + 3_600_000 },
    file,
    chats: ["oc_chat"],
    options: { accountId: "main", appId: "cli_test", chats: new Set(["oc_chat"]) },
    handle: async (payload: string) => {
      const id = (JSON.parse(payload) as { event: { message: { message_id: string } } }).event.message.message_id;
      if (seenIds.has(id)) return true;
      seenIds.add(id);
      payloads.push(payload);
      return true;
    },
    log: () => undefined,
  };

  const seenIds = new Set<string>();
  writeFileSync(file, JSON.stringify({ oc_chat: (base - 1) * 1000 }));
  await sweep(deps);
  expect(payloads).toHaveLength(1);
  const parsed = JSON.parse(payloads[0]!) as { event: { message: { message_id: string } } };
  expect(parsed.event.message.message_id).toBe("om_1");
  const cursors = JSON.parse(readFileSync(file, "utf8")) as Record<string, number>;
  expect(cursors.oc_chat).toBe(base * 1000);

  await sweep(deps);
  expect(payloads).toHaveLength(1);
});

test("a failed write keeps the cursor before it for the next sweep", async () => {
  const file = tempFile();
  const base = Math.floor(Date.now() / 1000) - 60;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        code: 0,
        data: { items: [historyItem("om_1", base), historyItem("om_2", base + 1)], has_more: false },
      }),
      { headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  writeFileSync(file, JSON.stringify({ oc_chat: (base - 1) * 1000 }));
  const seen: string[] = [];
  let failFirst = true;
  const deps = {
    config: config(),
    state: { accountId: "main", token: "t", tokenExpiresAt: Date.now() + 3_600_000 },
    file,
    chats: ["oc_chat"],
    options: { accountId: "main", appId: "cli_test", chats: new Set(["oc_chat"]) },
    handle: async (payload: string) => {
      const id = (JSON.parse(payload) as { event: { message: { message_id: string } } }).event.message.message_id;
      seen.push(id);
      if (id === "om_1" && failFirst) {
        failFirst = false;
        return false;
      }
      return true;
    },
    log: () => undefined,
  };
  await sweep(deps);
  expect(seen).toEqual(["om_1"]);
  let cursors = JSON.parse(readFileSync(file, "utf8")) as Record<string, number>;
  expect(cursors.oc_chat).toBe((base - 1) * 1000);

  await sweep(deps);
  expect(seen).toEqual(["om_1", "om_1", "om_2"]);
  cursors = JSON.parse(readFileSync(file, "utf8")) as Record<string, number>;
  expect(cursors.oc_chat).toBe((base + 1) * 1000);
});

test("a chat seen for the first time starts now instead of replaying history", async () => {
  const file = tempFile();
  const base = Math.floor(Date.now() / 1000) - 60;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ code: 0, data: { items: [historyItem("om_old", base)], has_more: false } }),
      { headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  const payloads: string[] = [];
  await sweep({
    config: config(),
    state: { accountId: "main", token: "t", tokenExpiresAt: Date.now() + 3_600_000 },
    file,
    chats: ["oc_chat"],
    options: { accountId: "main", appId: "cli_test", chats: new Set(["oc_chat"]) },
    handle: async (payload: string) => { payloads.push(payload); return true; },
    log: () => undefined,
  });
  expect(payloads).toHaveLength(0);
  const cursors = JSON.parse(readFileSync(file, "utf8")) as Record<string, number>;
  expect(cursors.oc_chat).toBeGreaterThan(base * 1000);
});

test("a wildcard allowlist enumerates the bot's groups", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/open-apis/im/v1/chats")) {
      return new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_a" }, { chat_id: "oc_b" }], has_more: false } }));
    }
    return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
  }) as unknown as typeof fetch;
  const ids = await listChatIds(config(), { accountId: "main" } as never, ["*"], "oc_dm", () => {});
  expect(ids).toEqual(["oc_a", "oc_b", "oc_dm"]);
  expect(calls.some((url) => url.includes("/open-apis/im/v1/chats"))).toBe(true);
});

test("an explicit allowlist needs no chat lookup", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input));
    return new Response("{}"); 
  }) as unknown as typeof fetch;
  const ids = await listChatIds(config(), { accountId: "main" } as never, ["oc_chat"], undefined, () => {});
  expect(ids).toEqual(["oc_chat"]);
  expect(calls).toEqual([]);
});
