import type { App, Message, ReadingPosition } from "./app-types.js";

interface FlashRow extends HTMLElement { _jumpFlashTimer?: number }

// Turn an optimistic bubble into its confirmed self without replacing the row, so
// confirming a send is a style change instead of a re-render that moves the scroll.
function confirmRow(app: App, row: HTMLElement, message: Message) {
  row.dataset.msgId = message.id;
  row.dataset.ts = String(message.createdAt);
  row.classList.remove("pending");
  const stack = row.querySelector<HTMLElement>(".msg-receipt-stack");
  if (stack && !stack.querySelector(".message-readers")) stack.append(app.createReceiptButton(message, row.classList.contains("own")));
  const time = row.querySelector<HTMLElement>(".msg-time");
  // A grouped row keeps its clock in the receipt column instead of the meta line.
  if (time) time.textContent = stack?.contains(time) ? app.timeHM(message.createdAt) : app.messageTime(message.createdAt);
  // Reply, recall and other per-message controls need the server id, so they land now.
  app.decorateRow?.(row, message);
}

// Patch an optimistic bubble onto the server's copy of the same message. The row
// survives only when the stored body and reply target are unchanged, so the DOM
// keeps the exact content the reader already sees.
function keepRow(app: App, placeholder: Message, message: Message): boolean {
  const row = app.$("#msgList")?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(placeholder.id)}"]`);
  if (!row || message.text !== placeholder.text) return false;
  if ((message.answerToMessageID ?? "") !== (placeholder.replyToMessageID ?? "")) return false;
  confirmRow(app, row, message);
  return true;
}

// A poll echo carries the sender's retry key only on its own message, so the pair
// is exact even when another tab or member sent the same body.
export function settlePendingEcho(app: App, messages: Message[]) {
  const list = app.$("#msgList");
  if (!list || !messages.some((message) => message.pending)) return;
  const shown = new Set([...list.querySelectorAll<HTMLElement>("[data-msg-id]")].map((row) => row.dataset.msgId));
  for (const placeholder of messages.filter((message) => message.pending && message.clientMessageID)) {
    const index = messages.findIndex((message) => !message.pending && !shown.has(message.id)
      && message.clientMessageID === placeholder.clientMessageID);
    if (index < 0) continue;
    shown.add(messages[index]!.id);
    keepRow(app, placeholder, messages[index]!);
    messages.splice(messages.indexOf(placeholder), 1);
  }
}

// The send response names the stored message id: only that message may replace
// the placeholder. A changed body or reply target leaves the row to re-render.
export function settleSentMessage(app: App, messages: Message[], sentID: string, clientMessageID: string) {
  const index = messages.findIndex((item) => item.pending && item.clientMessageID === clientMessageID);
  if (index < 0) return;
  const placeholder = messages[index]!;
  messages.splice(index, 1);
  const message = messages.find((item) => item.id === sentID);
  if (message) keepRow(app, placeholder, message);
}

export function pruneMessageRows(list: HTMLElement, messages: Message[]) {
  const ids = new Set(messages.map((message) => message.id));
  for (const row of list.querySelectorAll<HTMLElement>("[data-msg-id]")) if (!row.dataset.msgId || !ids.has(row.dataset.msgId)) row.remove();
  const days = new Set([...list.querySelectorAll<HTMLElement>("[data-msg-id]")].map((row) => row.dataset.day ?? ""));
  for (const separator of list.querySelectorAll<HTMLElement>(".day-sep")) if (!days.has(separator.dataset.day ?? "")) separator.remove();
  if (!days.size) list.querySelectorAll(".gap").forEach((gap) => gap.remove());
}

export function hasMessageSelection(list: HTMLElement) {
  const selection = getSelection();
  return Boolean(selection && !selection.isCollapsed
    && (list.contains(selection.anchorNode) || list.contains(selection.focusNode)));
}

// A held pointer or a live selection owns the viewport. Layout writes may only
// follow the bottom when neither gesture is active.
export function pointerOrSelectionActive(app: App) {
  if (app.state.threadPointerDown) return true;
  const list = document.querySelector<HTMLElement>("#msgList");
  return Boolean(list && hasMessageSelection(list));
}

export function followsBottom(app: App, threshold = -1) {
  if (pointerOrSelectionActive(app)) return false;
  const thread = document.querySelector<HTMLElement>("#thread");
  return Boolean(app.state.followBottom || (thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight <= threshold));
}

// A search jump parks one row near the top of the thread and flashes it briefly.
export function flashMessageRow(app: App, row: FlashRow) {
  const thread = document.querySelector<HTMLElement>("#thread");
  if (!thread) return;
  thread.scrollTop += row.getBoundingClientRect().top - (thread.getBoundingClientRect().top + thread.clientTop) - 12;
  app.state.followBottom = false;
  // Keep a programmatic search jump from being mistaken for the reader returning to the tail.
  app.state.focusHoldUntil = performance.now() + 900;
  clearTimeout(row._jumpFlashTimer);
  row.classList.remove("jump-flash");
  void row.offsetWidth;
  row.classList.add("jump-flash");
  row._jumpFlashTimer = window.setTimeout(() => row.classList.remove("jump-flash"), 900);
  app.updateJump?.();
}

// Resolve app.state.focusMessageId against the loaded state and rendered rows.
export function focusedMessage(app: App, list: HTMLElement, messages: Message[]) {
  const id = app.state.focusMessageId;
  if (!id) return null;
  const index = messages.findIndex((message) => message.id === id);
  if (index < 0) { app.state.focusMessageId = null; return null; }
  return { id, index, existing: list.querySelector(`[data-msg-id="${CSS.escape(id)}"]`) };
}

export function trimMessages(list: HTMLElement, app: App) {
  if (list.children.length <= 400 || hasMessageSelection(list)) return;
  // Trimming removes content above the reader. While they are browsing older
  // history that would shift the viewport, so only trim near the newest tail.
  const thread = document.querySelector<HTMLElement>("#thread");
  if (thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight > 80) return;
  const position = app.state.positions.get(app.state.room?.id ?? "");
  const saved: ReadingPosition | undefined = position && typeof position === "object" ? position : undefined;
  const rows = [...list.querySelectorAll<HTMLElement>("[data-msg-id]")];
  const anchor = saved?.messageId && rows.find((row) => row.dataset.msgId === saved.messageId);
  if (anchor && rows.indexOf(anchor) < rows.length - 280) {
    const recent = rows.at(-300);
    while (list.firstElementChild && list.firstElementChild !== anchor) list.firstElementChild.remove();
    let next = anchor.nextElementSibling;
    while (next && next !== recent) { const after = next.nextElementSibling; next.remove(); next = after; }
    const gap = document.createElement("li"); gap.className = "gap"; app.setText(gap, "messagesBetweenOmitted"); anchor.after(gap);
    return;
  }
  while (list.children.length > 300 && list.firstChild) list.removeChild(list.firstChild);
  if (list.firstElementChild && !list.firstElementChild.classList.contains("gap")) {
    const gap = document.createElement("li"); gap.className = "gap"; app.setText(gap, "earlierMessages"); list.insertBefore(gap, list.firstChild);
  }
}
