// Mention helpers shared by the composer suggestions and outgoing messages.
// Display names stay visible while typing; the wire format is applied on send.
import { t } from "./i18n.mjs";

export interface Participant {
  id?: string;
  name?: string;
}

export interface MentionItem {
  name: string;
  insert: string;
  label: string;
}

export interface MentionTrigger {
  start: number;
  query: string;
  cursor: number;
}

export interface MentionRange {
  start: number;
  end: number;
}

interface Segment {
  text: string;
  code: boolean;
  start: number;
  end: number;
}

const escapeRegExp = (value: string) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function mentionNames(participants: readonly Participant[] = []): string[] {
  const names: string[] = [];
  const seen = new Set(["all"]);
  const list = Array.isArray(participants) ? participants : [];
  for (const participant of list) {
    const name = String(participant?.name ?? participant?.id ?? "").trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
  }
  return names;
}

export function mentionItems(participants: readonly Participant[], query = ""): MentionItem[] {
  const needle = String(query ?? "").toLowerCase();
  const items: MentionItem[] = mentionNames(participants).map((name) => ({
    name,
    insert: `@${name}`,
    label: name,
  }));
  items.push({ name: "all", insert: "@all", label: t("mentions.everyone") });
  return items.filter((item) => {
    const haystack = `${item.label} ${item.name}`.toLowerCase();
    return !needle || haystack.includes(needle);
  });
}

/** Locate the @token at the end of the draft, outside email-like tokens. */
export function mentionTrigger(text: string): MentionTrigger | null {
  const source = String(text ?? "");
  const match = source.match(/(^|[^\p{L}\p{N}_@])@([^\n@]{0,64})$/u);
  if (!match) return null;
  const query = match[2] ?? "";
  return { start: source.length - query.length - 1, query, cursor: source.length };
}

export function insertMention(draft: string, trigger: MentionTrigger | null, insert: string): string {
  const source = String(draft ?? "");
  const at = trigger ?? mentionTrigger(source);
  if (!at) return source;
  const before = source.slice(0, at.start);
  const after = source.slice(at.cursor ?? source.length);
  return `${before}${insert} ${after}`;
}

/** Find a closing backtick run of exactly `length`, never a longer run. */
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

/** Split Markdown prose from fenced/indented code and inline code spans. */
function codeSegments(source: string): Segment[] {
  const segments: Segment[] = [];
  let proseStart = 0;
  let lineStart = 0;
  const push = (start: number, end: number, code: boolean) => {
    if (end > start) segments.push({ text: source.slice(start, end), code, start, end });
  };
  while (lineStart < source.length) {
    const lineEnd = source.indexOf("\n", lineStart);
    const end = lineEnd < 0 ? source.length : lineEnd;
    const line = source.slice(lineStart, end).replace(/\r$/, "");
    const opener = /^([ \t]*)(`{3,}|~{3,})/.exec(line);
    if (opener) {
      if (lineStart > proseStart) splitInlineCode(source, proseStart, lineStart, segments);
      const fence = opener[2] ?? "";
      const indent = (opener[1] ?? "").length;
      let scan = lineEnd < 0 ? source.length : lineEnd + 1;
      let closed = source.length;
      while (scan < source.length) {
        const nextEnd = source.indexOf("\n", scan);
        const stop = nextEnd < 0 ? source.length : nextEnd;
        const close = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(source.slice(scan, stop).replace(/\r$/, ""));
        const closeFence = close?.[2] ?? "";
        if (close && closeFence.charAt(0) === fence.charAt(0) && closeFence.length >= fence.length
          && (close[1] ?? "").length <= indent + 3) {
          closed = nextEnd < 0 ? source.length : nextEnd + 1;
          break;
        }
        scan = nextEnd < 0 ? source.length : nextEnd + 1;
      }
      push(lineStart, closed, true);
      proseStart = closed;
      lineStart = closed;
      continue;
    }
    // CommonMark indented code is also literal. Treat four spaces/tab as code
    // rather than risking a mention rewrite inside it.
    if (/^(?: {4,}|\t)/.test(line)) {
      if (lineStart > proseStart) splitInlineCode(source, proseStart, lineStart, segments);
      let scan = lineStart;
      let closed = source.length;
      while (scan < source.length) {
        const nextEnd = source.indexOf("\n", scan);
        const stop = nextEnd < 0 ? source.length : nextEnd;
        const current = source.slice(scan, stop).replace(/\r$/, "");
        if (current.trim() && !/^(?: {4,}|\t)/.test(current)) {
          closed = scan;
          break;
        }
        scan = nextEnd < 0 ? source.length : nextEnd + 1;
      }
      push(lineStart, closed, true);
      proseStart = closed;
      lineStart = closed;
      continue;
    }
    lineStart = lineEnd < 0 ? source.length : lineEnd + 1;
  }
  splitInlineCode(source, proseStart, source.length, segments);
  return segments;
}

function splitInlineCode(source: string, start: number, end: number, segments: Segment[]): void {
  let prose = start;
  let i = start;
  while (i < end) {
    if (source.charAt(i) !== "`") {
      i += 1;
      continue;
    }
    let run = 1;
    while (i + run < end && source.charAt(i + run) === "`") run += 1;
    const close = closingBackticks(source, i + run, end, run);
    if (close < 0) {
      i += run;
      continue;
    }
    if (i > prose) segments.push({ text: source.slice(prose, i), code: false, start: prose, end: i });
    segments.push({ text: source.slice(i, close + run), code: true, start: i, end: close + run });
    prose = close + run;
    i = prose;
  }
  if (end > prose) segments.push({ text: source.slice(prose, end), code: false, start: prose, end });
}

