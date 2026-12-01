import { createRandomId, LS } from "./state.js";
import { isRoomAdmin } from "./admin-badge.js";
import { iconNode } from "./icons.js";
import { isUnsafeDiagram, rememberDiagramSource, renderDiagram, showDiagramFallback } from "./diagram-viewer.js";
import { docPreviewFormat } from "./resource-format.js";
import { copyTextToClipboard } from "./clipboard.js";
import { enhanceCodeElement } from "./shiki.js";
import { appendFootnotes, decorateLinks, prepareFootnotes, replaceFootnoteTokens } from "./markdown-footnotes.js";
import type { App, ChatError, I18nElement, Resource } from "./app-types.js";

interface MentionToken { token: string; name: string; literal: string }
interface ResourceCard extends HTMLElement { _resourceUrl?: string; _previewElement?: HTMLElement }
interface ResourceCardRef { card: ResourceCard; roomId?: string } interface ResourcePayload { resource: Resource }
interface CopyToolButton extends HTMLButtonElement { _feedbackTimer?: number }
interface CodeBlockElement extends HTMLDivElement { _codeScrollLeft?: number }
type PreviewKind = "img" | "audio" | "video" | ""; type PreviewMedia = HTMLImageElement | HTMLAudioElement | HTMLVideoElement;
export { copyTextToClipboard };

