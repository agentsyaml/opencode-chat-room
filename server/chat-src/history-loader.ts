import type { App, Message } from "./app-types.js";
import { LOADED_MESSAGE_LIMIT } from "./state.js";
import { waitForRefresh } from "./refresh-timing.js";

interface HistoryPage {
  messages?: Message[];
  hasMore?: boolean;
  nextBeforeSeq?: number | null;
}

// IM-style upward pagination: near the top of the thread, fetch the previous
// history page and prepend it without moving the reader's viewport.
export function initHistoryLoader(app: App) {
  const $ = app.$;
  let loading = false;
  // A zero-height sticky anchor holds the pill over the first rows instead of
  // being a list row, so showing or hiding it never moves the messages.
  const anchor = document.createElement("li");
  anchor.className = "history-anchor";
  anchor.style.cssText = "position:sticky;top:0;height:0;overflow:visible;z-index:2;pointer-events:none;";
  const spinner = document.createElement("div");
  spinner.className = "history-loading";
  spinner.setAttribute("role", "status");
  spinner.style.cssText = "position:absolute;top:0;left:0;right:0;padding:9px 0 16px;background:linear-gradient(to bottom,var(--surface) 0 58%,color-mix(in srgb,var(--surface) 0%,transparent) 100%);";
  const wheel = document.createElement("span");
  wheel.className = "history-spinner";
  wheel.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.dataset.i18n = "loadingHistory";
  label.textContent = app.t("loadingHistory");
  spinner.append(wheel, label);
  anchor.append(spinner);

  const prependOlder = (older: Message[], thread: HTMLElement, list: HTMLElement) => {
    // Callers drop the loading anchor first; only a day separator at the
    // boundary is a duplicate to drop.
    const first = list.firstElementChild;
    const tailSep = first instanceof HTMLElement && first.classList.contains("day-sep") ? first : null;
    const fragment = document.createDocumentFragment();
    let day: string | null = null;
    for (const message of older) {
      const messageDay = new Date(message.createdAt).toDateString();
      if (messageDay !== day) {
        const separator = document.createElement("li");
        separator.className = "day-sep";
        separator.dataset.day = messageDay;
        separator.textContent = app.dayText(message.createdAt);
        fragment.append(separator);
        day = messageDay;
      }
      const row = app.renderMessage(message, false);
      row.dataset.day = messageDay;
      fragment.append(row);
    }
    const beforeHeight = thread.scrollHeight, beforeTop = thread.scrollTop;
    list.prepend(fragment);
    const last = older.at(-1), tailDay = last && new Date(last.createdAt).toDateString();
    if (tailSep?.classList.contains("day-sep") && tailDay === tailSep.dataset.day) tailSep.remove();
    app.cancelThreadScrollAnimation?.();
    thread.scrollTop = beforeTop + (thread.scrollHeight - beforeHeight);
    app.queueReceiptRefresh?.();
  };

  app.loadOlderHistory = async () => {
    const room = app.state.room, entry = room && app.state.rooms.get(room.id);
    const thread = $("#thread"), list = $("#msgList");
    if (!room || !entry || !thread || !list || loading) return;
    // Rows already in memory prepend in the same frame with the scroll
    // compensation below, so there is no loading state to show or flash.
    const firstRow = list.querySelector<HTMLElement>("[data-msg-id]");
    const cachedIndex = firstRow ? entry.room.messages.findIndex((message) => message.id === firstRow.dataset.msgId) : -1;
    if (cachedIndex > 0) {
      prependOlder(entry.room.messages.slice(Math.max(0, cachedIndex - 100), cachedIndex), thread, list);
      return;
    }
    if (entry.historyComplete || entry.historyBeforeSeq == null) return;
    loading = true;
    const startedAt = performance.now(), generation = app.state.pollGeneration;
    const stale = () => app.state.room?.id !== room.id || app.state.pollGeneration !== generation;
    try {
      list.prepend(anchor);
      const page = await app.api(`/rooms/${encodeURIComponent(room.id)}/history?beforeSeq=${entry.historyBeforeSeq}&limit=100`) as HistoryPage;
      if (stale()) return;
      // Hold the pill for the minimum so a fast page cannot flash it in and out.
      await waitForRefresh(startedAt);
      if (stale()) return;
      const known = new Set(entry.room.messages.map((message) => message.id));
      const older = (page.messages || []).filter((message) => !known.has(message.id));
      entry.historyComplete = !page.hasMore;
      anchor.remove();
      if (older.length) {
        prependOlder(older, thread, list);
        entry.room.messages = [...older, ...entry.room.messages].sort((left, right) => left.createdAt - right.createdAt);
        if (entry.room.messages.length > LOADED_MESSAGE_LIMIT) entry.room.messages.splice(0, entry.room.messages.length - LOADED_MESSAGE_LIMIT);
        app.cacheRoomSoon?.(room.id);
      }
      entry.historyBeforeSeq = page.hasMore ? (page.nextBeforeSeq ?? entry.room.messages[0]?.seq ?? null) : null;
    } catch { /* the next scroll toward the top retries */ }
    finally {
      await waitForRefresh(startedAt);
      anchor.remove();
      loading = false;
    }
  };
}
