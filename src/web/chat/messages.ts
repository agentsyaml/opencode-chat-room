import { createRandomId, LS, LOADED_MESSAGE_LIMIT } from "./state.js";
import { renderMarkdown } from "./markdown.js";
import { hasMessageSelection, pruneMessageRows, trimMessages, focusedMessage, settlePendingEcho, settleSentMessage } from "./message-window.js";
import { setRoomPreview } from "./system-messages.js";
import { renderSystemRow } from "./system-events.js";
import { renderUiDocument, type ChatUi } from "./ui-message.js";
import { installEditor, type EditorElement } from "./editor.js";
import { adminAgentBadge, isAdminAgent, channelBadge } from "./admin-badge.js";
import { initMessagePolling } from "./message-polling.js";
import { iconNode } from "./icons.js";
import type { App, ChatError, Message, Room, RoomEntry } from "./app-types.js";

// A channel relay carries provider ids in its envelope; the module keeps the
// body separate so the bubble shows what a reader sent, not the ids.
const RELAY_ENVELOPE = /^\[[^\]]+\]\s+message_id=\S+(?:\s+room_id=\S+)?(?:\s+open_id=\S+)?: ?/;
export function relayBody(text: string | undefined): string | undefined {
  const raw = String(text ?? "");
  const match = RELAY_ENVELOPE.exec(raw);
  return match ? raw.slice(match[0].length) : undefined;
}


