// Renderers for declarative UI components. Props arrive from other sessions, so
// every node is built with createElement/textContent and every list is clamped.

export type UiActionRef = { id: string; label: string; style?: string };
export type UiSubmit = (action: UiActionRef, values?: Record<string, unknown>) => Promise<void>;
type Props = Record<string, unknown>;

export const UI_FIELDS_MAX = 20;
export const UI_COLUMNS_MAX = 8;
export const UI_ROWS_MAX = 50;
export const UI_LIST_MAX = 30;
export const UI_STATS_MAX = 20;
const CELL_MAX = 200;

export type UiField = {
  name: string;
  label: string;
  type: "text" | "textarea" | "select" | "checkbox" | "number" | "date";
  required: boolean;
  placeholder: string;
  value: string;
  options: Array<{ value: string; label: string }>;
};

export type UiTable = {
  columns: Array<{ key: string; label: string; align: string }>;
  rows: string[][];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function clampText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Numbers and booleans are common in table cells, so widen before clamping. */
export function cellText(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return clampText(value, CELL_MAX);
}

const FIELD_TYPES = new Set<UiField["type"]>(["text", "textarea", "select", "checkbox", "number", "date"]);

export function normalizeFields(raw: unknown): UiField[] {
  if (!Array.isArray(raw)) return [];
  const fields: UiField[] = [];
  for (const item of raw.slice(0, UI_FIELDS_MAX)) {
    if (!isRecord(item)) continue;
    const name = clampText(item.name, 64);
    if (!name) continue;
    const options: UiField["options"] = [];
    if (Array.isArray(item.options)) {
      for (const option of item.options.slice(0, 50)) {
        if (!isRecord(option)) continue;
        const value = clampText(option.value, CELL_MAX);
        if (!value) continue;
        options.push({ value, label: clampText(option.label, 80) || value });
      }
    }
    const type = typeof item.type === "string" && FIELD_TYPES.has(item.type as UiField["type"])
      ? item.type as UiField["type"]
      : "text";
    fields.push({
      name,
      label: clampText(item.label, 80) || name,
      type: type === "select" && options.length === 0 ? "text" : type,
      required: item.required === true,
      placeholder: clampText(item.placeholder, 80),
      value: clampText(item.value, CELL_MAX),
      options,
    });
  }
  return fields;
}

export function normalizeTable(raw: unknown): UiTable | null {
  if (!isRecord(raw)) return null;
  const columns: UiTable["columns"] = [];
  for (const column of (Array.isArray(raw.columns) ? raw.columns : []).slice(0, UI_COLUMNS_MAX)) {
    if (!isRecord(column)) continue;
    const key = clampText(column.key, 64);
    if (!key) continue;
    const align = column.align === "center" || column.align === "right" ? column.align : "left";
    columns.push({ key, label: clampText(column.label, 80) || key, align });
  }
  if (columns.length === 0 || !Array.isArray(raw.rows)) return null;
  const rows: string[][] = [];
  for (const row of raw.rows.slice(0, UI_ROWS_MAX)) {
    rows.push(columns.map((column, index) =>
      cellText(isRecord(row) ? row[column.key] : Array.isArray(row) ? row[index] : undefined)));
  }
  return { columns, rows };
}

export function isHttpUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const hasValue = (value: unknown): boolean =>
  typeof value === "boolean" ? value
  : typeof value === "number" ? Number.isFinite(value)
  : typeof value === "string" && value.trim() !== "";

/** Names of required fields the form still misses. */
export function missingRequired(fields: UiField[], values: Record<string, unknown>): string[] {
  return fields.filter((field) => field.required && !hasValue(values[field.name])).map((field) => field.name);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

type ActionInput = { values: Record<string, unknown>; ready: boolean };

function actionsRow(actions: UiActionRef[], submit: UiSubmit, input?: () => ActionInput): HTMLDivElement {
  const row = el("div", "ui-actions");
  for (const action of actions) {
    const button = el("button", `ui-action${action.style === "primary" ? " primary" : ""}${action.style === "danger" ? " danger" : ""}`, action.label);
    button.type = "button";
    if (input && !input().ready) button.disabled = true;
    button.addEventListener("click", async () => {
      const current = input?.();
      if (button.disabled || (current && !current.ready)) return;
      button.disabled = true;
      try {
        await submit(action, current?.values);
      } catch {
        // Leave the control usable so a failed action can be retried.
        button.disabled = input ? !input().ready : false;
      }
    });
    row.append(button);
  }
  return row;
}

function initialValue(field: UiField): unknown {
  if (field.type === "checkbox") return field.value === "true" || field.value === "1";
  if (field.type === "select") {
    return field.options.some((option) => option.value === field.value) ? field.value : field.options[0]?.value ?? "";
  }
  return field.value;
}

const numeric = (value: string): unknown =>
  value.trim() === "" ? "" : Number.isFinite(Number(value)) ? Number(value) : value;

function control(field: UiField, values: Record<string, unknown>): HTMLElement {
  if (field.type === "textarea") {
    const node = el("textarea", "ui-input");
    node.rows = 3;
    node.placeholder = field.placeholder;
    node.value = String(values[field.name] ?? "");
    node.addEventListener("input", () => { values[field.name] = node.value; });
    return node;
  }
  if (field.type === "select") {
    const node = el("select", "ui-select");
    for (const option of field.options) {
      const entry = el("option", "", option.label);
      entry.value = option.value;
      node.append(entry);
    }
    node.value = String(values[field.name] ?? "");
    node.addEventListener("change", () => { values[field.name] = node.value; });
    return node;
  }
  const node = el("input", "ui-input");
  node.type = field.type === "number" || field.type === "date" || field.type === "checkbox" ? field.type : "text";
  if (field.type === "checkbox") {
    node.checked = values[field.name] === true;
    node.addEventListener("change", () => { values[field.name] = node.checked; });
    return node;
  }
  if (field.placeholder) node.placeholder = field.placeholder;
  node.value = String(values[field.name] ?? "");
  node.addEventListener("input", () => {
    values[field.name] = field.type === "number" ? numeric(node.value) : node.value;
  });
  return node;
}

function formNodes(fragment: DocumentFragment, title: string, fields: UiField[], actions: UiActionRef[], submit: UiSubmit): void {
  if (title) fragment.append(el("div", "ui-title", title));
  const values: Record<string, unknown> = {};
  const form = el("div", "ui-form");
  for (const field of fields) {
    values[field.name] = initialValue(field);
    const widget = control(field, values);
    const label = el("label", field.type === "checkbox" ? "ui-field checkbox" : "ui-field");
    if (field.type === "checkbox") label.append(widget, el("span", "ui-field-label", field.label));
    else label.append(el("span", "ui-field-label", field.label), widget);
    if (field.required) label.append(el("span", "ui-required", "*"));
    form.append(label);
  }
  const ready = () => missingRequired(fields, values).length === 0;
  const row = actionsRow(actions, submit, () => ({ values: { ...values }, ready: ready() }));
  const sync = () => {
    const state = ready();
    for (const button of row.querySelectorAll<HTMLButtonElement>("button")) button.disabled = !state;
  };
  form.addEventListener("input", sync);
  form.addEventListener("change", sync);
  fragment.append(form);
  if (actions.length > 0) fragment.append(row);
}

function progressNode(props: Props): HTMLElement | null {
  if (typeof props.value !== "number" || !Number.isFinite(props.value)) return null;
  const max = typeof props.max === "number" && Number.isFinite(props.max) && props.max > 0 ? props.max : 100;
  const value = Math.min(Math.max(props.value, 0), max);
  const status = props.status === "success" || props.status === "danger" ? props.status : "info";
  const box = el("div", `ui-progress ${status}`);
  const label = clampText(props.label, CELL_MAX);
  if (label) box.append(el("div", "ui-progress-label", label));
  const track = el("div", "ui-progress-track");
  const fill = el("div", "ui-progress-fill");
  fill.style.width = `${Math.round((value / max) * 1000) / 10}%`;
  track.append(fill);
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", String(max));
  track.setAttribute("aria-valuenow", String(value));
  box.append(track, el("div", "ui-progress-value", max === 100 ? `${value}%` : `${value} / ${max}`));
  return box;
}

function tableNode(table: UiTable): HTMLElement {
  const wrap = el("div", "ui-table");
  const grid = el("table", "ui-table-grid");
  const headRow = el("tr");
  for (const column of table.columns) {
    const head = el("th", "", column.label);
    if (column.align !== "left") head.style.textAlign = column.align;
    headRow.append(head);
  }
  const head = el("thead");
  head.append(headRow);
  const body = el("tbody");
  for (const cells of table.rows) {
    const row = el("tr");
    for (const [index, cell] of cells.entries()) {
      const td = el("td", "", cell);
      const align = table.columns[index]?.align;
      if (align && align !== "left") td.style.textAlign = align;
      row.append(td);
    }
    body.append(row);
  }
  grid.append(head, body);
  wrap.append(grid);
  return wrap;
}

function listNode(props: Props): HTMLElement | null {
  const source = Array.isArray(props.items) ? props.items.slice(0, UI_LIST_MAX) : [];
  const list = el("ul", "ui-list");
  let count = 0;
  for (const item of source) {
    if (!isRecord(item)) continue;
    const title = clampText(item.title, CELL_MAX);
    const body = clampText(item.body, 1000);
    const badge = clampText(item.badge, 32);
    if (!title && !body) continue;
    const row = el("li", "ui-list-item");
    const main = el("div", "ui-list-main");
    if (title) main.append(el("div", "ui-list-title", title));
    if (body) main.append(el("div", "ui-list-body", body));
    row.append(main);
    if (badge) row.append(el("span", "ui-badge", badge));
    list.append(row);
    count += 1;
  }
  return count > 0 ? list : null;
}

function statsNode(props: Props): HTMLElement | null {
  const source = Array.isArray(props.items) ? props.items.slice(0, UI_STATS_MAX) : [];
  const list = el("dl", "ui-stats");
  let count = 0;
  for (const item of source) {
    if (!isRecord(item)) continue;
    const label = clampText(item.label, 80);
    const value = cellText(item.value);
    if (!label && !value) continue;
    const pair = el("div", "ui-stat");
    pair.append(el("dt", "ui-stat-label", label), el("dd", "ui-stat-value", value));
    list.append(pair);
    count += 1;
  }
  return count > 0 ? list : null;
}

function imageNode(props: Props): HTMLElement | null {
  const caption = clampText(props.caption, CELL_MAX);
  if (!isHttpUrl(props.url)) {
    if (!caption) return null;
    const note = el("div", "ui-image-caption", caption);
    return note;
  }
  const figure = el("figure", "ui-image");
  const img = document.createElement("img");
  img.src = String(props.url);
  img.alt = clampText(props.alt, CELL_MAX);
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  figure.append(img);
  if (caption) figure.append(el("figcaption", "ui-image-caption", caption));
  return figure;
}

/** Draw one component; malformed props return null so the caller shows the text. */
function componentNode(component: string, props: Props): HTMLElement | null {
  switch (component) {
    case "progress": return progressNode(props);
    case "table": {
      const table = normalizeTable(props);
      return table ? tableNode(table) : null;
    }
    case "list": return listNode(props);
    case "stats": return statsNode(props);
    case "image": return imageNode(props);
    default: return null;
  }
}

/** Body of a declarative UI message, minus the wrapping bubble. */
export function renderUiContent(
  ui: { component: string; props?: Record<string, unknown>; fallbackText: string; actions?: UiActionRef[] },
  submit: UiSubmit,
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const props = isRecord(ui.props) ? ui.props : {};
  const actions = Array.isArray(ui.actions) ? ui.actions.slice(0, 10) : [];
  const title = clampText(props.title, CELL_MAX);
  const bodyText = clampText(props.body, 5000) || ui.fallbackText;
  const textOnly = () => {
    if (title) fragment.append(el("div", "ui-title", title));
    fragment.append(el("div", "ui-body", bodyText));
    if (actions.length > 0) fragment.append(actionsRow(actions, submit));
  };
  const draw = (content: HTMLElement) => {
    if (title) fragment.append(el("div", "ui-title", title));
    fragment.append(content);
    if (actions.length > 0) fragment.append(actionsRow(actions, submit));
  };

  if (ui.component === "card" || ui.component === "confirm") {
    textOnly();
    return fragment;
  }
  if (ui.component === "form") {
    const fields = normalizeFields(props.fields);
    if (fields.length === 0) textOnly();
    else formNodes(fragment, title, fields, actions, submit);
    return fragment;
  }
  const content = componentNode(ui.component, props);
  if (content) draw(content);
  else textOnly();
  return fragment;
}
