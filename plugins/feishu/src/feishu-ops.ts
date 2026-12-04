import {
  ensureToken,
  FeishuApiError,
  type FeishuConfig,
  type TokenState,
} from "./feishu-send.ts";

/** Platform operations the chat pipeline calls beyond plain message sending. */
export type OpResult = { ok: true; data?: unknown } | { ok: false; code?: number; detail: string };

type Params = Record<string, unknown>;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function call(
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
    const payload = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!payload || typeof payload.code !== "number") {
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
    container_id: text(params.chatId),
    page_size: String(number(params.pageSize) || 20),
    sort_type: text(params.sortType) || "ByCreateTimeDesc",
  };
  if (number(params.startTime)) query.start_time = String(number(params.startTime));
  if (number(params.endTime)) query.end_time = String(number(params.endTime));
  if (text(params.pageToken)) query.page_token = text(params.pageToken);
  return call(config, state, "/open-apis/im/v1/messages", { query });
}

/** Users who read one of the bot's own messages. */
export function readReceipt(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(text(params.messageId));
  const query = { user_id_type: text(params.userIdType) || "open_id" };
  return call(config, state, `/open-apis/im/v1/messages/${messageId}/read_users`, { query });
}

/** List, add or remove chat members. Feishu returns bot ids as members too. */
export async function chatMembers(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const chatId = encodeURIComponent(text(params.chatId));
  const action = text(params.action) || "list";
  if (action === "list") {
    return call(config, state, `/open-apis/im/v1/chats/${chatId}/members`, {
      query: {
        member_id_type: text(params.memberIdType) || "open_id",
        page_size: String(number(params.pageSize) || 20),
        page_token: text(params.pageToken),
      },
    });
  }
  const ids = Array.isArray(params.ids)
    ? params.ids.filter((id): id is string => typeof id === "string" && Boolean(id))
    : [];
  if (!ids.length) return { ok: false, detail: "members action requires ids" };
  if (action === "add") {
    return call(config, state, `/open-apis/im/v1/chats/${chatId}/members`, {
      method: "POST",
      body: { id_list: ids },
      query: { member_id_type: text(params.memberIdType) || "open_id" },
    });
  }
  if (action === "remove") {
    return call(config, state, `/open-apis/im/v1/chats/${chatId}/members`, {
      method: "DELETE",
      body: { id_list: ids },
      query: { member_id_type: text(params.memberIdType) || "open_id" },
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
  const chatId = encodeURIComponent(text(params.chatId));
  if ((text(params.action) || "get") === "get") {
    return call(config, state, `/open-apis/im/v1/chats/${chatId}/announcement`);
  }
  return call(config, state, `/open-apis/im/v1/chats/${chatId}/announcement`, {
    method: "PATCH",
    body: { revision: text(params.revision), requests: params.requests ?? [] },
  });
}

/** Edit one of the bot's own text or post messages (Feishu caps this at 20 edits). */
export function editMessage(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(text(params.messageId));
  return call(config, state, `/open-apis/im/v1/messages/${messageId}`, {
    method: "PUT",
    body: { msg_type: text(params.msgType) || "text", content: text(params.content) },
  });
}

/** Recall one of the bot's own messages. */
export function recallMessage(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(text(params.messageId));
  return call(config, state, `/open-apis/im/v1/messages/${messageId}`, { method: "DELETE" });
}

/** Replace the card on one of the bot's own messages. */
export function updateCard(
  config: FeishuConfig,
  state: TokenState,
  params: Params,
): Promise<OpResult> {
  const messageId = encodeURIComponent(text(params.messageId));
  return call(config, state, `/open-apis/im/v1/messages/${messageId}`, {
    method: "PATCH",
    body: { content: JSON.stringify(params.card ?? {}) },
  });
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
    case "chat.members": return chatMembers(config, state, params);
    case "chat.announcement": return chatAnnouncement(config, state, params);
    default: return undefined;
  }
}
