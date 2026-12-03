import { LS } from "./state.js";
import type { App, ChatError } from "./app-types.js";
import { closeOnBackdrop } from "./panels.js";
import { waitForRefresh } from "./refresh-timing.js";

type ScheduleDraft = { type: string; at?: string; expression?: string; timezone?: string };
type ReminderSchedule = { type: string; at?: string; expression?: string; timezone?: string };
type Reminder = { id: string; text: string; schedule: ReminderSchedule; paused?: boolean; nextRunAt?: string };
type ReminderDraft = { type: string; at?: string; cron?: string; timezone?: string; text?: string };

export function initReminders(app: App) {
  const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const element = app.$<T>(selector);
    if (!element) throw new Error(`Missing element: ${selector}`);
    return element;
  };
  const surface = $<HTMLDialogElement>("#remindersDialog"), trigger = $("#btnReminders"), list = $("#reminderList");
  const dialog = $<HTMLDialogElement>("#reminderDialog"), newButton = $("#btnNewReminder");
  const heading = $("#reminderDialogHeading"), panelHeading = $("#reminderHeading"), submit = $<HTMLButtonElement>("#btnSubmitReminder");
  const chatView = $("#chatView");
  app.setText($("#reminderTemplateHint"), "reminderTemplateHint", { time: "{time}", initiator: "{initiator}", room: "{room}" });
  let reminders: Reminder[] = [], generation = 0, roomGeneration = 0, activeRoomId: string | undefined, editing: Reminder | null = null, createDraft: ReminderDraft | null = null, saving = false, saveToken = 0, baseline = "";
  let opener: HTMLElement | null = null, pendingReopen = false, restoreSurfaceFocus = true;
  const drafts = new Map<string, ReminderDraft>();
  const roomId = (): string | undefined => app.state.room?.id;
  const status = (text: string) => { $("#reminderStatus").textContent = text; };
  const refreshButton = $<HTMLButtonElement>("#btnRefreshReminders");
  // The token makes the newest refresh own the spinner; a stale answer cannot clear it.
  let busyToken = 0;
  const applyBusy = (busy: boolean) => {
    if (busy) { refreshButton.setAttribute("aria-busy", "true"); list.setAttribute("aria-busy", "true"); }
    else { refreshButton.removeAttribute("aria-busy"); list.removeAttribute("aria-busy"); }
  };
  const startBusy = () => { const token = ++busyToken; applyBusy(true); return token; };
  const endBusy = (token: number) => { if (token === busyToken) applyBusy(false); };
  const clearBusy = () => { busyToken++; applyBusy(false); };
  const formStatus = (text: string) => { $("#reminderDialogStatus").textContent = text; };
  function openDialog(reminder: Reminder | null = null) {
    // Opening an edit parks the create draft; the next New puts it back.
    if (reminder && createDraft === null) createDraft = formDraft();
    if (!reminder && createDraft !== null) { restoreDraft(createDraft); createDraft = null; }
    editing = reminder;
    heading.textContent = app.t(reminder ? "reminderEditHeading" : "reminderCreate");
    submit.textContent = app.t(reminder ? "reminderSave" : "reminderCreate");
    if (reminder) { delete heading.dataset.i18n; delete submit.dataset.i18n; }
    else { heading.dataset.i18n = "reminderCreate"; submit.dataset.i18n = "reminderCreate"; }
    if (reminder) restoreDraft(editDraft(reminder));
    formStatus("");
    baseline = formState();
    if (!dialog.open) dialog.showModal();
    $("#reminderText").focus();
  }
  const clearPane = () => {
    surface.classList.remove("is-pane");
    if (chatView.dataset.sidePane !== "reminders") return;
    delete chatView.dataset.sidePane;
    chatView.classList.remove("has-pane");
  };
  const showSurface = () => {
    if (app.panelPlacement("reminders") === "pane") {
      app.closeOtherPanelSurfaces?.("reminders");
      surface.classList.add("is-pane");
      chatView.classList.add("has-pane");
      chatView.dataset.sidePane = "reminders";
      if (!surface.open) surface.show();
    } else {
      clearPane();
      if (!surface.open) surface.showModal();
    }
  };
  const syncMode = () => {
    if (!surface.open || (app.panelPlacement("reminders") === "pane") === surface.classList.contains("is-pane")) return;
    pendingReopen = true;
    surface.close();
    showSurface();
    panelHeading.focus({ preventScroll: true });
  };
  const closeSurface = (focus = true) => {
    restoreSurfaceFocus = focus;
    clearBusy();
    if (surface.open) surface.close();
  };
  function openSurface() {
    if (!roomId()) return;
    if (app.panelPlacement("reminders") === "pane") app.closeDocPreview?.(false);
    if (surface.open) { panelHeading.focus(); return; }
    app.closePanels?.();
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active !== document.body && !active.closest("dialog") && !$("#roomOptions")?.contains(active)
      ? active : $("#btnRoomOptions");
    showSurface();
    panelHeading.focus();
    void load(roomId(), true);
  }
  const current = (id: string | undefined, context: number) => roomId() === id && roomGeneration === context;
  const invalidateLoads = () => { generation++; };
  const errorText = (error: unknown) => {
    const failure = error instanceof Error ? error as ChatError : null;
    return failure?.message || app.t("requestFailed", { status: failure?.status || "?" });
  };
  function formDraft(): ReminderDraft {
    return { type: $<HTMLSelectElement>("#reminderType").value, at: $<HTMLInputElement>("#reminderAt").value, cron: $<HTMLInputElement>("#reminderCron").value, timezone: $<HTMLInputElement>("#reminderTimezone").value, text: $<HTMLTextAreaElement>("#reminderText").value };
  }
  const formState = () => Array.from($<HTMLFormElement>("#reminderForm").querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"))
    .map((field) => field.value).join("\0");
  function restoreDraft(draft: ReminderDraft | null | undefined) {
    $<HTMLSelectElement>("#reminderType").value = draft?.type || "once"; $<HTMLInputElement>("#reminderAt").value = draft?.at || "";
    $<HTMLInputElement>("#reminderCron").value = draft?.cron || ""; $<HTMLInputElement>("#reminderTimezone").value = draft?.timezone || "";
    $<HTMLTextAreaElement>("#reminderText").value = draft?.text || ""; $<HTMLSelectElement>("#reminderType").dispatchEvent(new Event("change"));
  }
  // datetime-local has no zone; format the stored instant in its own zone so saving reproduces it.
  function inputValue(iso: string | undefined, timezone: string) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(iso ?? "")).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  }
  function editDraft(reminder: Reminder): ReminderDraft {
    const timezone = reminder.schedule.timezone || "UTC";
    return reminder.schedule.type === "once"
      ? { type: "once", at: inputValue(reminder.schedule.at, timezone), timezone, text: reminder.text }
      : { type: "cron", cron: reminder.schedule.expression, timezone, text: reminder.text };
  }
  function formatTime(value: string | undefined, timezone?: string) {
    const effectiveZone = timezone || "UTC";
    const formatted = new Intl.DateTimeFormat(undefined, { timeZone: effectiveZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value ?? ""));
    return `${formatted} · ${effectiveZone}`;
  }
  function render() {
    list.textContent = "";
    if (!reminders.length) { status(app.t("reminderEmpty")); return; }
    status("");
    for (const reminder of reminders) {
      const row = document.createElement("li"), text = document.createElement("p"), detail = document.createElement("p");
      text.textContent = String(reminder.text).replace(/<at>([\s\S]*?)<\/at>/g, "$1"); detail.className = "hint";
      const timezone = reminder.schedule.timezone;
      const schedule = reminder.schedule.type === "once" ? formatTime(reminder.schedule.at, timezone) : `${reminder.schedule.expression} · ${timezone}`;
      const next = reminder.schedule.type === "cron" && reminder.nextRunAt ? ` · ${app.t("reminderNext", { time: formatTime(reminder.nextRunAt, timezone) })}` : "";
      detail.textContent = `${schedule}${reminder.paused ? ` · ${app.t("reminderPaused")}` : next}`;
      const edit = document.createElement("button"); edit.type = "button"; edit.className = "btn ghost small"; edit.textContent = app.t("reminderEdit");
      edit.setAttribute("aria-label", `${edit.textContent}: ${text.textContent.slice(0, 80)}`);
      edit.addEventListener("click", () => openDialog(reminder));
      const toggle = document.createElement("button"); toggle.type = "button"; toggle.className = "btn ghost small"; toggle.textContent = app.t(reminder.paused ? "reminderResume" : "reminderPause");
      toggle.setAttribute("aria-label", `${toggle.textContent}: ${text.textContent.slice(0, 80)}`);
      toggle.addEventListener("click", () => void update(reminder, !reminder.paused));
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "btn ghost small danger-text"; remove.textContent = app.t("reminderDelete");
      remove.setAttribute("aria-label", `${remove.textContent}: ${text.textContent.slice(0, 80)}`);
      remove.addEventListener("click", async () => { if (await app.confirmAction(app.t("reminderDeleteConfirm"))) void erase(reminder); });
      row.classList.toggle("is-disabled", Boolean(reminder.paused));
      row.append(text, detail, edit, toggle, remove); list.append(row);
    }
  }
  async function load(id: string | undefined = roomId(), timed = false) {
    if (!id) return;
    const request = ++generation, context = roomGeneration, started = performance.now();
    status(app.t("reminderLoading"));
    const token = timed ? startBusy() : 0;
    try {
      const query = new URLSearchParams({ sessionID: LS.sessionID });
      const result = await app.api(`/rooms/${encodeURIComponent(id)}/reminders?${query}`) as { reminders?: Reminder[] };
      // Hold the loading line for a beat so a fast answer cannot flash the old rows.
      if (timed) await waitForRefresh(started);
      if (!current(id, context) || generation !== request) return;
      reminders = Array.isArray(result.reminders) ? result.reminders : []; render();
    } catch (error) {
      if (current(id, context) && generation === request) status(errorText(error));
    } finally {
      if (token) endBusy(token);
    }
  }
  function validCron(expression: string) {
    return expression.trim().split(/\s+/).length === 5;
  }
  function validZone(value: string) {
    if (!value) return true;
    try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; } catch { return false; }
  }
  async function update(reminder: Reminder, paused: boolean) {
    const id = roomId(), context = roomGeneration;
    if (!id) return;
    try {
      await app.api(`/rooms/${encodeURIComponent(id)}/reminders/${encodeURIComponent(reminder.id)}`, { method: "PATCH", body: JSON.stringify({ sessionID: LS.sessionID, paused }) });
      if (current(id, context)) { invalidateLoads(); reminders = reminders.map((item) => item.id === reminder.id ? { ...item, paused } : item); render(); status(app.t("reminderUpdated")); await load(id); }
    } catch (error) { if (current(id, context)) { invalidateLoads(); status(errorText(error)); } }
  }
  async function erase(reminder: Reminder) {
    const id = roomId(), context = roomGeneration;
    if (!id) return;
    try {
      await app.api(`/rooms/${encodeURIComponent(id)}/reminders/${encodeURIComponent(reminder.id)}`, { method: "DELETE", body: JSON.stringify({ sessionID: LS.sessionID }) });
      if (current(id, context)) { invalidateLoads(); reminders = reminders.filter((entry) => entry.id !== reminder.id); render(); status(app.t("reminderDeleted")); }
    } catch (error) { if (current(id, context)) { invalidateLoads(); status(errorText(error)); } }
  }
  const type = $<HTMLSelectElement>("#reminderType"), date = $<HTMLInputElement>("#reminderAt"), cron = $<HTMLInputElement>("#reminderCron");
  type.addEventListener("change", () => {
    const once = type.value === "once";
    $("#reminderOnceField").hidden = !once; $("#reminderCronFields").hidden = once;
    date.required = once; cron.required = !once;
  });
  $("#reminderForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = roomId(), context = roomGeneration, zone = $<HTMLInputElement>("#reminderTimezone").value.trim(), text = $<HTMLTextAreaElement>("#reminderText").value.trim();
    const schedule: ScheduleDraft = type.value === "once"
      ? { type: "once", at: `${date.value}:00`, ...(zone ? { timezone: zone } : {}) }
      : { type: "cron", expression: cron.value.trim(), ...(zone ? { timezone: zone } : {}) };
    if (!id || !text || text.length > 2000 || !validZone(zone) || type.value === "once" && !date.value || type.value === "cron" && !validCron(schedule.expression || "")) return formStatus(app.t("reminderInvalid"));
    if (saving) return;
    saving = true; submit.disabled = true;
    const token = ++saveToken;
    // Keep the stored schedule when only the text changed, so a fired one-time reminder stays editable.
    try {
      const editingId = editing?.id;
      const editingSchedule = editing?.schedule;
      const sameSchedule = editingSchedule ? editingSchedule.type === type.value
        && (type.value === "once" ? inputValue(editingSchedule.at, zone || "UTC") === date.value : editingSchedule.expression === schedule.expression)
        && (editingSchedule.timezone || "UTC") === (zone || "UTC") : false;
      const result = await app.api(`/rooms/${encodeURIComponent(id)}/reminders${editingId ? `/${encodeURIComponent(editingId)}` : ""}`, { method: editingId ? "PATCH" : "POST", body: JSON.stringify({ sessionID: LS.sessionID, text, ...(sameSchedule ? {} : { schedule }) }) }) as { reminder: Reminder };
      if (current(id, context)) {
        invalidateLoads();
        reminders = editingId ? reminders.map((item) => item.id === editingId ? result.reminder : item) : [...reminders.filter((item) => item.id !== result.reminder.id), result.reminder];
        render(); status(app.t(editingId ? "reminderUpdated" : "reminderCreated")); editing = null; dialog.close();
      }
    } catch (error) { if (current(id, context)) { invalidateLoads(); formStatus(errorText(error)); } }
    finally { if (token === saveToken) { saving = false; submit.disabled = false; } }
  });
  $("#btnRefreshReminders").addEventListener("click", () => void load(roomId(), true));
  newButton.addEventListener("click", () => openDialog());
  $("#btnCloseReminder").addEventListener("click", () => dialog.close());
  $("#btnCancelReminder").addEventListener("click", () => dialog.close());
  // A backdrop click closes only an untouched editor; a draft, create or edit, and
  // a save in flight stay open for the explicit Close/Cancel path.
  closeOnBackdrop(dialog, () => {
    if (saving || formState() !== baseline) return;
    dialog.close();
  });
  dialog.addEventListener("close", () => { editing = null; });
  trigger.addEventListener("click", () => { app.closePanels(); openSurface(); });
  $("#btnCloseReminders").addEventListener("click", () => closeSurface());
  // The reminder list is a list, so a backdrop click closes it; the editor stays.
  closeOnBackdrop(surface, () => closeSurface());
  surface.addEventListener("cancel", (event) => { event.preventDefault(); closeSurface(); });
  surface.addEventListener("close", () => {
    if (pendingReopen) { pendingReopen = false; return; }
    clearBusy();
    clearPane();
    const focus = restoreSurfaceFocus;
    restoreSurfaceFocus = true;
    const target = opener;
    opener = null;
    if (focus && target?.isConnected) target.focus({ preventScroll: true });
  });
  app.registerPanelSurface?.("reminders", { element: surface, close: (restore = false) => closeSurface(restore) });
  app.watchPanel?.("reminders", syncMode);
  const closePanels = app.closePanels;
  app.closePanels = () => { closePanels(); if (dialog.open) dialog.close(); };
  document.addEventListener("chat-room-activated", (event) => {
    clearBusy();
    if (activeRoomId) drafts.set(activeRoomId, createDraft ?? formDraft());
    if (dialog.open) dialog.close();
    if (surface.open && !surface.classList.contains("is-pane")) closeSurface(false);
    formStatus("");
    editing = null; createDraft = null; saving = false; saveToken++; submit.disabled = false;
    activeRoomId = (event as CustomEvent<string>).detail; restoreDraft(drafts.get(activeRoomId));
    roomGeneration++; generation++; reminders = []; render(); void load(activeRoomId);
  });
}
