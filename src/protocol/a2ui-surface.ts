// Maps the canonical UiDocument onto an A2UI v1.0 basic-catalog tree.
// Every label except `body` is data-bound into `/props`, so a decoder without
// the data model keeps exactly ui.fallbackText and no duplicated lines.

import type { UiDocument } from "./ui.ts";

const MAX_ITEMS = 8;
const MAX_CELLS = 6;

type Node = Record<string, unknown>;
type Surface = { nodes: Node[]; rootId: string; dataModel: { props: Record<string, unknown> } };

const at = (pointer: string) => ({ "@path": pointer });
const asText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const asRows = (value: unknown): unknown[][] =>
  (Array.isArray(value) ? value : []).filter(Array.isArray).slice(0, MAX_ITEMS);

function textFieldVariant(type: unknown): string {
  if (type === "password") return "obscured";
  if (type === "number") return "number";
  if (type === "textarea") return "longText";
  return "shortText";
}

function fieldNode(id: string, raw: unknown, index: number): Node | null {
  if (!raw || typeof raw !== "object") return null;
  const field = raw as Record<string, unknown>;
  const name = asText(field.name) || `f${index}`;
  const label = asText(field.label) || name;
  const value = at(`/props/values/${name}`);
  return makeField(id, field.type, label, value);
}

function makeField(id: string, type: unknown, label: string, value: object): Node {
  if (type === "checkbox") return { id, component: "CheckBox", label, value };
  return { id, component: "TextField", label, value, variant: textFieldVariant(type) };
}

export function surfaceFor(ui: UiDocument): Surface {
  const props = ui.props;
  const nodes: Node[] = [{ id: "body", component: "Text", text: ui.fallbackText }];
  const children: string[] = ["body"];
  const text = (id: string, pointer: string) => {
    nodes.push({ id, component: "Text", text: at(pointer) });
    children.push(id);
  };
  const items = (Array.isArray(props.items) ? props.items : []).slice(0, MAX_ITEMS);

  if (asText(props.title)) text("title", "/props/title");

  if (ui.component === "image" && asText(props.url)) {
    nodes.push({ id: "media", component: "Image", url: at("/props/url"), description: at("/props/alt") });
    children.push("media");
  }

  if (ui.component === "progress" && typeof props.value === "number") text("meter", "/props/value");

  if (ui.component === "form" && Array.isArray(props.fields)) {
    props.fields.slice(0, MAX_ITEMS).forEach((raw, index) => {
      const node = fieldNode(`field_${index}`, raw, index);
      if (node) {
        nodes.push(node);
        children.push(`field_${index}`);
      }
    });
  }

  if (ui.component === "list") {
    items.forEach((_, index) => text(`item_${index}`, `/props/items/${index}`));
  }

  if (ui.component === "stats") {
    items.forEach((_, index) => {
      nodes.push({ id: `stat_${index}`, component: "Row", children: [`stat_${index}_k`, `stat_${index}_v`] });
      nodes.push({ id: `stat_${index}_k`, component: "Text", text: at(`/props/items/${index}/label`) });
      nodes.push({ id: `stat_${index}_v`, component: "Text", text: at(`/props/items/${index}/value`) });
      children.push(`stat_${index}`);
    });
  }

  if (ui.component === "table") {
    asRows(props.rows).forEach((row, r) => {
      const cells = row.slice(0, MAX_CELLS);
      const ids = cells.map((_, c) => `cell_${r}_${c}`);
      nodes.push({ id: `row_${r}`, component: "Row", children: ids });
      cells.forEach((_, c) => nodes.push({ id: `cell_${r}_${c}`, component: "Text", text: at(`/props/rows/${r}/${c}`) }));
      children.push(`row_${r}`);
    });
  }

  for (const action of ui.actions) {
    nodes.push({ id: `label_${action.id}`, component: "Text", text: action.label });
    nodes.push({
      id: `action_${action.id}`,
      component: "Button",
      child: `label_${action.id}`,
      variant: action.style === "primary" ? "primary" : "default",
      action: { event: { name: action.id } },
    });
    children.push(`action_${action.id}`);
  }

  nodes.push({ id: "stack", component: "Column", children });
  const framed = ui.component === "card" || ui.component === "confirm";
  nodes.push(framed
    ? { id: "root", component: "Card", child: "stack" }
    : { id: "root", component: ui.component === "list" ? "List" : "Column", children: ["stack"] });
  return { nodes, rootId: "root", dataModel: { props } };
}
