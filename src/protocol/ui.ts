// Canonical generative-UI message document. A2UI is only a wire encoding:
// storage, permissions and fallback stay in this shape.

export const UI_MAX_BYTES = 8192;
export const UI_FALLBACK_MAX = 5000;

export type UiComponent =
  | "card"
  | "confirm"
  | "form"
  | "progress"
  | "table"
  | "list"
  | "stats"
  | "image";
export type UiActionStyle = "default" | "primary" | "danger";

export type UiAction = {
  id: string;
  label: string;
  style?: UiActionStyle;
};

export type UiDocument = {
  version: "v1";
  component: UiComponent;
  props: Record<string, unknown>;
  fallbackText: string;
  actions: UiAction[];
};

const COMPONENTS = new Set<UiComponent>(["card", "confirm", "form", "progress", "table", "list", "stats", "image"]);
const STYLES = new Set<UiActionStyle>(["default", "primary", "danger"]);
const ID = /^[A-Za-z0-9._-]{1,64}$/;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validate a stored/sent document; unknown fields stay allowed inside props. */
export function validateUi(value: unknown): { ok: true; ui: UiDocument } | { ok: false; error: string } {
  if (!record(value)) return { ok: false, error: "ui must be an object" };
  if (value.version !== "v1") return { ok: false, error: "ui.version must be v1" };
  if (typeof value.component !== "string" || !COMPONENTS.has(value.component as UiComponent)) {
    return { ok: false, error: `ui.component must be one of ${[...COMPONENTS].join(", ")}` };
  }
  if (value.props !== undefined && !record(value.props)) return { ok: false, error: "ui.props must be an object" };
  const fallbackText = typeof value.fallbackText === "string" ? value.fallbackText.trim() : "";
  if (!fallbackText) return { ok: false, error: "ui.fallbackText is required" };
  if (fallbackText.length > UI_FALLBACK_MAX) return { ok: false, error: "ui.fallbackText is too long" };
  const rawActions = value.actions ?? [];
  if (!Array.isArray(rawActions)) return { ok: false, error: "ui.actions must be an array" };
  const actions: UiAction[] = [];
  for (const raw of rawActions) {
    if (!record(raw)) return { ok: false, error: "ui.actions entries must be objects" };
    const id = typeof raw.id === "string" ? raw.id : "";
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    if (!ID.test(id)) return { ok: false, error: "ui.actions id must be 1-64 URL-safe characters" };
    if (!label || label.length > 80) return { ok: false, error: "ui.actions label must be 1-80 characters" };
    const style = raw.style === undefined ? undefined : raw.style as UiActionStyle;
    if (style !== undefined && !STYLES.has(style)) return { ok: false, error: "ui.actions style is invalid" };
    actions.push({ id, label, ...(style ? { style } : {}) });
  }
  if (actions.length > 10) return { ok: false, error: "ui supports at most 10 actions" };
  const ui: UiDocument = {
    version: "v1",
    component: value.component as UiComponent,
    props: record(value.props) ? value.props : {},
    fallbackText,
    actions,
  };
  if (new TextEncoder().encode(JSON.stringify(ui)).length > UI_MAX_BYTES) {
    return { ok: false, error: `ui exceeds ${UI_MAX_BYTES} bytes` };
  }
  return { ok: true, ui };
}

/** Plain lines an IM relay or TUI can print without any UI renderer. */
export function uiFallbackLines(ui: UiDocument): string[] {
  const lines = [ui.fallbackText];
  for (const action of ui.actions) lines.push(`[${action.label}] ${action.id}`);
  return lines;
}

// A2UI v1.0 encoding. Only Text and Button are emitted, so any A2UI renderer
// shows the same fallback content instead of failing on an unknown component.
export type A2uiMessage =
  | { version: "1.0"; createSurface: { surfaceId: string; catalogId: string } }
  | { version: "1.0"; updateComponents: { surfaceId: string; components: Array<Record<string, unknown>> } }
  | { version: "1.0"; deleteSurface: { surfaceId: string } };

export const A2UI_BASIC_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

export function toA2ui(surfaceId: string, ui: UiDocument): A2uiMessage[] {
  const components: Array<Record<string, unknown>> = [
    { id: "root", component: "Column", children: ["body", ...ui.actions.map((action) => `action_${action.id}`)] },
    { id: "body", component: "Text", text: ui.fallbackText },
  ];
  for (const action of ui.actions) {
    components.push({ id: `label_${action.id}`, component: "Text", text: action.label });
    components.push({
      id: `action_${action.id}`,
      component: "Button",
      child: `label_${action.id}`,
      action: { event: { name: action.id } },
    });
  }
  return [
    { version: "1.0", createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG } },
    { version: "1.0", updateComponents: { surfaceId, components } },
  ];
}

/** Normalize an A2UI component stream. Unknown components become ignored text. */
export function fromA2ui(messages: unknown[]): { ok: true; ui: UiDocument } | { ok: false; error: string } {
  const components: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (!record(message)) continue;
    const update = message.updateComponents;
    if (record(update) && Array.isArray(update.components)) {
      for (const component of update.components) if (record(component)) components.push(component);
    }
  }
  if (components.length === 0) return { ok: false, error: "a2ui stream has no components" };
  const labels = new Map<string, string>();
  const buttonLabels = new Set(components
    .filter((component) => component.component === "Button" && typeof component.child === "string")
    .map((component) => String(component.child)));
  const lines: string[] = [];
  const actions: UiAction[] = [];
  for (const component of components) {
    const kind = typeof component.component === "string" ? component.component : "";
    if (kind === "Text" && typeof component.text === "string") {
      const text = component.text.trim();
      const id = typeof component.id === "string" ? component.id : "";
      if (text) {
        labels.set(id, text);
        if (!buttonLabels.has(id)) lines.push(text);
      }
      continue;
    }
    if (kind === "Button") {
      const event = record(component.action) ? component.action.event : undefined;
      const name = record(event) && typeof event.name === "string" ? event.name : "";
      const child = typeof component.child === "string" ? labels.get(component.child) ?? "" : "";
      if (ID.test(name) && child.trim()) actions.push({ id: name, label: child.trim() });
    }
  }
  const fallbackText = lines.join("\n").trim();
  if (!fallbackText) return { ok: false, error: "a2ui stream has no text fallback" };
  return validateUi({ version: "v1", component: "card", props: {}, fallbackText, actions });
}
