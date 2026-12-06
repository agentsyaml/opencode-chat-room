// Message row renderables: grouped metadata plus a Markdown body with mention
// highlighting. Split from ui-content.mjs to keep the state sync readable.
import {
  BoxRenderable,
  MarkdownRenderable,
  StyledText,
  TextRenderable,
  bold,
  dim,
  fg,
  getTreeSitterClient,
  italic,
} from "@opentui/core";
import type { CliRenderer, SyntaxStyle, TextChunk, ThemeMode } from "@opentui/core";
import {
  MENTION_SENTINEL,
  createMarkdownSyntax,
  createMentionInlineHook,
  formatAttachments,
  prepareMarkdown,
} from "./markdown.mjs";
import { t } from "./i18n.mjs";
import type { ChatMessage, FormattedMessage } from "./messages.mjs";
import type { TuiTheme } from "./ui-theme.mjs";

export interface MessageAppState {
  highlight?: string | null;
  participant?: string;
}

export interface MessageUi {
  renderer: CliRenderer;
  theme: TuiTheme;
  syntaxStyles: Map<ThemeMode, SyntaxStyle>;
  app: { state: MessageAppState };
  messageContent: BoxRenderable;
}

let treeSitter: ReturnType<typeof getTreeSitterClient> | undefined;
const treeClient = () => (treeSitter ??= getTreeSitterClient());

export function hashText(text: unknown): string {
  let hash = 2166136261;
  for (const char of String(text)) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function markdownStyle(ui: MessageUi): SyntaxStyle {
  let style = ui.syntaxStyles.get(ui.theme.mode);
  if (!style) {
    style = createMarkdownSyntax(ui.renderer, ui.theme);
    ui.syntaxStyles.set(ui.theme.mode, style);
  }
  return style;
}

function messageChunks(ui: MessageUi, message: ChatMessage, info: FormattedMessage): TextChunk[] {  const { theme } = ui;
  const chunks: TextChunk[] = [];
  const highlighted = message.id === ui.app.state.highlight;
  if (highlighted) chunks.push(bold(fg(theme.accent)("▸ ")));
  if (info.question) chunks.push(bold(fg(theme.warning)("? ")));
  chunks.push(dim(`${info.time} `));
  const own = message.senderId === ui.app.state.participant;
  chunks.push(bold(fg(own ? theme.accent : theme.text)(info.sender)));
  return chunks;
}

// UI documents are data, not markdown: render the fields we know and never
// execute model-supplied markup.
interface TuiUiDoc {
  title?: string;
  body: string;
  actions: Array<{ id: string; label: string }>;
}

function parseUiDocument(value: unknown): TuiUiDoc | undefined {
  if (!value || typeof value !== "object") return undefined;
  const doc = value as { component?: unknown; props?: unknown; fallbackText?: unknown; actions?: unknown };
  if (typeof doc.component !== "string" || !doc.props || typeof doc.props !== "object") return undefined;
  const props = doc.props as { title?: unknown; body?: unknown };
  const body = typeof props.body === "string" && props.body.trim()
    ? props.body
    : typeof doc.fallbackText === "string" ? doc.fallbackText : "";
  if (!body) return undefined;
  const actions = Array.isArray(doc.actions)
    ? doc.actions.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const action = entry as { id?: unknown; label?: unknown };
      return typeof action.id === "string" && typeof action.label === "string"
        ? [{ id: action.id, label: action.label }]
        : [];
    })
    : [];
  return {
    ...(typeof props.title === "string" && props.title.trim() ? { title: props.title } : {}),
    body,
    actions,
  };
}

function uiBody(ui: MessageUi, message: ChatMessage, doc: TuiUiDoc): BoxRenderable {
  const body = new BoxRenderable(ui.renderer, {
    id: `message-ui-${message.id}`,
    width: "100%",
    flexDirection: "column",
    flexShrink: 0,
    border: ["left"],
    borderColor: ui.theme.accent,
    paddingLeft: 1,
  });
  if (doc.title) {
    body.add(new TextRenderable(ui.renderer, {
      id: `message-ui-title-${message.id}`,
      width: "100%",
      wrapMode: "word",
      content: new StyledText([bold(fg(ui.theme.accent)(doc.title))]),
    }));
  }
  body.add(new TextRenderable(ui.renderer, {
    id: `message-ui-body-${message.id}`,
    width: "100%",
    wrapMode: "word",
    content: new StyledText([fg(ui.theme.text)(doc.body)]),
  }));
  if (doc.actions.length) {
    body.add(new TextRenderable(ui.renderer, {
      id: `message-ui-actions-${message.id}`,
      width: "100%",
      wrapMode: "word",
      content: new StyledText([
        dim(`${doc.actions.map((action) => `[${action.label}]`).join(" ")}`),
      ]),
    }));
  }
  return body;
}

function messageBody(ui: MessageUi, message: ChatMessage, info: FormattedMessage, highlighted: boolean): BoxRenderable {
  const body = new BoxRenderable(ui.renderer, {
    id: `message-body-${message.id}`,
    width: "100%",
    flexDirection: "column",
    flexShrink: 0,
    paddingLeft: 2,
    paddingRight: 1,
    backgroundColor: highlighted ? ui.theme.raised : undefined,
  });
  if (info.recalled) {
    body.add(new TextRenderable(ui.renderer, {
      id: `message-recalled-${message.id}`,
      width: "100%",
      wrapMode: "word",
      content: new StyledText([dim(italic(t("chat.recalled")))]),
    }));
    return body;
  }
  const doc = parseUiDocument(message.ui);
  if (doc) {
    body.add(uiBody(ui, message, doc));
    return body;
  }
  const markdown = prepareMarkdown(formatAttachments(info.body));
  body.add(new MarkdownRenderable(ui.renderer, {
    id: `message-markdown-${message.id}`,
    width: "100%",
    content: markdown,
    syntaxStyle: markdownStyle(ui),
    treeSitterClient: treeClient(),
    fg: ui.theme.text,
    conceal: true,
    concealCode: false,
    streaming: false,
    tableOptions: {
      style: "columns",
      widthMode: "full",
      wrapMode: "word",
      cellPaddingX: 1,
      cellPaddingY: 0,
      borderColor: ui.theme.border,
    },
    ...(markdown.includes(MENTION_SENTINEL)
      ? { inlineHook: createMentionInlineHook(ui.theme), inlineHookFilter: [MENTION_SENTINEL] }
      : {}),
  }));
  return body;
}

export function buildMessageBlock(
  ui: MessageUi,
  message: ChatMessage,
  info: FormattedMessage,
  highlighted: boolean,
  marginTop: number,
): BoxRenderable {
  const block = new BoxRenderable(ui.renderer, {
    id: `message-${message.id}`,
    width: "100%",
    flexDirection: "column",
    flexShrink: 0,
    marginTop,
  });
  block.add(new TextRenderable(ui.renderer, {
    id: `message-head-${message.id}`,
    width: "100%",
    height: 1,
    wrapMode: "none",
    truncate: true,
    content: new StyledText(messageChunks(ui, message, info)),
  }));
  block.add(messageBody(ui, message, info, highlighted));
  return block;
}

export function addNotice(ui: MessageUi, id: string, text: string, color: string): void {
  ui.messageContent.add(new TextRenderable(ui.renderer, {
    id: `message-${id}`,
    width: "100%",
    flexShrink: 0,
    wrapMode: "char",
    content: new StyledText([fg(color)(text)]),
  }));
}
