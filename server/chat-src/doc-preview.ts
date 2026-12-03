// Markdown resources open in a reading pane on wide screens, or in a modal overlay
// when the window is too narrow or too short to give the chat a usable column.
import type { App, Resource } from "./app-types.js";
import { formatBytes, renderMarkdown } from "./markdown.js";
import { docPreviewFormat, OFFICE_KINDS, OFFICE_PREVIEW_LIMIT, TEXT_PREVIEW_LIMIT } from "./resource-format.js";
import { createCopyButton, copyResourceText } from "./copy-action.js";
import { closeOnBackdrop } from "./panels.js";

type DocFormat = { kind: string; language: string; label: string };
type DocPreviewTarget = { roomId: string; resource: Resource };
type DocEditor = { dispose: () => void };
type MonacoModule = { createCodePreviewEditor: (options: { container: HTMLElement; value: string; language: string }) => DocEditor };

const PANE_QUERY = "(min-width: 1100px) and (min-height: 560px)";
const MONACO_BUNDLE_URL = "/assets/monaco/integration-rules.js";
const MONACO_STYLES_URL = "/assets/monaco/integration-rules.css";
let monacoPromise: Promise<MonacoModule> | null = null;
let codeEditor: DocEditor | null = null;

function loadMonaco() {
  if (!monacoPromise) {
    monacoPromise = import(MONACO_BUNDLE_URL)
      .then((module) => {
        if (!document.querySelector("link[data-doc-code-editor]")) {
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.href = MONACO_STYLES_URL;
          link.dataset.docCodeEditor = "true";
          document.head.append(link);
        }
        return module;
      })
      .catch((error) => {
        // A blocked asset must not surface as an uncaught page error; the plain text view stays.
        console.warn("Code preview editor unavailable; keeping the plain text view.", error);
        throw error;
      });
  }
  return monacoPromise;
}

// Fallback for a failed Monaco import: the same plain block the preview used before.
function plainCode(text: string, format: DocFormat) {
  const pre = document.createElement("pre");
  pre.className = "code-block doc-code";
  const code = document.createElement("code");
  code.className = format.language ? `language-${format.language}` : "";
  code.textContent = text;
  pre.append(code);
  return pre;
}

