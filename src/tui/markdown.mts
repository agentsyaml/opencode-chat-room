// Mention and Markdown helpers shared by the TUI message renderer and tests.
// Mentions become a private inline-code marker before parsing: default
// Markdown rendering shows just @name, and an inline hook recolors the code
// span to accent styling. Fenced/inline code is never rewritten.
import { RGBA, SyntaxStyle, TextAttributes } from "@opentui/core";
import type { CliRenderer, MarkdownInlineHook } from "@opentui/core";
import { t } from "./i18n.mjs";
import type { TuiTheme } from "./ui-theme.mjs";

export const MENTION_SENTINEL = "\u200B";
const MENTION_TAG = /^<at>(@[^\n<>`\\]{1,64})<\/at>/u;
const RESOURCE_MARKER = /\[\[resource:[^\]\s]+\]\]/gi;

/** Show attachment markers as a readable label and never leak the UUID. */
export function formatAttachments(text: unknown): string {
  const source = String(text ?? "");
  const markers = source.match(RESOURCE_MARKER);
  if (!markers) return source;
  const clean = source
    .replace(RESOURCE_MARKER, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  if (!clean) return t("markdown.attachments");
  return `${clean} · ${t("markdown.attachments")}`;
}

function closingBackticks(source: string, from: number, end: number, length: number): number {
  let i = from;
  while (i < end) {
    if (source.charAt(i) !== "`") {
      i += 1;
      continue;
    }
    let run = 0;
    while (i + run < end && source.charAt(i + run) === "`") run += 1;
    if (run === length) return i;
    i += run;
  }
  return -1;
}

function inlineMentions(line: string): string {
  let out = "";
  let index = 0;
  while (index < line.length) {
    if (line.charAt(index) === "`") {
      let run = 0;
      while (line.charAt(index + run) === "`") run += 1;
      const close = closingBackticks(line, index + run, line.length, run);
      if (close === -1) {
        out += line.slice(index);
        break;
      }
      out += line.slice(index, close + run);
      index = close + run;
      continue;
    }
    const match = line.slice(index).match(MENTION_TAG);
    if (match) {
      out += `\`${MENTION_SENTINEL}${match[1] ?? ""}\``;
      index += (match[0] ?? "").length;
      continue;
    }
    out += line.charAt(index);
    index += 1;
  }
  return out;
}

/** Rewrite <at>@name</at> in prose, leaving fenced and inline code untouched. */
export function prepareMarkdown(text: unknown): string {
  let fence: { char: string; length: number; indent: number } | null = null;
  let indented = false;
  return String(text ?? "")
    .split("\n")
    .map((line) => {
      const clean = line.replace(/\r$/, "");
      const marker = clean.match(/^([ \t]*)(`{3,}|~{3,})/);
      const closing = clean.match(/^([ \t]*)(`{3,}|~{3,})[ \t]*$/);
      if (fence) {
        const closeFence = closing?.[2] ?? "";
        if (closing && closeFence.charAt(0) === fence.char && closeFence.length >= fence.length
          && (closing[1] ?? "").length <= fence.indent + 3) fence = null;
        return line;
      }
      if (indented) {
        if (!line.trim() || /^(?: {4,}|\t)/.test(line)) return line;
        indented = false;
      }
      if (marker) {
        const fenceText = marker[2] ?? "";
        fence = { char: fenceText.charAt(0), length: fenceText.length, indent: (marker[1] ?? "").length };
        return line;
      }
      if (/^(?: {4,}|\t)/.test(line)) {
        indented = true;
        return line;
      }
      return inlineMentions(line);
    })
    .join("\n");
}

/**
 * Recolors the private mention marker inside a prose code span: strip the
 * sentinel, drop the code background and draw it in the accent color.
 */
export function createMentionInlineHook(theme: TuiTheme): MarkdownInlineHook {
  const accent = RGBA.fromHex(theme.accent);
  return (spans) =>
    spans.flatMap((span) => {
      if (!span.text.includes(MENTION_SENTINEL)) return [span];
      const parts = span.text.split(MENTION_SENTINEL);
      return parts.flatMap((text, index) => {
        if (!text) return [];
        if (!index) return [{ ...span, text }];
        return [{ ...span, text, code: false, fg: accent, bg: undefined, attributes: TextAttributes.BOLD }];
      });
    });
}

export function createMarkdownSyntax(renderer: CliRenderer, theme: TuiTheme): SyntaxStyle {
  return SyntaxStyle.fromStyles({
    default: { fg: theme.text },
    conceal: { fg: theme.faint },
    "markup.heading": { fg: theme.accent, bold: true },
    "markup.strong": { fg: theme.text, bold: true },
    "markup.italic": { fg: theme.text, italic: true },
    "markup.strikethrough": { fg: theme.muted },
    "markup.raw": { fg: theme.accent, bg: theme.raised, bold: true },
    "markup.list": { fg: theme.accent },
    "markup.quote": { fg: theme.muted, italic: true },
    "markup.link": { fg: theme.muted },
    "markup.link.label": { fg: theme.accent, underline: true },
    "markup.link.url": { fg: theme.muted },
    keyword: { fg: theme.accent, bold: true },
    string: { fg: theme.success },
    comment: { fg: theme.muted, italic: true },
    number: { fg: theme.warning },
    constant: { fg: theme.warning },
    function: { fg: theme.text, bold: true },
    type: { fg: theme.warning },
    variable: { fg: theme.text },
    property: { fg: theme.text },
    operator: { fg: theme.muted },
    punctuation: { fg: theme.muted },
    tag: { fg: theme.accent },
    attribute: { fg: theme.warning },
  }, renderer.nativeScene);
}
