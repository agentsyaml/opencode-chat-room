import { createRandomId } from "./state.js";

// Props installEditor() defines on the contenteditable element it wraps.
export type EditorElement = HTMLElement & {
  value: string;
  draftValue: string;
  selectionStart: number;
  selectionEnd: number;
  getSelectionOffsets: () => [number, number];
  setCaret: (offset: number) => void;
  moveCaretToLineEdge: (end: boolean) => void;
  setSelectionRange: (start: number, end?: number) => void;
  replaceTextRange: (start: number, end: number, value: string) => void;
  isKnownMention?: (name: string) => boolean;
  mentionLabel?: (name: string) => string;
};

// Optional hooks wired by the caller after installEditor().
type MentionEditor = HTMLElement & {
  isKnownMention?: (name: string) => boolean;
  mentionLabel?: (name: string) => string;
};
type Point = [Node, number];

const trustedChipNames = new Map<string, string>();
const autoSeparator = "\uE000\uE001";
function mentionName(node: HTMLElement): string | null {
  const chip = node.dataset.chatChip;
  const name = chip === undefined ? undefined : trustedChipNames.get(chip);
  return name !== undefined && node.dataset.mention === name ? name : null;
}
function chipLabel(editor: MentionEditor, name: string): string {
  return editor.mentionLabel ? editor.mentionLabel(name) : name;
}

export function editorText(editor: HTMLElement, draft = false): string {
  if (editor.childNodes.length === 1 && editor.firstChild?.nodeName === "BR") return "";
  if (editor.childNodes.length === 1 && editor.firstChild?.nodeName === "DIV" && editor.firstElementChild?.nodeName === "BR") return "";
  let value = "";
  const block = (node: Node | undefined) => node?.nodeName === "DIV";
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) value += draft ? encodeDraftText(node.nodeValue ?? "") : node.nodeValue ?? "";
    else if (node instanceof HTMLElement) {
      const mention = mentionName(node), text = node.textContent ?? "";
      if (node.dataset.chatAutoSeparator) value += draft && text.startsWith(" ")
        ? autoSeparator + encodeDraftText(text.slice(1)) : draft ? encodeDraftText(text) : text;
      else if (mention !== null) value += `<at>@${mention}</at>`;
      else if (node.tagName === "BR") { if (!node.dataset.chatTail) value += "\n"; }
      else node.childNodes.forEach((child, index, all) => {
        if (index && (block(child) || block(all[index - 1]))) value += "\n";
        if (!(block(child) && child.childNodes.length === 1 && child.firstChild?.nodeName === "BR")) walk(child);
      });
    }
  };
  editor.childNodes.forEach((node, index, all) => {
    if (index && (block(node) || block(all[index - 1]))) value += "\n";
    if (!(block(node) && node.childNodes.length === 1 && node.firstChild?.nodeName === "BR")) walk(node);
  });
  return value;
}

export const editorDraftText = (editor: HTMLElement): string => editorText(editor, true);
export const autoMentionDraft = (name: string): string => `<at>@${name}</at>${autoSeparator}`;
const literalMention = /<at>@([^<]+)<\/at>/g;
function encodeDraftText(text: string): string { return String(text).replace(/\uE000/g, "\uE000\uE000").replace(literalMention, "\uE000$&"); }
function appendText(editor: HTMLElement, text: string): void {
  String(text).split("\n").forEach((line, index) => {
    if (index) editor.append(document.createElement("br"));
    if (line) editor.append(document.createTextNode(line));
  });
}

export function setEditorText(editor: HTMLElement, value: string, draft = false): void {
  editor.replaceChildren();
  const pattern = draft ? /\uE000\uE001|\uE000\uE000|\uE000<at>@([^<]+)<\/at>|<at>@([^<]+)<\/at>/g : /<at>@([^<]+)<\/at>/g;
  let offset = 0, match: RegExpExecArray | null;
  while ((match = pattern.exec(String(value))) !== null) {
    appendText(editor, String(value).slice(offset, match.index));
    if (draft && match[0] === autoSeparator) { editor.append(createAutoSeparator()); offset = pattern.lastIndex; continue; }
    if (draft && match[0] === "\uE000\uE000") { appendText(editor, "\uE000"); offset = pattern.lastIndex; continue; }
    if (draft && match[0].startsWith("\uE000")) { appendText(editor, match[0].slice(1)); offset = pattern.lastIndex; continue; }
    editor.append(createMention(editor, (draft ? match[2] : match[1]) ?? "")); offset = pattern.lastIndex;
  }
  appendText(editor, String(value).slice(offset));
  editor.dataset.empty = value ? "false" : "true";
  pruneTrustedChipNames();
}

