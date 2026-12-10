import type { App, I18nElement, Resource } from "./app-types.js";
import { LS } from "./state.js";
import { followsBottom } from "./message-window.js";
import { persist, forget, recover, forgetTextSource } from "./attachment-store.js";

const MAX_PARALLEL_UPLOADS = 2;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024; // Pasted files are small; larger ones stream to keep the heap bounded.
const TEXT_LIMIT = 5000;
const previewTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"]);

interface DraftAttachment {
  file: File; uploadID: string; pasted: boolean; status: "queued" | "uploading" | "uploaded" | "failed";
  loaded: number; percent: number; cancelled: boolean; retried: boolean; durable?: boolean; errorKey?: string;
  textSource?: string; textContent?: string; errorValues?: Record<string, string | number> | null;
  buffer?: ArrayBuffer | null; read?: Promise<ArrayBuffer> | null; readPending?: boolean; released?: boolean;
  eagerQueued?: boolean; refreshLimit?: boolean; resource?: Resource; previewUrl?: string;
  xhr?: XMLHttpRequest | null; progressNode?: HTMLProgressElement; detailNode?: HTMLElement;
}
type PreparedAttachment = { text: string; ids: string[]; ready: boolean; canConvert: boolean; overLimit: boolean; conversion: DraftAttachment | undefined };
type UploadFailure = Error & { status?: number; network?: boolean; timeout?: boolean; unreadable?: boolean };
type UploadConfig = { maxFileSizeBytes?: number };
type ComposerEditor = HTMLDivElement & { value: string; draftValue: string; getSelectionOffsets?: () => [number, number]; setSelectionRange?: (start: number, end?: number) => void };

