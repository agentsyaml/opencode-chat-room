import { LS } from "./state.js";
import { copyTextToClipboard } from "./markdown.js";
import { followsBottom, pointerOrSelectionActive } from "./message-window.js";
import type { App } from "./app-types.js";

// The composer is a contenteditable div decorated by installEditor().
type ComposerEditor = HTMLDivElement & {
  value: string;
  draftValue: string;
  selectionStart: number;
  setCaret: (offset: number) => void;
  moveCaretToLineEdge?: (end: boolean) => void;
};
type CopyMessageButton = HTMLElement & { _copyText?: string };
// app-types types autoGrow against a textarea, but the client passes the rich editor.
type EventsApp = App & { autoGrow?: (editor: HTMLElement) => void };
interface SavedReadingPosition {
  roomId?: string;
  messageId?: string;
  offset: number;
  atBottom: boolean;
}

export function initEvents(app: EventsApp) {
  // The chat shell owns these ids for the page lifetime.
  const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => app.$<T>(selector) as T;
  // Thread clicks land on non-focusable nodes, so the browser drops focus to BODY
  // and the next keystroke is lost. Returning it to the composer matches chat UX.
  app.focusChatComposer = ({ force = false } = {}) => {
    const editor = $<ComposerEditor>("#msgInput");
    if (matchMedia("(max-width: 760px)").matches || document.querySelector("dialog[open]")) return false;
    if ($("#chatView").hidden || editor.contentEditable !== "true" || !editor.getClientRects().length) return false;
    if (roomRail.classList.contains("drawer-open")) return false;
    if (!force && (document.activeElement !== document.body || window.getSelection()?.toString())) return false;
    const selection = window.getSelection();
    const selectionInside = Boolean(selection?.anchorNode && editor.contains(selection.anchorNode));
    editor.focus({ preventScroll: true });
    // A closed modal can leave the DOM selection inside its removed input even
    // after the composer looks focused. Re-seat the caret so the next keystroke
    // lands in the editor instead of disappearing.
    if (force && !selectionInside) editor.setCaret?.(editor.value.length);
    return true;
  };
  app.focusComposer = () => {
    app.focusChatComposer();
  };
  document.addEventListener("click", () => requestAnimationFrame(() => app.focusComposer?.()));
  // Mobile panels sit below the header, whose height depends on the title and locale.
  const chatHead = document.querySelector("#chatView > .chat-head");
  if (chatHead) {
    const syncHeadBottom = () => document.documentElement.style.setProperty("--chat-head-bottom", `${Math.round(chatHead.getBoundingClientRect().bottom + 8)}px`);
    new ResizeObserver(syncHeadBottom).observe(chatHead);
    syncHeadBottom();
  }
  // The rail footer divider sits above the identity row. Keep it on the composer's
  // divider while the composer is idle; staged files or wrapped lines grow only the
  // composer, so the footer keeps its idle height instead of stretching with it.
  const composer = document.querySelector("#chatView > .composer");
  if (composer) {
    const root = document.documentElement, editor = app.$("#msgInput");
    // A restored draft or staged files must not become the idle height people see on load.
    // Newline-only drafts are real drafts too: `trim()` would hide them and let the
    // footer stretch with the composer.
    const idleComposer = () => editor?.dataset.empty === "true"
      && !["#joinNotice", "#sendError", "#replyPreview", "#mentionPicker", "#attachmentTray"].some((selector) => { const node = app.$(selector); return node && !node.hidden; })
      && !composer.querySelector(".failed-messages:not([hidden])");
    const syncComposerBlock = () => {
      const height = composer.getBoundingClientRect().height;
      if (!height || !idleComposer()) return;
      root.style.setProperty("--composer-block", `${Math.round(height)}px`);
    };
    new ResizeObserver(syncComposerBlock).observe(composer);
    syncComposerBlock();
    window.addEventListener("resize", syncComposerBlock);
    let lastComposerHeight = composer.getBoundingClientRect().height;
    new ResizeObserver(() => {
      const height = composer.getBoundingClientRect().height;
      if (height > lastComposerHeight + 1 && followsBottom(app)) {
        const thread = $("#thread");
        thread.scrollTop = thread.scrollHeight;
      }
      lastComposerHeight = height;
    }).observe(composer);
  }
  // Images, diagrams and attachments grow the list after the first paint and the browser
  // answers with a scroll that looks like the reader moving. Subtract the growth: only a
  // reader who was already at the bottom gets pinned back.
  const messageList = $("#msgList");
  const rememberListMetrics = () => {
    const thread = $("#thread");
    app.state.listMetrics = { height: messageList.offsetHeight, top: thread.scrollTop, client: thread.clientHeight };
  };
  const scrollThread = $("#thread");
  if (scrollThread) {
    new ResizeObserver(() => {
      if (followsBottom(app) && scrollThread.scrollHeight - scrollThread.scrollTop - scrollThread.clientHeight > 1) scrollThread.scrollTop = scrollThread.scrollHeight;
    }).observe(scrollThread);
  }
  new ResizeObserver(() => {
    const thread = $("#thread"), previous = app.state.listMetrics;
    const grew = messageList.offsetHeight > previous.height, sameBox = thread.clientHeight === previous.client;
    // Rows arrive in bursts, so judging each burst on its own loses the reader after the
    // first one. Follow while the reader has not scrolled away: then every growth pins.
    // A changed viewport height (composer, window) is not list growth and keeps its anchor.
    // A pointer or selection is mid-gesture: moving the content under it loses a drag,
    // a click, or the reader's own position.
    if (grew && sameBox && followsBottom(app)
        && thread.scrollHeight - thread.scrollTop - thread.clientHeight > 1) {
      thread.scrollTop = thread.scrollHeight;
    }
    rememberListMetrics();
  }).observe(messageList);
  app.showRestoreFailure = (message) => {
    document.documentElement.classList.add("session-restore");
    $("#joinView").hidden = $("#chatView").hidden = true;
    $("#restoreView").hidden = false;
    $("#restoreError").textContent = message;
    $("#restoreError").hidden = false;
    $("#btnRestoreRetry").hidden = false;
    $("#btnRestoreSettings").hidden = false;
  };
  const roomRail = $("#roomRail"), drawerTrigger = $("#btnRoomsDrawer"), backdrop = $("#roomDrawerBackdrop");
  const smallScreen = () => matchMedia("(max-width: 760px)").matches;
  let drawerWasSmall = smallScreen(), drawerAnimationTimer = 0;
  let readingPosition: SavedReadingPosition | null = null, resizeFrame = 0, resizeGeneration = 0, scrollGeneration = 0, resizeResetTimer = 0, backdropTimer = 0;
  function captureReadingPosition() {
    const thread = $("#thread"), edge = thread.getBoundingClientRect(), top = edge.top + thread.clientTop;
    const anchor = [...$("#msgList").querySelectorAll<HTMLElement>("[data-msg-id]")].find((row) => row.getBoundingClientRect().bottom > top);
    readingPosition = { roomId: app.state.room?.id, messageId: anchor?.dataset.msgId, offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
      atBottom: thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 80 };
    const guard = app.state.readAnchorGuard;
    let missing = Boolean(guard && guard.roomId === readingPosition.roomId && guard.missing);
    // A failed restore keeps its anchor while the landing stays put; scrolling to a
    // different message means the reader chose a new position and the old one is stale.
    if (missing && guard) {
      if (!guard.landingId) guard.landingId = readingPosition.messageId;
      else if (readingPosition.messageId !== guard.landingId) missing = guard.missing = false;
    }
    if (readingPosition.roomId && anchor && (!missing || performance.now() <= app.state.userScrollIntentUntil)) {
      app.savePosition(readingPosition.roomId, { messageId: readingPosition.messageId ?? "", offset: readingPosition.offset, atBottom: readingPosition.atBottom });
    }
  }
  app.captureReadingPosition = captureReadingPosition;
  let layoutQueue = Promise.resolve();
  app.preserveReadingLayout = (change) => {
    const task = layoutQueue.then(async () => {
      captureReadingPosition();
      const saved = readingPosition, roomId = app.state.room?.id, generation = scrollGeneration;
      app.state.layoutScrollAdjusting = true;
      try {
        await change();
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (roomId && app.state.room?.id === roomId && generation === scrollGeneration) {
          const thread = $("#thread");
          if (saved?.atBottom && followsBottom(app)) thread.scrollTop = thread.scrollHeight;
          else if (saved?.messageId) {
            const row = [...$("#msgList").querySelectorAll<HTMLElement>("[data-msg-id]")].find((item) => item.dataset.msgId === saved.messageId);
            if (row) thread.scrollTop += row.getBoundingClientRect().top - (thread.getBoundingClientRect().top + thread.clientTop + saved.offset);
          }
        }
        captureReadingPosition();
      } finally { requestAnimationFrame(() => { app.state.layoutScrollAdjusting = false; }); }
    });
    layoutQueue = task.catch(() => {});
    return task;
  };
  app.restoreReadingPosition = () => {
    const thread = $("#thread");
    // Entering a room always shows the newest messages. Restoring an old anchor
    // leaves the reader above messages that already arrived or grew afterwards.
    thread.scrollTop = thread.scrollHeight;
    app.state.followBottom = true;
    captureReadingPosition();
    return { messageId: readingPosition?.messageId, atBottom: true };
  };
  function closeRoomDrawer(restore = true) {
    roomRail.classList.remove("drawer-open"); roomRail.inert = true; roomRail.setAttribute("aria-hidden", "true");
    hideBackdrop(); drawerTrigger.setAttribute("aria-expanded", "false");
    if (restore && smallScreen()) drawerTrigger.focus({ preventScroll: true });
  }
  function showBackdrop() {
    clearTimeout(backdropTimer);
    backdrop.hidden = false;
    requestAnimationFrame(() => backdrop.classList.add("is-open"));
  }
  function hideBackdrop(immediate = false) {
    clearTimeout(backdropTimer);
    backdrop.classList.remove("is-open");
    if (immediate) { backdrop.hidden = true; return; }
    backdropTimer = window.setTimeout(() => { backdrop.hidden = true; }, 200);
  }
  function syncRoomDrawer() {
    // Crossing the drawer breakpoint jumps straight to the target layout instead
    // of animating a rail that is no longer a drawer.
    const small = smallScreen();
    if (small !== drawerWasSmall) {
      drawerWasSmall = small;
      roomRail.classList.add("no-drawer-animation");
      clearTimeout(drawerAnimationTimer);
      drawerAnimationTimer = window.setTimeout(() => roomRail.classList.remove("no-drawer-animation"), 260);
    }
    if (!small) { roomRail.classList.remove("drawer-open"); roomRail.inert = false; roomRail.removeAttribute("aria-hidden"); hideBackdrop(true); drawerTrigger.setAttribute("aria-expanded", "false"); }
    else if (!roomRail.classList.contains("drawer-open")) {
      if (roomRail.contains(document.activeElement)) drawerTrigger.focus({ preventScroll: true });
      roomRail.inert = true; roomRail.setAttribute("aria-hidden", "true");
    }
  }
  function preserveReadingPosition() {
    syncRoomDrawer();
    if (!app.state.resizeScrollAdjusting) app.state.userScrollIntentUntil = 0;
    app.state.resizeScrollAdjusting = true;
    const generation = ++resizeGeneration;
    if (app.state.receiptObservationFrame) cancelAnimationFrame(app.state.receiptObservationFrame);
    app.state.receiptObservationFrame = 0; app.state.receiptObservation = null;
    clearTimeout(resizeResetTimer);
    resizeResetTimer = window.setTimeout(() => { if (generation === resizeGeneration) app.state.resizeScrollAdjusting = false; }, 500);
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;
      const position = readingPosition, thread = $("#thread");
      if (!position?.roomId || position.roomId !== app.state.room?.id) return captureReadingPosition();
      if (position.atBottom && !pointerOrSelectionActive(app)) thread.scrollTop = thread.scrollHeight;
      else if (position.messageId) {
        const row = [...$("#msgList").querySelectorAll<HTMLElement>("[data-msg-id]")].find((item) => item.dataset.msgId === position.messageId);
        if (row) thread.scrollTop += row.getBoundingClientRect().top - (thread.getBoundingClientRect().top + thread.clientTop + position.offset);
      }
      captureReadingPosition();
    });
  }
  syncRoomDrawer();
  window.addEventListener("pageshow", () => { if (app.state.followBottom) $("#thread").scrollTop = $("#thread").scrollHeight; });
  window.addEventListener("resize", preserveReadingPosition);
  window.addEventListener("pagehide", () => { captureReadingPosition(); app.flushReadOnHide?.(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) { captureReadingPosition(); app.flushReadOnHide?.(); } });
  drawerTrigger.addEventListener("click", () => {
    if (roomRail.classList.contains("drawer-open")) return closeRoomDrawer();
    app.closePanels(); roomRail.inert = false; roomRail.removeAttribute("aria-hidden"); roomRail.classList.add("drawer-open");
    showBackdrop(); drawerTrigger.setAttribute("aria-expanded", "true");
    (roomRail.querySelector<HTMLElement>('.room-row[aria-current="page"]') || $("#btnRefreshRooms")).focus();
  });
  backdrop.addEventListener("click", () => closeRoomDrawer());
  $("#roomListChat").addEventListener("click", (event) => { if (roomRail.classList.contains("drawer-open") && event.target instanceof Element && event.target.closest("[data-room-id]")) closeRoomDrawer(); });
  const activateRoom = app.activateRoom;
  app.activateRoom = (id, preserveRoomListGeneration = false) => {
    activateRoom(id, preserveRoomListGeneration);
    captureReadingPosition();
    if (roomRail.classList.contains("drawer-open")) closeRoomDrawer();
  };
  document.querySelectorAll<HTMLSelectElement>(".locale-select").forEach((select) => {
    select.addEventListener("change", () => {
      app.setLocale(select.value);
      if (!app.state.availableRooms) return;
      app.renderRoomOptions($("#roomList"), app.state.availableRooms || []);
      app.renderRoomOptions($("#roomListChat"), app.state.availableRooms || []);
    });
  });
  $("#joinForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const id = $<HTMLInputElement>("#inRoomId").value.trim(), name = $<HTMLInputElement>("#inName").value.trim();
    if (!id) return app.showJoinError("roomIdRequired");
    if (!name) return app.showJoinError("nameRequired");
    void app.joinRoom(id, name);
  });
  $("#createForm").addEventListener("submit", (event) => { event.preventDefault(); void app.createRoom(); });
  $("#btnSend").addEventListener("click", () => void app.send());
  $("#btnJump").addEventListener("click", app.jumpToBottom);
  $("#btnCopyId").addEventListener("click", () => void app.copyRoomId());
  $("#btnLeave").addEventListener("click", () => { app.closePanels(); void app.leaveRoom(false); });
  $("#btnDeleteRoom").addEventListener("click", () => void app.deleteRoom());
  $("#btnMembers").addEventListener("click", () => app.togglePanel("#memberPanel"));
  $("#btnRoomOptions").addEventListener("click", () => {
    const panel = $("#roomOptions"), open = panel.hidden;
    app.closePanels(); panel.hidden = !open;
    $("#btnRoomOptions").setAttribute("aria-expanded", String(open));
  });
  $("#btnRestoreRetry").addEventListener("click", () => {
    $("#btnRestoreRetry").hidden = true;
    $("#restoreError").hidden = true;
    void app.refreshRoomList();
  });
  // A cold start without network cannot restore a session, but local settings
  // (theme, language, motion) must stay reachable from the cached shell.
  $("#btnRestoreSettings").addEventListener("click", () => app.openSettings());
  $("#btnCancelToken").addEventListener("click", () => $<HTMLDialogElement>("#tokenBox").close());
  $("#btnRefreshRooms").addEventListener("click", () => void app.refreshRoomList());
  $("#btnNewRoom").addEventListener("click", () => app.openCreateRoomDialog());
  $("#railRoomForm").addEventListener("submit", (event) => { event.preventDefault(); void app.createRoom(); });
  // The original listener forwarded the event; a string never matches a stored error key.
  $("#inRoomNameChat").addEventListener("input", (event) => app.hideSendError(String(event)));

  const input = $<ComposerEditor>("#msgInput"), thread = $("#thread");
  const markScrollIntent = () => { scrollGeneration++; app.state.userScrollIntentUntil = performance.now() + 700; };
  window.addEventListener("resize", () => app.autoGrow?.(input));
  $(".composer").addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-failed-action]") : null;
    if (!button) return;
    const { failedAction, failedRoom, failedId } = button.dataset;
    if (failedAction === "retry") void app.retryFailedMessage(failedRoom ?? "", failedId ?? "");
    else app.discardFailedMessage(failedRoom ?? "", failedId ?? "");
  });
  input.addEventListener("input", (event) => {
    app.autoGrow?.(input);
    app.updateSendState?.();
    app.updateDraftCount?.();
    if (app.state.followBottom) { const thread = $("#thread"); if (thread) thread.scrollTop = thread.scrollHeight; }
    if (app.state.room) {
      const id = app.state.room.id;
      app.state.draftRevision.set(id, (app.state.draftRevision.get(id) || 0) + 1);
      app.saveDraft(id, input.draftValue);
    }
    if (!(event instanceof InputEvent && event.isComposing)) app.recomputeMention();
  });
  input.addEventListener("compositionend", () => {
    // An ESC-cancelled composition next to a chip can leave the caret inside the
    // non-editable chip, which blocks typing; re-seat it in a real text node.
    const anchor = getSelection()?.anchorNode;
    const element = anchor?.nodeType === Node.ELEMENT_NODE ? (anchor as Element) : anchor?.parentElement;
    if (element?.closest(".editor-mention")) input.setCaret(input.selectionStart);
    app.recomputeMention(input);
  });
  input.addEventListener("keydown", (event) => {
    if ((event.key === "Home" || event.key === "End")
        && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      input.moveCaretToLineEdge?.(event.key === "End");
      return;
    }
    if ((event.key === "PageUp" || event.key === "PageDown")
        && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      markScrollIntent();
      const step = Number(app.LS.pageStep) || 90;
      const delta = (event.key === "PageDown" ? 1 : -1) * Math.max(40, thread.clientHeight * step / 100);
      // Repeated Page keys extend the same target, so holding them scrolls
      // steadily instead of restarting the animation from zero each time.
      if (app.animateThreadScrollBy) app.animateThreadScrollBy(delta);
      else thread.scrollTop += delta;
      return;
    }
    handleMessageKey(event, app);
  });
  input.addEventListener("keyup", (event) => {
    if (app.mentionActive && /^(ArrowLeft|ArrowRight|Home|End)$/.test(event.key)) app.recomputeMention();
  });
  input.addEventListener("click", () => app.recomputeMention());
  input.addEventListener("blur", () => app.closeMention());
  $("#mentionPicker").addEventListener("mousedown", (event) => {
    const option = event.target instanceof Element ? event.target.closest<HTMLElement>(".mention-opt") : null;
    if (!option) return;
    event.preventDefault();
    app.insertMention(option.dataset.name ?? "");
  });
  // Stop wheel overscroll at the ends. Without this, some layouts let the
  // document absorb the leftover delta and the view jumps a few pixels.
  thread.addEventListener("wheel", (event) => {
    // Trackpad pinch arrives as Ctrl/Cmd + wheel. Blocking it at a scroll
    // edge would also block browser zoom-out.
    if (event.ctrlKey || event.metaKey) return;
    // While pinch-zoomed the default wheel action pans the visual viewport.
    // The document itself never overflows, so preventing it would freeze the page.
    if (Math.abs((window.visualViewport?.scale ?? 1) - 1) > 0.01) return;
    markScrollIntent();
    const gap = thread.scrollHeight - thread.clientHeight - thread.scrollTop;
    if (event.deltaY < 0 && thread.scrollTop <= 0 || event.deltaY > 0 && gap <= 2) event.preventDefault();
  }, { passive: false });
  thread.addEventListener("touchmove", markScrollIntent, { passive: true });
  thread.addEventListener("keydown", (event) => {
    if (/^(PageDown|PageUp|End|Home|ArrowDown|ArrowUp| )$/.test(event.key)) markScrollIntent();
  });
  thread.addEventListener("pointerdown", (event) => {
    if (event.clientX >= thread.getBoundingClientRect().right - 18) markScrollIntent();
    app.state.threadPointerDown = true;
  });
  const releasePointer = () => { app.state.threadPointerDown = false; };
  window.addEventListener("pointerup", releasePointer);
  window.addEventListener("pointercancel", releasePointer);
  window.addEventListener("blur", releasePointer);
  thread.addEventListener("scroll", () => {
    const adjusting = (app.state.resizeScrollAdjusting || app.state.layoutScrollAdjusting)
      && performance.now() > app.state.userScrollIntentUntil;
    if (!adjusting) {
      // The growth baseline belongs to the observer alone. A scroll caused by the growth
      // itself arrives before the observer sees the new height, and refreshing the
      // baseline here would make that growth look like no growth at all.
      // Only a scroll the reader started ends following; layout shifts do not.
      const gap = thread.scrollHeight - thread.scrollTop - thread.clientHeight;
      if (gap <= 80) {
        app.state.followBottom = true;
        if (app.state.focusMessageId && performance.now() > (app.state.focusHoldUntil || 0)) {
          app.state.focusMessageId = null;
          app.rerenderMessages?.();
        }
      } else if (performance.now() <= app.state.userScrollIntentUntil) app.state.followBottom = false;
    }
    if (!adjusting || performance.now() <= app.state.userScrollIntentUntil) captureReadingPosition();
    if (!adjusting && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80) void app.markActiveRoomRead(performance.now() <= app.state.userScrollIntentUntil);
    app.queueReceiptRefresh?.();
    if (!adjusting) app.queueReceiptObservation?.();
    app.updateJump();
    if (!adjusting && !app.state.jumpToLoadedTop && thread.scrollTop < 160) void app.loadOlderHistory?.();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      if (!app.state.resizeScrollAdjusting && !app.state.layoutScrollAdjusting) void app.markActiveRoomRead();
      void app.loadManageableMembers();
      void app.refreshRoomList?.(true);
    }
  });
  window.addEventListener("focus", () => {
    if (!app.state.resizeScrollAdjusting && !app.state.layoutScrollAdjusting) { void app.markActiveRoomRead(); app.queueReceiptObservation?.(); }
    app.queueReceiptRefresh?.();
  });
  $("#msgList").addEventListener("click", (event) => {
    const messageButton = event.target instanceof Element ? event.target.closest<CopyMessageButton>("[data-copy-message]") : null;
    if (messageButton) void copyTextToClipboard(messageButton._copyText ?? "", true).then((copied) => app.flash(messageButton, copied ? "copiedMessage" : "copyMessageFailed"));
  });
  document.addEventListener("copy", (event) => {
    // A plain browser copy of rendered mentions loses their tokens. Rebuild them
    // for any mention chip in the selection, including a double-clicked chip.
    if (event.defaultPrevented) return;
    const selection = getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    const chips = [...document.querySelectorAll(".mention-chip")].filter((chip) => range.intersectsNode(chip));
    if (!chips.length) return;
    // Extend a partial chip selection to its whole chip so the token can be rebuilt.
    const copyRange = range.cloneRange();
    const startChip = chips.find((chip) => chip.contains(copyRange.startContainer));
    const endChip = chips.find((chip) => chip.contains(copyRange.endContainer));
    if (startChip) copyRange.setStartBefore(startChip);
    if (endChip) copyRange.setEndAfter(endChip);
    const fragment = copyRange.cloneContents();
    const selectedChips = fragment.querySelectorAll<HTMLElement>(".mention-chip");
    if (!selectedChips.length) return;
    selectedChips.forEach((chip) => chip.replaceWith(document.createTextNode(`<at>@${chip.dataset.mention ?? chip.textContent?.slice(1) ?? ""}</at>`)));
    const text = fragment.textContent ?? "";
    const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
    const html = `<div data-chatroom-mentions>${text.replace(/[&<>"]/g, (char) => escapes[char] ?? char)}</div>`;
    event.clipboardData?.setData("text/plain", text);
    event.clipboardData?.setData("text/html", html);
    event.preventDefault();
  });
  ["#inRoomId", "#inName", "#inRoomName"].forEach((selector) => {
    $(selector).addEventListener("input", app.hideJoinError);
  });
  ["#inToken", "#inTokenChat"].forEach((selector) => {
    $(selector).addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        document.querySelector<HTMLElement>(`[data-token-save="${selector.slice(1)}"]`)?.click();
      }
    });
    $(selector).addEventListener("input", () => {
      app.hideJoinError();
      app.hideSendError();
    });
  });

  // A press inside a dialog released over the backdrop dispatches click to the
  // dialog's common ancestor (body), so it used to read as an outside click and
  // close the dialog through closePanels. Only a press that started outside may.
  let pressInDialog = false;
  document.addEventListener("pointerdown", (event) => {
    pressInDialog = Boolean((event.target as Element).closest?.("dialog[open]"));
  }, true);
  document.addEventListener("click", (event) => {
    const releasedFromDialog = pressInDialog && !(event.target as Element).closest?.("dialog");
    pressInDialog = false;
    const save = (event.target as Element).closest<HTMLElement>("[data-token-save]");
    if (save) {
      saveAccessToken(save, app);
      return;
    }
    if (app.mentionActive && !(event.target as Element).closest("#mentionPicker")) app.closeMention();
    if (!releasedFromDialog && !(event.target as Element).closest(".anchor, dialog")) app.closePanels();
  });
  let lastEscapeAt = -Infinity;
  // A panel that closes on Escape can count as the first press; the next one focuses.
  document.addEventListener("chat-overlay-escaped", () => { lastEscapeAt = performance.now(); });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.repeat && !event.defaultPrevented
        && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const overlay = Boolean(document.querySelector("dialog[open], .panel:not([hidden]), #mentionPicker:not([hidden])"))
        || roomRail.classList.contains("drawer-open") || !$("#readerPanel").hidden;
      const now = performance.now();
      if (overlay) lastEscapeAt = -Infinity;
      else if (now - lastEscapeAt <= 500) { lastEscapeAt = -Infinity; app.focusChatComposer({ force: true }); }
      else lastEscapeAt = now;
    }
    if (event.key === "Tab" && roomRail.classList.contains("drawer-open") && !document.querySelector("dialog[open]")) {
      const stops = [...roomRail.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")].filter((node) => node.getClientRects().length);
      const first = stops[0], last = stops.at(-1);
      if (!roomRail.contains(document.activeElement)) { event.preventDefault(); first?.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    if (event.key === "Escape" && roomRail.classList.contains("drawer-open") && !document.querySelector("dialog[open]")) { event.preventDefault(); closeRoomDrawer(); return; }
    if (event.key === "Escape" && app.mentionActive) app.closeMention();
    if (event.key === "Escape" && !$("#memberPanel").hidden) {
      app.closePanels();
      app.lastFocus?.focus();
    }
    if (event.key === "Escape" && !$("#roomOptions").hidden) {
      app.closePanels();
      $("#btnRoomOptions").focus();
    }
    const composer = $("#msgInput") as ComposerEditor | null;
    const composerEmpty = !!composer && event.target === composer && !composer.draftValue.trim();
    // An empty composer has no history to walk, so plain arrows switch rooms.
    const plainSwitch = composerEmpty && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if ((event.altKey || plainSwitch) && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      // Same switch as a rail row click on a joined room, in the order the rail renders.
      const joined = (app.state.availableRooms || []).filter((room) => app.state.rooms.has(room.id));
      const index = joined.findIndex((room) => room.id === app.state.room?.id);
      // The read-only announcements list must not eat room switching; editors,
      // confirmations, and prompts still do.
      const blocking = Array.from(document.querySelectorAll("dialog[open]")).some((dialog) => dialog.id !== "announcementsDialog");
      if (event.defaultPrevented || joined.length < 2 || index < 0 || blocking) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const nextRoom = joined[(index + step + joined.length) % joined.length];
      if (!nextRoom) return;
      if (app.switchRoom) app.switchRoom(nextRoom.id, step);
      else { app.activateRoom(nextRoom.id); app.animateRoomSwitch?.(step); }
    }
  });

  app.applyLocale();
  $<HTMLInputElement>("#inToken").value = LS.token;
  $<HTMLInputElement>("#inTokenChat").value = LS.token;
  void app.seedFromCache?.().finally(() => app.refreshRoomList());
  // A room created or dissolved elsewhere reaches this sidebar without a manual
  // refresh; the list replacement also prunes rooms that no longer exist.
  window.setInterval(() => { if (!document.hidden) void app.refreshRoomList?.(true); }, 30_000);
  if (!$("#joinView").hidden) $<HTMLInputElement>("#inRoomId").focus();
}

