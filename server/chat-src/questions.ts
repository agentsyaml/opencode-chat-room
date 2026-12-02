import { LS, LOADED_MESSAGE_LIMIT } from "./state.js";
import { autoMentionDraft, installEditor } from "./editor.js";
import { copyTextToClipboard, renderMarkdown } from "./markdown.js";
import { waitForRefresh } from "./refresh-timing.js";
import type { App, Message } from "./app-types.js";

// installEditor() defines these on the element it wraps.
type QuestionEditor = HTMLDivElement & {
  isKnownMention: (name: string) => boolean;
  mentionLabel: (name: string) => string;
  draftValue: string;
  value: string;
  setCaret: (offset: number) => void;
};

interface Question {
  id: string;
  text: string;
  senderId: string;
  senderSessionID?: string;
}

interface AnswerResult {
  answer?: Message;
  questionID?: string;
}

const statusOf = (error: unknown) => error instanceof Error && "status" in error ? error.status : undefined;

export function initQuestions(app: App) {
  const $ = app.$,
    pending = new Map<string, Question[]>(),
    selected = new Map<string, string>(),
    drafts = new Map<string, string>(),
    submitting = new Set<string>(),
    unsupported = new Set<string>();
  const itemsFor = (roomId?: string) => (roomId ? pending.get(roomId) : undefined) || [];
  let request = 0, timedLoads = 0, busyToken = 0;
  const panel = $("#questionPanel")!, trigger = $("#btnQuestions")!, list = $("#questionList")!, status = $("#questionStatus")!, refresh = $<HTMLButtonElement>("#btnRefreshQuestions")!;
  // The newest refresh owns the button spinner, so a stale answer cannot hide a newer load.
  const startBusy = () => { const token = ++busyToken; refresh.setAttribute("aria-busy", "true"); list.setAttribute("aria-busy", "true"); return token; };
  const endBusy = (token: number) => { if (token !== busyToken) return; refresh.removeAttribute("aria-busy"); list.removeAttribute("aria-busy"); };
  const clearBusy = () => { busyToken++; refresh.removeAttribute("aria-busy"); list.removeAttribute("aria-busy"); };
  // Undefined until the server list for this room has loaded; callers must not
  // treat that as "no open questions".
  app.unansweredQuestionIds = (roomId = app.state.room?.id) => roomId && pending.has(roomId)
    ? new Set(itemsFor(roomId).map((item) => item.id)) : undefined;

  const renderMessage = app.renderMessage;
  app.renderMessage = (message, live) => {
    const row = renderMessage(message, live);
    if (message.isQuestion) {
      row.classList.add("question-message");
      const mark = document.createElement("span");
      mark.className = "question-mark";
      mark.textContent = app.t("questionLabel");
      mark.setAttribute("aria-label", app.t("questionLabel"));
      row.querySelector(".msg-meta")?.append(mark);
    }
    return row;
  };

  function renderBadge(count: number) {
    const value = Math.max(0, Number(count) || 0);
    $("#questionBadge")!.textContent = value > 99 ? "99+" : String(value);
    $("#questionBadge")!.hidden = !value;
    trigger.setAttribute("aria-label", `${app.t("questions")}: ${value}`);
  }
  app.updateQuestionBadge = renderBadge;

  function render(roomId: string) {
    const items = itemsFor(roomId);
    const entry = app.state.rooms.get(roomId);
    // Keep the room's question-mark badge in sync with the loaded question list.
    if (entry && pending.has(roomId) && Number(entry.room.openQuestions) !== items.length) {
      entry.room.openQuestions = items.length;
      app.renderRoomOptions($("#roomList")!, app.state.availableRooms || []);
      app.renderRoomOptions($("#roomListChat")!, app.state.availableRooms || []);
      if (app.state.room?.id === roomId) app.renderHead();
    }
    const active = app.state.room?.id === roomId;
    if (active) {
      const signature = `${roomId}\0${app.locale}\0${selected.get(roomId) || ""}\0${items.map((question) => `${question.id}\0${question.text}`).join("\u0001")}`;
      if (list.dataset.signature === signature) { renderReply(roomId); return; }
      const hadItems = Boolean(list.querySelector(".question-item"));
      list.dataset.signature = signature;
      renderBadge(items.length);
      list.textContent = "";
      for (const question of items) {
        const item = document.createElement("li"), card = document.createElement("article"), select = document.createElement("button"), body = document.createElement("div");
        card.className = `question-item${selected.get(roomId) === question.id ? " selected" : ""}`;
        card.dataset.questionId = question.id;
        select.type = "button"; select.className = "question-select"; select.textContent = app.t("selectQuestion");
        select.setAttribute("aria-pressed", String(selected.get(roomId) === question.id));
        body.className = "question-item-body";
        renderMarkdown(body, question.text, app);
        card.append(body, select);
        item.append(card);
        list.append(item);
      }
      status.hidden = items.length > 0 || status.dataset.error === "true";
      if (!items.length && status.dataset.error !== "true") app.setText(status, "questionsEmpty");
      // The panel exists to work through open questions; close it once the last one is answered,
      // and keep the caret in the composer where the answer button used to be.
      if (!items.length && hadItems && !panel.hidden && app.state.room?.id === roomId) {
        app.closePanels();
        if (!matchMedia("(max-width: 760px)").matches && !document.querySelector("dialog[open]")) $("#msgInput")!.focus({ preventScroll: true });
      }
      renderReply(roomId);
    }
  }

  function renderReply(roomId: string) {
    const box = $("#questionReply")!, question = itemsFor(roomId).find((item) => item.id === selected.get(roomId));
    if (question && box.dataset.roomId === roomId && box.dataset.questionId === question.id) {
      const key = `${roomId}\0${question.id}`,
        input = box.querySelector<QuestionEditor>("[contenteditable]")!,
        send = box.querySelector<HTMLButtonElement>("button[type=submit]")!,
        copy = box.querySelector<HTMLElement>(".question-copy")!,
        feedback = box.querySelector<HTMLElement>(".question-copy-feedback")!;
      box.hidden = false;
      copy.textContent = app.t("copyQuestion"); send.textContent = app.t("sendAnswer"); input.setAttribute("aria-placeholder", app.t("answerPlaceholder"));
      if (feedback.dataset.copyState) feedback.textContent = app.t(feedback.dataset.copyState);
      if (input && send) {
        send.disabled = !input.value.trim() || input.value.length > 5000 || submitting.has(key);
        if (input.value.length > 5000) { app.setText(status, "answerTooLong"); status.hidden = false; status.dataset.tooLong = "true"; }
      }
      return;
    }
    box.textContent = "";
    box.dataset.roomId = question ? roomId : "";
    box.dataset.questionId = question?.id || "";
    box.hidden = !question;
    if (!question) return;
    const copy = document.createElement("button"), feedback = document.createElement("p"), form = document.createElement("form"), input = document.createElement("div") as QuestionEditor, send = document.createElement("button");
    copy.type = "button"; copy.className = "btn ghost small question-copy"; copy.textContent = app.t("copyQuestion");
    feedback.className = "question-copy-feedback"; feedback.setAttribute("role", "status"); feedback.setAttribute("aria-live", "polite");
    copy.addEventListener("click", async () => {
      feedback.dataset.copyState = await copyTextToClipboard(question.text, true) ? "questionCopied" : "questionCopyFailed";
      feedback.textContent = app.t(feedback.dataset.copyState);
    });
    form.className = "question-reply-form";
    input.className = "input";
    input.setAttribute("role", "textbox"); input.setAttribute("aria-multiline", "true");
    input.setAttribute("contenteditable", "true"); input.classList.add("message-editor");
    input.setAttribute("aria-autocomplete", "list"); input.setAttribute("aria-controls", "mentionPicker"); input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-placeholder", app.t("answerPlaceholder"));
    input.setAttribute("aria-label", app.t("answerPlaceholder"));
    installEditor(input);
    input.isKnownMention = (name) => app.mentionExists(name);
    input.mentionLabel = (name) => name === "all" ? app.t("allMembers") : name;
    const key = `${roomId}\0${question.id}`;
    input.draftValue = drafts.get(key) ?? questionAuthorMention(question, roomId, app);
    input.dataset.empty = input.value ? "false" : "true";
    send.type = "submit";
    send.className = "btn primary small";
    send.textContent = app.t("sendAnswer");
    send.disabled = !input.value.trim() || input.value.length > 5000 || submitting.has(key);
    input.addEventListener("input", (event) => {
      input.dataset.empty = input.value ? "false" : "true";
      drafts.set(`${roomId}\0${question.id}`, input.draftValue);
      if (!(event as InputEvent).isComposing) app.recomputeMention(input);
      send.disabled = !input.value.trim() || input.value.length > 5000 || submitting.has(key);
      if (input.value.length > 5000) { app.setText(status, "answerTooLong"); status.hidden = false; status.dataset.tooLong = "true"; }
      else if (status.dataset.tooLong) { delete status.dataset.tooLong; status.hidden = true; status.textContent = ""; }
    });
    input.addEventListener("compositionend", () => app.recomputeMention(input));
    input.addEventListener("keydown", (event) => {
      if (app.handleMentionKey(event, input)) return;
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); form.requestSubmit(); }
    });
    input.addEventListener("keyup", (event) => { if (!event.isComposing && /^(ArrowLeft|ArrowRight|Home|End)$/.test(event.key)) app.recomputeMention(input); });
    input.addEventListener("click", () => app.recomputeMention(input));
    input.addEventListener("blur", () => { if (app.mention?.editor === input) app.closeMention(); });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void answer(roomId, question.id, input.value.trim(), send);
    });
    form.append(input, send);
    box.append(copy, feedback, form);
    input.setCaret(input.value.length);
  }

  function questionAuthorMention(question: Question, roomId: string, app: App) {
    const members = app.state.memberSessions.get(roomId) || [];
    const author = question.senderSessionID
      ? members.filter((member) => member.sessionID === question.senderSessionID)
      : members.filter((member) => member.name === question.senderId);
    const only = author.length === 1 ? author[0] : undefined;
    if (!only || members.filter((member) => member.name === only.name).length !== 1 || only.sessionID === LS.sessionID || only.name === "all") return "";
    return autoMentionDraft(only.name);
  }

  async function load(roomId = app.state.room?.id, timed = false) {
    if (!roomId) return;
    const id = ++request, started = performance.now();
    let token = 0;
    if (timed) { timedLoads++; token = startBusy(); }
    try {
      if (unsupported.has(roomId)) {
        const member = await roomMembership(roomId);
        if (id !== request || app.state.room?.id !== roomId) return;
        if (member === false) await app.removeJoinedRoom(roomId, { reason: true });
        else if (member === true) showUnavailable();
        else showFailed();
        return;
      }
      if (app.state.room?.id === roomId && !pending.has(roomId)) {
        app.setText(status, "questionsLoading");
        status.hidden = false;
      }
      try {
        const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/questions`) as { questions?: Question[] };
        // Keep the loading line up long enough to read, then repaint the list once.
        if (timed) await waitForRefresh(started);
        if (id !== request || app.state.room?.id !== roomId || !Array.isArray(result.questions)) return;
        pending.set(roomId, result.questions);
        status.dataset.error = "false";
        // render() skips identical lists, so the empty state must survive that early return.
        status.hidden = result.questions.length > 0;
        render(roomId);
      } catch (error) {
        if (id !== request || app.state.room?.id !== roomId) return;
        if (statusOf(error) === 404) {
          const member = await roomMembership(roomId);
          if (id !== request || app.state.room?.id !== roomId) return;
          if (member === false) await app.removeJoinedRoom(roomId, { reason: true });
          else if (member === true) { unsupported.add(roomId); showUnavailable(); }
          else showFailed();
          return;
        }
        if (statusOf(error) === 401) app.openChatSettings();
        showFailed();
        render(roomId);
      }
    } finally {
      if (timed) { timedLoads--; endBusy(token); }
    }
  }

  async function roomMembership(roomId: string) {
    const query = new URLSearchParams({ sessionID: LS.sessionID, roomId, timeout: "0" });
    try { const result = await app.api(`/inbox?${query}`) as { member?: boolean }; return typeof result.member === "boolean" ? result.member : null; }
    catch { return null; }
  }
  function showUnavailable() { status.dataset.error = "true"; app.setText(status, "questionsUnsupported"); status.hidden = false; }
  function showFailed() { status.dataset.error = "true"; app.setText(status, "questionsFailed"); status.hidden = false; }

  app.answerQuestionFromReply = async (roomId, questionId, text): Promise<void> => {
    if (text.length > 5000) throw Object.assign(new Error(app.t("answerTooLong")), { status: 413 });
    try {
      const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/questions/${encodeURIComponent(questionId)}/answers`, {
        method: "POST", body: JSON.stringify({ sessionID: LS.sessionID, text }),
      }) as AnswerResult;
      applyAnswer(roomId, questionId, result);
    } catch (error) {
      if (statusOf(error) === 409 || statusOf(error) === 404) await load(roomId);
      throw error;
    }
  };

  async function answer(roomId: string, questionId: string, text: string, button: HTMLButtonElement) {
    const key = `${roomId}\0${questionId}`;
    if (!text || submitting.has(key)) return;
    if (text.length > 5000) { app.setText(status, "answerTooLong"); status.hidden = false; return; }
    submitting.add(key);
    button.disabled = true;
    renderReply(roomId);
    try {
      const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/questions/${encodeURIComponent(questionId)}/answers`, {
        method: "POST", body: JSON.stringify({ sessionID: LS.sessionID, text }),
      }) as AnswerResult;
      applyAnswer(roomId, questionId, result);
      void load(roomId);
    } catch (error) {
      if (statusOf(error) === 409 || statusOf(error) === 404) {
        await load(roomId);
        if (statusOf(error) === 409 && app.state.room?.id === roomId && !itemsFor(roomId).some((item) => item.id === questionId)) {
          if (selected.get(roomId) === questionId) selected.delete(roomId);
          drafts.delete(`${roomId}\0${questionId}`);
          app.setText(status, "questionAlreadyAnswered");
          status.dataset.error = "true";
          status.hidden = false;
          render(roomId);
        }
      } else if (statusOf(error) === 401 && app.state.room?.id === roomId) {
        app.openChatSettings();
        app.showSendError("sendAuth");
      } else if (app.state.room?.id === roomId) {
        app.setText(status, "answerFailed");
        status.hidden = false;
      }
    } finally {
      submitting.delete(key);
      if (app.state.room?.id === roomId) renderReply(roomId);
    }
  }

  function applyAnswer(roomId: string, questionId: string, result: AnswerResult) {
    const entry = app.state.rooms.get(roomId), answer = result.answer;
    if (entry && answer) {
      const question = entry.room.messages.find((item) => item.id === questionId);
      if (question) question.answeredByMessageID = answer.id;
    }
    if (entry && answer && !entry.room.messages.some((item) => item.id === answer.id)) {
      entry.room.messages.push({ ...answer, roomId }); entry.room.messages.sort((a, b) => a.createdAt - b.createdAt);
      if (entry.room.messages.length > LOADED_MESSAGE_LIMIT) entry.room.messages.splice(0, entry.room.messages.length - LOADED_MESSAGE_LIMIT);
      if (app.state.room?.id === roomId) app.renderMessages(true);
    }
    pending.set(roomId, itemsFor(roomId).filter((item) => item.id !== (result.questionID || questionId)));
    if (selected.get(roomId) === questionId) selected.delete(roomId);
    drafts.delete(`${roomId}\0${questionId}`);
    if (app.state.room?.id === roomId) render(roomId);
  }

  trigger.addEventListener("click", () => {
    const open = panel.hidden;
    app.closePanels();
    panel.hidden = !open;
    trigger.setAttribute("aria-expanded", String(open));
    if (open) {
      void load(app.state.room?.id, true);
      $("#questionHeading")!.focus();
    }
  });
  $("#btnRefreshQuestions")!.addEventListener("click", () => void load(app.state.room?.id, true));
  list.addEventListener("click", (event) => {
    event.stopPropagation();
    const target = event.target instanceof Element ? event.target : null;
    const card = target?.closest<HTMLElement>(".question-item[data-question-id]"), select = target?.closest(".question-select");
    if (!card || (!select && target?.closest("a, button, input, textarea, select, [contenteditable=true]")) || !app.state.room) return;
    selected.set(app.state.room.id, card.dataset.questionId!);
    render(app.state.room.id);
    $("#questionReply [contenteditable]")?.focus();
  });

  const closePanels = app.closePanels;
  app.closePanels = () => {
    closePanels();
    clearBusy();
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  };
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      app.closePanels();
      trigger.focus();
    }
  });
  const activateRoom = app.activateRoom;
  app.activateRoom = (roomId, preserveRoomListGeneration = false) => {
    activateRoom(roomId, preserveRoomListGeneration);
    clearBusy();
    // Error and too-long banners belong to the room that produced them.
    delete status.dataset.error;
    delete status.dataset.tooLong;
    status.hidden = true;
    status.textContent = "";
    void load(roomId);
  };
  const applyLocale = app.applyLocale;
  app.applyLocale = () => {
    applyLocale();
    if (app.state.room) render(app.state.room.id);
  };
  // A passive tick never competes with a user refresh that is already loading.
  setInterval(() => { if (app.state.room && !panel.hidden && !timedLoads) void load(); }, 5000);
}
