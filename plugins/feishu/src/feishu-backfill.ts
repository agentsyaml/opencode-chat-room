// Resume inbound after a restart: page each chat's history from the last seen
// create_time so messages sent while the adapter was down still reach the room.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { InboundOptions } from "./feishu-inbound.ts";
import { parseInboundEvent } from "./feishu-inbound.ts";
import { ensureToken, type FeishuConfig, type TokenState } from "./feishu-send.ts";

type Cursors = Record<string, number>;

export interface BackfillDeps {
  config: FeishuConfig;
  state: TokenState & { accountId: string };
  file: string;
  chats: string[];
  options: InboundOptions;
  handle: (payload: string) => Promise<boolean>;
  log: (message: string) => void;
}

const SWEEP_MS = 5 * 60 * 1000;
// Feishu keeps 7 days of chat history; never ask for more.
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 50;
const MAX_PAGES = 40;

function load(file: string): Cursors {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          ([, value]) => typeof value === "number" && Number.isFinite(value),
        ),
      ) as Cursors;
    }
  } catch {
    // Missing or unreadable state starts from the retention window.
  }
  return {};
}

function save(file: string, cursors: Cursors): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(cursors), { mode: 0o600 });
  renameSync(temp, file);
}

interface HistoryItem {
  message_id?: unknown;
  chat_id?: unknown;
  msg_type?: unknown;
  create_time?: unknown;
  body?: { content?: unknown };
  sender?: { id?: unknown; id_type?: unknown; sender_type?: unknown };
  mentions?: unknown;
  parent_id?: unknown;
  root_id?: unknown;
  thread_id?: unknown;
}

function historyPayload(appId: string, chatId: string, direct: boolean, item: HistoryItem): string | undefined {
  const messageId = typeof item.message_id === "string" ? item.message_id : undefined;
  if (!messageId || typeof item.msg_type !== "string") return undefined;
  return JSON.stringify({
    header: { event_type: "im.message.receive_v1", event_id: `history-${messageId}`, app_id: appId },
    event: {
      message: {
        message_id: messageId,
        chat_id: typeof item.chat_id === "string" ? item.chat_id : chatId,
        chat_type: direct ? "p2p" : "group",
        message_type: item.msg_type,
        content: item.body && typeof item.body.content === "string" ? item.body.content : "",
        create_time: item.create_time,
        mentions: item.mentions,
        parent_id: item.parent_id,
        root_id: item.root_id,
        thread_id: item.thread_id,
      },
      sender: historySender(item.sender),
    },
  });
}

/** History returns one flat sender id; live events nest it under sender_id. */
function historySender(sender: HistoryItem["sender"]): unknown {
  if (!sender || typeof sender.id !== "string" || !sender.id) return sender;
  if (sender.sender_type === "app") return { sender_type: "app", sender_id: { app_id: sender.id } };
  const key = sender.id_type === "user_id" ? "user_id" : sender.id_type === "union_id" ? "union_id" : "open_id";
  return { sender_type: sender.sender_type ?? "user", sender_id: { [key]: sender.id } };
}

/** Chats to backfill: an explicit allowlist, or every group the bot is in when
 * the allowlist is `*`. A failure to enumerate is logged, not fatal. */