export function initDocPreview(app: App) {
  const dialog = app.$<HTMLDialogElement>("#docPreview");
  if (!dialog) return;
  const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const element = app.$<T>(selector);
    if (!element) throw new Error(`Missing element: ${selector}`);
    return element;
  };
  const title = $("#docPreviewTitle"), size = $("#docPreviewSize");
  const status = $("#docPreviewStatus"), body = $("#docPreviewBody");
  const empty = $("#docPreviewEmpty"), download = $<HTMLButtonElement>("#btnDocPreviewDownload");
  const languageLabel = $("#docPreviewLanguage"), notice = $("#docPreviewNotice");
  const eyebrow = $("#docPreviewEyebrow");
  const fullscreenButton = app.$<HTMLButtonElement>("#btnDocPreviewFullscreen");
  const chatView = $("#chatView"), pane = matchMedia(PANE_QUERY);
  let current: DocPreviewTarget | null = null, blob: Blob | null = null, objectUrl: string | null = null, token = 0;
  let opener: HTMLElement | null = null, openerResourceID: string | null = null, restoreOnClose = true;
  let rawText = "", fullscreen = false, paneMode = false;
  let officeKind: string | null = null, officeRender = 0, pptxWidth = 0, pptxTimer = 0;

  const copyButton: HTMLButtonElement & { _copyFeedbackTimer?: number } = createCopyButton(app, "doc-preview-copy");
  copyButton.id = "btnDocPreviewCopy";
  copyButton.hidden = true;
  download.before(copyButton);
  copyButton.addEventListener("click", () => {
    const target = current;
    if (!target) return;
    void copyResourceText(copyButton, app, async () => {
      // The preview already owns the raw text; over-cap files fail instead of fetching.
      if (Number(target.resource.size) > TEXT_PREVIEW_LIMIT) return "";
      return rawText;
    });
  });
  const resetCopy = () => {
    clearTimeout(copyButton._copyFeedbackTimer);
    copyButton.classList.remove("is-copied", "is-copy-failed");
    copyButton.setAttribute("aria-label", app.t("copyMessage"));
    copyButton.title = app.t("copyMessage");
    const feedback = copyButton.querySelector(".copy-feedback");
    if (feedback) feedback.textContent = "";
  };

  const updateFullscreenButton = () => {
    if (!fullscreenButton) return;
    const key = fullscreen ? "docPreviewExitFullscreen" : "docPreviewFullscreen";
    fullscreenButton.dataset.i18nAriaLabel = key;
    fullscreenButton.dataset.i18nTitle = key;
    fullscreenButton.setAttribute("aria-label", app.t(key));
    fullscreenButton.title = app.t(key);
    fullscreenButton.querySelector("use")?.setAttribute("href", `/assets/fluent-icons.svg#fluent-${fullscreen ? "arrow_minimize" : "arrow_maximize"}-24`);
  };

  const show = () => {
    const targetPane = pane.matches && !fullscreen;
    dialog.classList.toggle("is-pane", targetPane);
    dialog.classList.toggle("is-fullscreen", fullscreen);
    chatView.classList.toggle("has-doc", targetPane);
    if (dialog.open && paneMode !== targetPane) {
      dialog.close();
    }
    if (!dialog.open) {
      if (targetPane) dialog.show();
      else dialog.showModal();
    }
    paneMode = targetPane;
  };

  // Full screen is always a modal so the chat behind it stays inert; leaving it
  // returns to the pane or the plain modal according to the current window.
  const setFullscreen = (next: boolean) => {
    if (!dialog.open || fullscreen === next) return;
    fullscreen = next;
    document.body.classList.toggle("doc-preview-fullscreen", next);
    updateFullscreenButton();
    show();
    if (!dialog.open) return;
    if (next) title.focus({ preventScroll: true });
    else fullscreenButton?.focus({ preventScroll: true });
  };

  const leaveFullscreen = () => {
    fullscreen = false;
    document.body.classList.remove("doc-preview-fullscreen");
    dialog.classList.remove("is-fullscreen");
    updateFullscreenButton();
  };

  // Crossing the breakpoint keeps the document: the pane becomes an overlay, or back.
  const syncMode = () => {
    if (!dialog.open || fullscreen || pane.matches === paneMode) return;
    show();
    title.focus({ preventScroll: true });
  };

  const contentPath = (roomId: string, id: string) => `/rooms/${encodeURIComponent(roomId)}/resources/${encodeURIComponent(id)}/content`;

  const clearFrame = () => {
    codeEditor?.dispose();
    codeEditor = null;
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
    dialog.classList.remove("is-pdf", "is-office", "is-code");
  };

  const renderText = async (text: string, format: DocFormat, request: number) => {
    copyButton.hidden = false;
    languageLabel.textContent = format.label || "";
    languageLabel.hidden = !format.label;
    if (!text) { empty.hidden = false; return; }
    dialog.classList.add("is-code");
    const host = document.createElement("div");
    host.className = "doc-monaco";
    body.append(host);
    empty.hidden = true;
    try {
      const module = await loadMonaco();
      // Another document or a close may have run while the import was pending.
      if (request !== token || !dialog.open || !host.isConnected) return;
      codeEditor = module.createCodePreviewEditor({
        container: host,
        value: text,
        language: format.language || "plaintext",
      });
    } catch {
      host.remove();
      if (request !== token || !dialog.open) return;
      // Let the plain block use the normal padded scroll area.
      dialog.classList.remove("is-code");
      body.append(plainCode(text, format));
    }
  };

  const showTooLarge = (format: DocFormat) => {
    clearFrame();
    const office = OFFICE_KINDS.has(format.kind);
    copyButton.hidden = office;
    // A render from the previous document may still be running. Invalidate it
    // before clearing the body so it cannot append into the new preview.
    if (office) { officeRender++; officeKind = null; }
    body.textContent = "";
    empty.hidden = true;
    languageLabel.textContent = office ? "" : format.label || "";
    languageLabel.hidden = office || !format.label;
    const key = office ? "docPreviewOfficeTooLarge" : "docPreviewTooLarge";
    notice.textContent = app.t(key);
    notice.dataset.i18n = key;
    notice.hidden = false;
    status.textContent = "";
    // The blob is fetched on click, so a huge file still downloads.
    download.disabled = false;
  };

  const renderOfficeDocument = async (kind: string, data: Blob, request: number, width = 0) => {
    officeKind = kind;
    const render = ++officeRender;
    dialog.classList.add("is-office");
    copyButton.hidden = true;
    languageLabel.hidden = true;
    // Render into a private container. A render from an earlier document can
    // finish after the user has switched files; it must never touch the live body.
    const host = document.createElement("div");
    host.className = "office-preview";
    if (width) {
      // A reflow (resize, full screen) keeps the deck already on screen while the
      // new one is laid out in a hidden, out-of-flow host, then swaps in one paint.
      host.style.cssText = `position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;width:${width}px;`;
      body.append(host);
    } else body.replaceChildren(host);
    empty.hidden = true;
    notice.hidden = true;
    // The blob is already here, so download stays available while parsing or after a failure.
    download.disabled = false;
    const module = await import("/assets/chat/office-preview.js");
    if (request !== token || render !== officeRender || !host.isConnected) { host.remove(); return; }
    try {
      await module.renderOffice(kind, data, host, {
        width: width || undefined,
        onProgress: () => { if (request === token && render === officeRender) status.textContent = app.t("resourceLoading"); },
      });
    } catch (error) {
      host.remove();
      if (request === token && render === officeRender) status.textContent = "";
      throw error;
    }
    if (request !== token || render !== officeRender || !host.isConnected) { host.remove(); return; }
    host.style.cssText = "";
    body.replaceChildren(host);
    if (kind === "pptx") pptxWidth = Math.round(width || body.clientWidth);
    status.textContent = "";
    empty.hidden = body.children.length > 0;
  };

  // A fixed-width slide deck must be laid out again when the reading pane grows
  // (full screen, splitter drag, breakpoint change), or it stays pane-sized.
  const resizePptx = () => {
    if (!dialog.open || officeKind !== "pptx" || !blob) return;
    const width = Math.round(body.clientWidth);
    if (width < 200 || Math.abs(width - pptxWidth) < 8) return;
    clearTimeout(pptxTimer);
    pptxTimer = window.setTimeout(() => {
      if (dialog.open && officeKind === "pptx" && blob) {
        void renderOfficeDocument("pptx", blob, token, width).catch(() => undefined);
      }
    }, 150);
  };
  if (typeof ResizeObserver === "function") new ResizeObserver(resizePptx).observe(body);

  // PDF and SVG bytes load through a blob URL; only an explicit element renders them.
  const showBlob = (data: Blob, type: string, request: number, make: (url: string) => HTMLElement) => {
    objectUrl = URL.createObjectURL(data.type === type ? data : data.slice(0, data.size, type));
    const node = make(objectUrl);
    node.addEventListener("error", () => {
      if (request !== token) return; // a superseded blob must not clear the live preview
      clearFrame(); body.textContent = "";
      status.textContent = app.t("docPreviewFailed"); download.disabled = false;
    }, { once: true });
    body.replaceChildren(node);
  };

  const renderPdf = (resource: Resource, data: Blob, request: number) => {
    const frame = document.createElement("iframe");
    frame.className = "doc-pdf-frame"; frame.title = resource.name;
    copyButton.hidden = true;
    showBlob(data, "application/pdf", request, (url) => { frame.src = url; return frame; });
    dialog.classList.add("is-pdf"); languageLabel.textContent = "PDF"; languageLabel.hidden = false;
    empty.hidden = true; notice.hidden = true;
    status.textContent = ""; download.disabled = false;
  };

  // SVG decodes in an isolated image context: scripts do not run, external refs do not load.
  const renderSvg = (resource: Resource, data: Blob, request: number) => {
    const image = document.createElement("img");
    image.className = "doc-svg-image"; image.alt = resource.name;
    copyButton.hidden = true;
    showBlob(data, "image/svg+xml", request, (url) => { image.src = url; return image; });
    languageLabel.textContent = "SVG"; languageLabel.hidden = false;
    empty.hidden = true; notice.hidden = true;
    status.textContent = ""; download.disabled = false;
  };

  const open = async (roomId: string, resource: Resource, source: unknown) => {
    opener = source instanceof HTMLElement ? source : null;
    openerResourceID = source instanceof HTMLElement ? source.dataset.previewResource || null : null;
    restoreOnClose = true;
    current = { roomId, resource };
    const request = ++token;
    const format = docPreviewFormat(resource) || { kind: "markdown", language: "", label: "" };
    blob = null;
    rawText = "";
    copyButton.hidden = true;
    resetCopy();
    clearFrame();
    officeKind = null;
    pptxWidth = 0;
    clearTimeout(pptxTimer);
    const eyebrowKey = format.kind === "markdown" ? "docPreviewEyebrow" : "docPreviewFileEyebrow";
    eyebrow.dataset.i18n = eyebrowKey;
    eyebrow.textContent = app.t(eyebrowKey);
    title.textContent = resource.name;
    size.textContent = formatBytes(resource.size);
    status.textContent = app.t("resourceLoading");
    body.textContent = "";
    empty.hidden = true;
    notice.hidden = true;
    notice.textContent = "";
    delete notice.dataset.i18n;
    languageLabel.hidden = true;
    languageLabel.textContent = "";
    download.disabled = true;
    if (app.preserveReadingLayout) await app.preserveReadingLayout(show);
    else show();
    if (request !== token) return;
    title.focus({ preventScroll: true });
    const office = OFFICE_KINDS.has(format.kind);
    officeKind = office ? format.kind : null;
    const limit = office ? OFFICE_PREVIEW_LIMIT : TEXT_PREVIEW_LIMIT;
    if (format.kind !== "pdf" && Number(resource.size) > limit) { showTooLarge(format); return; }
    try {
      const data = await app.apiBlob(contentPath(roomId, resource.id));
      if (request !== token) return;
      blob = data;
      if (format.kind !== "pdf" && data.size > limit) { showTooLarge(format); return; }
      if (format.kind === "pdf") { renderPdf(resource, data, request); return; }
      if (format.kind === "svg") { renderSvg(resource, data, request); return; }
      if (office) { await renderOfficeDocument(format.kind, data, request); return; }
      const text = await data.text();
      if (request !== token) return;
      rawText = text;
      if (format.kind === "text") void renderText(text, format, request);
      else {
        renderMarkdown(body, text, app);
        empty.hidden = body.children.length > 0;
        copyButton.hidden = false;
      }
      status.textContent = "";
      download.disabled = false;
    } catch {
      if (request === token) {
        clearFrame();
        body.textContent = "";
        empty.hidden = true;
        copyButton.hidden = true;
        if (office) {
          status.textContent = "";
          notice.textContent = app.t("docPreviewOfficeFailed");
          notice.dataset.i18n = "docPreviewOfficeFailed";
          notice.hidden = false;
          download.disabled = false;
        } else status.textContent = app.t("docPreviewFailed");
      }
    }
  };

  interface FocusReplacement {
    (resourceID: string | null, allowComposer?: boolean): void;
    until?: number;
  }
  const focusReplacement: FocusReplacement = (resourceID, allowComposer = false) => {
    if (!resourceID) {
      if (allowComposer) app.focusChatComposer?.({ force: true });
      return;
    }
    const query = `#msgList [data-preview-resource="${CSS.escape(resourceID)}"]`;
    const replacement = query ? document.querySelector(query) : null;
    if (replacement instanceof HTMLElement && replacement.getClientRects().length) {
      replacement.focus({ preventScroll: true });
      return;
    }
    // The message list may be halfway through an async card rerender. Retry
    // briefly, but never steal focus if the reader has already clicked elsewhere.
    const active = document.activeElement;
    if (active && active !== document.body && active.id !== "msgInput") return;
    if (performance.now() < (focusReplacement.until ?? 0)) {
      requestAnimationFrame(() => focusReplacement(resourceID, allowComposer));
      return;
    }
    if (allowComposer && (document.activeElement === document.body || document.activeElement?.id === "msgInput")) {
      document.querySelector<HTMLElement>("#msgInput")?.focus({ preventScroll: true });
    }
  };

  const close = (restoreFocus = true) => {
    restoreOnClose = restoreFocus;
    if (!restoreFocus) opener = null;
    // Invalidate in-flight fetches and Office renders before the close event
    // runs, so none of them can repaint the preview after it starts closing.
    token++;
    officeRender++;
    officeKind = null;
    clearTimeout(pptxTimer);
    // Closing from full screen leaves the locked page as part of the same step.
    if (fullscreen) leaveFullscreen();
    // Remove the column class now; the queued close event must not leave Tasks
    // hidden behind a column the task pane is about to take back.
    chatView.classList.remove("has-doc");
    if (dialog.open) dialog.close();
    else restoreOnClose = true;
  };

  const downloadDocument = async () => {
    const target = current;
    if (!target) return;
    let data = blob;
    if (!data) {
      download.disabled = true;
      try {
        data = await app.apiBlob(contentPath(target.roomId, target.resource.id));
        if (current !== target) return;
        blob = data;
      } catch {
        if (current === target) status.textContent = app.t("docPreviewFailed");
        return;
      } finally {
        if (current === target) download.disabled = false;
      }
    }
    const url = URL.createObjectURL(data), link = document.createElement("a");
    link.href = url;
    link.download = String(target.resource.name).replace(/[\\/\u0000-\u001f\u007f]/g, "_") || "download";
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  app.openDocPreview = (roomId: string, resource: Resource, source: HTMLElement | null) => { void open(roomId, resource, source); };
  app.closeDocPreview = (restoreFocus = true) => close(restoreFocus);
  app.registerDismissibleSurface?.("docPreview", { element: dialog, close: (restore = true) => close(restore) });
  updateFullscreenButton();

  app.$("#btnCloseDocPreview")?.addEventListener("click", () => close());
  fullscreenButton?.addEventListener("click", () => setFullscreen(!fullscreen));
  download.addEventListener("click", downloadDocument);
  // A drag that starts in the document and ends on the backdrop produces a click
  // whose target is the dialog; closeOnBackdrop only honors a press and release
  // on the backdrop, and the pane and full screen have no backdrop to hit.
  closeOnBackdrop(dialog, () => { if (!fullscreen && !dialog.classList.contains("is-pane")) close(); });
  const escapePreview = (event: Event | null) => {
    const key = event && "key" in event && typeof event.key === "string" ? event.key : "";
    const altKey = Boolean(event && "altKey" in event && event.altKey);
    if (!event || altKey || key !== "Escape" || !dialog.open) return;
    if (!fullscreen && dialog.classList.contains("is-pane")) return; // docked panes leave Esc to the page
    event.preventDefault();
    event.stopPropagation();
    if (fullscreen) setFullscreen(false);
    else close();
  };
  document.addEventListener("keydown", (event) => {
    // Capture Escape while the preview is open: leaving full screen closes and
    // reopens the dialog, and the reopened dialog must still apply its mode guard.
    escapePreview(event);
  }, true);
  dialog.addEventListener("cancel", escapePreview);
  dialog.addEventListener("close", () => {
    // A breakpoint switch or leaving full screen closes and reopens the same
    // dialog. Its queued close event must not wipe the document that is already
    // back on screen, so it is stale whenever the dialog has been reopened.
    if (dialog.open) { restoreOnClose = true; return; }
    const shouldRestore = restoreOnClose;
    restoreOnClose = true;
    token++;
    leaveFullscreen();
    officeRender++;
    officeKind = null;
    pptxWidth = 0;
    clearTimeout(pptxTimer);
    current = null; blob = null; rawText = "";
    copyButton.hidden = true;
    resetCopy();
    clearFrame();
    chatView.classList.remove("has-doc");
    dialog.classList.remove("is-pane");
    title.textContent = ""; size.textContent = ""; status.textContent = "";
    body.textContent = ""; empty.hidden = true; download.disabled = true;
    languageLabel.hidden = true; languageLabel.textContent = "";
    notice.hidden = true; notice.textContent = ""; delete notice.dataset.i18n;
    const target = opener; opener = null;
    if (!shouldRestore) return;
    if (target?.isConnected && target.getClientRects().length) { target.focus({ preventScroll: true }); return; }
    // Inbox polling can rerender the message list while the preview is open,
    // replacing the button that opened it. Focus the current equivalent.
    const resourceID = openerResourceID;
    openerResourceID = null;
    focusReplacement.until = performance.now() + 600;
    focusReplacement(resourceID, true);
  });
  const onChange = () => syncMode();
  if (pane.addEventListener) pane.addEventListener("change", onChange);
  else pane.addListener(onChange);
  document.addEventListener("chat-room-activated", () => close(false));
}