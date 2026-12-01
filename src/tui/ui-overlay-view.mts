// Floating palette, info/detail overlay and keyboard help. Split from the main
// layout so ui-view.mjs stays a readable screen skeleton.
import {
  BoxRenderable,
  InputRenderable,
  MarkdownRenderable,
  RGBA,
  ScrollBoxRenderable,
  SelectRenderable,
  TextRenderable,
  getTreeSitterClient,
} from "@opentui/core";
import type { CliRenderer } from "@opentui/core";
import { createMarkdownSyntax } from "./markdown.mjs";
import { t } from "./i18n.mjs";
import type { TuiTheme } from "./ui-theme.mjs";

export interface OverlayView {
  overlayBackdrop: BoxRenderable;
  paletteBox: BoxRenderable;
  paletteBar: BoxRenderable;
  paletteTitle: TextRenderable;
  paletteScope: TextRenderable;
  paletteInputRow: BoxRenderable;
  palettePrompt: TextRenderable;
  paletteInput: InputRenderable;
  paletteList: SelectRenderable;
  paletteDetailScroll: ScrollBoxRenderable;
  paletteDetailBody: BoxRenderable;
  paletteDetailMarkdown: MarkdownRenderable;
  paletteConfirm: TextRenderable;
  paletteHint: TextRenderable;
  helpBox: BoxRenderable;
  helpBar: BoxRenderable;
  helpTitle: TextRenderable;
  helpClose: TextRenderable;
  helpBody: BoxRenderable;
  helpLeft: TextRenderable;
  helpRight: TextRenderable;
  helpFooter: TextRenderable;
}

