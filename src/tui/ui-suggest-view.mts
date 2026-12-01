// Compact command/mention suggestions floating just above the composer.
// Rows are plain renderables so the popup never owns keyboard focus.
import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { CliRenderer } from "@opentui/core";
import type { TuiTheme } from "./ui-theme.mjs";

export const SUGGEST_LIMIT = 6;

export interface SuggestRow {
  row: BoxRenderable;
  label: TextRenderable;
}

export interface SuggestView {
  suggestBox: BoxRenderable;
  suggestRows: SuggestRow[];
  suggestHint: TextRenderable;
}

export function createSuggestView(renderer: CliRenderer, theme: TuiTheme): SuggestView {
  const suggestBox = new BoxRenderable(renderer, {
    id: "suggest",
    position: "absolute",
    left: 1,
    right: 1,
    bottom: 7,
    height: 5,
    zIndex: 80,
    visible: false,
    focusable: false,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.border,
    backgroundColor: theme.surface,
    title: " commands ",
    titleAlignment: "left",
    flexDirection: "column",
  });
  renderer.root.add(suggestBox);

  const suggestRows: SuggestRow[] = [];
  for (let index = 0; index < SUGGEST_LIMIT; index += 1) {
    const row = new BoxRenderable(renderer, {
      id: `suggest-row-${index}`,
      height: 1,
      flexShrink: 0,
      flexDirection: "row",
      paddingX: 1,
      visible: false,
    });
    const label = new TextRenderable(renderer, {
      id: `suggest-label-${index}`,
      flexGrow: 1,
      height: 1,
      wrapMode: "none",
      truncate: true,
      fg: theme.text,
      content: "",
    });
    row.add(label);
    suggestBox.add(row);
    suggestRows.push({ row, label });
  }

  const suggestHint = new TextRenderable(renderer, {
    id: "suggest-hint",
    height: 1,
    flexShrink: 0,
    truncate: true,
    wrapMode: "none",
    paddingX: 1,
    fg: theme.muted,
    content: "",
  });
  suggestBox.add(suggestHint);

  return { suggestBox, suggestRows, suggestHint };
}
