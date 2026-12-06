// Declarative UI messages: the stored text stays the fallback, while a client
// that understands the document draws it with its own components.
import { LS } from "./state.js";
import type { App } from "./app-types.js";

export type ChatUiAction = { id: string; label: string; style?: string };

export type ChatUi = {
  version: string;
  component: string;
  props?: Record<string, unknown>;
  fallbackText: string;
  actions?: ChatUiAction[];
};

// Only the components the room app can draw are rendered; anything else keeps
// its fallback text instead of failing the message.
export function renderUiDocument(app: App, roomId: string, messageId: string, ui: ChatUi): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "msg-ui";
  wrap.dataset.component = ui.component;
  const props = ui.props ?? {};

  const title = typeof props.title === "string" ? props.title.trim() : "";
  if (title) {
    const heading = document.createElement("div");
    heading.className = "ui-title";
    heading.textContent = title;
    wrap.append(heading);
  }

  const bodyText = typeof props.body === "string" && props.body.trim() ? props.body : ui.fallbackText;
  const body = document.createElement("div");
  body.className = "ui-body";
  body.textContent = bodyText;
  wrap.append(body);

  const actions = Array.isArray(ui.actions) ? ui.actions.slice(0, 10) : [];
  if (actions.length > 0) {
    const row = document.createElement("div");
    row.className = "ui-actions";
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `ui-action${action.style === "primary" ? " primary" : ""}${action.style === "danger" ? " danger" : ""}`;
      button.textContent = action.label;
      button.addEventListener("click", async () => {
        if (button.disabled) return;
        button.disabled = true;
        try {
          await app.api(`/rooms/${encodeURIComponent(roomId)}/messages`, {
            method: "POST",
            body: JSON.stringify({
              sessionID: LS.sessionID,
              text: `[ui] ${action.label} (${action.id})`,
              replyToMessageID: messageId,
            }),
          });
        } catch {
          // Leave the button usable so a failed action can be retried.
          button.disabled = false;
        }
      });
      row.append(button);
    }
    wrap.append(row);
  }
  return wrap;
}
