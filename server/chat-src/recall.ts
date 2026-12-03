import { LS } from "./state.js";
import { renderMarkdown } from "./markdown.js";
import { isOwnMessage } from "./messages.js";
import { isRoomAdmin } from "./admin-badge.js";
import { formatSystemMessage, setRoomPreview } from "./system-messages.js";
import { icon } from "./icons.js";
import type { App, ChatError, Message, RecallEvent, RoomEntry } from "./app-types.js";

const RECALL_ICON = icon("arrow_undo", "message-recall-icon");
const RECALLED_ICON = icon("arrow_undo", "recalled-icon");

type RecallEntry = RoomEntry & {
  historySync?: boolean;
  previewSenderId?: string;
  previewRecalled?: boolean;
};
type Composer = HTMLDivElement & {
  draftValue: string;
  value: string;
  setCaret?: (offset: number) => void;
};
type RecallResponse = {
  messageID?: unknown;
  recalledAt?: unknown;
  recalledBy?: unknown;
  message?: { recalledAt?: unknown; recalledBy?: unknown } | null;
};

const chatError = (error: unknown): ChatError => error instanceof Error ? error as ChatError : new Error(String(error));
const closestElement = (target: EventTarget | null, selector: string): HTMLElement | null => {
  const element = target instanceof Element ? target.closest(selector) : null;
  return element instanceof HTMLElement ? element : null;
};

// Recall is a soft hide: the server keeps the text and members may reveal it.
export function initRecall(app: App) {
  const $ = app.$, base = app.renderMessage;

  app.canRecallMessage = (message) => {
    if (!message || message.recalledAt || message.pending) return false;
    const room = app.state.room;
    const self = room ? app.state.memberSessions.get(room.id)?.find((member) => member.sessionID === LS.sessionID) : undefined;
    // Member data may not have loaded yet; the server re-checks the real membership.
    const humanAdmin = (!self || self.type === "human") && isRoomAdmin(app);
    if (message.senderId === "system") return false;
    if (isOwnMessage(message, app)) return true;
    if (app.state.room?.kind === "direct") return false;
    return humanAdmin;
  };

  app.renderMessage = (message, live) => {
    const row = base(message, live);
    // Decoration already ran inside the inner render wrapper; a recalled message
    // gets no actions and is replaced by the tombstone here.
    return message.recalledAt ? renderTombstone(row, message, app, false) : row;
  };
  // A confirmed optimistic row is decorated in place instead of re-rendered.
  const decorate = app.decorateRow;
  app.decorateRow = (row, message) => {
    decorate?.(row, message);
    if (!app.canRecallMessage(message)) return;
    row.querySelector(".message-actions")?.append(recallButton(message, app));
  };

  const msgList = $("#msgList");
  if (!msgList) return;
  msgList.addEventListener("click", (event) => {
    const recallTarget = closestElement(event.target, "[data-recall-message]");
    if (recallTarget && app.state.room) {
      const message = app.state.room.messages.find((item) => item.id === recallTarget.dataset.recallMessage);
      if (message) void recall(message, recallTarget as HTMLButtonElement, app);
      return;
    }
    const revealTarget = closestElement(event.target, "[data-reveal-message]");
    if (revealTarget && app.state.room) {
      const message = app.state.room.messages.find((item) => item.id === revealTarget.dataset.revealMessage);
      if (message) void toggleOriginal(revealTarget as HTMLButtonElement, message, app);
      return;
    }
    const reeditTarget = closestElement(event.target, "[data-reedit-message]");
    if (reeditTarget && app.state.room) {
      const message = app.state.room.messages.find((item) => item.id === reeditTarget.dataset.reeditMessage);
      if (message) void reedit(message, reeditTarget as HTMLButtonElement, app);
    }
  });

  app.applyRecall = (roomId, event) => applyRecall(roomId, event, app);
  app.syncLoadedHistory = (roomId, generation) => syncLoadedHistory(roomId, generation, app);
}