export function editorSelectionOffsets(editor: HTMLElement): [number, number] {
  const selection = getSelection();
  if (!selection?.rangeCount || !editor.contains(selection.anchorNode)) return [editorText(editor).length, editorText(editor).length];
  const selected = selection.getRangeAt(0), collapsed = selected.collapsed;
  const offset = (node: Node, position: number, isStart: boolean): number => {
    const element = node instanceof HTMLElement ? node : node.parentElement;
    const chip = element?.closest<HTMLElement>(".editor-mention");
    const raw = lengthBefore(editor, node, position);
    if (chip && editor.contains(chip)) {
      const name = mentionName(chip);
      // A caret strictly inside a non-editable chip (e.g. left there by an
      // ESC-cancelled IME composition) is not a text position; snap to the end.
      // A selection edge inside a chip expands to the whole chip so copy and
      // cut keep the mention token instead of falling back to plain text.
      if (name !== null) {
        const start = lengthBefore(editor, chip, 0), end = start + `<at>@${name}</at>`.length;
        if (raw > start && raw < end) return collapsed || !isStart ? end : start;
      }
    }
    return raw;
  };
  return [offset(selected.startContainer, selected.startOffset, true), offset(selected.endContainer, selected.endOffset, false)];
}

function lengthBefore(root: Node, target: Node, position: number): number {
  const block = (node: Node | undefined) => node?.nodeName === "DIV";
  const length = (node: Node): number => {
    if (node instanceof Text) return node.length;
    const mention = node instanceof HTMLElement ? mentionName(node) : null;
    if (mention !== null) return `<at>@${mention}</at>`.length;
    if (node instanceof HTMLElement && node.tagName === "BR") return node.dataset.chatTail ? 0 : 1;
    return childrenLength(node);
  };
  const childrenLength = (parent: Node, until = parent.childNodes.length): number => {
    let sum = 0;
    for (let index = 0; index < until; index++) {
      const child = parent.childNodes[index];
      if (!child) break;
      if (index && (block(child) || block(parent.childNodes[index - 1]))) sum++;
      if (!(block(child) && child.childNodes.length === 1 && child.firstChild?.nodeName === "BR")) sum += length(child);
    }
    return sum;
  };
  const visit = (node: Node): number => {
    if (node === target) return node instanceof Text ? Math.min(position, node.length)
      : childrenLength(node, position);
    let total = 0;
    for (let index = 0; index < node.childNodes.length; index++) {
      const child = node.childNodes[index];
      if (!child) break;
      if (index && (block(child) || block(node.childNodes[index - 1]))) total++;
      if (child === target || child.contains(target)) return total + visit(child);
      if (!(block(child) && child.childNodes.length === 1 && child.firstChild?.nodeName === "BR")) total += length(child);
    }
    return total;
  };
  return visit(root);
}

export function setCaret(editor: HTMLElement, offset: number): void {
  const selection = getSelection(), range = document.createRange();
  // Chromium starts IME composition poorly at an element boundary next to a
  // non-editable chip; keep the caret inside a real text node instead.
  const [container, index] = textPoint(editorPoint(editor, offset));
  range.setStart(container, index); range.collapse(true);
  selection?.removeAllRanges(); selection?.addRange(range);
}

function textPoint([container, offset]: Point): Point {
  if (container.nodeType !== Node.ELEMENT_NODE) return [container, offset];
  const child = container.childNodes[offset], previous = container.childNodes[offset - 1];
  if (child instanceof Text && child.length === 0) {
    const next = child.nextSibling;
    if (next instanceof Text) { child.remove(); return [next, 0]; }
  }
  if (child instanceof Text) return [child, 0];
  if (previous instanceof Text) return [previous, previous.length];
  const text = document.createTextNode("");
  container.insertBefore(text, child || null);
  return [text, 0];
}