const mentionPattern = /<at>@([^<]+)<\/at>/g;
const resourcePattern = /\[\[resource:([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\]\]/gi;
const previewUrls = new Map<Element, string>();
const sanitizerTags = new Map<string, boolean>();
let previewObserver: MutationObserver | null = null;

// Raw HTML is not a formatting surface here: unknown tags must stay visible as
// text instead of disappearing inside the sanitizer. Known safe tags still pass
// through, and DOMPurify remains the final gate.
function preserveRawHtml(value: string): string {
  return String(value).replace(/<[^>]*>/g, (tag) => {
    const name = /^<\/?([A-Za-z][\w:-]*)/.exec(tag)?.[1];
    return name && sanitizerKeepsTag(name) ? tag : escapeHtmlText(tag);
  });
}

const SANITIZER_TAG_CACHE_MAX = 256;
function sanitizerKeepsTag(name: string): boolean {
  const key = name.toLowerCase();
  const kept = sanitizerTags.get(key);
  if (kept !== undefined) return kept;
  // A message with endless distinct tag names must not probe DOMPurify forever;
  // past the cap, unknown tags simply stay literal text.
  if (sanitizerTags.size >= SANITIZER_TAG_CACHE_MAX) return false;
  const probe = `<${key}></${key}>`;
  const keeps = window.DOMPurify.sanitize(probe).toLowerCase().includes(`<${key}`);
  sanitizerTags.set(key, keeps);
  return keeps;
}

function escapeHtmlText(value: string): string {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[char] ?? char);
}

/**
 * Render plain text that may contain resource markers into attachment cards.
 * System relay rows use this instead of textContent so inbound files stay openable.
 */
export function renderResourceText(root: HTMLElement, text: string, app: App) {
  root.textContent = text;
  for (const resource of replaceResourceMarkers(root, app)) {
    void loadResourceCard(resource.card, resource.roomId ?? "", app);
  }
}

export function renderMarkdown(root: HTMLElement, text: string, app: App) {
  const mentions: MentionToken[] = [], diagrams = new Map<string, string>();
  const nonce = createRandomId();
  const notes = prepareFootnotes(text, nonce);
  const source = notes.source.replace(mentionPattern, (_, name) => {
    const token = `CHATMENTION${nonce}${mentions.length}END`;
    mentions.push({ token, name, literal: `<at>@${name}</at>` });
    return token;
  });
  const renderer = new window.marked.Renderer(), renderCode = renderer.code.bind(renderer);
  renderer.html = ({ text }) => preserveRawHtml(text);
  renderer.code = (token) => {
    if ((token.lang || "").trim().toLowerCase().split(/\s+/)[0] !== "mermaid") return renderCode(token);
    const key = `CHATDIAGRAM${nonce}${diagrams.size}END`;
    const literalToken = new RegExp(`CHATMENTION${nonce}\\d+END`, "g");
    diagrams.set(key, token.text.replace(literalToken, (value) => mentions.find((mention) => mention.token === value)?.literal || value));
    return `<div data-chat-mermaid="${key}"></div>`;
  };
  const parsed = window.marked.parse(source, { gfm: true, breaks: true, async: false, renderer });
  const fragment = window.DOMPurify.sanitize(parsed, { RETURN_DOM_FRAGMENT: true });
  replaceMentionTokens(fragment, mentions, app);
  replaceFootnoteTokens(fragment, notes);
  appendFootnotes(fragment, notes);
  const resources = replaceResourceMarkers(fragment, app);
  const diagramNodes = [...fragment.querySelectorAll<HTMLElement>("[data-chat-mermaid]")];
  for (const node of diagramNodes) {
    const source = diagrams.get(node.dataset.chatMermaid ?? "");
    node.removeAttribute("data-chat-mermaid"); node.className = "mermaid-diagram";
    if (source !== undefined) {
      const unsafe = isUnsafeDiagram(source);
      showDiagramFallback(node, source, app, !unsafe);
      if (!unsafe) activateDiagram(node, source, app);
    }
  }
  decorateLinks(fragment);
  wrapTables(fragment);
  fragment.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((input) => { input.disabled = true; });
  const codeBlocks = [...fragment.querySelectorAll<HTMLElement>("pre > code")];
  for (const code of codeBlocks) decorateCodeBlock(code, app);
  root.appendChild(fragment);
  // Highlight after insertion: the escaped text is readable while the bundle loads.
  for (const code of codeBlocks) void enhanceCodeElement(code);
  for (let i = 0; i < diagramNodes.length; i++) {
    const node = diagramNodes[i];
    const source = diagrams.get(`CHATDIAGRAM${nonce}${i}END`);
    if (node && !isUnsafeDiagram(source)) void renderDiagram(node, source, app);
  }
  for (const resource of resources) void loadResourceCard(resource.card, resource.roomId ?? "", app);
}

// A narrow screen scrolls the table inside a frame instead of widening the message.
function wrapTables(fragment: DocumentFragment | HTMLElement) {
  for (const table of fragment.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-table";
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
}

function decorateCodeBlock(code: HTMLElement, app: App) {
  const pre = code.parentElement;
  if (!pre || pre.closest(".mermaid-diagram") || pre.parentElement?.classList.contains("code-block")) return;
  const block: CodeBlockElement = document.createElement("div"), head = document.createElement("div");
  block.className = "code-block";
  head.className = "code-block-head";
  pre.replaceWith(block);
  const language = (/language-(\S+)/.exec(code.className) || [])[1];
  if (language) {
    const label = document.createElement("span");
    label.className = "code-language";
    label.textContent = language.toLowerCase();
    head.append(label);
  }
  head.append(codeToolbar(code, pre, block, app));
  // The floating toolbar sits over the code's top-right corner. Hide it while a
  // pointer drag starts inside the code so pointerup selects code, not the toolbar.
  pre.addEventListener("pointerdown", () => {
    head.classList.add("is-selecting");
    const done = () => {
      head.classList.remove("is-selecting");
      window.removeEventListener("pointerup", done, true);
      window.removeEventListener("pointercancel", done, true);
    };
    window.addEventListener("pointerup", done, true);
    window.addEventListener("pointercancel", done, true);
  });
  block.append(head, pre);
}

function codeToolbar(code: HTMLElement, pre: HTMLElement, block: CodeBlockElement, app: App) {
  const toolbar = document.createElement("div");
  toolbar.className = "code-toolbar";
  const wrap = codeToolButton("code-wrap-toggle", "wrapCode", app, wrapIcon());
  wrap.setAttribute("aria-pressed", "false");
  wrap.addEventListener("click", (event) => {
    event.stopPropagation();
    // A pointer click should not pin the toolbar open; hovering is enough on desktop, focus on touch.
    if (event.detail > 0 && !matchMedia("(pointer: coarse)").matches) wrap.blur();
    const wrapped = !block.classList.contains("is-wrapped");
    if (wrapped) block._codeScrollLeft = pre.scrollLeft;
    block.classList.toggle("is-wrapped", wrapped);
    wrap.setAttribute("aria-pressed", String(wrapped));
    pre.scrollLeft = wrapped ? 0 : block._codeScrollLeft || 0;
  });
  const copy = codeToolButton("code-copy-button", "copyMessage", app, copyIcon(), checkIcon());
  copy.addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.detail > 0 && !matchMedia("(pointer: coarse)").matches) copy.blur();
    void copyCode(copy, code, app);
  });
  toolbar.append(wrap, copy);
  return toolbar;
}

