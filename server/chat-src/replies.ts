import type { App, Message, ReplyTarget } from "./app-types.js";
import { LS } from "./state.js";
import { replaceEditorRange, setEditorSelection, setCaret } from "./editor.js";
import { icon } from "./icons.js";

interface FlashRow extends HTMLElement { _jumpFlashTimer?: number }
interface HistoryPage { messages?: Message[]; hasMore?: boolean; nextBeforeSeq?: number | null }
type ComposerInput = HTMLDivElement & { value: string; setCaret: (offset: number) => void };

export function initReplies(app: App) {
  const $ = (selector: string) => {
    const node = app.$<HTMLElement>(selector);
    if (!node) throw new Error(`Missing ${selector}`);
    return node;
  };
  const targets = new Map<string, ReplyTarget>(Object.entries(LS.replyDrafts || {}).filter(([, item]) => validTarget(item as ReplyTarget)) as [string, ReplyTarget][]);
  $("#replyCancel").textContent = app.t("cancelReply");
  app.replyTargetFor = (roomId) => targets.get(roomId);
  app.setReplyTarget = (roomId, target) => {
    if (validTarget(target)) targets.set(roomId, target); else targets.delete(roomId);
    LS.replyDrafts = Object.fromEntries(targets);
    if (app.state.room?.id === roomId) app.renderReplyPreview?.();
  };
  app.clearReplyTarget = (roomId) => app.setReplyTarget(roomId, null);
  app.renderReplyPreview = () => {
    const roomId = app.state.room?.id, target = roomId && targets.get(roomId), box = $("#replyPreview");
    box.hidden = !target;
    if (!target) return;
    // A saved draft can outlive the message; never re-display recalled text.
    const original = app.state.room?.messages.find((message) => message.id === target.id);
    $("#replyPreviewName").textContent = senderName(target, app);
    $("#replyPreviewText").textContent = original?.recalledAt ? app.t("replyOriginalRecalled") : excerpt(target.text);
  };
  $("#replyCancel").addEventListener("click", () => cancelReply(app));
  bindMessageActions(app);
}

function validTarget(item: ReplyTarget | null | undefined): item is ReplyTarget {
  return Boolean(item && typeof item.id === "string" && typeof item.text === "string" && typeof item.senderId === "string");
}
function excerpt(text: string) { return String(text).replace(/<at>@([^<]+)<\/at>/g, "@$1").replace(/\s+/g, " ").trim().slice(0, 180); }

function bindMessageActions(app: App) {
  const $ = app.$;
  const render = app.renderMessage;
  app.renderMessage = (message, live) => {
    const row = render(message, live);
    app.decorateRow?.(row, message);
    return row;
  };
  // Shared with a confirmed optimistic row, which is patched in place rather
  // than re-rendered.
  app.decorateRow = (row, message) => {
    if (message.senderId === "system" || message.recalledAt) return;
    const targetID = message.answerToMessageID ?? message.replyToMessageID;
    // An optimistic reply shows its quote immediately; its actions need the id.
    if (targetID && !row.querySelector(".reply-quote")) row.querySelector(".msg-meta")?.after(quoteButton(message, app, targetID));
    if (message.pending) return;
    const copy = row.querySelector<HTMLElement>("[data-copy-message]");
    if (!copy) return;
    const actions = document.createElement("div"), reply = document.createElement("button");
    actions.className = "message-actions";
    reply.type = "button"; reply.className = "message-reply"; reply.innerHTML = icon("arrow_reply", "message-reply-icon");
    reply.setAttribute("aria-label", app.t("replyMessage")); reply.dataset.i18nAriaLabel = "replyMessage"; reply.dataset.replyMessage = message.id;
    copy.before(actions); actions.append(copy, reply);
  };
  const list = $("#msgList");
  if (!list) return;
  list.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLElement>("[data-reply-message], [data-reply-target-id]");
    if (!button || !app.state.room) return;
    const room = app.state.room, id = button.dataset.replyMessage || button.dataset.replyTargetId;
    if (!id) return;
    if (button.dataset.replyMessage) selectReply(app.state.room.messages.find((item) => item.id === id), app);
    else void jumpToOriginal(room.id, id, app);
  });
}

function selectReply(message: Message | undefined, app: App) {
  if (!message || !app.state.room) return;
  const input = app.$<ComposerInput>("#msgInput");
  if (!input) return;
  const roomId = app.state.room.id;
  removeAutoMention(app.replyTargetFor?.(roomId), input);
  const target: ReplyTarget = { id: message.id, text: message.text, senderId: message.senderId, senderSessionID: message.senderSessionID, isQuestion: Boolean(message.isQuestion) };
  const name = uniqueAuthor(message, app);
  if (name && !input.value.includes(`<at>@${name}</at>`)) {
    const prefix = `<at>@${name}</at> `;
    target.autoMention = name;
    replaceEditorRange(input, 0, 0, prefix); input.setCaret(prefix.length);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  }
  app.setReplyTarget(roomId, target);
  input.focus({ preventScroll: true });
}

function cancelReply(app: App) {
  const roomId = app.state.room?.id, target = roomId && app.replyTargetFor?.(roomId);
  if (!roomId || !target) return;
  removeAutoMention(target, app.$<ComposerInput>("#msgInput"));
  app.clearReplyTarget(roomId);
}