export function setEditorSelection(editor: HTMLElement, start: number, end = start): void {
  const range = document.createRange(), selection = getSelection();
  const first = editorPoint(editor, start), last = editorPoint(editor, end);
  range.setStart(first[0], first[1]); range.setEnd(last[0], last[1]);
  selection?.removeAllRanges(); selection?.addRange(range);
}

function editorPoint(editor: HTMLElement, offset: number): Point {
  const atEnd = offset === editorText(editor).length;
  if (atEnd && editor.lastChild?.nodeType === Node.TEXT_NODE && editor.lastChild.nodeValue === "") editor.lastChild.remove();
  const last = editor.lastElementChild;
  if (atEnd && editor.lastChild === last && last?.tagName === "DIV" && last.firstChild?.nodeName === "BR") {
    const text = last.appendChild(document.createTextNode("")); return [text, 0];
  }
  const tail = editor.lastChild;
  if (atEnd && tail instanceof HTMLElement && tail.nodeName === "BR") {
    if (!tail.dataset.chatTail) {
      const created = document.createElement("br");
      created.dataset.chatTail = "true";
      editor.append(created);
    }
    return [editor, editor.childNodes.length - 1];
  }
  const block = (node: Node | undefined) => node?.nodeName === "DIV";
  let left = offset, point: Point | null = null;
  const visit = (node: Node): void => {
    if (point) return;
    if (node instanceof Text) {
      if (left <= node.length) point = [node, left]; else left -= node.length;
    } else if (node instanceof HTMLElement && mentionName(node) !== null) {
      const parent = node.parentNode;
      if (!parent) return;
      const index = [...parent.childNodes].indexOf(node), length = `<at>@${mentionName(node)}</at>`.length;
      if (left <= length) point = [parent, index + (left ? 1 : 0)]; else left -= length;
    } else if (node instanceof HTMLElement && node.tagName === "BR") {
      const parent = node.parentNode;
      if (!parent) return;
      const index = [...parent.childNodes].indexOf(node);
      if (left <= 1) point = [parent, index + (left ? 1 : 0)]; else left--;
    } else node.childNodes.forEach((child, index, all) => {
      // An earlier match wins; a later block boundary must not move the caret.
      if (point) return;
      if (index && (block(child) || block(all[index - 1]))) {
        if (left === 0) { point = [node, index]; return; }
        left--;
      }
      if (!(block(child) && child.childNodes.length === 1 && child.firstChild?.nodeName === "BR")) visit(child);
    });
  };
  visit(editor);
  if (point) return point;
  const node = editor.appendChild(document.createTextNode("")); return [node, 0];
}

