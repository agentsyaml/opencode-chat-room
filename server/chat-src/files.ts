// Room files: a file-browser dialog over the room's uploaded resources.
import type { App, I18nElement, Resource } from "./app-types.js";
import { LS } from "./state.js";
import { isRoomAdmin } from "./admin-badge.js";
import { icon } from "./icons.js";
import { docPreviewFormat, isDocPreviewResource, OFFICE_KINDS, TEXT_PREVIEW_LIMIT } from "./resource-format.js";
import { createCopyButton, copyResourceText } from "./copy-action.js";
import { closeOnBackdrop } from "./panels.js";
import { waitForRefresh } from "./refresh-timing.js";

const PAGE_SIZE = 500;
const UNKNOWN_UPLOADER = "__unknown_uploader__";
const ICONS = {
  image: "image",
  audio: "music_note_2",
  video: "video",
  file: "document",
  preview: "eye",
  download: "arrow_download",
  trash: "delete",
};

type FileResource = Resource & { roomID: string };

interface FilePreview {
  id: string;
  url: string;
  box: HTMLElement;
  row: HTMLElement;
  button: HTMLElement;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readResource(value: unknown): FileResource | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  return {
    id: value.id,
    name: typeof value.name === "string" ? value.name : "",
    roomID: typeof value.roomID === "string" ? value.roomID : "",
    mimeType: typeof value.mimeType === "string" ? value.mimeType : undefined,
    size: typeof value.size === "number" ? value.size : undefined,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : undefined,
    uploaderName: typeof value.uploaderName === "string" ? value.uploaderName : undefined,
    uploaderSessionID: typeof value.uploaderSessionID === "string" ? value.uploaderSessionID : undefined,
  };
}

