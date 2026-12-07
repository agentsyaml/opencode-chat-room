// Declarative UI messages: the stored text stays the fallback, while a client
// that understands the document draws it with its own components.
import { LS } from "./state.js";
import type { App } from "./app-types.js";
import { renderUiContent, type UiActionRef } from "./ui-components.js";

export type ChatUiAction = { id: string; label: string; style?: string };

export type ChatUi = {
  version: string;
  component: string;
  props?: Record<string, unknown>;
  fallbackText: string;
  actions?: ChatUiAction[];
};

export function renderUiDocument(app: App, roomId: string, messageId: string, ui: ChatUi): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "msg-ui";
  wrap.dataset.component = ui.component;

  // `<id>` keeps the plain-action format; a form appends its values as JSON.
  const submit = async (action: UiActionRef, values?: Record<string, unknown>) => {
    const text = `[ui] ${action.label} (${action.id})${values ? ` ${JSON.stringify(values)}` : ""}`;
    await app.api(`/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        sessionID: LS.sessionID,
        text,
        replyToMessageID: messageId,
      }),
    });
  };

  wrap.append(renderUiContent(ui, submit));
  return wrap;
}