export function initAttachments(app: App) {
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) => {
    const node = app.$<T>(selector);
    if (!node) throw new Error(`Missing ${selector}`);
    return node;
  };
  const input = $<ComposerEditor>("#msgInput"), list = $("#attachmentList"), tray = $("#attachmentTray"), picker = $<HTMLInputElement>("#attachmentPicker");
  const drafts = new Map<string, DraftAttachment[]>();
  const statuses = new Map<string, { key: string; error: boolean; values: Record<string, string | number> }>();
  const sendingRooms = (app.state.sendingRooms ||= new Set<string>());
  let limit: number | null = null, configRequest: Promise<number> | null = null, activeUploads = 0, eagerQueued = 0;
  const converting = new Set<string>(), restoring = new Set<string>(), uploadWaiters = new Map<string, Array<(uploaded: boolean) => void>>();
  let editorLock: { editable: string; disabled: string | null; busy: string | null; selection: [number, number] | null } | null = null, unloadGuard = false;
  const roomId = () => app.state.room?.id || "";
  const filesFor = (id: string) => drafts.get(id) || [];
  const resources = (items: DraftAttachment[]) => items.flatMap((item) => item.resource ? [item.resource] : []);
  const markers = (items: DraftAttachment[]) => resources(items).map((resource) => `[[resource:${resource.id}]]`);
  const validResource = (resource: Resource | undefined, id: string) => /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(resource?.id ?? "") && resource?.roomID === id;
  // crypto.randomUUID needs a secure context; the chat also runs on plain-HTTP LANs.
  function newUploadID() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40; bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  // Pasted files are read at paste time so a handle the browser cannot read fails
  // as a read error, not later as a misleading network error. Eager reads only take
  // the free upload slots; the rest read when they start uploading, so at most
  // MAX_PARALLEL_UPLOADS buffers are held.
  function releaseEager(item: DraftAttachment) {
    if (item.eagerQueued) { item.eagerQueued = false; eagerQueued--; }
  }
  function releaseBuffer(item: DraftAttachment) {
    item.buffer = null;
    if (item.readPending) item.released = true;
    else { item.read = null; releaseEager(item); }
  }
  function startRead(item: DraftAttachment, eager = false): Promise<ArrayBuffer> | null {
    if (!item.pasted || item.file.size > MAX_BUFFERED_BYTES) return null;
    if (eager) {
      if (activeUploads + eagerQueued >= MAX_PARALLEL_UPLOADS) return null;
      item.eagerQueued = true; eagerQueued++;
    }
    const read = Promise.resolve().then(() => item.file.arrayBuffer());
    item.read = read; item.readPending = true; item.released = false;
    // Hold the eager slot until the read settles, even if the item is removed meanwhile.
    const settle = () => { item.readPending = false; if (item.released) { item.read = null; releaseEager(item); } };
    void read.then(settle, settle);
    return read;
  }
  const textFor = (id: string, caption: string) => {
    const parts = [String(caption || "").trim(), ...markers(filesFor(id))].filter(Boolean);
    return { text: parts.join("\n\n"), ids: resources(filesFor(id)).map((resource) => resource.id) };
  };
  function formatSize(size: number) {
    if (size < 1024) return `${size} B`;
    const units = ["KiB", "MiB", "GiB"];
    let value = size / 1024, index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
    return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[index]}`;
  }
  function preserveLayout(change: () => void) {
    const thread = $("#thread");
    // A follower can sit a few lines above the edge while a restored draft grows the composer.
    const atBottom = Boolean(roomId() && followsBottom(app, 0));
    if (atBottom) { change(); thread.scrollTop = thread.scrollHeight; }
    else if (roomId() && app.preserveReadingLayout) void app.preserveReadingLayout(change).catch(() => {});
    else change();
  }
  function setStatus(key = "", error = false, id = roomId(), values: Record<string, string | number> = {}) {
    if (id) statuses.set(id, { key, error, values });
    if (id === roomId()) preserveLayout(() => {
      const node = $("#attachmentStatus"); node.textContent = key ? app.t(key, values) : ""; node.classList.toggle("danger-text", error); if (key) tray.hidden = false;
    });
  }
  function prepareMessage(id: string, caption: string): PreparedAttachment {
    const items = filesFor(id), composed = textFor(id, caption), body = String(caption || "");
    const overLimit = composed.text.length > TEXT_LIMIT, question = Boolean(app.replyTargetFor?.(id)?.isQuestion);
    // A prior attempt can already carry this text; reusing it avoids a second file.
    const conversion = body.length > TEXT_LIMIT ? items.find((item) => item.textSource === body) : undefined;
    const markerText = textFor(id, "").text, effective = conversion ? markerText : composed.text;
    // Converting moves the draft into a file; the message then carries only resource markers.
    const canConvert = overLimit && body.length > TEXT_LIMIT && markerText.length <= TEXT_LIMIT && !question && items.every((item) => item.status !== "failed");
    return { ...composed, overLimit, conversion, canConvert, ready: Boolean(composed.text) && effective.length <= TEXT_LIMIT && items.every((item) => item.status === "uploaded") };
  }
  const pastedTextName = () => `pasted-text-${new Date().toISOString().slice(0, 19).replace(/\D/g, "")}.txt`;
  // Mentions are stored as editor tokens; the file gets the visible text instead.
  const plainText = (text: string) => String(text).replace(/<at>@([^<]+)<\/at>/g, "@$1");
  const textFile = (text: string) => new File([text], pastedTextName(), { type: "text/plain" });
  function persistItem(item: DraftAttachment, id: string) {
    if (!item.pasted) return;
    void persist(item, id).then((ok) => { if (!ok) persistenceFailed(id); });
  }
  function persistenceFailed(id: string) {
    updateDurability();
    setStatus("attachmentNotPersisted", true, id);
  }
  function warnUnload(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = ""; }
  function updateDurability() {
    const unsafe = [...drafts.values()].flat().some((item) => item.durable === false);
    if (unsafe && !unloadGuard) { window.onbeforeunload = warnUnload; unloadGuard = true; }
    else if (!unsafe && unloadGuard) { window.onbeforeunload = null; unloadGuard = false; }
    const id = roomId(), hint = $("#attachmentVolatile"), volatile = filesFor(id).some((item) => item.durable === false);
    hint.textContent = app.t(volatile ? "attachmentNotPersisted" : "attachmentVolatile");
    hint.classList.toggle("danger-text", volatile);
  }
  async function restoreRoom(id: string) {
    if (restoring.has(id)) return;
    restoring.add(id);
    try {
      const restored = await recover(id, app.state.drafts.get(id) || "");
      const existing = filesFor(id), keys = new Set(existing.map((item) => item.uploadID)), items = [...existing];
      for (const record of restored) {
        if (keys.has(record.uploadID)) continue;
        keys.add(record.uploadID);
        items.push({ ...record, pasted: true, status: "queued", buffer: undefined, read: undefined, retried: false, loaded: 0, percent: 0, cancelled: false, durable: true });
      }
      if (items.length === existing.length) return;
      drafts.set(id, items);
      if (roomId() === id) { render(); pump(); }
    } finally {
      restoring.delete(id);
      if (roomId() === id) app.updateSendState?.();
    }
  }
  function lockComposer() {
    if (editorLock) return;
    editorLock = { editable: input.contentEditable, disabled: input.getAttribute("aria-disabled"), busy: input.getAttribute("aria-busy"), selection: input.getSelectionOffsets?.() || null };
    input.contentEditable = "false"; input.setAttribute("aria-disabled", "true"); input.setAttribute("aria-busy", "true");
  }
  function unlockComposer() {
    if (!editorLock) return;
    input.contentEditable = "true";
    input.setAttribute("aria-disabled", editorLock.disabled ?? "false");
    if (editorLock.busy === null) input.removeAttribute("aria-busy"); else input.setAttribute("aria-busy", editorLock.busy);
    const selection = editorLock.selection; editorLock = null;
    if (selection) input.setSelectionRange?.(selection[0], selection[1]);
  }
  // The composer keeps the whole draft item as its conversion; PreparedMessage
  // only advertises a File, so assign through a view that accepts the wider value.
  (app as Omit<App, "prepareMessage"> & { prepareMessage?: (roomId: string, caption: string) => unknown }).prepareMessage = prepareMessage;
  const baseDraftCount = app.updateDraftCount;
  app.updateDraftCount = () => {
    if (!roomId()) { $("#draftCount").classList.remove("over-limit"); return baseDraftCount?.(); }
    const count = textFor(roomId(), input.value).text.length;
    app.setText($<I18nElement>("#draftCount"), "messageCount", { count });
    $("#draftCount").classList.toggle("over-limit", count > TEXT_LIMIT);
  };
  app.updateSendState = () => {
    const id = roomId(), message = id ? prepareMessage(id, input.value) : null;
    $<HTMLButtonElement>("#btnSend").disabled = !id || !(message?.ready || message?.canConvert) || sendingRooms.has(id) || converting.has(id) || restoring.has(id);
  };
  app.completeAttachments = (id, resourceIDs) => {
    const used = new Set(resourceIDs), items = filesFor(id), removed = items.filter((item) => used.has(item.resource?.id ?? ""));
    for (const item of removed) { forget(item); if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); }
    const remaining = items.filter((item) => !used.has(item.resource?.id ?? ""));
    if (remaining.length) drafts.set(id, remaining); else { drafts.delete(id); statuses.delete(id); }
    if (roomId() === id) render();
  };
  app.completeAttachmentsFromText = (id, text) => app.completeAttachments?.(id, [...String(text).matchAll(/\[\[resource:([\da-f-]{36})\]\]/gi)].map((match) => match[1] ?? ""));
  const applyLocale = app.applyLocale;
  app.applyLocale = () => { applyLocale(); updateLocale(); };
  function updateLocale() {
    const id = roomId(), items = filesFor(id);
    items.forEach((item, index) => {
      const row = list.children[index]; if (!row) return;
      const detail = row.querySelector<HTMLElement>(".attachment-detail"), progress = row.querySelector<HTMLProgressElement>("progress");
      if (!detail || !progress) return;
      detail.textContent = `${formatSize(item.file.size)} · ${item.status === "failed" ? app.t(item.errorKey ?? "", item.errorValues || {}) : item.status === "uploaded" ? app.t("uploadReady") : item.status === "uploading" ? app.t("uploadPercent", { percent: item.percent || 0 }) : app.t("uploadQueued")}`;
      const retry = row.querySelector('[data-upload-action="retry"]'); if (retry) { retry.textContent = app.t("retryUpload"); retry.setAttribute("aria-label", retry.textContent); }
      const remove = row.querySelector('[data-upload-action="remove"]'); if (remove) { remove.textContent = app.t("removeFile"); remove.setAttribute("aria-label", remove.textContent); }
      progress.setAttribute("aria-label", app.t("uploadPercent", { percent: item.percent || 0 }));
      progress.setAttribute("aria-valuetext", app.t("uploadPercent", { percent: item.percent || 0 }));
    });
    const status = statuses.get(id); $("#attachmentStatus").textContent = status?.key ? app.t(status.key, status.values) : "";
    if (status?.key) tray.hidden = false;
    updateDurability();
  }
  function render() {
    preserveLayout(() => {
      const id = roomId(), items = filesFor(id), savedStatus = statuses.get(id);
      tray.hidden = !items.length && !savedStatus?.key; $("#attachmentVolatile").hidden = !items.length;
      $("#attachmentStatus").textContent = savedStatus?.key ? app.t(savedStatus.key, savedStatus.values) : ""; $("#attachmentStatus").classList.toggle("danger-text", Boolean(savedStatus?.error));
      list.replaceChildren();
      items.forEach((item, index) => { const row = renderItem(item); row.dataset.index = String(index); list.append(row); });
      updateDurability();
      app.updateDraftCount?.(); app.updateSendState?.();
    });
  }
  app.renderAttachments = render;
  function renderItem(item: DraftAttachment) {
    const row = document.createElement("li"), preview = document.createElement("span"), info = document.createElement("div"), name = document.createElement("p"), detail = document.createElement("p"), progress = document.createElement("progress"), actions = document.createElement("div");
    row.className = "attachment-item"; preview.className = "attachment-preview";
    if (previewTypes.has(item.file.type) && item.errorKey !== "fileUnreadable") {
      item.previewUrl ||= URL.createObjectURL(item.file);
      const image = document.createElement("img"); image.src = item.previewUrl; image.alt = ""; preview.append(image);
    } else preview.textContent = item.file.name.split(".").at(-1)?.slice(0, 4).toUpperCase() || "FILE";
    info.className = "attachment-file"; name.className = "attachment-name"; name.textContent = item.file.name;
    detail.className = `attachment-detail${item.status === "failed" ? " attachment-over-limit" : ""}`;
    detail.textContent = `${formatSize(item.file.size)} · ${item.status === "failed" ? app.t(item.errorKey ?? "", item.errorValues || {}) : item.status === "uploaded" ? app.t("uploadReady") : item.status === "uploading" ? app.t("uploadPercent", { percent: item.percent || 0 }) : app.t("uploadQueued")}`;
    progress.max = item.file.size || 1; progress.value = item.loaded || 0; progress.hidden = item.status !== "uploading";
    progress.setAttribute("aria-label", app.t("uploadPercent", { percent: item.percent || 0 }));
    item.progressNode = progress; item.detailNode = detail;
    info.append(name, detail, progress); actions.className = "attachment-actions";
    if (item.status === "failed") actions.append(action("retry", app.t("retryUpload")));
    actions.append(action("remove", app.t("removeFile"))); row.append(preview, info, actions);
    return row;
  }
  function action(kind: string, label: string) {
    const button = document.createElement("button"); button.type = "button"; button.dataset.uploadAction = kind; button.textContent = label; button.setAttribute("aria-label", label); return button;
  }
  function removeItem(id: string, item: DraftAttachment, purge = true) {
    item.cancelled = true; item.xhr?.abort(); releaseBuffer(item);
    if (purge) forget(item);
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    const remaining = filesFor(id).filter((entry) => entry !== item);
    if (remaining.length) {
      drafts.set(id, remaining);
      if (statuses.get(id)?.error && !remaining.some((entry) => entry.status === "failed")) statuses.delete(id);
    } else { drafts.delete(id); statuses.delete(id); }
    if (roomId() === id) render();
    settleUploads(id);
  }
  function clearRoom(id: string) {
    for (const item of [...filesFor(id)]) removeItem(id, item, false);
    drafts.delete(id); statuses.delete(id);
    settleUploads(id);
  }
  app.disposeRoomAttachments = clearRoom;
  function getLimit(refresh = false): Promise<number> {
    if (refresh) limit = null;
    if (limit !== null) return Promise.resolve(limit);
    if (!configRequest || refresh) {
      const request = app.api("/resources/config").then((data) => {
        const size = (data as UploadConfig).maxFileSizeBytes;
        if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) throw new Error("Invalid upload limit");
        if (configRequest === request) limit = size;
        return size;
      }).finally(() => { if (configRequest === request) configRequest = null; });
      configRequest = request;
    }
    return configRequest;
  }
  function pump() {
    while (activeUploads < MAX_PARALLEL_UPLOADS) {
      const next = [...drafts].flatMap(([id, items]) => items.map((item) => ({ id, item }))).find(({ item }) => item.status === "queued");
      if (!next) return;
      activeUploads++; releaseEager(next.item); next.item.status = "uploading"; next.item.percent = 0;
      if (roomId() === next.id) render();
      void uploadItem(next.id, next.item);
    }
  }
  async function uploadItem(id: string, item: DraftAttachment) {
    try {
      let max: number | null = null;
      // A failed limit lookup keeps the server-side check authoritative.
      try { max = await getLimit(item.refreshLimit); } catch { max = null; }
      item.refreshLimit = false;
      if (item.cancelled) return;
      if (max !== null && item.file.size > max) { releaseBuffer(item); item.errorKey = "fileTooLarge"; item.status = "failed"; if (roomId() === id) setStatus(item.errorKey, true, id); return; }
      if (item.pasted && item.file.size <= MAX_BUFFERED_BYTES) {
        try {
          const buffer = await (item.read ?? startRead(item));
          if (item.cancelled) return;
          item.buffer = buffer;
        } catch {
          releaseBuffer(item);
          if (item.cancelled) return;
          item.errorKey = "fileUnreadable"; item.errorValues = null; item.status = "failed";
          if (roomId() === id) setStatus("fileUnreadable", true, id);
          return;
        }
      }
      item.resource = await sendUpload(id, item);
      if (item.cancelled) return;
      item.status = "uploaded"; item.loaded = item.file.size; item.percent = 100; releaseBuffer(item);
      if (roomId() === id && filesFor(id).every((entry) => entry.status === "uploaded")) setStatus(filesFor(id).some((entry) => entry.durable === false) ? "attachmentNotPersisted" : "uploadReady");
    } catch (error) {
      releaseBuffer(item);
      if (item.cancelled) return;
      const failure = error as UploadFailure;
      if (failure.status === 413) { limit = null; item.errorKey = "fileTooLarge"; }
      else if (failure.unreadable) item.errorKey = "fileUnreadable";
      else { item.errorKey = "uploadFailed"; item.errorValues = { reason: failure.status ? `HTTP ${failure.status}` : failure.timeout ? "timeout" : failure.network ? "network" : failure.message }; }
      item.status = "failed";
      if (roomId() === id) setStatus(item.errorKey, true, id, item.errorValues || {});
    } finally {
      activeUploads--;
      if (roomId() === id) render();
      pump();
      settleUploads(id);
    }
  }
  // One fallback after a network failure: a lost response is recovered by ID, and a
  // file the XHR could not send is retried once from bytes read into memory.
  async function sendUpload(id: string, item: DraftAttachment): Promise<Resource | undefined> {
    try { return await upload(id, item); }
    catch (error) {
      const failure = error as UploadFailure;
      if (!failure.network || item.cancelled || item.retried) throw error;
      item.retried = true; item.loaded = 0; item.percent = 0;
      const existing = await findUploaded(id, item);
      if (item.cancelled) throw error;
      if (existing) return existing;
      if (item.buffer === undefined && item.file.size <= MAX_BUFFERED_BYTES) {
        try { item.buffer = await item.file.arrayBuffer(); }
        catch { if (item.cancelled) throw error; throw Object.assign(new Error("Upload unreadable"), { unreadable: true }); }
      }
      if (item.cancelled || !item.buffer) throw error;
      return upload(id, item);
    }
  }
  async function findUploaded(id: string, item: DraftAttachment): Promise<Resource | undefined> {
    try {
      const response = await fetch(`/rooms/${encodeURIComponent(id)}/resources/${item.uploadID}`, { headers: LS.token ? { Authorization: `Bearer ${LS.token}` } : {} });
      if (!response.ok) return undefined;
      const resource = (await response.json()).resource;
      return validResource(resource, id) && resource.name === item.file.name && resource.uploaderSessionID === LS.sessionID ? resource : undefined;
    } catch { return undefined; }
  }
  function upload(id: string, item: DraftAttachment): Promise<Resource> {
    return new Promise<Resource>((resolve, reject) => {
      const xhr = new XMLHttpRequest(); item.xhr = xhr;
      xhr.open("POST", `/rooms/${encodeURIComponent(id)}/resources`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-Session-ID", LS.sessionID);
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(item.file.name));
      xhr.setRequestHeader("X-Resource-ID", item.uploadID);
      if (LS.token) xhr.setRequestHeader("Authorization", `Bearer ${LS.token}`);
      xhr.timeout = 1800000;
      xhr.upload.onprogress = (event) => {
        item.loaded = event.loaded; item.percent = Math.min(100, event.lengthComputable ? Math.floor(event.loaded / event.total * 100) : item.file.size ? Math.floor(event.loaded / item.file.size * 100) : 100);
        if (roomId() === id) {
          if (item.progressNode) { item.progressNode.value = item.loaded; item.progressNode.max = item.file.size || 1; item.progressNode.setAttribute("aria-valuetext", app.t("uploadPercent", { percent: item.percent })); }
          if (item.detailNode) item.detailNode.textContent = `${formatSize(item.file.size)} · ${app.t("uploadPercent", { percent: item.percent })}`;
        }
      };
      xhr.onload = () => {
        item.xhr = null;
        if (xhr.status !== 201) return reject(Object.assign(new Error("Upload failed"), { status: xhr.status }));
        try {
          const resource = JSON.parse(xhr.responseText).resource;
          if (!validResource(resource, id)) throw new Error("Invalid resource response");
          resolve(resource);
        } catch { reject(new Error("Invalid resource response")); }
      };
      // A browser can surface a file handle it cannot read (cloud placeholder, network
      // drive, cleaned temp file) as a bare network error; XHR exposes no finer cause.
      xhr.onerror = () => { item.xhr = null; reject(Object.assign(new Error("Upload failed"), { network: true })); };
      xhr.ontimeout = () => { item.xhr = null; reject(Object.assign(new Error("Upload timed out"), { timeout: true })); };
      xhr.onabort = () => { item.xhr = null; reject(Object.assign(new Error("Upload cancelled"), { aborted: true })); };
      xhr.send(item.buffer ?? item.file);
    });
  }
  function addFiles(files: Iterable<File | null>, pasted = false, meta: { textSource?: string; textContent?: string } = {}) {
    const id = roomId(); if (!id) return;
    const accepted = [...files].filter((file) => file instanceof File);
    if (!accepted.length) return;
    const items = filesFor(id);
    accepted.forEach((file, index) => {
      const item: DraftAttachment = { file, uploadID: newUploadID(), pasted, buffer: undefined, read: undefined, retried: false, status: "queued", loaded: 0, percent: 0, cancelled: false, ...(index ? {} : meta) };
      items.push(item);
      if (pasted) { startRead(item, true); persistItem(item, id); }
    });
    drafts.set(id, items); setStatus(""); render(); pump();
  }
  function settleUploads(id: string) {
    const waiters = uploadWaiters.get(id);
    if (!waiters) return;
    const items = filesFor(id);
    if (items.some((item) => item.status === "queued" || item.status === "uploading")) return;
    uploadWaiters.delete(id);
    const uploaded = items.length > 0 && items.every((item) => item.status === "uploaded");
    for (const resolve of waiters) resolve(uploaded);
  }
  function waitForUploads(id: string): Promise<boolean> {
    return new Promise((resolve) => {
      uploadWaiters.set(id, [...(uploadWaiters.get(id) || []), resolve]);
      settleUploads(id);
    });
  }
  const baseSend = app.send;
  app.send = async () => {
    const id = roomId();
    if (!id || converting.has(id) || restoring.has(id) || sendingRooms.has(id)) return false;
    const message = prepareMessage(id, input.value);
    if (!message.canConvert) return baseSend();
    const requested = input.value, revision = app.state.draftRevision.get(id) || 0, replyId = app.replyTargetFor?.(id)?.id;
    converting.add(id);
    lockComposer();
    app.saveDraft(id, input.draftValue);
    let item = message.conversion;
    try {
      if (!item) {
        const content = plainText(requested), attachment = textFile(content);
        addFiles([attachment], true, { textSource: requested, textContent: content });
        item = filesFor(id).find((entry) => entry.file === attachment);
      }
      setStatus("sendAsFile", false, id, { count: requested.length });
      if (!(await waitForUploads(id))) {
        if (roomId() === id) {
          if (item?.status === "failed") setStatus("sendAsFileFailed", true, id);
          else if (!item) setStatus("");
        }
        return false;
      }
      if (roomId() !== id) return false;
      const changed = (app.state.draftRevision.get(id) || 0) !== revision || app.replyTargetFor?.(id)?.id !== replyId;
      if (changed) { setStatus("uploadReady"); return false; }
      // The composer stayed locked, so clearing it now cannot drop text typed during the upload.
      unlockComposer();
      input.value = "";
      app.clearDraft(id);
      const sent = await baseSend();
      if (sent) forgetTextSource(id, requested);
      return sent;
    } finally {
      converting.delete(id);
      if (roomId() === id) { unlockComposer(); app.updateDraftCount?.(); app.updateSendState?.(); }
      else editorLock = null;
    }
  };
  function retryItem(item: DraftAttachment) {
    if (item.status !== "failed") return;
    if (item.errorKey === "fileUnreadable") item.read = null;
    item.refreshLimit = item.errorKey === "fileTooLarge"; item.status = "queued"; item.errorKey = ""; item.errorValues = null; item.loaded = 0; item.percent = 0; item.retried = false;
    if (item.pasted && !item.readPending) startRead(item, true);
    if (roomId()) setStatus(""); render(); pump();
  }
  $("#btnAddAttachments").addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => { addFiles(picker.files || []); picker.value = ""; });
  list.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-upload-action]") : null; if (!button) return;
    const id = roomId(), index = Number(button.closest<HTMLElement>(".attachment-item")?.dataset.index), item = filesFor(id)[index];
    if (!item) return;
    if (button.dataset.uploadAction === "retry") { retryItem(item); $<HTMLButtonElement>("#btnAddAttachments").focus(); }
    else { removeItem(id, item); (list.querySelector<HTMLElement>(`[data-index="${Math.min(index, filesFor(id).length - 1)}"] [data-upload-action=remove]`) || $<HTMLButtonElement>("#btnAddAttachments")).focus(); }
  });
  const chatView = $("#chatView"), overlay = $("#attachmentDropOverlay");
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types || []).includes("Files");
  const showDrop = () => { chatView.classList.add("drag-over"); overlay.hidden = false; };
  const clearDrop = () => { chatView.classList.remove("drag-over"); overlay.hidden = true; };
  chatView.addEventListener("dragenter", (event) => { if (!hasFiles(event)) return; event.preventDefault(); showDrop(); });
  chatView.addEventListener("dragover", (event) => { if (!hasFiles(event)) return; event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"; showDrop(); });
  chatView.addEventListener("dragleave", (event) => { if (hasFiles(event) && !(event.relatedTarget instanceof Node && chatView.contains(event.relatedTarget))) clearDrop(); });
  chatView.addEventListener("drop", (event) => { if (!hasFiles(event) || !event.dataTransfer) return; event.preventDefault(); clearDrop(); addFiles(event.dataTransfer.files); });
  // Capture before the editor's paste handler: an oversized paste never enters the DOM.
  input.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text/plain") || "";
    if (text.length > TEXT_LIMIT && roomId() && input.contentEditable === "true") {
      event.preventDefault();
      const files = (Array.from(event.clipboardData?.items || []) as DataTransferItem[]).filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
      addFiles([textFile(text), ...files], true, { textSource: text, textContent: text });
      setStatus("pasteAsFile", false, roomId(), { count: text.length });
      return;
    }
    const images = (Array.from(event.clipboardData?.items || []) as DataTransferItem[]).filter((item) => item.kind === "file" && item.type.startsWith("image/")).map((item) => item.getAsFile()).filter(Boolean);
    if (!images.length) return;
    if (!event.clipboardData?.getData("text/plain")) event.preventDefault();
    addFiles(images, true);
  }, true);
  document.addEventListener("chat-room-activated", (event) => {
    render(); const id = (event as CustomEvent<string>).detail; $<HTMLButtonElement>("#btnAddAttachments").disabled = !id;
    void restoreRoom(id); void getLimit().catch(() => {});
  });
  render();
}