// A recall version only tells us something changed; older loaded pages are outside
// the newest room payload, so walk every loaded page and hide recalled text already
// in memory. The page budget is derived from the loaded seq span, never a fixed cap.
async function syncLoadedHistory(roomId: string, generation: number, app: App) {
  const entry = app.state.rooms.get(roomId) as RecallEntry | undefined, room = entry?.room;
  if (!entry || !room || entry.historySync) return false;
  const seqs = room.messages.map((message) => message.seq).filter((seq): seq is number => Number.isSafeInteger(seq));
  if (seqs.length < 2) return false;
  const oldest = Math.min(...seqs), newest = Math.max(...seqs);
  const maxPages = Math.ceil((newest - oldest + 1) / 200) + 1;
  let cursor = newest + 1, changed = false;
  entry.historySync = true;
  try {
    for (let page = 0; page < maxPages && cursor > oldest; page++) {
      const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/history?beforeSeq=${cursor}&limit=200`) as { messages?: Message[]; hasMore?: unknown };
      if (app.state.room?.id !== roomId || app.state.pollGeneration !== generation) return changed;
      const messages = Array.isArray(result.messages) ? result.messages : [];
      const next = Math.min(...messages.map((message) => message.seq).filter((seq): seq is number => Number.isSafeInteger(seq)));
      for (const message of messages) {
        if (!message.recalledAt) continue;
        const local = room.messages.find((item) => item.id === message.id);
        if (!local || local.recalledAt) continue;
        app.applyRecall?.(roomId, { messageID: message.id, recalledAt: message.recalledAt, recalledBy: message.recalledBy });
        changed = true;
      }
      if (!Number.isSafeInteger(next) || next >= cursor) break;
      cursor = next;
      if (!result.hasMore) break;
    }
  } catch { /* the next recall version retries */ }
  finally { entry.historySync = false; }
  return changed;
}

function applyRecall(roomId: string, event: RecallEvent, app: App) {
  const entry = app.state.rooms.get(roomId) as RecallEntry | undefined, messageID = event?.messageID || event?.id;
  if (!entry || typeof messageID !== "string") return false;
  const message = entry.room.messages.find((item) => item.id === messageID);
  if (!message) return false;
  const changed = !message.recalledAt, cleared = message.text !== "";
  message.recalledAt = Number(event.recalledAt) || message.recalledAt || Date.now();
  if (typeof event.recalledBy === "string" && event.recalledBy) message.recalledBy = event.recalledBy;
  message.text = "";
  const hadUnread = entry.unreadIds.delete(messageID);
  if (entry.previewAt === message.createdAt) refreshPreview(entry);
  if (app.replyTargetFor?.(roomId)?.id === messageID) app.setReplyTarget(roomId, null);
  if (app.state.room?.id === roomId) {
    const list = app.$("#msgList");
    const row = list?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageID)}"]`);
    if (row) {
      const keepFocus = row.contains(document.activeElement);
      renderTombstone(row, message, app, changed);
      // The recall button just vanished under the caret; land on the new control.
      if (keepFocus) row.querySelector<HTMLElement>("[data-reveal-message]")?.focus({ preventScroll: true });
    }
    // Replies that quoted this message must not keep showing its text.
    const quote = list?.querySelector(`.reply-quote[data-reply-target-id="${CSS.escape(messageID)}"]`);
    if (quote) quote.textContent = app.t("replyOriginalRecalled");
    if (hadUnread || changed) {
      app.state.unread = entry.unreadIds.size + (entry.unreadOverflow ? 100 : 0);
      app.updateBadge();
      app.updateJump();
    }
  }
  if (hadUnread || changed) {
    for (const selector of ["#roomList", "#roomListChat"]) {
      const list = app.$(selector);
      if (list) app.renderRoomOptions?.(list, app.state.availableRooms || []);
    }
  }
  // The debounced write reads the room after this mutation, so an offline reload
  // restores the tombstone instead of the retained text.
  if (changed || cleared) app.cacheRoomSoon?.(roomId);
  return changed;
}

// The rail preview must not keep showing text the room already hid.
function refreshPreview(entry: RecallEntry) {
  const latest = [...entry.room.messages].reverse().find((item) => !item.recalledAt);
  if (latest) setRoomPreview(entry, latest);
  else { entry.preview = ""; entry.previewSenderId = ""; entry.previewRecalled = true; }
}