function convertPlain(segment: string, names: readonly string[]): string {
  if (!segment) return segment;
  const candidates = ["all", ...names].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_.@])@(${candidates.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`,
    "gu",
  );
  return segment.replace(pattern, (_match: string, name: string) => `<at>@${name}</at>`);
}

function convertProse(source: string, names: readonly string[]): string {
  const tag = /<at>[\s\S]*?<\/at>/giu;
  let output = "";
  let last = 0;
  for (const match of source.matchAll(tag)) {
    output += convertPlain(source.slice(last, match.index), names);
    output += match[0];
    last = match.index + match[0].length;
  }
  return output + convertPlain(source.slice(last), names);
}

/** Convert known @names and @all to <at> tags, preserving code and existing tags. */
export function canonicalizeMentions(text: string, participants: readonly Participant[] = []): string {
  const source = String(text ?? "");
  const names = mentionNames(participants);
  return codeSegments(source)
    .map((segment) => (segment.code ? segment.text : convertProse(segment.text, names)))
    .join("");
}

/** Character ranges for visible mention chips, excluding email-like tokens. */
export function mentionRanges(text: string, participants: readonly Participant[] = []): MentionRange[] {
  const source = String(text ?? "");
  const ranges: MentionRange[] = [];
  const candidates = ["all", ...mentionNames(participants)].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_.@])@(${candidates.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`,
    "gu",
  );
  for (const segment of codeSegments(source)) {
    if (segment.code) continue;
    const tag = /<at>([\s\S]*?)<\/at>/giu;
    let last = 0;
    const plain: [number, number][] = [];
    for (const match of segment.text.matchAll(tag)) {
      const inner = match[1] ?? "";
      const trimmed = inner.trim();
      const at = trimmed.indexOf("@");
      if (at >= 0) {
        const innerStart = segment.start + match.index + 4 + (inner.length - inner.trimStart().length);
        ranges.push({ start: innerStart + at, end: innerStart + trimmed.length });
      }
      plain.push([last, match.index]);
      last = match.index + match[0].length;
    }
    plain.push([last, segment.text.length]);
    for (const [start, end] of plain) {
      const piece = segment.text.slice(start, end);
      for (const match of piece.matchAll(pattern)) {
        ranges.push({
          start: segment.start + start + match.index,
          end: segment.start + start + match.index + match[0].length,
        });
      }
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}