export function initFiles(app: App) {
  const dialog = app.$<HTMLDialogElement>("#filesDialog");
  if (!dialog) return;
  const $ = app.$;
  const list = $("#fileList"), select = $<HTMLSelectElement>("#filesUploader"), summary = $("#filesSummary");
  const empty = $<I18nElement>("#filesEmpty"), error = $<I18nElement>("#filesError"), more = $<HTMLButtonElement>("#btnFilesMore");
  const roomName = $("#filesRoomName"), heading = $("#filesHeading"), trigger = $("#btnFiles"), chatView = $("#chatView");
  if (!list || !select || !summary || !empty || !error || !more || !roomName || !heading || !chatView) return;
  let items: FileResource[] = [], total = 0, loading = false, generation = 0, opener: HTMLElement | null = null;
  let preview: FilePreview | null = null, previewToken = 0;
  let pendingReopen = false, restoreFocus = true;

  const mediaKind = (mime: string | undefined) => /^image\//.test(mime || "") ? "image"
    : /^audio\//.test(mime || "") ? "audio"
      : /^video\//.test(mime || "") ? "video" : "";
  const fileKind = (resource: FileResource) => mediaKind(resource.mimeType) || "file";

  const sizeText = (bytes: number | undefined) => {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let size = value / 1024, unit = 0;
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
    return `${size.toLocaleString(app.intlLocale(), { maximumFractionDigits: size >= 10 ? 0 : 1 })} ${units[unit]}`;
  };

  const selfIsHuman = () => {
    const roomId = app.state.room?.id;
    const self = roomId ? app.state.memberSessions.get(roomId)?.find((member) => member.sessionID === LS.sessionID) : undefined;
    return !self || self.type === "human";
  };
  const canDelete = (resource: FileResource) => {
    if (selfIsHuman()) return isRoomAdmin(app);
    return resource.uploaderSessionID === LS.sessionID;
  };

  const contentURL = (resource: FileResource) => `/rooms/${encodeURIComponent(resource.roomID)}/resources/${encodeURIComponent(resource.id)}/content`;

  const showError = (key: string) => {
    app.setText(error, key);
    error.hidden = false;
  };
  const hideError = () => { error.hidden = true; };

  const closePreview = () => {
    if (!preview) return;
    if (preview.url) URL.revokeObjectURL(preview.url);
    preview.box.textContent = "";
    preview.box.hidden = true;
    preview.box.classList.remove("is-error");
    preview.row.classList.remove("is-previewing");
    preview.button.setAttribute("aria-expanded", "false");
    preview = null;
  };

  const togglePreview = async (resource: FileResource, row: HTMLElement, button: HTMLElement) => {
    if (preview?.id === resource.id) { closePreview(); return; }
    closePreview();
    const kind = mediaKind(resource.mimeType);
    if (!kind) return;
    const box = row.querySelector<HTMLElement>(".file-preview");
    if (!box) return;
    box.hidden = false;
    box.classList.remove("is-error");
    box.textContent = app.t("resourceLoading");
    row.classList.add("is-previewing");
    button.setAttribute("aria-expanded", "true");
    const token = ++previewToken;
    try {
      const blob = await app.apiBlob(contentURL(resource), { headers: { "x-session-id": LS.sessionID } });
      if (token !== previewToken || !dialog.open || app.state.room?.id !== resource.roomID || !row.isConnected) return;
      const url = URL.createObjectURL(blob);
      const media = kind === "image" ? new Image() : document.createElement(kind);
      media.className = `file-preview-media file-preview-${kind}`;
      if (media instanceof HTMLImageElement || media instanceof HTMLMediaElement) media.src = url;
      if (media instanceof HTMLImageElement) media.alt = resource.name;
      else if (media instanceof HTMLMediaElement) { media.controls = true; media.setAttribute("aria-label", resource.name); }
      box.textContent = "";
      box.append(media);
      preview = { id: resource.id, url, box, row, button };
    } catch {
      if (token !== previewToken) return;
      box.textContent = app.t("filesPreviewFailed");
      box.classList.add("is-error");
    }
  };

  const download = async (resource: FileResource) => {
    try {
      const blob = await app.apiBlob(contentURL(resource), { headers: { "x-session-id": LS.sessionID } });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = resource.name;
      link.rel = "noopener";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { showError("filesDownloadFailed"); }
  };

  const deleting = new Set<string>();
  const removeResource = async (resource: FileResource) => {
    if (deleting.has(resource.id)) return;
    deleting.add(resource.id);
    try {
      if (!(await app.confirmAction(app.t("resourceDeleteConfirm", { name: resource.name })))) return;
      await app.api(`/rooms/${encodeURIComponent(resource.roomID)}/resources/${encodeURIComponent(resource.id)}`, {
        method: "DELETE", headers: { "x-session-id": LS.sessionID }, body: "{}",
      });
      if (preview?.id === resource.id) closePreview();
      items = items.filter((item) => item.id !== resource.id);
      total = Math.max(0, total - 1);
      hideError();
      render();
    } catch { showError("resourceDeleteFailed"); }
    finally { deleting.delete(resource.id); }
  };

  const actionButton = (action: string, label: string, iconName: string, extra: Record<string, string> = {}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `file-action file-action-${action}`;
    button.dataset.fileAction = action;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.innerHTML = icon(iconName);
    for (const [name, value] of Object.entries(extra)) button.setAttribute(name, value);
    return button;
  };

  const buildRow = (resource: FileResource) => {
    const row = document.createElement("li");
    row.className = "file-row";
    row.dataset.resourceId = resource.id;
    const kind = fileKind(resource);
    const badge = document.createElement("span");
    badge.className = "file-kind";
    badge.dataset.kind = kind;
    badge.setAttribute("aria-hidden", "true");
    badge.innerHTML = icon(ICONS[kind] || ICONS.file);

    const main = document.createElement("div");
    main.className = "file-main";
    const name = document.createElement("p");
    name.className = "file-name";
    name.textContent = resource.name;
    name.title = resource.name;
    const meta = document.createElement("p");
    meta.className = "file-meta";
    const uploader = document.createElement("span");
    uploader.className = "file-uploader";
    uploader.textContent = resource.uploaderName || app.t("filesUnknownUploader");
    const date = document.createElement("time");
    date.className = "file-date";
    if (resource.createdAt) date.dateTime = new Date(resource.createdAt).toISOString();
    date.textContent = resource.createdAt ? app.fmtTime(resource.createdAt) : "";
    const size = document.createElement("span");
    size.className = "file-size";
    size.textContent = sizeText(resource.size);
    const dot = () => {
      const node = document.createElement("span");
      node.className = "file-dot";
      node.setAttribute("aria-hidden", "true");
      node.textContent = "·";
      return node;
    };
    meta.append(uploader, dot(), date, dot(), size);
    main.append(name, meta);

    const actions = document.createElement("div");
    actions.className = "file-actions";
    const previewID = `file-preview-${resource.id}`;
    const docPreview = isDocPreviewResource(resource);
    const previewFormat = docPreview ? docPreviewFormat(resource) : null;
    const textPreview = Boolean(previewFormat && previewFormat.kind !== "pdf" && !OFFICE_KINDS.has(previewFormat.kind));
    if (mediaKind(resource.mimeType) || docPreview) {
      const inline = mediaKind(resource.mimeType);
      actions.append(actionButton("preview", app.t("filesPreviewLabel", { name: resource.name }), ICONS.preview, inline
        ? { "aria-expanded": "false", "aria-controls": previewID }
        : {}));
    }
    if (textPreview) {
      const copy = createCopyButton(app, "file-action");
      copy.dataset.fileAction = "copy";
      actions.append(copy);
    }
    actions.append(actionButton("download", app.t("filesDownloadLabel", { name: resource.name }), ICONS.download));
    if (canDelete(resource)) actions.append(actionButton("delete", app.t("filesDeleteLabel", { name: resource.name }), ICONS.trash));

    const box = document.createElement("div");
    box.className = "file-preview";
    box.id = previewID;
    box.hidden = true;
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", app.t("filesPreviewLabel", { name: resource.name }));

    row.append(badge, main, actions, box);
    return row;
  };

  const rebuildUploaders = () => {
    const current = select.value || "all";
    const names = [...new Set(items.map((item) => item.uploaderName).filter(Boolean))]
      .sort((left, right) => String(left).localeCompare(String(right), app.intlLocale()));
    select.textContent = "";
    const add = (value: string, label: string) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.append(option);
    };
    add("all", app.t("filesEveryone"));
    for (const name of names) add(String(name), String(name));
    if (items.some((item) => !item.uploaderName)) add(UNKNOWN_UPLOADER, app.t("filesUnknownUploader"));
    select.value = [...select.options].some((option) => option.value === current) ? current : "all";
  };

  const visibleItems = () => {
    const filter = select.value || "all";
    if (filter === "all") return items;
    if (filter === UNKNOWN_UPLOADER) return items.filter((item) => !item.uploaderName);
    return items.filter((item) => item.uploaderName === filter);
  };

  const render = () => {
    closePreview();
    rebuildUploaders();
    const visible = visibleItems();
    const fragment = document.createDocumentFragment();
    visible.forEach((resource, index) => {
      const row = buildRow(resource);
      row.style.setProperty("--file-i", String(Math.min(index, 9)));
      fragment.append(row);
    });
    // One atomic commit: a refresh swaps the whole list in a single reflow.
    list.replaceChildren(fragment);
    empty.hidden = visible.length > 0;
    if (!visible.length) app.setText(empty, items.length ? "filesEmptyFiltered" : "filesEmpty");
    more.hidden = items.length >= total;
    const bytes = visible.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    summary.textContent = app.t("filesSummary", { count: visible.length, size: sizeText(bytes) });
  };

  const setBusy = (busy: boolean) => {
    loading = busy;
    dialog.setAttribute("aria-busy", String(busy));
    const refresh = $<HTMLButtonElement>("#btnRefreshFiles");
    // A same-room refresh spins the reload glyph in place; nothing else moves.
    if (refresh) { refresh.disabled = busy; refresh.classList.toggle("is-refreshing", busy); }
    more.disabled = busy;
  };

  const load = async (reset: boolean) => {
    const room = app.state.room;
    if (!room || loading) return;
    if (reset) generation++;
    const request = generation;
    setBusy(true);
    // A same-room refresh keeps the rows, preview and scroll position in place;
    // only the spinner moves until the new set lands in one commit.
    if (!items.length) summary.textContent = app.t("filesLoading");
    const started = performance.now();
    try {
      const offset = reset ? 0 : items.length;
      const lastItem = items.at(-1);
      const before = !reset && lastItem ? `&before=${encodeURIComponent(lastItem.id)}` : "";
      const page = await app.api(`/rooms/${encodeURIComponent(room.id)}/resources?limit=${PAGE_SIZE}&offset=${offset}${before}`, {
        headers: { "x-session-id": LS.sessionID },
      });
      await waitForRefresh(started);
      if (request !== generation || app.state.room?.id !== room.id) return;
      const payload = isRecord(page) ? page : {};
      const next = reset ? [] : items;
      const seen = new Set(next.map((item) => item.id));
      for (const value of Array.isArray(payload.resources) ? payload.resources : []) {
        const resource = readResource(value);
        if (!resource || seen.has(resource.id)) continue;
        seen.add(resource.id);
        next.push(resource);
      }
      items = next;
      total = Number(payload.total) || items.length;
      // A retry clears an earlier error at the same moment the rows swap.
      hideError();
      render();
    } catch {
      await waitForRefresh(started);
      if (request !== generation || app.state.room?.id !== room.id) return;
      showError("filesLoadFailed");
      // Keep the visible rows instead of blanking the browser behind an error.
      if (!items.length) { summary.textContent = ""; empty.hidden = true; }
    } finally {
      if (request === generation) setBusy(false);
    }
  };

  const hiddenState = () => {
    empty.hidden = true;
    more.hidden = true;
    hideError();
  };

  const clearPane = () => {
    dialog.classList.remove("is-pane");
    if (chatView.dataset.sidePane !== "files") return;
    delete chatView.dataset.sidePane;
    chatView.classList.remove("has-pane");
  };
  const show = () => {
    if (app.panelPlacement("files") === "pane") {
      app.closeOtherPanelSurfaces?.("files");
      dialog.classList.add("is-pane");
      chatView.classList.add("has-pane");
      chatView.dataset.sidePane = "files";
      if (!dialog.open) dialog.show();
    } else {
      clearPane();
      if (!dialog.open) dialog.showModal();
    }
  };
  const syncMode = () => {
    if (!dialog.open || (app.panelPlacement("files") === "pane") === dialog.classList.contains("is-pane")) return;
    pendingReopen = true;
    dialog.close();
    show();
    heading.focus({ preventScroll: true });
  };

  const open = () => {
    if (!app.state.room) return;
    if (app.panelPlacement("files") === "pane") app.closeDocPreview?.(false);
    if (dialog.open) { heading.focus(); return; }
    app.closePanels?.();
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active !== document.body && !$("#roomOptions")?.contains(active)
      ? active : $("#btnRoomOptions");
    select.value = "all";
    generation++;
    loading = false;
    items = [];
    total = 0;
    list.textContent = "";
    hiddenState();
    closePreview();
    summary.textContent = app.t("filesLoading");
    roomName.textContent = app.state.room.name ? ` · ${app.state.room.name}` : "";
    show();
    heading.focus();
    void app.loadManageableMembers?.();
    void load(true);
  };
  app.openFilesDialog = open;

  const close = (restore = true) => {
    restoreFocus = restore;
    if (dialog.open) dialog.close();
  };

  trigger?.addEventListener("click", () => { app.closePanels(); open(); });
  $("#btnCloseFiles")?.addEventListener("click", () => close());
  // The file browser is a list, so a backdrop click dismisses it; pane mode has no backdrop.
  closeOnBackdrop(dialog, () => close());
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.altKey || !dialog.open || !dialog.classList.contains("is-pane")) return;
    if (!dialog.contains(document.activeElement)) return;
    event.preventDefault();
    close();
  });
  app.registerPanelSurface?.("files", { element: dialog, close: (restore = true) => close(restore) });
  app.watchPanel?.("files", syncMode);
  $("#btnRefreshFiles")?.addEventListener("click", () => void load(true));
  more.addEventListener("click", () => void load(false));
  select.addEventListener("change", render);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  dialog.addEventListener("close", () => {
    // close() queues this event; a rapid reopen can land before it runs, and
    // clearing here would wipe the freshly opened dialog and its in-flight load.
    if (pendingReopen) { pendingReopen = false; return; }
    if (dialog.open) return;
    generation++;
    loading = false;
    setBusy(false);
    previewToken++;
    closePreview();
    clearPane();
    items = [];
    total = 0;
    list.textContent = "";
    empty.hidden = true;
    more.hidden = true;
    hideError();
    const target = opener;
    opener = null;
    // A document preview opens right after the file list closes; keep focus there.
    const focus = restoreFocus;
    restoreFocus = true;
    if (focus && target?.isConnected && !document.querySelector("dialog[open]")) target.focus({ preventScroll: true });
  });
  list.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLButtonElement>("[data-file-action]");
    if (!button || !list.contains(button)) return;
    const row = button.closest<HTMLElement>(".file-row");
    if (!row) return;
    const resource = items.find((item) => item.id === row.dataset.resourceId);
    if (!resource) return;
    const action = button.dataset.fileAction;
    if (action === "copy") {
      void copyResourceText(button, app, async () => {
        if (Number(resource.size) > TEXT_PREVIEW_LIMIT) return "";
        const blob = await app.apiBlob(contentURL(resource), { headers: { "x-session-id": LS.sessionID } });
        return blob.text();
      });
      return;
    }
    if (action === "preview" && isDocPreviewResource(resource)) {
      // The document pane lives in the chat view; the modal file list would hide it.
      close();
      app.openDocPreview(resource.roomID, resource, null);
    }
    else if (action === "preview") void togglePreview(resource, row, button);
    else if (action === "download") void download(resource);
    else if (action === "delete") void removeResource(resource);
  });
  document.addEventListener("chat-room-activated", () => {
    if (dialog.open) close();
    closePreview();
    items = [];
    total = 0;
    generation++;
  });

  const applyLocale = app.applyLocale;
  app.applyLocale = () => {
    applyLocale();
    if (!dialog.open) return;
    roomName.textContent = app.state.room?.name ? ` · ${app.state.room.name}` : "";
    render();
  };
}