function saveAccessToken(button: HTMLElement, app: EventsApp) {
  const input = document.getElementById(button.dataset.tokenSave ?? "") as HTMLInputElement;
  input.value = app.setToken(input.value);
  const token = document.querySelector<HTMLInputElement>("#inToken");
  const chatToken = document.querySelector<HTMLInputElement>("#inTokenChat");
  if (token) token.value = LS.token;
  if (chatToken) chatToken.value = LS.token;
  let persistent = false;
  try { persistent = localStorage.getItem("chat.token") === LS.token; } catch { /* Memory fallback is tab-scoped. */ }
  app.flash(button, persistent ? "saved" : "savedMemory");
  if (LS.token) {
    app.hideJoinError();
    app.hideSendError();
    const tokenHint = document.getElementById("tokenHint");
    if (tokenHint) tokenHint.hidden = true;
  }
  // The key prompt is a one-time visit: a stored key gets out of the way again.
  if (LS.token) (document.getElementById("tokenBox") as HTMLDialogElement)?.close();
  void app.refreshRoomList();
  app.retryPendingAction();
}

function handleMessageKey(event: KeyboardEvent, app: EventsApp) {
  if (app.handleMentionKey(event, event.currentTarget as HTMLElement)) return;
  if (app.mentionActive && !event.isComposing && event.keyCode !== 229) {
    if (event.key === "ArrowDown") { event.preventDefault(); app.moveMention(1); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); app.moveMention(-1); return; }
    if (event.key === "Escape") { event.preventDefault(); app.closeMention(); return; }
    if (event.key === "Enter" || event.key === "Tab") {
      if (app.mention?.items.length) {
        event.preventDefault();
        const item = app.mention.items[app.mention.index];
        if (item) app.insertMention(item);
        return;
      }
      app.closeMention();
      if (event.key === "Tab") return;
    }
  }
  if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && (event.ctrlKey || (!event.shiftKey && !matchMedia("(pointer: coarse)").matches))) {
    event.preventDefault();
    void app.send();
  }
}
