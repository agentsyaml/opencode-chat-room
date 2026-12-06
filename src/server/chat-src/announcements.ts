import type { App, ChatError } from "./app-types.js";
import { LS } from "./state.js";
import { closeOnBackdrop } from "./panels.js";
import { waitForRefresh } from "./refresh-timing.js";

interface AnnouncementEntry { name: string; content?: string; updatedAt?: number }
interface AnnouncementDraft { name: string; content: string }
interface EditorSnapshot { selected: string; revision: number; name: string; content: string }
interface AnnouncementList { announcements?: AnnouncementEntry[] }
interface AnnouncementSaved { announcement: AnnouncementEntry }

export function initAnnouncements(app: App) {
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) => {
    const node = app.$<T>(selector);
    if (!node) throw new Error(`Missing ${selector}`);
    return node;
  };
  const drafts = new Map<string, AnnouncementDraft>();
  const surface = $<HTMLDialogElement>("#announcementsDialog"), trigger = $<HTMLButtonElement>("#btnAnnouncements"), list = $("#announcementList");
  const dialog = $<HTMLDialogElement>("#announcementDialog"), heading = $("#announcementDialogHeading");
  const panelHeading = $("#announcementHeading"), chatView = $("#chatView");
  let items: AnnouncementEntry[] = [], selected = "", generation = 0, roomGeneration = 0, editorRevision = 0, saveToken = 0;
  let editorDirty = false;
  let opener: HTMLElement | null = null, pendingReopen = false, restoreSurfaceFocus = true;
  const key = (id: string, name = selected) => `${id}\0${name ? `item\0${name}` : "new"}`;
  const roomId = () => app.state.room?.id;
  const currentRoom = (id: string | undefined, request: number) => roomId() === id && roomGeneration === request;
  const draft = (id: string, name = selected) => drafts.get(key(id, name));
  function storeDraft(id = roomId(), name = selected) {
    if (id) drafts.set(key(id, name), { name: name || $<HTMLInputElement>("#announcementName").value, content: $<HTMLTextAreaElement>("#announcementContent").value });
  }
  function editorSnapshot(): EditorSnapshot {
    return { selected, revision: editorRevision, name: $<HTMLInputElement>("#announcementName").value, content: $<HTMLTextAreaElement>("#announcementContent").value };
  }
  const editorMatches = (snapshot: EditorSnapshot) => selected === snapshot.selected && editorRevision === snapshot.revision;
  function clearDraftIfUnchanged(id: string, name: string, snapshot: EditorSnapshot) {
    const saved = draft(id, name);
    if (saved?.name === snapshot.name && saved.content === snapshot.content) drafts.delete(key(id, name));
  }
  function status(text: string) { $("#announcementStatus").textContent = text; }
  function formStatus(text: string) { $("#announcementDialogStatus").textContent = text; }
  // Show motion without touching the rows, so a fast refresh never collapses the list.
  const setLoading = (loading: boolean) => {
    const line = $("#announcementStatus");
    if (!loading && line.classList.contains("is-loading")) line.textContent = "";
    line.classList.toggle("is-loading", loading);
    if (loading) list.setAttribute("aria-busy", "true"); else list.removeAttribute("aria-busy");
  };
  function count() { $("#announcementCount").textContent = app.t("announcementCount", { count: Array.from($<HTMLTextAreaElement>("#announcementContent").value).length }); }
  const clearPane = () => {
    surface.classList.remove("is-pane");
    if (chatView.dataset.sidePane !== "announcements") return;
    delete chatView.dataset.sidePane;
    chatView.classList.remove("has-pane");
  };
  const showSurface = () => {
    if (app.panelPlacement("announcements") === "pane") {
      app.closeOtherPanelSurfaces?.("announcements");
      surface.classList.add("is-pane");
      chatView.classList.add("has-pane");
      chatView.dataset.sidePane = "announcements";
      if (!surface.open) surface.show();
    } else {
      clearPane();
      if (!surface.open) surface.showModal();
    }
  };
  const syncMode = () => {
    if (!surface.open || (app.panelPlacement("announcements") === "pane") === surface.classList.contains("is-pane")) return;
    pendingReopen = true;
    surface.close();
    showSurface();
    panelHeading.focus({ preventScroll: true });
  };
  const closeSurface = (focus = true) => {
    restoreSurfaceFocus = focus;
    if (surface.open) surface.close();
  };
  // This Escape closed the panel, so it can be the first press; defer past the dispatch.
  const noteEscapeClose = () => queueMicrotask(() => document.dispatchEvent(new CustomEvent("chat-overlay-escaped")));
  function openSurface() {
    const id = roomId();
    if (!id) return;
    if (app.panelPlacement("announcements") === "pane") app.closeDocPreview?.(false);
    if (surface.open) { panelHeading.focus(); return; }
    app.closePanels?.();
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active !== document.body && !active.closest("dialog") && !$("#roomOptions")?.contains(active)
      ? active : $("#btnRoomOptions");
    showSurface();
    panelHeading.focus();
    void load(id);
  }
  function updateSelection() {
    for (const button of Array.from(list.querySelectorAll("button"))) {
      if (button.textContent === selected) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }
  // One atomic commit: the old rows survive until the new set replaces them together.
  function render() {
    const fragment = document.createDocumentFragment();
    for (const entry of items) {
      const li = document.createElement("li"), button = document.createElement("button");
      button.type = "button"; button.textContent = entry.name; button.setAttribute("aria-haspopup", "dialog");
      button.addEventListener("click", (event) => { event.stopPropagation(); openEditor(entry); });
      li.append(button); fragment.append(li);
    }
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
      ? document.activeElement.textContent : "";
    list.replaceChildren(fragment);
    updateSelection();
    if (focused) Array.from(list.querySelectorAll("button")).find((button) => button.textContent === focused)?.focus({ preventScroll: true });
    if (!items.length) status(app.t("announcementEmpty"));
  }
  function select(entry: AnnouncementEntry | null) {
    const id = roomId(); if (!id) return;
    const next = entry?.name || "";
    if (next !== selected) editorRevision++;
    selected = next;
    const name = $<HTMLInputElement>("#announcementName"), content = $<HTMLTextAreaElement>("#announcementContent");
    name.value = selected; name.readOnly = Boolean(selected);
    const saved = draft(id);
    name.value = selected || saved?.name || "";
    content.value = saved?.content ?? entry?.content ?? "";
    $("#btnDeleteAnnouncement").hidden = !selected;
    updateSelection(); count();
  }
  function openEditor(entry: AnnouncementEntry | null) {
    select(entry);
    editorDirty = false;
    if (entry) { delete heading.dataset.i18n; heading.textContent = entry.name; }
    else { heading.dataset.i18n = "announcementNew"; heading.textContent = app.t("announcementNew"); }
    formStatus("");
    if (!dialog.open) dialog.showModal();
    $(entry ? "#announcementContent" : "#announcementName").focus();
  }
  async function load(id = roomId()) {
    if (!id) return;
    const request = ++generation, context = roomGeneration;
    status(app.t("announcementLoading"));
    setLoading(true);
    const started = performance.now();
    let result: AnnouncementList | null = null, failure: ChatError | null = null;
    try { result = await app.api(`/rooms/${encodeURIComponent(id)}/announcements`) as AnnouncementList; }
    catch (error) { failure = error as ChatError; }
    if (failure?.status !== 401) await waitForRefresh(started);
    if (roomId() !== id || context !== roomGeneration || generation !== request) return;
    setLoading(false);
    if (failure) {
      status(app.t("announcementLoadFailed"));
      if (failure.status === 401) app.openChatSettings();
      return;
    }
    items = Array.isArray(result?.announcements) ? result.announcements : [];
    const chosen = items.find((item) => item.name === selected);
    if (!chosen) {
      const stale = selected && draft(id, selected);
      if (stale) {
        drafts.set(key(id, ""), { ...stale, name: $<HTMLInputElement>("#announcementName").value.trim() || stale.name });
        drafts.delete(key(id, selected));
      }
      select(null);
    } else select(chosen);
    render();
    if (items.length) status("");
  }
  $<HTMLTextAreaElement>("#announcementContent").addEventListener("input", () => {
    editorDirty = true; editorRevision++; count(); storeDraft();
  });
  $<HTMLInputElement>("#announcementName").addEventListener("input", () => {
    editorDirty = true; editorRevision++; storeDraft();
  });
  $("#announcementForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = roomId(), name = $<HTMLInputElement>("#announcementName").value.trim(), content = $<HTMLTextAreaElement>("#announcementContent").value;
    if (!id || !name || Array.from(name).length > 64 || Array.from(content).length > 5000) return formStatus(app.t("announcementInvalid"));
    if (!selected && items.some((item) => item.name === name)) return formStatus(app.t("announcementDuplicate"));
    const context = roomGeneration, captured = editorSnapshot(), draftName = selected, button = $<HTMLButtonElement>("#btnSaveAnnouncement"), token = ++saveToken;
    storeDraft(id, draftName); button.disabled = true;
    try {
      const result = await app.api(`/rooms/${encodeURIComponent(id)}/announcements/${encodeURIComponent(name)}`, {
        method: "PUT", body: JSON.stringify({ sessionID: LS.sessionID, content }),
      }) as AnnouncementSaved;
      if (currentRoom(id, context)) {
        generation++; setLoading(false); items = [...items.filter((item) => item.name !== name), result.announcement]; render();
        clearDraftIfUnchanged(id, draftName, captured);
        if (editorMatches(captured)) { select(result.announcement); status(app.t("announcementSaved")); formStatus(""); dialog.close(); }
        else if (!selected) {
          // Keep editing the newer draft under the name the create just reserved.
          drafts.delete(key(id, draftName));
          selected = result.announcement.name;
          heading.textContent = selected; delete heading.dataset.i18n;
          $<HTMLInputElement>("#announcementName").value = selected; $<HTMLInputElement>("#announcementName").readOnly = true;
          $("#btnDeleteAnnouncement").hidden = false;
          drafts.set(key(id, selected), { name: selected, content: $<HTMLTextAreaElement>("#announcementContent").value });
          render();
        }
      }
    } catch (error) {
      const failure = error as ChatError;
      if (currentRoom(id, context) && editorMatches(captured)) formStatus(failure.status === 403 ? failure.message : app.t("announcementLoadFailed"));
    }
    finally { if (token === saveToken) button.disabled = false; }
  });
  $("#btnNewAnnouncement").addEventListener("click", () => openEditor(null));
  $("#btnDeleteAnnouncement").addEventListener("click", async () => {
    const id = roomId(), name = selected, button = $<HTMLButtonElement>("#btnDeleteAnnouncement");
    if (!id || !name || button.disabled) return;
    button.disabled = true;
    const context = roomGeneration, captured = editorSnapshot();
    try {
      if (!(await app.confirmAction(app.t("announcementDeleteConfirm", { name })))) return;
      await app.api(`/rooms/${encodeURIComponent(id)}/announcements/${encodeURIComponent(name)}`, { method: "DELETE", body: JSON.stringify({ sessionID: LS.sessionID }) });
      if (currentRoom(id, context)) {
        generation++; setLoading(false); items = items.filter((item) => item.name !== name); render();
        clearDraftIfUnchanged(id, name, captured);
        if (editorMatches(captured)) { select(null); status(app.t("announcementDeleted")); formStatus(""); dialog.close(); }
      }
    } catch (error) { if (currentRoom(id, context) && editorMatches(captured)) formStatus((error as ChatError).message); }
    finally { button.disabled = false; }
  });
  $("#btnRefreshAnnouncements").addEventListener("click", () => void load());
  $("#btnCloseAnnouncement").addEventListener("click", () => dialog.close());
  $("#btnCancelAnnouncement").addEventListener("click", () => dialog.close());
  // A backdrop click closes an untouched editor; a draft or a save in flight holds it.
  closeOnBackdrop(dialog, () => { if (!editorDirty && !$<HTMLButtonElement>("#btnSaveAnnouncement").disabled) dialog.close(); });
  trigger.addEventListener("click", () => {
    // The entry lives in the Options menu, so choosing it closes that menu first.
    app.closePanels();
    openSurface();
  });
  $("#btnCloseAnnouncements").addEventListener("click", () => closeSurface());
  // The announcement list is a list, so a backdrop click closes it; the editor stays.
  closeOnBackdrop(surface, () => closeSurface());
  surface.addEventListener("cancel", (event) => { event.preventDefault(); closeSurface(); noteEscapeClose(); });
  surface.addEventListener("close", () => {
    if (pendingReopen) { pendingReopen = false; return; }
    clearPane();
    const focus = restoreSurfaceFocus;
    restoreSurfaceFocus = true;
    const target = opener;
    opener = null;
    if (focus && target?.isConnected) target.focus({ preventScroll: true });
  });
  // A docked pane is part of the workspace, not a popup: Escape leaves it and its
  // focus alone. Only the modal list/editor answer Escape, plus Alt+Esc.
  app.registerPanelSurface?.("announcements", { element: surface, close: (restore = false) => closeSurface(restore) });
  app.watchPanel?.("announcements", syncMode);
  const closePanels = app.closePanels;
  app.closePanels = () => { closePanels(); if (dialog.open) dialog.close(); };
  document.addEventListener("chat-room-activated", (event) => {
    const id = (event as CustomEvent<string>).detail;
    if (dialog.open) dialog.close();
    if (surface.open && !surface.classList.contains("is-pane")) closeSurface(false);
    formStatus("");
    roomGeneration++; generation++; saveToken++; $<HTMLButtonElement>("#btnSaveAnnouncement").disabled = false;
    // Drop the old room's rows before the new request starts, never during it.
    selected = ""; items = []; setLoading(false); list.replaceChildren(); select(null); void load(id);
  });
}