export function replaceEditorRange(editor: HTMLElement, start: number, end: number, value: string, parseMentions = true): void {
  const emptyBefore = !editorText(editor);
  setEditorSelection(editor, start, end);
  // Plain text goes in as escaped HTML so newlines stay <br>. Chrome's
  // insertText emits block DIVs, and a mention inserted at the end of such a
  // block is lifted outside it, adding a phantom newline that redo repeats.
  const plain = !parseMentions ? String(value) : null;
  const trailingNewline = plain !== null && /(\r\n|\r|\n)$/.test(plain);
  const pasteTail = trailingNewline ? createRandomId() : "";
  const plainHTML = plain === null ? "" : textHTML(plain) + (pasteTail ? `<br data-chat-tail="true" data-chat-paste="${pasteTail}">` : "");
  if (plain !== null && (plain
    ? document.execCommand("insertHTML", false, plainHTML)
    : document.execCommand("insertText", false, ""))) {
    if (emptyBefore && !trailingNewline) trimTrailingBreak(editor);
    // A caret between the pasted newline and its ignored tail BR makes undo
    // leave the text behind; seat it after the tail instead.
    const tail = pasteTail ? editor.querySelector<HTMLElement>(`br[data-chat-paste="${pasteTail}"]`) : null;
    if (tail) {
      tail.removeAttribute("data-chat-paste");
      const text = document.createTextNode("");
      tail.after(text);
      const range = document.createRange(), selection = getSelection();
      range.setStart(text, 0); range.collapse(true);
      selection?.removeAllRanges(); selection?.addRange(range);
    } else setCaret(editor, start + plain.length);
    editor.dataset.empty = editorText(editor) ? "false" : "true";
    return;
  }
  const marker = `chat-insert-${createRandomId()}`;
  const source = String(value), generatedSpace = parseMentions && source.endsWith(" "), content = generatedSpace ? source.slice(0, -1) : source;
  const token = parseMentions ? /<at>@([^<]+)<\/at>/g : null;
  let html = "", cursor = 0, match;
  while (token && (match = token.exec(content))) {
    html += textHTML(content.slice(cursor, match.index));
    const mention = match[1] ?? "", name = escapeHTML(mention), label = escapeHTML(chipLabel(editor, mention));
    const chipID = createRandomId(); trustedChipNames.set(chipID, mention);
    html += `<span class="editor-mention" data-mention="${name}" data-chat-chip="${chipID}" data-insert-marker="${marker}" contenteditable="false" role="img" aria-label="Mention ${label}">@${label}</span>`;
    cursor = token.lastIndex;
  }
  html += textHTML(content.slice(cursor));
  if (generatedSpace) html += `<span data-chat-auto-separator="true"> </span>`;
  if (document.execCommand("insertHTML", false, html)) {
    editor.querySelectorAll(`[data-insert-marker="${marker}"]`).forEach((chip) => chip.removeAttribute("data-insert-marker"));
    if (emptyBefore && !String(value).endsWith("\n")) trimTrailingBreak(editor);
    setCaret(editor, start + source.length);
    pruneTrustedChipNames();
  } else {
    const current = editorText(editor), next = current.slice(0, start) + value + current.slice(end);
    if (parseMentions) setEditorText(editor, next); else editor.replaceChildren(document.createTextNode(next));
    if (generatedSpace) wrapAutoSeparator(editor, start + source.length - 1);
    setCaret(editor, start + value.length);
    pruneTrustedChipNames();
  }
  editor.dataset.empty = editorText(editor) ? "false" : "true";
}

function trimTrailingBreak(editor: HTMLElement): void {
  let last: ChildNode | null = editor.lastChild;
  if (last instanceof HTMLElement && last.nodeName === "BR" && last.dataset.chatTail) last = last.previousSibling;
  if (last?.nodeName === "BR") last.remove();
}

// Chromium can leave an attribute-free DIV block behind (native paste or
// insertText). editorText() already models those, and rebuilding the editor
// here would clear the native undo stack. Every descendant is checked on its
// own, so a foreign node inside a DIV is still rejected.
function allowedNode(node: Element): boolean {
  return node.tagName === "BR" || node.classList.contains("editor-mention")
    || node.hasAttribute("data-chat-auto-separator") || (node.tagName === "DIV" && node.attributes.length === 0);
}
function sanitizeEditor(editor: HTMLElement): void {
  for (const node of editor.querySelectorAll("*")) {
    if (allowedNode(node)) continue;
    const selection = getSelection(), range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const [start, end] = editorSelectionOffsets(editor), text = editorText(editor);
    let atEnd = false;
    if (range?.collapsed && editor.contains(range.endContainer)) {
      const tail = document.createRange();
      tail.setStart(range.endContainer, range.endOffset);
      tail.setEnd(editor, editor.childNodes.length);
      atEnd = tail.toString().length === 0;
    }
    setEditorText(editor, text);
    setEditorSelection(editor, atEnd ? text.length : start, atEnd ? text.length : end);
    return;
  }
}

function knownMentions(editor: MentionEditor, text: string): string {
  // A copied mention only comes back if that name is still in the room.
  return text.replace(/<at>@([^<]+)<\/at>/g, (token: string, name: string) => editor.isKnownMention && !editor.isKnownMention(name) ? `@${name}` : token);
}
const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHTML(text: string): string { return String(text).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char); }
function textHTML(text: string): string { return escapeHTML(text).replace(/\r\n|\r|\n/g, "<br>"); }