export async function listChatIds(
  config: FeishuConfig,
  state: TokenState,
  explicit: string[],
  dmChatId: string | undefined, log: (message: string) => void,
): Promise<string[]> {
  const explicitChats = explicit.filter((chat) => chat !== "*");
  if (!explicit.includes("*")) return [...new Set([...explicitChats, ...(dmChatId ? [dmChatId] : [])])];
  const found: string[] = [];
  let pageToken: string | undefined;
  try {
    for (let page = 0; page < 20; page += 1) {
      const query = new URLSearchParams({ page_size: "100" });
      if (pageToken) query.set("page_token", pageToken);
      const response = await fetch(`${config.baseUrl}/open-apis/im/v1/chats?${query}`, {
        headers: { authorization: `Bearer ${await ensureToken(config, state)}` },
        signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
      });
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok || !body || typeof body !== "object" || (body as { code?: unknown }).code !== 0) {
        throw new Error(`chat list ${response.status}`);
      }
      const data = (body as { data?: { items?: unknown; has_more?: unknown; page_token?: unknown } }).data;
      for (const item of Array.isArray(data?.items) ? data.items : []) {
        const id = (item as { chat_id?: unknown }).chat_id;
        if (typeof id === "string" && id) found.push(id);
      }
      pageToken = typeof data?.page_token === "string" ? data.page_token : undefined;
      if (data?.has_more !== true || !pageToken) break;
    }
  } catch (error) {
    log(`backfill chat list failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return [...new Set([...found, ...explicitChats, ...(dmChatId ? [dmChatId] : [])])];
}

/** One sweep across every configured chat. Per-chat failures never abort the rest.
 * Returns the next delay; reading no chat retries sooner. */
export async function sweep(deps: BackfillDeps): Promise<number> {
  const cursors = load(deps.file);
  const now = Date.now();
  const floor = Math.max(0, now - WINDOW_MS);
  let read = 0;
  for (const chat of deps.chats) {
    const direct = deps.options.dm?.chatId === chat;
    const stored = cursors[chat];
    // A chat seen for the first time starts now: enabling backfill must not
    // replay a week of history into the room. A cursor beyond now was written
    // by an older millisecond bug and is reset.
    const cursor = stored === undefined || stored > now + 60_000 ? now : Math.max(stored, floor);
    const start = Math.max(Math.floor(cursor / 1000), Math.floor(floor / 1000));
    let pageToken: string | undefined;
    let newest = cursor;
    let stop = false;
    try {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query = new URLSearchParams({
          container_id_type: "chat",
          container_id: chat,
          start_time: String(start),
          end_time: String(Math.floor(Date.now() / 1000)),
          sort_type: "ByCreateTimeAsc",
          page_size: String(PAGE_SIZE),
        });
        if (pageToken) query.set("page_token", pageToken);
        const response = await fetch(`${deps.config.baseUrl}/open-apis/im/v1/messages?${query}`, {
          headers: { authorization: `Bearer ${await ensureToken(deps.config, deps.state)}` },
          signal: AbortSignal.timeout(deps.config.timeoutMs ?? 15_000),
        });
        const body: unknown = await response.json().catch(() => undefined);
        if (!response.ok || !body || typeof body !== "object" || (body as { code?: unknown }).code !== 0) {
          const detail = body && typeof body === "object" ? (body as { msg?: unknown }).msg : undefined;
          throw new Error(`history ${response.status}${typeof detail === "string" ? `: ${detail}` : ""}`);
        }
        const data = (body as { data?: { items?: unknown; has_more?: unknown; page_token?: unknown } }).data;
        const items = Array.isArray(data?.items) ? (data.items as HistoryItem[]) : [];
        for (const item of items) {
          const raw = Number(item.create_time);
          const ms = raw < 1e12 ? raw * 1000 : raw;
          // Same-millisecond messages must still be read; the relay dedupes replays.
          if (!Number.isFinite(ms) || ms < cursor) continue;
          const payload = historyPayload(deps.config.appId, chat, direct, item);
          if (!payload) continue;
          const parsed = parseInboundEvent(payload, deps.options);
          if (!parsed.event) {
            if (parsed.ignored && parsed.ignored !== "bot or unknown sender") {
              deps.log(`backfill ignored ${parsed.ignored} chat_id=${chat}`);
            }
            continue;
          }
          // A failed write must not let the cursor skip it: stop so the next
          // sweep retries this message (dedupe makes the earlier ones replay-safe).
          if (!(await deps.handle(payload))) {
            stop = true;
            break;
          }
          newest = Math.max(newest, ms);
        }
        if (stop) break;
        pageToken = typeof data?.page_token === "string" ? data.page_token : undefined;
        if (data?.has_more !== true || !pageToken) break;
      }
      cursors[chat] = newest;
      read += 1;
    } catch (error) {
      deps.log(`backfill failed chat_id=${chat}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  save(deps.file, cursors);
  return read === 0 ? 30_000 : SWEEP_MS;
}

/** Run one sweep now, then every 5 minutes; the returned function stops the loop. */
export function startInboundSweep(deps: BackfillDeps): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void sweep(deps)
        .then((next) => schedule(next))
        .catch(() => schedule(30_000));
    }, delay);
    timer.unref?.();
  };
  void sweep(deps)
    .then((next) => schedule(next))
    .catch(() => schedule(30_000));
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
