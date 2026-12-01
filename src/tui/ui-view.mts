// OpenTUI renderable tree for the chat room. Colors come from the semantic
// theme in ui-theme.mjs; behavior and syncing live in ui.mjs/ui-content.mjs.
import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  TextareaRenderable,
} from "@opentui/core";
import type { CliRenderer } from "@opentui/core";
import { createOverlays } from "./ui-overlay-view.mjs";
import { createSuggestView } from "./ui-suggest-view.mjs";
import { t } from "./i18n.mjs";
import type { TuiTheme } from "./ui-theme.mjs";

export function createView(renderer: CliRenderer, theme: TuiTheme) {
  const root = new BoxRenderable(renderer, {
    id: "app",
    width: "100%",
    height: "100%",
    flexDirection: "column",
    backgroundColor: theme.surface,
  });
  renderer.root.add(root);

  const headerBox = new BoxRenderable(renderer, {
    id: "header-box",
    height: 2,
    flexShrink: 0,
    border: ["bottom"],
    borderColor: theme.border,
    paddingX: 2,
  });
  root.add(headerBox);

  const headerRow = new BoxRenderable(renderer, {
    id: "header-row",
    height: 1,
    flexDirection: "row",
    gap: 1,
  });
  headerBox.add(headerRow);

  const headerLeft = new TextRenderable(renderer, {
    id: "header-left",
    flexGrow: 1,
    height: 1,
    truncate: true,
    wrapMode: "none",
    content: "opencode-chat-room",
  });
  headerRow.add(headerLeft);

  const headerRight = new TextRenderable(renderer, {
    id: "header-right",
    flexShrink: 0,
    height: 1,
    wrapMode: "none",
    content: "",
  });
  headerRow.add(headerRight);

  const body = new BoxRenderable(renderer, {
    id: "body",
    flexGrow: 1,
    flexDirection: "row",
    minHeight: 0,
  });
  root.add(body);

  const roomsPane = new BoxRenderable(renderer, {
    id: "rooms-pane",
    width: 28,
    flexDirection: "column",
    border: ["right"],
    borderColor: theme.border,
    backgroundColor: theme.surface,
    minHeight: 0,
  });
  body.add(roomsPane);

  const roomsHeader = new BoxRenderable(renderer, {
    id: "rooms-header",
    height: 1,
    flexDirection: "row",
    paddingX: 1,
  });
  roomsPane.add(roomsHeader);

  const roomsTitle = new TextRenderable(renderer, {
    id: "rooms-title",
    flexGrow: 1,
    height: 1,
    wrapMode: "none",
    fg: theme.muted,
    content: t("rooms.title"),
  });
  roomsHeader.add(roomsTitle);

  const roomsCount = new TextRenderable(renderer, {
    id: "rooms-count",
    flexShrink: 0,
    height: 1,
    wrapMode: "none",
    fg: theme.faint,
    content: "",
  });
  roomsHeader.add(roomsCount);

  const roomScroll = new ScrollBoxRenderable(renderer, {
    id: "room-scroll",
    flexGrow: 1,
    minHeight: 0,
    scrollY: true,
    scrollX: false,
  });
  roomsPane.add(roomScroll);
  roomScroll.verticalScrollBar.visible = false;

  const roomsFooter = new TextRenderable(renderer, {
    id: "rooms-footer",
    height: 1,
    flexShrink: 0,
    wrapMode: "none",
    truncate: true,
    paddingX: 1,
    fg: theme.faint,
    content: ` ${t("rooms.refreshHint")}`,
  });
  roomsPane.add(roomsFooter);

  const roomContent = new BoxRenderable(renderer, {
    id: "room-content",
    width: "100%",
    flexDirection: "column",
  });
  roomScroll.add(roomContent);

  const chatPane = new BoxRenderable(renderer, {
    id: "chat-pane",
    flexGrow: 1,
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
    paddingX: 2,
  });
  body.add(chatPane);

  const chatHeader = new BoxRenderable(renderer, {
    id: "chat-header",
    height: 1,
    flexDirection: "row",
    gap: 1,
  });
  chatPane.add(chatHeader);

  const chatTitle = new TextRenderable(renderer, {
    id: "chat-title",
    flexGrow: 1,
    height: 1,
    truncate: true,
    wrapMode: "none",
    content: "# no room selected",
  });
  chatHeader.add(chatTitle);

  const chatMeta = new TextRenderable(renderer, {
    id: "chat-meta",
    flexShrink: 0,
    height: 1,
    wrapMode: "none",
    fg: theme.muted,
    content: "",
  });
  chatHeader.add(chatMeta);

  const scrollBox = new ScrollBoxRenderable(renderer, {
    id: "messages",
    flexGrow: 1,
    minHeight: 0,
    scrollY: true,
    scrollX: false,
  });
  chatPane.add(scrollBox);
  scrollBox.verticalScrollBar.visible = false;

  const messageContent = new BoxRenderable(renderer, {
    id: "message-content",
    width: "100%",
    flexDirection: "column",
  });
  scrollBox.add(messageContent);

  const composer = new BoxRenderable(renderer, {
    id: "composer-box",
    height: 5,
    flexShrink: 0,
    border: ["left"],
    borderStyle: "heavy",
    borderColor: theme.border,
    backgroundColor: theme.raised,
    paddingX: 2,
    marginX: 1,
  });
  root.add(composer);

  const composerRow = new BoxRenderable(renderer, {
    id: "composer-row",
    flexGrow: 1,
    flexDirection: "row",
    gap: 1,
  });
  composer.add(composerRow);

  const prompt = new TextRenderable(renderer, {
    id: "prompt",
    width: 2,
    height: 3,
    fg: theme.accent,
    content: "› ",
  });
  composerRow.add(prompt);

  const textarea = new TextareaRenderable(renderer, {
    id: "composer",
    flexGrow: 1,
    height: 3,
    wrapMode: "char",
    placeholder: t("chat.composerPlaceholder"),
    placeholderColor: theme.faint,
    backgroundColor: "transparent",
    focusedBackgroundColor: "transparent",
    textColor: theme.text,
    focusedTextColor: theme.text,
  });
  composerRow.add(textarea);

  const statusBox = new BoxRenderable(renderer, {
    id: "status-box",
    height: 2,
    flexShrink: 0,
    border: ["top"],
    borderColor: theme.border,
    backgroundColor: theme.surface,
    paddingX: 2,
  });
  root.add(statusBox);

  const statusRow = new BoxRenderable(renderer, {
    id: "status-row",
    height: 1,
    flexDirection: "row",
    gap: 1,
  });
  statusBox.add(statusRow);

  const statusLine = new TextRenderable(renderer, {
    id: "status",
    flexGrow: 1,
    height: 1,
    truncate: true,
    wrapMode: "none",
    fg: theme.muted,
    content: "ready",
  });
  statusRow.add(statusLine);

  const statusHints = new TextRenderable(renderer, {
    id: "status-hints",
    flexShrink: 0,
    height: 1,
    wrapMode: "none",
    fg: theme.faint,
    content: t("status.hints", { dot: "●", label: t("connection.online") }),
  });
  statusRow.add(statusHints);

  return {
    root,
    headerBox,
    headerRow,
    headerLeft,
    headerRight,
    body,
    roomsPane,
    roomsHeader,
    roomsTitle,
    roomsCount,
    roomScroll,
    roomsFooter,
    roomContent,
    chatPane,
    chatHeader,
    chatTitle,
    chatMeta,
    scrollBox,
    messageContent,
    composer,
    composerRow,
    prompt,
    textarea,
    statusBox,
    statusRow,
    statusLine,
    statusHints,
    ...createOverlays(renderer, theme),
    ...createSuggestView(renderer, theme),
  };
}