function createMention(editor: MentionEditor, name: string): HTMLSpanElement {
  const chip = document.createElement("span"), label = chipLabel(editor, name);
  chip.className = "editor-mention"; chip.dataset.mention = name;
  chip.dataset.chatChip = createRandomId(); trustedChipNames.set(chip.dataset.chatChip, name);
  chip.contentEditable = "false"; chip.setAttribute("role", "img");
  chip.setAttribute("aria-label", `Mention ${label}`); chip.textContent = `@${label}`;
  return chip;
}
function createAutoSeparator(): HTMLSpanElement {
  const separator = document.createElement("span");
  separator.dataset.chatAutoSeparator = "true"; separator.textContent = " ";
  return separator;
}
function wrapAutoSeparator(editor: HTMLElement, offset: number): void {
  const start = editorPoint(editor, offset), end = editorPoint(editor, offset + 1), range = document.createRange();
  range.setStart(start[0], start[1]); range.setEnd(end[0], end[1]); range.deleteContents(); range.insertNode(createAutoSeparator());
}

function deleteMentionAtCaret(editor: HTMLElement, event: KeyboardEvent | InputEvent): void {
  if (event.isComposing) return;
  const backward = ("inputType" in event && event.inputType === "deleteContentBackward") || ("key" in event && event.key === "Backspace" && event.keyCode !== 229);
  if (!backward) return;
  const [caret, end] = editorSelectionOffsets(editor);
  if (caret !== end) return;
  const chips = [...editor.querySelectorAll<HTMLElement>(".editor-mention")];
  const separator = [...editor.querySelectorAll<HTMLElement>("[data-chat-auto-separator]")].find((node) => {
    const start = lengthBefore(editor, node, 0);
    return caret === start + 1 && node.previousElementSibling?.classList.contains("editor-mention");
  });
  const previous = separator?.previousElementSibling;
  const mention = previous instanceof HTMLElement ? previous : chips.find((node) => {
    const start = lengthBefore(editor, node, 0);
    return caret > start && caret <= start + `<at>@${mentionName(node)}</at>`.length;
  });
  if (!mention) return;
  const start = lengthBefore(editor, mention, 0);
  const next = mention.nextElementSibling;
  const autoSeparator = next?.getAttribute("data-chat-auto-separator") ? next : null;
  event.preventDefault(); mention.remove(); autoSeparator?.remove(); setCaret(editor, start);
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
}

function pruneTrustedChipNames(): void {
  const live = new Set([...document.querySelectorAll<HTMLElement>("[data-chat-chip]")].map((node) => node.dataset.chatChip));
  const stale = [...trustedChipNames.keys()].filter((id) => !live.has(id));
  // shortcut: retain 2,048 detached IDs for undo history; raise if longer histories are required.
  stale.slice(0, Math.max(0, stale.length - 2048)).forEach((id) => trustedChipNames.delete(id));
}

