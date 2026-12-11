import { describe, expect, test } from "bun:test";
import type { UiDocument } from "../protocol/ui.ts";
import { fromA2ui, toA2ui, uiFallbackLines, validateUi } from "../protocol/ui.ts";
import { isHttpUrl, missingRequired, normalizeFields, normalizeTable } from "../web/chat/ui-components.ts";

describe("ui document", () => {
  test("accepts a card and rejects missing fallback or a bad action", () => {
    const good = validateUi({
      version: "v1",
      component: "confirm",
      props: { title: "Deploy?" },
      fallbackText: "Deploy the build?",
      actions: [{ id: "yes", label: "Deploy", style: "primary" }],
    });
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    expect(uiFallbackLines(good.ui)).toEqual(["Deploy the build?", "[Deploy] yes"]);

    expect(validateUi({ version: "v1", component: "card", props: {} }).ok).toBe(false);
    expect(validateUi({
      version: "v1",
      component: "card",
      fallbackText: "text",
      actions: [{ id: "not valid id", label: "x" }],
    }).ok).toBe(false);
  });

  test("caps the serialized document at 8 KB", () => {
    const big = "x".repeat(9000);
    expect(validateUi({ version: "v1", component: "card", props: { body: big }, fallbackText: "ok" }).ok).toBe(false);
  });

  test("accepts each component name and rejects an unknown one", () => {
    for (const component of ["card", "confirm", "form", "progress", "table", "list", "stats", "image"]) {
      expect(validateUi({ version: "v1", component, props: {}, fallbackText: "ok" }).ok).toBe(true);
    }
    const unknown = validateUi({ version: "v1", component: "chart", props: {}, fallbackText: "ok" });
    expect(unknown.ok).toBe(false);
  });
});

describe("ui component helpers", () => {
  test("clamps fields, tables and fields without a label", () => {
    const fields = normalizeFields(Array.from({ length: 30 }, (_, index) => ({ name: `f${index}`, type: "select" })));
    expect(fields).toHaveLength(20);
    expect(fields[0]?.label).toBe("f0");
    // A select without options degrades to a text input.
    expect(fields[0]?.type).toBe("text");

    const table = normalizeTable({
      columns: [{ key: "a" }, { key: "b", align: "right" }],
      rows: [...Array.from({ length: 60 }, (_, index) => [String(index), index]), ["x", "y"]],
    });
    expect(table?.rows).toHaveLength(50);
    expect(table?.rows[0]).toEqual(["0", "0"]);
    expect(table?.columns[0]?.label).toBe("a");
    expect(normalizeTable({ columns: [], rows: [] })).toBeNull();
  });

  test("reads required fields and only allows http urls", () => {
    const fields = normalizeFields([
      { name: "name", required: true },
      { name: "agree", type: "checkbox", required: true },
      { name: "note" },
    ]);
    expect(missingRequired(fields, { name: " ", agree: false })).toEqual(["name", "agree"]);
    expect(missingRequired(fields, { name: "Ada", agree: true })).toEqual([]);
    expect(isHttpUrl("https://example.com/a.png")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("/relative.png")).toBe(false);
  });
});

describe("a2ui codec", () => {
  const ui: UiDocument = {
    version: "v1",
    component: "card",
    props: { body: "hello" },
    fallbackText: "Ship it?",
    actions: [{ id: "ship", label: "Ship", style: "primary" }],
  };

  test("encodes Text and Button only, then decodes back to the same fallback", () => {
    const messages = toA2ui("surface_1", ui);
    const decoded = fromA2ui(messages);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.ui.fallbackText).toBe("Ship it?");
    expect(decoded.ui.actions).toEqual([{ id: "ship", label: "Ship" }]);
  });

  test("inlines one surface with a data model and resolvable ids", () => {
    const card: UiDocument = {
      version: "v1",
      component: "card",
      props: { title: "Deploy?", body: "now" },
      fallbackText: "Deploy the build?",
      actions: [{ id: "yes", label: "Deploy", style: "primary" }],
    };
    const messages = toA2ui("surface_1", card);
    expect(messages).toHaveLength(1);
    const create = (messages[0] as { createSurface: Record<string, unknown> }).createSurface;
    expect(create.surfaceId).toBe("surface_1");
    expect(create.dataModel).toEqual({ props: card.props });
    const nodes = create.components as Array<Record<string, unknown>>;
    const ids = new Set(nodes.map((node) => node.id));
    expect(ids.has("root")).toBe(true);
    expect(ids.has("body")).toBe(true);
    for (const node of nodes) {
      const refs = [node.child, ...(Array.isArray(node.children) ? node.children : [])].filter((ref): ref is string => typeof ref === "string");
      for (const ref of refs) expect(ids.has(ref)).toBe(true);
    }
    expect(nodes.find((node) => node.id === "root")?.component).toBe("Card");
  });

  test("keeps unknown components out instead of failing the message", () => {
    const decoded = fromA2ui([
      { version: "1.0", updateComponents: { surfaceId: "s", components: [
        { id: "root", component: "Chart", data: { series: [1, 2] } },
        { id: "note", component: "Text", text: "Chart unavailable" },
      ] } },
    ]);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.ui.fallbackText).toBe("Chart unavailable");
    expect(decoded.ui.actions).toEqual([]);
  });
});
