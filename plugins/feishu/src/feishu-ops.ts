import {
  ensureToken,
  FeishuApiError,
  type FeishuConfig,
  type TokenState,
} from "./feishu-send.ts";
import type { CardVersion } from "./feishu-card.ts";

/** Platform operations the chat pipeline calls beyond plain message sending. */
export type OpResult = { ok: true; data?: unknown } | { ok: false; code?: number; detail: string };

type Params = Record<string, unknown>;

function opsText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function opsNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function opsCall(
  config: FeishuConfig,
  state: TokenState,
  path: string,
  init: { method?: string; body?: unknown; query?: Record<string, string> } = {},
): Promise<OpResult> {
  const url = new URL(`${config.baseUrl}${path}`);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    if (value) url.searchParams.set(key, value);
  }
  const request = async (token: string) => fetch(url, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  try {
    const response = await request(await ensureToken(config, state));
    const raw = await response.text();
    let payload: Record<string, unknown> | undefined;
    try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { payload = undefined; }
    if (!payload || typeof payload.code !== "number") {
      // Provider bodies can carry message text; keep them out of room output.
      return { ok: false, detail: `feishu http ${response.status}` };
    }
    if (payload.code !== 0) {
      return {
        ok: false,
        code: payload.code,
        detail: typeof payload.msg === "string" ? `feishu ${payload.code}: ${payload.msg}` : `feishu ${payload.code}`,
      };
    }
    return { ok: true, data: payload.data };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof FeishuApiError || error instanceof Error ? error.message : String(error),
    };
  }
}

/** Newest messages in a chat, page by page. Feishu only filters by time range. */
export function history(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const query: Record<string, string> = {
    container_id_type: "chat",
    container_id: opsText(params.chatId),
    page_size: String(opsNumber(params.pageSize) || 20),
    sort_type: opsText(params.sortType) || "ByCreateTimeDesc",
  };
  if (opsNumber(params.startTime)) query.start_time = String(opsNumber(params.startTime));
  if (opsNumber(params.endTime)) query.end_time = String(opsNumber(params.endTime));
  if (opsText(params.pageToken)) query.page_token = opsText(params.pageToken);
  return opsCall(config, state, "/open-apis/im/v1/messages", { query });
}

/** Users who read one of the bot's own messages. */
export function readReceipt(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(opsText(params.messageId));
  const query = { user_id_type: opsText(params.userIdType) || "open_id" };
  return opsCall(config, state, `/open-apis/im/v1/messages/${messageId}/read_users`, { query });
}

/** List, add or remove chat members. Feishu returns bot ids as members too. */
export async function chatMembers(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const chatId = encodeURIComponent(opsText(params.chatId));
  const action = opsText(params.action) || "list";
  if (action === "list") {
    return opsCall(config, state, `/open-apis/im/v1/chats/${chatId}/members`, {
      query: {
        member_id_type: opsText(params.memberIdType) || "open_id",
        page_size: String(opsNumber(params.pageSize) || 20),
        page_token: opsText(params.pageToken),
      },
    });
  }
  const ids = Array.isArray(params.ids)
    ? params.ids.filter((id): id is string => typeof id === "string" && Boolean(id))
    : [];
  if (!ids.length) return { ok: false, detail: "members action requires ids" };
  if (action === "add") {
    return opsCall(config, state, `/open-apis/im/v1/chats/${chatId}/members`, {
      method: "POST",
      body: { id_list: ids },
      query: { member_id_type: opsText(params.memberIdType) || "open_id" },
    });
  }
  if (action === "remove") {
    return opsCall(config, state, `/open-apis/im/v1/chats/${chatId}/members`, {
      method: "DELETE",
      body: { id_list: ids },
      query: { member_id_type: opsText(params.memberIdType) || "open_id" },
    });
  }
  return { ok: false, detail: `unknown members action: ${action}` };
}