export function installEditor(editor: HTMLElement): void {
  Object.defineProperty(editor, "value", {
    get: () => editorText(editor), set: (value) => setEditorText(editor, value),
  });
  Object.defineProperty(editor, "draftValue", {
    get: () => editorDraftText(editor), set: (value) => setEditorText(editor, value, true),
  });
  Object.defineProperties(editor, {
    selectionStart: { get: () => editorSelectionOffsets(editor)[0] },
    selectionEnd: { get: () => editorSelectionOffsets(editor)[1] },
  });
  const control = editor as EditorElement;
  control.getSelectionOffsets = () => editorSelectionOffsets(editor);
  control.setCaret = (offset) => setCaret(editor, offset);
  control.moveCaretToLineEdge = (end) => {
    const [start, finish] = editorSelectionOffsets(editor);
    const text = editorText(editor);
    const caret = end ? finish : start;
    const next = text.indexOf("\n", caret);
    // A native Home next to a non-editable chip can land inside the chip, where
    // the caret is invisible. Re-seat all line-edge moves in a real text node.
    const lineStart = end ? caret : text.lastIndexOf("\n", caret - 1) + 1;
    const target = end ? (next === -1 ? text.length : next) : lineStart;
    // A caret before a leading mention chip can render invisibly in Chromium.
    // Home starts at the first editable character after that chip instead.
    const leading = !end ? text.slice(lineStart).match(/^(?:<at>@[^<]+<\/at>)+/) : null;
    setCaret(editor, leading ? lineStart + leading[0].length : target);
  };
  control.setSelectionRange = (start, end = start) => setEditorSelection(editor, start, end);
  control.replaceTextRange = (start, end, value) => replaceEditorRange(editor, start, end, value);
  editor.addEventListener("input", pruneTrustedChipNames);
  editor.addEventListener("keydown", (event) => deleteMentionAtCaret(editor, event));
  editor.addEventListener("beforeinput", (event) => deleteMentionAtCaret(editor, event));
  editor.addEventListener("pointerdown", (event) => {
    const chip = event.target instanceof Element ? event.target.closest<HTMLElement>(".editor-mention") : null;
    if (!chip || !editor.contains(chip)) return;
    event.preventDefault();
    editor.focus({ preventScroll: true });
    // A tap on a chip is usually followed by Backspace/Delete. Place the caret
    // after it so a narrow or rounded chip cannot trap the caret before it.
    setCaret(editor, lengthBefore(editor, chip, 0) + `<at>@${mentionName(chip)}</at>`.length);
  });
  const copySelection = (event: ClipboardEvent): string => {
    const [start, end] = editorSelectionOffsets(editor);
    if (start === end) return "";
    const text = editorText(editor).slice(start, end);
    if (!text) return "";
    // Copy mentions in their token form so a paste rebuilds the same chips.
    event.preventDefault();
    event.clipboardData?.setData("text/plain", text);
    if (/<at>@[^<]+<\/at>/.test(text)) event.clipboardData?.setData("text/html", `<div data-chatroom-mentions>${escapeHTML(text)}</div>`);
    return text;
  };
  editor.addEventListener("copy", (event) => { copySelection(event); });
  editor.addEventListener("cut", (event) => {
    const [start, end] = editorSelectionOffsets(editor);
    if (!copySelection(event)) return;
    // The native cut would overwrite the token clipboard; delete the range here.
    replaceEditorRange(editor, start, end, "", false);
    sanitizeEditor(editor);
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteByCut" }));
  });
  editor.addEventListener("paste", (event) => {
    if (event.defaultPrevented || event.clipboardData?.files.length) return;
    event.preventDefault();
    const [start, end] = editorSelectionOffsets(editor);
    const text = event.clipboardData?.getData("text/plain") || "";
    // Rebuild chips only for copies this app marked; external text stays literal
    // and keeps the native insert path, which handles newlines correctly.
    const marked = (event.clipboardData?.getData("text/html") || "").includes("data-chatroom-mentions");
    const value = marked ? knownMentions(editor, text) : text;
    replaceEditorRange(editor, start, end, value, marked && /<at>@[^<]+<\/at>/.test(value));
    sanitizeEditor(editor);
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
  });
  editor.addEventListener("drop", (event) => {
    if (event.defaultPrevented || event.dataTransfer?.files.length) return;
    const html = event.dataTransfer?.getData("text/html") || "";
    const text = event.dataTransfer?.getData("text/plain") || new DOMParser().parseFromString(html, "text/html").body.textContent || "";
    if (!text) return;
    event.preventDefault();
    const range = document.caretRangeFromPoint?.(event.clientX, event.clientY), selection = getSelection();
    if (range && editor.contains(range.startContainer)) { selection?.removeAllRanges(); selection?.addRange(range); }
    const [start, end] = editorSelectionOffsets(editor);
    const marked = html.includes("data-chatroom-mentions");
    const value = marked ? knownMentions(editor, text) : text;
    replaceEditorRange(editor, start, end, value, marked && /<at>@[^<]+<\/at>/.test(value));
    sanitizeEditor(editor);
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromDrop" }));
  });
}