export function createOverlays(renderer: CliRenderer, theme: TuiTheme): OverlayView {
  const overlayBackdrop = new BoxRenderable(renderer, {
    id: "overlay-backdrop",
    position: "absolute",
    left: 0,
    top: 0,
    width: "100%",
    height: "100%",
    zIndex: 89,
    visible: false,
    backgroundColor: RGBA.fromInts(0, 0, 0, 130),
  });
  renderer.root.add(overlayBackdrop);

  const paletteBox = new BoxRenderable(renderer, {
    id: "palette",
    position: "absolute",
    left: 1,
    right: 1,
    bottom: 1,
    height: Math.min(14, Math.max(8, Math.floor(renderer.height / 2))),
    zIndex: 100,
    visible: false,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.accent,
    backgroundColor: theme.surface,
    flexDirection: "column",
  });
  renderer.root.add(paletteBox);

  const paletteBar = new BoxRenderable(renderer, {
    id: "palette-bar",
    height: 1,
    flexDirection: "row",
    backgroundColor: theme.raised,
    paddingX: 1,
  });
  paletteBox.add(paletteBar);

  const paletteTitle = new TextRenderable(renderer, {
    id: "palette-title",
    flexGrow: 1,
    height: 1,
    wrapMode: "none",
    fg: theme.text,
    content: t("palette.title"),
  });
  paletteBar.add(paletteTitle);

  const paletteScope = new TextRenderable(renderer, {
    id: "palette-scope",
    flexShrink: 0,
    height: 1,
    wrapMode: "none",
    fg: theme.muted,
    content: "",
  });
  paletteBar.add(paletteScope);

  const paletteInputRow = new BoxRenderable(renderer, {
    id: "palette-input-row",
    height: 1,
    flexDirection: "row",
    gap: 1,
    paddingX: 2,
  });
  paletteBox.add(paletteInputRow);

  const palettePrompt = new TextRenderable(renderer, {
    id: "palette-prompt",
    width: 2,
    height: 1,
    fg: theme.accent,
    content: "› ",
  });
  paletteInputRow.add(palettePrompt);

  const paletteInput = new InputRenderable(renderer, {
    id: "palette-input",
    flexGrow: 1,
    placeholder: t("palette.commandPlaceholder"),
    placeholderColor: theme.faint,
    backgroundColor: "transparent",
    focusedBackgroundColor: "transparent",
    textColor: theme.text,
    focusedTextColor: theme.text,
  });
  paletteInputRow.add(paletteInput);

  const paletteList = new SelectRenderable(renderer, {
    id: "palette-list",
    flexGrow: 1,
    minHeight: 0,
    paddingX: 1,
    options: [],
    showDescription: false,
    showScrollIndicator: false,
    backgroundColor: "transparent",
    focusedBackgroundColor: "transparent",
    textColor: theme.text,
    focusedTextColor: theme.text,
    selectedBackgroundColor: theme.selectedBg,
    selectedTextColor: theme.selectedFg,
  });
  paletteBox.add(paletteList);

  const paletteDetailScroll = new ScrollBoxRenderable(renderer, {
    id: "palette-detail",
    flexGrow: 1,
    minHeight: 0,
    scrollY: true,
    scrollX: false,
    visible: false,
  });
  paletteBox.add(paletteDetailScroll);
  paletteDetailScroll.verticalScrollBar.visible = false;

  const paletteDetailBody = new BoxRenderable(renderer, {
    id: "palette-detail-body",
    width: "100%",
    flexDirection: "column",
    paddingX: 2,
    paddingY: 1,
  });
  paletteDetailScroll.add(paletteDetailBody);

  const paletteDetailMarkdown = new MarkdownRenderable(renderer, {
    id: "palette-detail-markdown",
    width: "100%",
    content: "",
    syntaxStyle: createMarkdownSyntax(renderer, theme),
    treeSitterClient: getTreeSitterClient(),
    fg: theme.text,
    conceal: true,
    concealCode: false,
    tableOptions: {
      style: "columns",
      widthMode: "full",
      wrapMode: "word",
      cellPaddingX: 1,
      cellPaddingY: 0,
      borderColor: theme.border,
    },
  });
  paletteDetailBody.add(paletteDetailMarkdown);

  const paletteConfirm = new TextRenderable(renderer, {
    id: "palette-confirm",
    flexGrow: 1,
    wrapMode: "word",
    fg: theme.text,
    paddingX: 2,
    paddingY: 1,
    content: "",
    visible: false,
  });
  paletteBox.add(paletteConfirm);

  const paletteHint = new TextRenderable(renderer, {
    id: "palette-hint",
    height: 1,
    truncate: true,
    wrapMode: "none",
    fg: theme.muted,
    paddingX: 2,
    content: "",
  });
  paletteBox.add(paletteHint);

  const helpBox = new BoxRenderable(renderer, {
    id: "help",
    position: "absolute",
    left: 1,
    right: 1,
    bottom: 1,
    height: 12,
    zIndex: 90,
    visible: false,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.border,
    backgroundColor: theme.surface,
    flexDirection: "column",
  });
  renderer.root.add(helpBox);

  const helpBar = new BoxRenderable(renderer, {
    id: "help-bar",
    height: 1,
    flexDirection: "row",
    backgroundColor: theme.raised,
    paddingX: 1,
  });
  helpBox.add(helpBar);

  const helpTitle = new TextRenderable(renderer, {
    id: "help-title",
    flexGrow: 1,
    height: 1,
    wrapMode: "none",
    fg: theme.text,
    content: t("help.title"),
  });
  helpBar.add(helpTitle);

  const helpClose = new TextRenderable(renderer, {
    id: "help-close",
    flexShrink: 0,
    height: 1,
    wrapMode: "none",
    fg: theme.muted,
    content: t("help.close"),
  });
  helpBar.add(helpClose);

  const helpBody = new BoxRenderable(renderer, {
    id: "help-body",
    flexGrow: 1,
    flexDirection: "row",
    gap: 4,
    paddingX: 2,
    paddingY: 1,
  });
  helpBox.add(helpBody);

  const helpLeft = new TextRenderable(renderer, {
    id: "help-left",
    flexGrow: 1,
    wrapMode: "none",
    fg: theme.text,
    content: "",
  });
  helpBody.add(helpLeft);

  const helpRight = new TextRenderable(renderer, {
    id: "help-right",
    flexGrow: 1,
    wrapMode: "none",
    fg: theme.text,
    content: "",
  });
  helpBody.add(helpRight);

  const helpFooter = new TextRenderable(renderer, {
    id: "help-footer",
    height: 1,
    truncate: true,
    wrapMode: "none",
    fg: theme.muted,
    paddingX: 2,
    content: t("help.footer"),
  });
  helpBox.add(helpFooter);

  return {
    overlayBackdrop,
    paletteBox,
    paletteBar,
    paletteTitle,
    paletteScope,
    paletteInputRow,
    palettePrompt,
    paletteInput,
    paletteList,
    paletteDetailScroll,
    paletteDetailBody,
    paletteDetailMarkdown,
    paletteConfirm,
    paletteHint,
    helpBox,
    helpBar,
    helpTitle,
    helpClose,
    helpBody,
    helpLeft,
    helpRight,
    helpFooter,
  };
}