function codeToolButton(className: string, key: string, app: App, ...icons: SVGElement[]): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `code-tool-button ${className}`;
  button.setAttribute("aria-label", app.t(key));
  button.title = app.t(key);
  button.dataset.i18nAriaLabel = key;
  button.dataset.i18nTitle = key;
  button.append(...icons);
  return button;
}

const wrapIcon = () => iconNode("text_wrap", "code-tool-icon code-wrap-icon");
const copyIcon = () => iconNode("copy", "code-tool-icon code-copy-icon");
const checkIcon = () => iconNode("checkmark", "code-tool-icon code-check-icon");

async function copyCode(button: CopyToolButton, code: HTMLElement, app: App) {
  const copied = await copyTextToClipboard(code.textContent ?? "");
  clearTimeout(button._feedbackTimer);
  button.classList.toggle("is-copied", copied);
  button.classList.toggle("is-copy-failed", !copied);
  const key = copied ? "copiedMessage" : "copyMessageFailed";
  button.setAttribute("aria-label", app.t(key));
  button.title = app.t(key);
  button._feedbackTimer = window.setTimeout(() => {
    button.classList.remove("is-copied", "is-copy-failed");
    button.setAttribute("aria-label", app.t("copyMessage"));
    button.title = app.t("copyMessage");
  }, 1600);
}

// A rendered diagram is a button: click, Enter, or Space opens the readable overlay.
function activateDiagram(node: HTMLElement, source: string, app: App) {
  node.tabIndex = 0;
  node.setAttribute("role", "button");
  node.dataset.i18nAriaLabel = "openDiagram";
  node.setAttribute("aria-label", app.t("openDiagram"));
  rememberDiagramSource(node, source);
  const open = (event: Event) => {
    const svg = node.querySelector("svg");
    if (!svg || !app.openDiagram) return;
    event.preventDefault();
    event.stopPropagation();
    app.openDiagram(svg, source);
  };
  // Focus belongs in the viewer; closing returns it here.
  node.addEventListener("mousedown", (event) => { if (node.querySelector("svg")) event.preventDefault(); });
  node.addEventListener("click", open);
  node.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") open(event);
  });
}

