import { describe, expect, test } from "bun:test";
import type { UiDocument } from "../protocol/ui.ts";
import { fromA2ui, toA2ui, uiFallbackLines, validateUi } from "../protocol/ui.ts";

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