/** Read or replace a chat announcement. Feishu takes a doc-format JSON string. */
export async function chatAnnouncement(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const chatId = encodeURIComponent(opsText(params.chatId));
  if ((opsText(params.action) || "get") === "get") {
    return opsCall(config, state, `/open-apis/im/v1/chats/${chatId}/announcement`);
  }
  return opsCall(config, state, `/open-apis/im/v1/chats/${chatId}/announcement`, {
    method: "PATCH",
    body: { revision: opsText(params.revision), requests: params.requests ?? [] },
  });
}

/** Edit one of the bot's own text or post messages (Feishu caps this at 20 edits). */
export function editMessage(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(opsText(params.messageId));
  return opsCall(config, state, `/open-apis/im/v1/messages/${messageId}`, {
    method: "PUT",
    body: { msg_type: opsText(params.msgType) || "text", content: opsText(params.content) },
  });
}

/** Recall one of the bot's own messages. */
export function recallMessage(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(opsText(params.messageId));
  return opsCall(config, state, `/open-apis/im/v1/messages/${messageId}`, { method: "DELETE" });
}

/** Replace the card on one of the bot's own messages. */
export function updateCard(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(opsText(params.messageId));
  return opsCall(config, state, `/open-apis/im/v1/messages/${messageId}`, {
    method: "PATCH",
    body: { content: JSON.stringify(params.card ?? {}) },
  });
}

const streams = new Map<string, string>();

function streamCard(version: CardVersion, content: string) {
  // Card 2.0 streaming requires Feishu client 7.20+; older clients show an upgrade notice.
  if (version === "2.0") {
    return {
      schema: "2.0",
      config: {
        update_multi: true,
        streaming_mode: true,
        streaming_config: {
          print_frequency_ms: { default: 70 },
          print_step: { default: 1 },
          print_strategy: "fast",
        },
      },
      body: {
        elements: [{ tag: "markdown", element_id: "md_1", content: content || " " }],
      },
    };
  }
  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements: [{ tag: "div", text: { tag: "lark_md", content: content || " " } }],
  };
}

/** Send one card, then patch it as the text grows; callers send the full text each time. */
export async function streamMessage(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const streamId = opsText(params.streamId);
  if (!streamId) return { ok: false, detail: "streamId is required" };
  const chatId = opsText(params.chatId);
  // One card per (chat, stream): the same stream may fan out to several chats.
  const streamKey = `${chatId}:${streamId}`;
  const card = streamCard(config.cardVersion, opsText(params.text));
  const done = params.done === true;
  let messageId = streams.get(streamKey);
  const created = !messageId;
  if (!messageId) {
    if (!chatId) return { ok: false, detail: "chatId is required to start a stream" };
    const sent = await opsCall(config, state, "/open-apis/im/v1/messages", {
      method: "POST",
      query: { receive_id_type: "chat_id" },
      body: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) },
    });
    if (!sent.ok) return sent;
    messageId = opsText((sent.data as Record<string, unknown> | undefined)?.message_id);
    if (!messageId) return { ok: false, detail: "feishu send did not return a message id" };
    streams.set(streamKey, messageId);
    if (streams.size > 500) {
      const oldest = streams.keys().next().value;
      if (oldest) streams.delete(oldest);
    }
  } else {
    const patched = await updateCard(config, state, { messageId, card });
    if (!patched.ok) return patched;
  }
  if (done) streams.delete(streamKey);
  return { ok: true, data: { messageId, created, done } };
}

/** Route one platform operation to the matching Feishu endpoint. */
export function runOp(
  config: FeishuConfig,
  state: TokenState,
  op: string,
  params: Params,
): Promise<OpResult> | undefined {
  switch (op) {
    case "message.history": return history(config, state, params);
    case "message.read_receipt": return readReceipt(config, state, params);
    case "message.edit": return editMessage(config, state, params);
    case "message.recall": return recallMessage(config, state, params);
    case "message.card.update": return updateCard(config, state, params);
    case "message.stream": return streamMessage(config, state, params);
    case "chat.members": return chatMembers(config, state, params);
    case "chat.announcement": return chatAnnouncement(config, state, params);
    default: return undefined;
  }
}