function replaceResourceMarkers(fragment: DocumentFragment | HTMLElement, app: App): ResourceCardRef[] {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT), nodes: Node[] = [], cards: ResourceCardRef[] = [], roomId = app.state.room?.id;
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    if (node.parentElement?.closest("code, pre, a")) continue;
    const value = node.nodeValue || "", replacement = document.createDocumentFragment();
    let last = 0, match;
    resourcePattern.lastIndex = 0;
    while ((match = resourcePattern.exec(value))) {
      replacement.append(document.createTextNode(value.slice(last, match.index)));
      const card: ResourceCard = document.createElement("span"), status = document.createElement("span");
      card.className = "chat-resource"; card.dataset.resourceId = match[1]; card.setAttribute("role", "group");
      status.className = "resource-status"; status.setAttribute("role", "status");
      status.textContent = app.t("resourceLoading"); card.append(status); replacement.append(card);
      cards.push({ card, roomId }); last = resourcePattern.lastIndex;
    }
    if (last) { replacement.append(document.createTextNode(value.slice(last))); node.parentNode?.replaceChild(replacement, node); }
  }
  return cards;
}
async function loadResourceCard(card: ResourceCard, roomId: string, app: App) {
  try {
    const id = card.dataset.resourceId ?? "";
    const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/resources/${encodeURIComponent(id)}`) as ResourcePayload;
    if (!card.isConnected) return;
    const resource = result.resource, type = (String(resource.mimeType).split(";")[0] ?? "").toLowerCase();
    card.setAttribute("aria-label", resource.name);
    const info = document.createElement("span"), name = document.createElement("span"), size = document.createElement("span"), actions = document.createElement("span"), status = document.createElement("span");
    info.className = "resource-info"; name.className = "resource-name"; name.textContent = resource.name;
    size.className = "resource-size"; size.textContent = formatBytes(resource.size); info.append(name, size);
    actions.className = "resource-actions"; status.className = "resource-status"; status.setAttribute("role", "status");
    card.replaceChildren(info, actions, status);
    const download = resourceButton("resourceDownload", resource.name, () => downloadResource(card, roomId, id, resource, app, status, download), app);
    download.classList.add("resource-download");
    if (isRoomAdmin(app)) {
      let remove: HTMLButtonElement;
      remove = resourceMenuItem("resourceDelete", () => deleteResource(card, roomId, id, resource, app, status, remove), app);
      actions.append(resourceSplit(app, resource, download, remove));
    } else actions.append(download);
    const docFormat = docPreviewFormat(resource);
    if (previewKind(type) || docFormat) {
      const preview = resourceButton("resourcePreview", resource.name, () => docFormat
        ? app.openDocPreview(roomId, resource, preview)
        : previewResource(card, roomId, id, resource, type, preview, app, status), app);
      preview.dataset.previewResource = resource.id;
      actions.append(preview);
      // Media you sent yourself is shown inline; other people's media stays collapsed.
      if (!docFormat && card.closest(".msg.own")) void previewResource(card, roomId, id, resource, type, preview, app, status);
    }
  } catch (error) { if (card.isConnected) setResourceError(card, app, error instanceof Error && (error as ChatError).status === 404 ? "resourceDeleted" : "resourceFailed"); }
}
function setResourceButton(button: HTMLButtonElement, key: string, name: string, app: App) {
  button.dataset.i18n = key;
  const label = button.querySelector(".i18n-label");
  if (label) label.textContent = app.t(key); else button.textContent = app.t(key);
  button.setAttribute("aria-label", `${app.t(key)}: ${name}`);
}
function resourceButton(key: string, name: string, action: () => void, app: App): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button"; button.className = "btn ghost small resource-button";
  const label = document.createElement("span");
  label.className = "i18n-label"; label.textContent = app.t(key);
  button.append(iconNode(key === "resourceDownload" ? "arrow_download" : "eye"), label);
  button.addEventListener("click", action);
  setResourceButton(button, key, name, app);
  return button;
}
function resourceMenuItem(key: string, action: () => void, app: App): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button"; button.className = "menu-action danger-text"; button.setAttribute("role", "menuitem");
  button.dataset.i18n = key;
  const label = document.createElement("span");
  label.className = "i18n-label"; label.textContent = app.t(key);
  button.append(iconNode("delete"), label);
  button.addEventListener("click", action); return button;
}
function resourceSplit(app: App, resource: Resource, download: HTMLButtonElement, item: HTMLButtonElement): HTMLElement {
  const group = document.createElement("span"), toggle = document.createElement("button"), menu = document.createElement("span");
  group.className = "resource-split";
  toggle.type = "button"; toggle.className = "btn ghost small resource-button resource-split-toggle";
  toggle.setAttribute("aria-haspopup", "menu"); toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("data-i18n-aria-label", "resourceMoreActions");
  (toggle as I18nElement)._i18nValues = { name: resource.name };
  toggle.setAttribute("aria-label", app.t("resourceMoreActions", { name: resource.name }));
  toggle.append(iconNode("chevron_down"));
  menu.className = "resource-split-menu"; menu.hidden = true; menu.setAttribute("role", "menu"); menu.append(item);
  group.append(download, toggle, menu);
  function close(focusToggle = false) {
    if (menu.hidden) return;
    menu.hidden = true; toggle.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside);
    if (focusToggle) toggle.focus();
  }
  function open() {
    if (!menu.hidden) return;
    menu.hidden = false; toggle.setAttribute("aria-expanded", "true");
    document.addEventListener("click", outside); item.focus();
  }
  function outside(event: MouseEvent) { if (!group.isConnected || !group.contains(event.target as Node)) close(); }
  item.addEventListener("click", () => close(), { capture: true });
  toggle.addEventListener("click", () => { if (menu.hidden) open(); else close(true); });
  toggle.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); open(); }
  });
  menu.addEventListener("keydown", (event) => {
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')], index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape") { event.preventDefault(); close(true); }
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") { event.preventDefault(); (event.key === "Home" ? items[0] : items.at(-1))?.focus(); }
  });
  group.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) { event.preventDefault(); close(true); }
  });
  group.addEventListener("focusout", (event) => { if (!menu.hidden && !group.contains(event.relatedTarget as Node)) close(); });
  return group;
}
async function deleteResource(card: ResourceCard, roomId: string, id: string, resource: Resource, app: App, status: HTMLElement, button: HTMLButtonElement) {
  if (!(await app.confirmAction(app.t("resourceDeleteConfirm", { name: resource.name })))) return;
  button.disabled = true;
  status.textContent = app.t("resourceDeleting");
  try {
    await app.api(`/rooms/${encodeURIComponent(roomId)}/resources/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-session-id": LS.sessionID }, body: "{}" });
    if (!card.isConnected) return;
    card._previewElement?.remove();
    if (card._resourceUrl) URL.revokeObjectURL(card._resourceUrl);
    previewUrls.delete(card); delete card._resourceUrl; delete card._previewElement;
    card.querySelector(".resource-actions")?.remove();
    status.textContent = app.t("resourceDeleted");
    // The same file can appear in quoted or repeated messages; mark those copies too.
    for (const other of document.querySelectorAll<HTMLElement>(".chat-resource")) {
      if (other === card || other.dataset.resourceId !== id) continue;
      other.querySelector(".resource-actions")?.remove();
      const otherStatus = other.querySelector(".resource-status");
      if (otherStatus) otherStatus.textContent = app.t("resourceDeleted");
    }
  } catch {
    if (card.isConnected) { status.textContent = app.t("resourceDeleteFailed"); button.disabled = false; }
  }
}
async function downloadResource(card: ResourceCard, roomId: string, id: string, resource: Resource, app: App, status: HTMLElement, button: HTMLButtonElement) {
  if (!card.isConnected || button.disabled) return;
  button.disabled = true;
  status.textContent = app.t("resourceLoading");
  try {
    const blob = await app.apiBlob(`/rooms/${encodeURIComponent(roomId)}/resources/${encodeURIComponent(id)}/content`);
    if (!card.isConnected) return;
    const url = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = url; link.download = String(resource.name).replace(/[\\/\u0000-\u001f\u007f]/g, "_") || "download";
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent = "";
  } catch { if (card.isConnected) status.textContent = app.t("resourceFailed"); }
  finally { if (card.isConnected) button.disabled = false; }
}
async function previewResource(card: ResourceCard, roomId: string, id: string, resource: Resource, type: string, button: HTMLButtonElement, app: App, status: HTMLElement) {
  if (!card.isConnected || button.disabled) return;
  button.disabled = true;
  const current = card._previewElement;
  if (current) {
    try {
      await app.preserveReadingLayout(() => {
        current.remove();
        setResourceButton(button, "resourcePreview", resource.name, app); button.disabled = false;
      });
      if (card._resourceUrl) URL.revokeObjectURL(card._resourceUrl);
      previewUrls.delete(card); delete card._resourceUrl; delete card._previewElement;
    } catch {
      if (!card.isConnected) return;
    } finally { if (card.isConnected) button.disabled = false; }
    return;
  }
  status.textContent = app.t("resourceLoading");
  let url: string | undefined;
  let media: PreviewMedia | undefined;
  const fail = () => {
    media?.remove(); media = undefined;
    if (url) { URL.revokeObjectURL(url); url = undefined; }
    setResourceButton(button, "resourcePreview", resource.name, app); button.disabled = false;
    if (card.isConnected) status.textContent = app.t("resourceFailed");
  };
  try {
    const blob = await app.apiBlob(`/rooms/${encodeURIComponent(roomId)}/resources/${encodeURIComponent(id)}/content`);
    if (!card.isConnected) return;
    const objectUrl = URL.createObjectURL(blob), kind = previewKind(type), element = createPreviewMedia(kind, resource.name);
    url = objectUrl; media = element;
    const ready = waitForMediaSize(element, kind);
    element.addEventListener("error", fail, { once: true });
    element.src = objectUrl;
    // Update the control inside the layout step: a stalled animation frame must not
    // leave the preview open with a disabled button.
    await app.preserveReadingLayout(async () => {
      status.textContent = ""; card.append(element);
      setResourceButton(button, "resourceHide", resource.name, app); button.disabled = false;
      await ready;
    });
    if (!card.isConnected) { fail(); return; }
    card._resourceUrl = objectUrl; card._previewElement = element; previewUrls.set(card, objectUrl); watchPreviewRemoval();
  } catch { fail(); }
  finally { if (card.isConnected) button.disabled = false; }
}
function createPreviewMedia(kind: PreviewKind, name: string): PreviewMedia {
  if (kind === "img") { const image = document.createElement("img"); image.alt = name; return image; }
  const element = document.createElement(kind === "audio" ? "audio" : "video"); element.controls = true; element.preload = "metadata"; return element;
}
function waitForMediaSize(media: PreviewMedia, kind: PreviewKind) {
  const event = kind === "img" ? "load" : "loadedmetadata";
  if (media instanceof HTMLImageElement && media.complete && media.naturalWidth) return Promise.resolve();
  if (media instanceof HTMLMediaElement && media.readyState >= 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    media.addEventListener(event, resolve, { once: true });
    media.addEventListener("error", reject, { once: true });
  });
}
function previewKind(type: string): PreviewKind {
  if (["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"].includes(type)) return "img";
  if (["audio/mpeg", "audio/ogg", "audio/wav", "audio/webm", "audio/mp4"].includes(type)) return "audio";
  if (["video/mp4", "video/webm", "video/ogg"].includes(type)) return "video";
  return "";
}
export function formatBytes(value: unknown): string {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}
function setResourceError(card: ResourceCard, app: App, key = "resourceFailed") {
  card.textContent = "";
  const status = document.createElement("span"); status.className = "resource-status";
  status.setAttribute("role", "status"); status.textContent = app.t(key); card.append(status);
}
function watchPreviewRemoval() {
  const list = document.querySelector("#msgList");
  if (previewObserver || !list) return;
  previewObserver = new MutationObserver((records) => {
    for (const node of records.flatMap((record) => [...record.removedNodes])) {
      if (!(node instanceof Element)) continue;
      for (const card of [node, ...node.querySelectorAll(".chat-resource")]) {
        const url = previewUrls.get(card);
        if (url && !card.isConnected) { URL.revokeObjectURL(url); previewUrls.delete(card); }
      }
    }
  });
  previewObserver.observe(list, { childList: true, subtree: true });
}

function replaceMentionTokens(fragment: DocumentFragment, mentions: MentionToken[], app: App) {
  const names = new Map(mentions.map((item): [string, MentionToken] => [item.token, item]));
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const nodes: Node[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const pieces = (node.nodeValue || "").split(/(CHATMENTION[\da-f-]+\d+END)/g);
    if (pieces.length === 1) continue;
    const replacement = document.createDocumentFragment();
    for (const piece of pieces) {
      const mention = names.get(piece);
      if (!mention) { replacement.appendChild(document.createTextNode(piece)); continue; }
      if (node.parentElement?.closest("code, pre")) {
        replacement.appendChild(document.createTextNode(mention.literal));
        continue;
      }
      const chip = document.createElement("span");
      chip.className = "mention-chip";
      if (app.mentionNames().has(mention.name)) chip.classList.add("member");
      chip.dataset.mention = mention.name;
      chip.textContent = `@${mention.name === "all" ? app.t("allMembers") : mention.name}`;
      replacement.appendChild(chip);
    }
    node.parentNode?.replaceChild(replacement, node);
  }
}