function removeAutoMention(target: ReplyTarget | undefined, input: ComposerInput | null) {
  if (!input) return;
  const prefix = target?.autoMention && `<at>@${target.autoMention}</at> `;
  if (prefix && input.value.startsWith(prefix)) {
    setEditorSelection(input, 0, prefix.length); getSelection()?.deleteFromDocument(); setCaret(input, 0);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
  }
}

function uniqueAuthor(message: Message, app: App) {
  const members = app.state.memberSessions.get(app.state.room?.id ?? "") || [];
  const matches = message.senderSessionID ? members.filter((item) => item.sessionID === message.senderSessionID)
    : members.filter((item) => item.name === message.senderId);
  const only = matches.length === 1 ? matches[0] : undefined;
  if (!only) return "";
  const name = only.name;
  return members.filter((item) => item.name === name).length === 1 && only.sessionID !== LS.sessionID && name !== "all" ? name : "";
}

function senderName(message: Message | ReplyTarget, app: App) {
  if (message.senderSessionID === LS.sessionID) return app.t("you");
  const members = app.state.memberSessions.get(app.state.room?.id ?? "") || [];
  const match = message.senderSessionID && members.find((item) => item.sessionID === message.senderSessionID);
  if (match) return match.name;
  return message.senderId || app.t("guest");
}

function quoteButton(message: Message, app: App, targetID = message.answerToMessageID) {
  const button = document.createElement("button");
  const original = app.state.room?.messages.find((item) => item.id === targetID);
  button.type = "button"; button.className = "reply-quote"; button.dataset.replyTargetId = targetID ?? "";
  button.setAttribute("aria-label", app.t("replyOpenOriginal")); button.dataset.i18nAriaLabel = "replyOpenOriginal";
  button.textContent = original ? (original.recalledAt ? app.t("replyOriginalRecalled") : `${senderName(original, app)} · ${excerpt(original.text)}`) : app.t("replyOpenOriginal");
  return button;
}

async function jumpToOriginal(roomId: string, messageId: string, app: App) {
  const generation = app.state.navigationGeneration;
  let entry = app.state.rooms.get(roomId), room = entry?.room;
  if (!entry || !room) return;
  let original = room.messages.find((item) => item.id === messageId), beforeSeq: number | undefined;
  try {
    while (!original) {
      const query = new URLSearchParams({ limit: "100" });
      if (beforeSeq) query.set("beforeSeq", String(beforeSeq));
      const page = await app.api(`/rooms/${encodeURIComponent(roomId)}/history?${query}`) as HistoryPage;
      entry = app.state.rooms.get(roomId); if (!entry) return;
      room = entry.room;
      original = (page.messages || []).find((item) => item.id === messageId);
      const merged = new Map<string, Message>([...room.messages, ...(page.messages || []).map((item) => ({ ...item, roomId }))].map((item): [string, Message] => [item.id, item]));
      room.messages = [...merged.values()].sort((left, right) => left.createdAt - right.createdAt);
      // Keep the upward-pagination cursor aligned with what the jump loaded.
      if (typeof room.messages[0]?.seq === "number") entry.historyBeforeSeq = room.messages[0].seq;
      if (!page.hasMore) entry.historyComplete = true;
      if (original || !page.hasMore || !page.nextBeforeSeq || page.nextBeforeSeq === beforeSeq) break;
      beforeSeq = page.nextBeforeSeq;
    }
  } catch { return; }
  if (!original) return markUnavailable(messageId, roomId, app);
  app.state.positions.set(roomId, { messageId, offset: 0, atBottom: false }); app.savePosition(roomId, { messageId, offset: 0, atBottom: false });
  // Jumping to an older message is the reader choosing history.
  app.state.followBottom = false;
  if (app.state.room?.id === roomId && app.state.navigationGeneration === generation) {
    app.state.room = app.state.rooms.get(roomId)?.room || room; app.rerenderMessages();
    const row = document.querySelector<FlashRow>(`[data-msg-id="${CSS.escape(messageId)}"]`), thread = app.$("#thread");
    if (row && thread) {
      // Land the message's top on the thread's top edge so the most context shows.
      thread.scrollTop += row.getBoundingClientRect().top - (thread.getBoundingClientRect().top + thread.clientTop);
      clearTimeout(row._jumpFlashTimer); row.classList.remove("jump-flash"); void row.offsetWidth; row.classList.add("jump-flash");
      row._jumpFlashTimer = window.setTimeout(() => row.classList.remove("jump-flash"), 900);
    }
  }
  const quote = document.querySelector(`[data-reply-target-id="${CSS.escape(messageId)}"]`);
  if (quote) quote.textContent = `${senderName(original, app)} · ${excerpt(original.text)}`;
}

function markUnavailable(messageId: string, roomId: string, app: App) {
  if (app.state.room?.id !== roomId) return;
  const quote = document.querySelector<HTMLButtonElement>(`[data-reply-target-id="${CSS.escape(messageId)}"]`);
  if (quote) { quote.textContent = app.t("replyOriginalUnavailable"); quote.disabled = true; }
}