export function initMessages(app: App): void {
  const $ = app.$;
  const input = $("#msgInput") as EditorElement; installEditor(input);
  input.isKnownMention = (name) => app.mentionExists(name);
  input.mentionLabel = (name) => name === "all" ? app.t("allMembers") : name;

  const autoGrow = (editor: HTMLElement): void => {
    const textarea = editor as EditorElement;
    const thread = $("#thread")!, atBottom = Boolean(app.state.room && Math.abs(thread.scrollHeight - thread.clientHeight - thread.scrollTop) < 1);
    const scrollTop = textarea.scrollTop;
    textarea.dataset.empty = textarea.value ? "false" : "true";
    textarea.style.overflowY = "hidden";
    const style = getComputedStyle(textarea), line = parseFloat(style.lineHeight);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    if (!textarea.value) {
      textarea.style.height = `${Math.max(line + padding + border, parseFloat(style.minHeight) || 0)}px`;
      if (atBottom) thread.scrollTop = thread.scrollHeight;
      return;
    }
    textarea.style.height = "auto";
    const limit = line * 5 + padding;
    const overflow = textarea.scrollHeight > limit + 1;
    textarea.style.height = `${Math.min(textarea.scrollHeight, limit) + border}px`;
    textarea.style.overflowY = overflow ? "auto" : "hidden";
    // Collapsing the height to measure content resets scrollTop; keep the caret view where it was.
    if (overflow) textarea.scrollTop = scrollTop;
    if (atBottom) thread.scrollTop = thread.scrollHeight;
  }; app.autoGrow = autoGrow;
  app.updateSendState = () => { $<HTMLButtonElement>("#btnSend")!.disabled = !input.value.trim(); };
  app.updateDraftCount = () => app.setText($("#draftCount")!, "messageCount", { count: input.value.length });
  app.renderFailedMessages = () => {
    const composer = input.closest(".composer"); if (!composer) return;
    let panel = composer.querySelector<HTMLElement>(".failed-messages");
    if (!panel) {
      panel = document.createElement("section");
      panel.className = "failed-messages";
      panel.setAttribute("aria-live", "polite");
      composer.insertBefore(panel, $(".composer-row"));
    }
    const roomId = app.state.room?.id, items = roomId ? app.state.failedMessages.get(roomId) || [] : [];
    panel.textContent = "";
    panel.hidden = !items.length;
    if (!roomId || !items.length) return;
    const heading = document.createElement("h3");
    heading.textContent = app.t("failedMessages");
    panel.append(heading);
    for (const item of items) {
      const row = document.createElement("article"), text = document.createElement("p");
      row.className = "failed-message";
      if (item.replyTarget) {
        const context = document.createElement("small"); context.className = "failed-reply-context";
        context.textContent = `${item.replyTarget.senderId}: ${String(item.replyTarget.text).slice(0, 120)}`;
        row.dataset.replyTargetId = item.replyToMessageID ?? ""; row.append(context);
      }
      text.textContent = item.text;
      row.append(text, failedAction("retryFailed", roomId, item.id, app), failedAction("discardFailed", roomId, item.id, app));
      panel.append(row);
    }
  };
  app.discardFailedMessage = (roomId, failedId) => {
    app.saveFailedMessages(roomId, (app.state.failedMessages.get(roomId) || []).filter((item) => item.id !== failedId));
    app.renderFailedMessages?.();
  };
  // A retry reuses the first attempt's clientMessageID so a lost response
  // cannot create a twin.
  app.retryFailedMessage = async (roomId, failedId) => {
    const item = app.state.failedMessages.get(roomId)?.find((message) => message.id === failedId);
    if (!item || app.state.retryingFailedIds.has(failedId)) return;
    app.state.retryingFailedIds.add(failedId); app.renderFailedMessages?.();
    try {
      const entry = app.state.rooms.get(roomId);
      const updated = await app.api(`/rooms/${encodeURIComponent(roomId)}/messages`, { method: "POST", body: JSON.stringify({ sessionID: LS.sessionID, text: item.text, isQuestion: Boolean(item.isQuestion), ...(item.clientMessageID ? { clientMessageID: item.clientMessageID } : {}), ...(item.replyToMessageID ? { replyToMessageID: item.replyToMessageID } : {}) }) }) as Room;
      app.completeAttachmentsFromText?.(roomId, item.text);
      if (entry) {
        if (updated) entry.room = mergeRoom(entry.room, updated);
        const latest = entry.room.messages.at(-1);
        if (latest && latest.createdAt >= entry.previewAt) setRoomPreview(entry, latest);
      }
      app.discardFailedMessage(roomId, failedId);
      if (app.state.room?.id === roomId && entry) {
        app.state.room = entry.room;
        app.renderMessages(true);
        app.renderMembers();
        void app.markActiveRoomRead();
        app.renderRoomOptions($("#roomList")!, app.state.availableRooms || []);
        app.renderRoomOptions($("#roomListChat")!, app.state.availableRooms || []);
      }
    } catch (error) {
      const failure: ChatError = error instanceof Error ? error : new Error(String(error));
      if (app.state.room?.id === roomId) app.showSendError(failure.status === 401 ? "sendAuth" : failure.network ? "sendNetwork" : "sendFailed", { message: failure.message });
    } finally {
      app.state.retryingFailedIds.delete(failedId);
      app.renderFailedMessages?.();
    }
  };
  app.jumpToBottom = () => {
    app.cancelThreadScrollAnimation?.();
    app.state.userScrollIntentUntil = 0;
    app.state.readAnchorGuard = null;
    app.state.followBottom = true;
    if (app.state.focusMessageId) {
      app.state.focusMessageId = null;
      app.rerenderMessages();
    }
    $("#thread")!.scrollTop = $("#thread")!.scrollHeight;
    const entry = app.state.room && app.state.rooms.get(app.state.room.id);
    app.state.unread = entry ? entry.unreadIds.size + (entry.unreadOverflow ? 100 : 0) : 0;
    app.updateBadge();
    app.updateJump();
    void app.markActiveRoomRead(true);
  };
  // Resizing or zooming rescales the thread under the pointer, so intermediate scroll
  // positions would flicker the button. Stay hidden while the settle timer is armed,
  // judge the final position when it fires, then fade in only if the reader is away.
  const JUMP_SETTLE_MS = 2000;
  let jumpHoldTimer = 0;
  app.updateJump = () => {
    const thread = $("#thread")!;
    const button = $("#btnJump")!;
    // The armed timer is the hold, so even a delayed callback cannot reveal it early.
    if (jumpHoldTimer) { button.hidden = true; return; }
    // Match the distance that already counts as read, so unread never hides the button.
    button.hidden = thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 80;
    if (button.hidden) button.classList.remove("is-settling");
  };
  const holdJumpWhileResizing = () => {
    const button = $("#btnJump")!;
    button.classList.remove("is-settling");
    button.hidden = true;
    clearTimeout(jumpHoldTimer);
    jumpHoldTimer = window.setTimeout(() => {
      jumpHoldTimer = 0;
      app.updateJump();
      if (!button.hidden) button.classList.add("is-settling");
    }, JUMP_SETTLE_MS);
  };
  window.addEventListener("resize", holdJumpWhileResizing);
  // Pinch zoom changes the visual viewport without a layout resize.
  window.visualViewport?.addEventListener("resize", holdJumpWhileResizing);
  app.updateBadge = () => {
    const badge = $("#jumpBadge")!;
    badge.textContent = app.state.unread > 99 ? "99+" : String(app.state.unread);
    badge.hidden = app.state.unread === 0;
    app.updateTitle();
  };
  // Stop at the first message that failed to render: a later readable message
  // must not push the watermark past one we still cannot show.
  const readTimestamp = (room: Room, entry: RoomEntry): number => {
    let timestamp = entry.readTs;
    for (const message of room.messages) {
      if (message.pending) continue;
      if (app.failedRenderIds.has(message.id)) break;
      timestamp = Math.max(timestamp, message.createdAt);
    }
    return timestamp;
  };
  // Persist the watermark with a keepalive request so it survives the tab
  // closing before the normal async read acknowledgement completes.
  app.flushReadOnHide = () => {
    const room = app.state.room, entry = room && app.state.rooms.get(room.id);
    const thread = $("#thread")!;
    if (!room || !entry || thread.scrollHeight - thread.scrollTop - thread.clientHeight >= 80) return;
    const timestamp = readTimestamp(room, entry);
    if (timestamp <= entry.readTs) return;
    void app.api("/read", { method: "POST", keepalive: true, body: JSON.stringify({ roomId: room.id, sessionID: LS.sessionID, ts: timestamp }) }).catch(() => {});
  };
  app.markActiveRoomRead = async (interactive = false, opened = false) => {
    const room = app.state.room, entry = room && app.state.rooms.get(room.id);
    const generation = app.state.pollGeneration;
    const thread = $("#thread")!;
    // Opening a room is reading it: the local badge already cleared for the
    // person, so the server watermark must follow or the next refresh brings the
    // number back. Every other caller keeps the distance and focus gates.
    if (!room || !entry || (!opened && (document.hidden || (!interactive && !document.hasFocus())
        || thread.scrollHeight - thread.scrollTop - thread.clientHeight >= 80))) return;
    // Reaching this point means the room is within the read distance of the bottom,
    // so the restore guard has done its job even without a user scroll.
    if (app.state.readAnchorGuard?.roomId === room.id) app.state.readAnchorGuard = null;
    // Opening a room reads it even when older history is still loading: the
    // server clamps this to its newest message, so a short window is enough.
    const timestamp = opened ? Math.max(readTimestamp(room, entry), Date.now()) : readTimestamp(room, entry);
    const unreadBefore = entry.unreadIds.size, overflowBefore = entry.unreadOverflow;
    let advanced = false;
    app.state.readRequests ||= new Set();
    // One acknowledgement at a time; scrolling fires this on every frame near the bottom.
    if (timestamp > entry.readTs && !app.state.readRequests.has(room.id)) {
      app.state.readRequests.add(room.id);
      try {
        const accepted = await app.api("/read", {
          method: "POST", body: JSON.stringify({ roomId: room.id, sessionID: LS.sessionID, ts: timestamp }),
        }) as { ts?: number } | undefined;
        // The server clamps to its newest message; keep that value, not ours.
        const confirmed = typeof accepted?.ts === "number" ? accepted.ts : timestamp;
        // The acknowledgement belongs to the room it was sent for: switching rooms
        // mid-flight must not throw the answer away.
        const settled = app.state.rooms.get(room.id);
        if (!settled) return;
        settled.readTs = Math.max(settled.readTs || 0, confirmed);
        app.saveReadTs(room.id, settled.readTs);
        delete settled.readTsBeforeAck;
        settled.readPending = false;
        settled.unreadOverflow = false;
        // The cached listing still carries the count from before this read, and an
        // inactive row renders that number. Look up freshly by room id: a listing
        // that landed while this request was in flight is the one to patch. Only
        // clear a listing whose newest message the confirmation covers; a listing
        // that already saw newer messages has real unread left.
        const listed = app.state.availableRooms?.find((item) => item.id === room.id);
        const listedNewest = listed?.messages.at(-1)?.createdAt;
        if (listed && typeof listedNewest === "number" && listedNewest <= confirmed) listed.unread = 0;
        advanced = true;
      } catch {
        // Roll the optimistic watermark back: the numbers return rather than the
        // interface claiming a read the server never recorded.
        if (entry.readTsBeforeAck !== undefined) {
          entry.readTs = entry.readTsBeforeAck;
          delete entry.readTsBeforeAck;
          entry.readPending = false;
          entry.unreadOverflow = false;
          app.saveReadTs(room.id, entry.readTs);
          app.refreshRoomList?.();
        }
        return; /* The next active poll will retry the read watermark. */
      }
      finally { app.state.readRequests.delete(room.id); }
    }
    // Unread means "not seen": the read watermark clears everything it covers,
    // including questions. Pending answers are surfaced by the Questions panel.
    const active = app.state.room?.id === room.id;
    const known = new Map<string, Message>(room.messages.map((message): [string, Message] => [message.id, message]));
    for (const [id, message] of entry.unreadIds) {
      const current = known.get(id) || message;
      // Clear what the watermark covers, plus own messages the watcher misread.
      if (current.createdAt <= entry.readTs || !isUnreadMessage(current, app, room)) entry.unreadIds.delete(id);
      else if (known.has(id)) entry.unreadIds.set(id, current);
    }
    if (active) app.state.unread = entry.unreadIds.size + (entry.unreadOverflow ? 100 : 0);
    if (advanced || (active && (entry.unreadIds.size !== unreadBefore || entry.unreadOverflow !== overflowBefore))) {
      app.updateBadge();
      app.updateJump();
      app.renderRoomOptions($("#roomList")!, app.state.availableRooms || []);
      app.renderRoomOptions($("#roomListChat")!, app.state.availableRooms || []);
    }
  };

  // Today keeps the compact clock; older messages carry the date because the
  // day separator scrolls away or gets trimmed.
  app.messageTime = (timestamp) => new Date(timestamp).toDateString() === new Date().toDateString()
    ? app.timeHM(timestamp) : app.fmtTime(timestamp);

  app.renderMessage = (message, live) => {
    const row = document.createElement("li");
    row.dataset.sender = message.senderId;
    row.dataset.ts = String(message.createdAt);
    row.dataset.msgId = message.id;
    const body_ = relayBody(message.text);
    if (message.senderId === "system") {
      renderSystemRow(row, message, app);
    } else {
      const direct = app.state.room?.kind === "direct";
      const own = isOwnMessage(message, app);
      const sender = direct
        ? app.state.room?.participants?.find((person) => person.id === message.senderId)?.name || app.t("guest")
        : body_ !== undefined
          ? app.state.room?.participants?.find((person) => person.id === message.senderId)?.name || message.senderId
          : message.senderId;
      row.className = `msg${own ? " own" : ""}`;
      row.dataset.initial = Array.from<string>((own ? app.state.myName : sender).trim())[0]?.toLocaleUpperCase() || "?";
      const meta = document.createElement("div"), name = document.createElement("span"), time = document.createElement("span");
      meta.className = "msg-meta";
      name.className = "msg-name";
      name.textContent = own ? app.t("you") : sender;
      if (body_ !== undefined && !own) meta.append(channelBadge(app));
      time.className = "msg-time";
      time.textContent = app.messageTime(message.createdAt);
      meta.append(name);
      if (isAdminAgent(app, message.senderSessionID || message.senderId)) meta.append(adminAgentBadge(app));
      meta.append(time);
      const body = document.createElement("div");
      body.className = "msg-text";
      if (message.ui) body.append(renderUiDocument(app, message.roomId || app.state.room?.id || "", message.id, message.ui));
      else renderMarkdown(body, body_ ?? message.text, app);
      const content = document.createElement("div");
      content.className = "msg-content";
      const stack = document.createElement("div");
      stack.className = "msg-receipt-stack";
      // An optimistic row already reserves the receipt column, so confirming it
      // never reflows the bubble; only the button arrives with the server copy.
      if (!message.pending) stack.append(app.createReceiptButton(message, own));
      content.append(body, stack);
      row.append(meta, content);
    }
    if (message.senderId !== "system") {
      const copy: HTMLButtonElement & { _copyText?: string } = document.createElement("button");
      copy.type = "button";
      copy.className = "message-copy";
      copy.dataset.copyMessage = "";
      copy.setAttribute("aria-label", app.t("copyMessage"));
      copy.dataset.i18nAriaLabel = "copyMessage";
      copy.dataset.i18nTitle = "copyMessage";
      copy.title = app.t("copyMessage");
      const icon = iconNode("copy", "message-copy-icon");
      const feedback = document.createElement("span");
      feedback.className = "message-copy-feedback"; feedback.dataset.flashOutput = ""; feedback.dataset.i18n = "copyMessage";
      feedback.hidden = true; feedback.setAttribute("role", "status"); feedback.setAttribute("aria-live", "polite"); feedback.textContent = app.t("copyMessage");
      copy.append(icon, feedback);
      copy._copyText = String(body_ ?? message.text ?? "");
      row.append(copy);
    }
    if (message.pending) row.classList.add("pending");
    if (live) row.classList.add("in");
    return row;
  };

  // Confirms an optimistic bubble in place, by exact correlation only.
  app.settlePendingEcho = (messages) => settlePendingEcho(app, messages);
  app.settleSentMessage = (messages, sentID, key) => settleSentMessage(app, messages, sentID, key);

  app.renderMessages = (live = false, tailLimit = 0) => {
    const room = app.state.room; if (!room) return { skipped: 0 };
    const thread = $("#thread")!, list = $("#msgList")!, messages = room.messages;
    // A palette jump renders a window around the target instead of the newest
    // tail. While that window is up, live appends stay off screen so the target
    // is not trimmed away.
    const focus = focusedMessage(app, list, messages);
    if (focus?.existing) { app.updateJump(); return { skipped: 0 }; }
    const nearBottom = !focus && thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 80;
    let skipped = 0;
    let anchorId: string | null = null, anchorOffset = 0, oldTop = thread.scrollTop;
    const viewport = thread.getBoundingClientRect();
    const firstVisible = [...list.children].find((node) => node.getAttribute("data-msg-id") && node.getBoundingClientRect().bottom > viewport.top);
    anchorId = firstVisible?.getAttribute("data-msg-id") || null;
    anchorOffset = firstVisible ? firstVisible.getBoundingClientRect().top - viewport.top : 0;
    if (focus) {
      // Start a fresh window containing the target, wherever it sits in the
      // loaded state (which can hold up to LOADED_MESSAGE_LIMIT messages).
      list.textContent = "";
      app.rendered = 0;
    }
    pruneMessageRows(list, messages);
    let last = list.lastElementChild;
    const renderedIds = new Set([...list.querySelectorAll<HTMLElement>("[data-msg-id]")].map((node) => node.dataset.msgId));
    let startIndex = 0;
    const lastId = [...list.querySelectorAll<HTMLElement>("[data-msg-id]")].at(-1)?.dataset.msgId;
    if (lastId) for (let index = messages.length - 1; index >= 0; index--) if (messages[index]?.id === lastId) { startIndex = index + 1; break; }
    const renderStart = focus ? Math.max(0, focus.index - 120) : Math.max(startIndex, tailLimit ? messages.length - tailLimit : 0);
    const renderEnd = focus ? Math.min(messages.length, focus.index + 120) : messages.length;
    for (let index = renderStart; index < renderEnd; index++) {
      const message = messages[index];
      if (!message) break;
      if (renderedIds.has(message.id) || app.failedRenderIds.has(message.id)) continue;
      try {
        const day = new Date(message.createdAt).toDateString();
        if (!last || last.getAttribute("data-day") !== day) {
          const separator = document.createElement("li");
          separator.className = "day-sep";
          separator.dataset.day = day;
          separator.textContent = app.dayText(message.createdAt);
          list.append(separator);
          last = separator;
        }
        const row = app.renderMessage(message, live);
        row.dataset.day = day;
        if (last.classList.contains("msg") && last.getAttribute("data-sender") === message.senderId
            && message.createdAt - Number(last.getAttribute("data-ts")) < 8 * 60 * 1000) row.classList.add("repeat");
        if (row.classList.contains("repeat")) {
          // A grouped row shows its own clock beside the badge, not a meta line.
          const time = row.querySelector<HTMLElement>(".msg-time"), stack = row.querySelector(".msg-receipt-stack");
          if (time && stack) { time.textContent = app.timeHM(message.createdAt); stack.prepend(time); }
        }
        list.append(row);
        last = row;
        renderedIds.add(message.id);
      } catch (error) {
        console.error("[chat] Message could not render", error);
        skipped++;
        app.failedRenderIds.add(message.id);
      }
    }
    app.rendered = messages.length;
    app.firstMessageId = messages[0]?.id || app.firstMessageId;
    $("#msgEmpty")!.hidden = messages.length > 0;
    if (nearBottom) thread.scrollTop = thread.scrollHeight;
    else if (anchorId) {
      const anchor = list.querySelector(`[data-msg-id="${CSS.escape(anchorId)}"]`);
      if (anchor) thread.scrollTop += anchor.getBoundingClientRect().top - viewport.top - anchorOffset;
      else thread.scrollTop = oldTop;
    } else if (!live || nearBottom) thread.scrollTop = thread.scrollHeight;
    app.updateJump();
    trimMessages(list, app);
    if (nearBottom) {
      thread.scrollTop = thread.scrollHeight;
      const roomId = app.state.room?.id, generation = app.state.pollGeneration;
      requestAnimationFrame(() => {
        if (app.state.room?.id === roomId && app.state.pollGeneration === generation
            && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80) thread.scrollTop = thread.scrollHeight;
      });
    }
    else if (anchorId) {
      const anchor = list.querySelector(`[data-msg-id="${CSS.escape(anchorId)}"]`);
      if (anchor) thread.scrollTop += anchor.getBoundingClientRect().top - thread.getBoundingClientRect().top - anchorOffset;
      else thread.scrollTop = oldTop;
    }
    // Late growth (images, diagrams, attachments) is handled by the list ResizeObserver:
    // it re-pins the thread while the reader is following the newest message.
    app.queueReceiptRefresh?.();
    app.queueReceiptObservation?.();
    return { skipped };
  };

  app.rerenderMessages = () => {
    if (!app.state.room) return { skipped: 0 };
    const thread = $("#thread")!, list = $("#msgList")!, oldTop = thread.scrollTop;
    const atBottom = thread.scrollHeight - oldTop - thread.clientHeight < 80;
    const edge = thread.getBoundingClientRect();
    const anchor = [...list.querySelectorAll<HTMLElement>("[data-msg-id]")].find((node) => node.getBoundingClientRect().bottom > edge.top);
    const anchorId = anchor?.dataset.msgId;
    const anchorOffset = anchor ? anchor.getBoundingClientRect().top - edge.top : 0;
    $("#msgList")!.textContent = "";
    app.rendered = 0;
    app.firstMessageId = null;
    app.failedRenderIds.clear();
    const result = app.renderMessages(false);
    const nextAnchor = anchorId ? list.querySelector(`[data-msg-id="${CSS.escape(anchorId)}"]`) : null;
    if (atBottom) thread.scrollTop = thread.scrollHeight;
    else if (nextAnchor) thread.scrollTop += nextAnchor.getBoundingClientRect().top - edge.top - anchorOffset;
    else thread.scrollTop = oldTop;
    return result;
  };

  app.send = async () => {
    const room = app.state.room, replyTarget = room && app.replyTargetFor?.(room.id);
    if (!room || app.state.sendingRooms?.has(room.id)) return false;
    const message = app.prepareMessage?.(room.id, input.value) || { text: input.value.trim(), ids: [], ready: Boolean(input.value.trim()) };
    if (!message.ready) return false;
    // Clicking Send focuses the button; it is disabled when the draft clears, so
    // keep the caret in the composer or the next keystrokes go nowhere.
    input.focus({ preventScroll: true });
    const text = message.text;
    const clientMessageID = createRandomId();
    const thread = $("#thread")!, followedBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
    const revision = app.state.draftRevision.get(room.id) || 0;
    app.state.sendingRooms ||= new Set(); app.state.sendingRooms?.add(room.id);
    app.closeMention();
    app.clearReplyTarget?.(room.id);
    input.value = "";
    app.clearDraft(room.id);
    autoGrow(input); app.updateDraftCount?.();
    app.updateSendState?.(); app.hideSendError();
    const pending: Message = {
      id: `pending-${createRandomId()}`, roomId: room.id, text,
      senderId: room.kind === "direct" ? LS.sessionID : app.state.myName,
      senderSessionID: LS.sessionID, createdAt: Date.now(), pending: true, clientMessageID,
      ...(replyTarget ? { replyToMessageID: replyTarget.id } : {}),
    };
    room.messages.push(pending);
    app.renderMessages(true);
    if (followedBottom) thread.scrollTop = thread.scrollHeight;
    try {
      const updated = await app.api(`/rooms/${encodeURIComponent(room.id)}/messages`, {
        method: "POST", body: JSON.stringify({ sessionID: LS.sessionID, text, clientMessageID, ...(replyTarget ? { replyToMessageID: replyTarget.id } : {}) }),
      }) as Room;
      // A successful request proves the connection is usable, even if a stale
      // long-poll is still waiting to time out.
      app.setOnline(true);
      app.completeAttachments?.(room.id, message.ids);
      if (app.state.room?.id !== room.id) {
        const pendingIndex = room.messages.findIndex((item) => item.id === pending.id);
        if (pendingIndex >= 0) room.messages.splice(pendingIndex, 1);
        return true;
      }
      const entry = app.state.rooms.get(room.id);
      // The POST snapshot is older than anything polling received while it was
      // in flight; merge instead of dropping those messages. The optimistic
      // placeholder rides through so its bubble is confirmed in place.
      let current: Room = updated;
      if (entry) {
        const merged = new Map<string, Message>([...entry.room.messages, ...updated.messages].map((item): [string, Message] => [item.id, { ...item, roomId: updated.id }]));
        const messages = [...merged.values()].sort((a, b) => a.createdAt - b.createdAt);
        if (messages.length > LOADED_MESSAGE_LIMIT) messages.splice(0, messages.length - LOADED_MESSAGE_LIMIT);
        // Only the id the server named may confirm the row; an older server that
        // returns no id falls back to a normal render below.
        const sent = updated as Room & { sentMessageID?: unknown };
        const sentMessageID = sent.sentMessageID;
        delete sent.sentMessageID;
        if (typeof sentMessageID === "string" && sentMessageID) app.settleSentMessage?.(messages, sentMessageID, clientMessageID);
        // Nothing claimed the placeholder (changed body, older response, trimmed
        // window): keep it out of the room state either way.
        const stale = messages.findIndex((item) => item.pending);
        if (stale >= 0) messages.splice(stale, 1);
        app.cacheRoomSoon?.(room.id);
        current = { ...updated, messages };
      }
      app.state.room = current;
      if (entry) {
        entry.room = current;
        const latest = current.messages.at(-1);
        if (latest) setRoomPreview(entry, latest);
      }
      app.renderMessages(true);
      // A reader who scrolled away while the send was in flight keeps their place;
      // the tail is only pinned when they are still following it.
      const threadEl = $("#thread")!;
      if (followedBottom && threadEl.scrollHeight - threadEl.scrollTop - threadEl.clientHeight <= 80) threadEl.scrollTop = threadEl.scrollHeight;
      app.renderMembers();
      app.state.unread = entry ? entry.unreadIds.size + (entry.unreadOverflow ? 100 : 0) : 0;
      app.updateBadge();
      void app.markActiveRoomRead();
      app.renderRoomOptions($("#roomList")!, app.state.availableRooms || []);
      app.renderRoomOptions($("#roomListChat")!, app.state.availableRooms || []);
      return true;
    } catch (error) {
      const failure: ChatError = error instanceof Error ? error : new Error(String(error));
      const pendingIndex = room.messages.findIndex((item) => item.id === pending.id);
      if (pendingIndex >= 0) room.messages.splice(pendingIndex, 1);
      if (app.state.room?.id === room.id) app.renderMessages(false);
      // An echo that already carries this retry key is proof the server stored
      // the message: a lost response must not turn it into a failed or twin send.
      const stored = (app.state.rooms.get(room.id)?.room ?? room).messages
        .some((item) => !item.pending && item.clientMessageID === clientMessageID);
      const unchanged = (app.state.draftRevision.get(room.id) || 0) === revision;
      if (stored) { /* delivered; nothing to retry */ }
      else {
        const failures = app.state.failedMessages.get(room.id) || [];
        app.saveFailedMessages(room.id, [...failures, { id: createRandomId(), text, clientMessageID, ...(replyTarget ? { replyToMessageID: replyTarget.id, replyTarget } : {}) }]);
        app.renderFailedMessages?.();
      }
      app.completeAttachments?.(room.id, message.ids);
      if (app.state.room?.id !== room.id) return false;
      if (unchanged) app.clearDraft(room.id);
      autoGrow(input);
      app.updateSendState?.();
      app.updateDraftCount?.();
      if (stored) return false;
      if (failure.status === 401) { app.openChatSettings(); app.showSendError("sendAuth"); }
      else app.showSendError(failure.network ? "sendNetwork" : "sendFailed", { message: failure.message });
      return false;
    } finally {
      app.state.sendingRooms?.delete(room.id);
      if (app.state.room?.id === room.id) app.updateSendState?.();
    }
  };

  function failedAction(key: string, roomId: string, failedId: string, app: App): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = app.t(key);
    button.dataset.failedAction = key === "retryFailed" ? "retry" : "discard";
    button.dataset.failedRoom = roomId;
    button.dataset.failedId = failedId;
    button.disabled = app.state.retryingFailedIds.has(failedId);
    return button;
  }

  function mergeRoom(current: Room | null, updated: Room): Room {
    const messages = new Map<string, Message>([...(current?.messages || []), ...updated.messages].map((message): [string, Message] => [message.id, message]));
    return { ...updated, messages: [...messages.values()].sort((a, b) => a.createdAt - b.createdAt).slice(-LOADED_MESSAGE_LIMIT) };
  }

  initMessagePolling(app, isUnreadMessage);
}

// Unread means a person said something you have not seen; join/leave notices are not a badge.
export function isUnreadMessage(message: Message, app: App, room: Room | null = app.state.room, myName: string = app.state.myName): boolean {
  return message.senderId !== "system" && !isOwnMessage(message, app, room, myName);
}

export function isOwnMessage(message: Message, app: App, room: Room | null = app.state.room, myName: string = app.state.myName): boolean {
  const direct = room?.kind === "direct";
  const sameName = room ? app.state.memberSessions.get(room.id)?.filter((member) => member.name === message.senderId) : undefined;
  return direct ? message.senderId === LS.sessionID
    : message.senderSessionID ? message.senderSessionID === LS.sessionID
      // Without a recorded sender session, fall back to the name unless a namesake is known.
      : message.senderId === myName && (!sameName || sameName.every((member) => member.sessionID === LS.sessionID));
}