function recallButton(message: Message, app: App) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "message-recall";
  button.dataset.recallMessage = message.id;
  button.setAttribute("aria-label", app.t("recallMessage"));
  button.dataset.i18nAriaLabel = "recallMessage";
  button.title = isOwnMessage(message, app) ? app.t("recallMessage") : app.t("recallAdminConfirm", { name: message.senderId });
  button.innerHTML = RECALL_ICON;
  return button;
}



async function recall(message: Message, button: HTMLButtonElement, app: App) {
  const roomId = app.state.room?.id;
  if (!roomId || button.disabled) return;
  const own = isOwnMessage(message, app);
  const prompt = own ? app.t("recallConfirm") : app.t("recallAdminConfirm", { name: message.senderId });
  if (!(await app.confirmAction(prompt))) return;
  button.disabled = true;
  try {
    const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(message.id)}/recall`, {
      method: "POST", body: JSON.stringify({ sessionID: LS.sessionID }),
    }) as RecallResponse;
    const detail = result?.message;
    app.applyRecall(roomId, {
      messageID: typeof result?.messageID === "string" ? result.messageID : message.id,
      recalledAt: Number(result?.recalledAt ?? detail?.recalledAt) || Date.now(),
      recalledBy: typeof result?.recalledBy === "string" ? result.recalledBy
        : typeof detail?.recalledBy === "string" ? detail.recalledBy : app.state.myName,
    });
  } catch (error) {
    const failure = chatError(error);
    button.disabled = false;
    if (failure.status === 401) app.openChatSettings();
    app.showSendError(failure.status === 401 ? "sendAuth" : "recallFailed", { message: failure.message });
  }
}

function renderTombstone(row: HTMLElement, message: Message, app: App, live?: boolean) {
  if (message.senderId === "system") return renderSystemTombstone(row, message, app, live);
  row.dataset.recalled = "true";
  row.querySelector(".message-actions")?.remove();
  row.querySelector(".message-readers")?.remove();
  row.querySelector(".question-mark")?.remove();
  const bubble = row.querySelector(".msg-text");
  if (!bubble) return row;
  bubble.classList.add("recalled");
  bubble.textContent = "";
  const note = document.createElement("p"), mark = document.createElement("span"), label = document.createElement("span");
  note.className = "recalled-note";
  mark.className = "recalled-mark"; mark.innerHTML = RECALLED_ICON;
  label.textContent = app.t("messageRecalled");
  note.append(mark, label);
  bubble.append(note);
  if (message.recalledBy && message.recalledBy !== message.senderId) {
    const by = document.createElement("p");
    by.className = "recalled-by";
    by.textContent = app.t("recalledBy", { name: message.recalledBy });
    bubble.append(by);
  }
  const body = document.createElement("div"), reveal = document.createElement("button");
  body.className = "recalled-body";
  reveal.type = "button"; reveal.className = "recalled-reveal"; reveal.dataset.revealMessage = message.id;
  body.hidden = true;
  if (message._revealedText !== undefined) fillRevealed(body, message, message._revealedText, app);
  const shown = Boolean(message._revealed) && message._revealedText !== undefined;
  body.hidden = !shown;
  setRevealButton(reveal, shown, app);
  const actions = document.createElement("div");
  actions.className = "recalled-actions";
  actions.append(reveal);
  if (isOwnMessage(message, app)) actions.append(reeditButton(message, app));
  bubble.append(body, actions);
  if (live) { row.classList.remove("recalled-in"); void row.offsetWidth; row.classList.add("recalled-in"); }
  return row;
}

// Room notices keep their centered line, so their tombstone is a chip plus controls.
function renderSystemTombstone(row: HTMLElement, message: Message, app: App, live?: boolean) {
  row.dataset.recalled = "true";
  row.classList.add("recalled");
  row.classList.remove("has-recall");
  row.textContent = "";
  const label = document.createElement("span");
  label.className = "sys-recalled";
  label.innerHTML = RECALLED_ICON;
  label.append(document.createTextNode(app.t("messageRecalled")));
  const by = document.createElement("p");
  by.className = "recalled-by";
  by.textContent = message.recalledBy ? app.t("recalledBy", { name: message.recalledBy }) : "";
  const body = document.createElement("div"), reveal = document.createElement("button");
  body.className = "recalled-body";
  reveal.type = "button"; reveal.className = "recalled-reveal"; reveal.dataset.revealMessage = message.id;
  if (message._revealedText !== undefined) fillRevealed(body, message, message._revealedText, app);
  const shown = Boolean(message._revealed) && message._revealedText !== undefined;
  body.hidden = !shown;
  setRevealButton(reveal, shown, app);
  row.append(label);
  if (by.textContent) row.append(by);
  row.append(reveal, body);
  if (live) { row.classList.remove("recalled-in"); void row.offsetWidth; row.classList.add("recalled-in"); }
  return row;
}

function reeditButton(message: Message, app: App) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "recalled-reedit";
  button.dataset.reeditMessage = message.id;
  button.textContent = app.t("reeditMessage");
  return button;
}

function fillRevealed(body: HTMLElement, message: Message, text: string, app: App) {
  body.textContent = "";
  if (message.senderId === "system") body.textContent = formatSystemMessage({ senderId: "system", text }, app);
  // app-types declares markdown's preview/layout callbacks narrower than the runtime ones.
  else renderMarkdown(body, text, app as Parameters<typeof renderMarkdown>[2]);
}

function setRevealButton(button: HTMLButtonElement, shown: boolean, app: App) {
  button.textContent = app.t(shown ? "hideRecalled" : "showRecalled");
  button.setAttribute("aria-expanded", String(shown));
}

async function toggleOriginal(button: HTMLButtonElement, message: Message, app: App) {
  if (button.disabled) return;
  const body = button.closest<HTMLElement>(".msg-text, .sys")?.querySelector<HTMLElement>(".recalled-body");
  if (!body) return;
  if (message._revealedText !== undefined) {
    message._revealed = !message._revealed;
    body.hidden = !message._revealed;
    setRevealButton(button, message._revealed, app);
    return;
  }
  button.disabled = true;
  setRevealButton(button, false, app);
  try {
    const text = await loadOriginalText(message, app);
    message._revealed = true;
    fillRevealed(body, message, text, app);
    body.hidden = false;
    setRevealButton(button, true, app);
  } catch {
    button.textContent = app.t("revealFailed");
  } finally {
    button.disabled = false;
  }
}

async function loadOriginalText(message: Message, app: App): Promise<string> {
  if (message._revealedText !== undefined) return message._revealedText;
  const roomId = app.state.room?.id;
  if (!roomId) throw new Error(app.t("revealFailed"));
  const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(message.id)}/content?sessionID=${encodeURIComponent(LS.sessionID)}`) as { message?: { text?: unknown } | null; text?: unknown };
  const text = typeof result?.message?.text === "string" ? result.message.text : typeof result?.text === "string" ? result.text : undefined;
  if (text === undefined) throw new Error(app.t("revealFailed"));
  message._revealedText = text;
  return text;
}

async function reedit(message: Message, button: HTMLButtonElement, app: App) {
  const roomId = app.state.room?.id, input = app.$<Composer>("#msgInput");
  if (!roomId || !input || button.disabled || !isOwnMessage(message, app)) return;
  if (input.draftValue.trim() && !(await app.confirmAction(app.t("reeditReplaceDraft")))) return;
  button.disabled = true;
  try {
    const text = await loadOriginalText(message, app);
    if (app.state.room?.id !== roomId) return;
    input.draftValue = text;
    app.saveDraft(roomId, text);
    (app.autoGrow as ((editor: HTMLElement) => void) | undefined)?.(input);
    app.updateDraftCount?.();
    app.updateSendState?.();
    // A click is explicit intent, so focus the editor even on touch layouts.
    if (!app.focusChatComposer({ force: true })) {
      input.focus({ preventScroll: true });
      input.setCaret?.(input.value.length);
    }
  } catch (error) {
    const failure = chatError(error);
    if (failure.status === 401) app.openChatSettings();
    app.showSendError(failure.status === 401 ? "sendAuth" : "revealFailed", { message: failure.message });
  } finally {
    button.disabled = false;
  }
}