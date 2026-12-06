// Panel and key-dialog plumbing: every overlay closes the same way.
import type { App, PanelMode } from "./app-types.js";

const PANEL_DEFAULTS: Record<string, PanelMode> = { announcements: "dialog", files: "dialog", tasks: "pane", reminders: "dialog" };
const PANEL_MODES = ["dialog", "pane"];
const PANE_QUERY = "(min-width: 1100px) and (min-height: 560px)";

// A primary press and its release must both land on the backdrop; the box check
// keeps a click on the dialog padding inside, and only a real click closes.
export function closeOnBackdrop(dialog: HTMLDialogElement, close: () => void) {
  const SLOP = 8;
  const outside = (event: MouseEvent) => {
    const box = dialog.getBoundingClientRect();
    return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
  };
  const near = (point: { x: number; y: number }, event: { clientX: number; clientY: number }) =>
    Math.abs(point.x - event.clientX) <= SLOP && Math.abs(point.y - event.clientY) <= SLOP;
  let press: { id: number; x: number; y: number } | null = null;
  let release: { x: number; y: number } | null = null;
  const reset = () => { press = null; release = null; };
  dialog.addEventListener("pointerdown", (event) => {
    release = null;
    press = event.button === 0 && event.isPrimary && event.target === dialog && outside(event)
      ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
  });
  // Crossing the padding or moving past tap slop is a drag, not a click.
  dialog.addEventListener("pointermove", (event) => {
    if (press && event.pointerId === press.id && (!outside(event) || !near(press, event))) reset();
  });
  // Observing the matching release keeps a drag from counting; a cancel clears it.
  dialog.addEventListener("pointerup", (event) => {
    if (!press || event.pointerId !== press.id) return;
    if (!event.isPrimary || event.button !== 0 || event.target !== dialog || !outside(event) || !near(press, event)) {
      reset();
      return;
    }
    release = { x: event.clientX, y: event.clientY };
  });
  dialog.addEventListener("pointercancel", reset);
  dialog.addEventListener("click", (event) => {
    const dismiss = Boolean(press && release && near(press, event) && near(release, event)
      && event.isTrusted && event.detail > 0 && event.button === 0
      && event.target === dialog && outside(event) && dialog.matches(":modal"));
    reset();
    if (dismiss) close();
  });
}

export function initPanels(app: App) {
  const $ = app.$;
  const pane = matchMedia(PANE_QUERY);
  const watchers = new Map(), surfaces = new Map(), dismissibles = new Map();
  const readModes = () => {
    const stored = app.LS.panelMode;
    return Object.fromEntries(Object.entries(PANEL_DEFAULTS)
      .map(([kind, fallback]) => [kind, PANEL_MODES.includes(stored[kind]) ? stored[kind] : fallback]));
  };
  const notify = (kind: string) => { for (const watcher of watchers.get(kind) || []) watcher(); };
  app.panelMode = (kind) => readModes()[kind] || "dialog";
  app.panelPlacement = (kind) => app.panelMode(kind) === "pane" && pane.matches ? "pane" : "dialog";
  app.watchPanel = (kind, watcher) => {
    if (!watchers.has(kind)) watchers.set(kind, new Set());
    watchers.get(kind).add(watcher);
  };
  app.setPanelMode = (kind, mode) => {
    if (!Object.hasOwn(PANEL_DEFAULTS, kind)) return;
    const next = PANEL_MODES.includes(mode) ? mode : PANEL_DEFAULTS[kind];
    app.LS.panelMode = { ...readModes(), [kind]: next };
    // Settings is modal; layout changes behind it wait until it closes.
    if (!app.settingsOpen?.()) notify(kind);
  };
  app.registerPanelSurface = (kind, handlers) => {
    surfaces.set(kind, handlers);
    dismissibles.set(kind, handlers);
  };
  app.registerDismissibleSurface = (id, handlers) => dismissibles.set(id, handlers);
  app.closeOtherPanelSurfaces = (except) => {
    for (const [kind, surface] of surfaces) if (kind !== except) surface.close?.(false);
    app.closeDocPreview?.(false);
  };
  // Alt+Esc closes the top right-hand surface. A modal dialog above it keeps
  // ownership of the key, and IME composition never closes the pane.
  app.dismissTopSurface = () => {
    const top = [...dismissibles.values()].find((surface) => surface.element?.open && surface.element.getClientRects().length);
    if (!top) return false;
    if ([...document.querySelectorAll("dialog[open]:modal")].some((dialog) => dialog !== top.element)) return "blocked";
    top.close?.(true);
    return "closed";
  };
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "Escape" && event.code !== "Escape") return;
    if (!app.dismissTopSurface()) return;
    event.preventDefault();
  });
  pane.addEventListener("change", () => {
    // Keep the settings modal on top; its close listener re-syncs every surface.
    if (app.settingsOpen?.()) return;
    for (const kind of watchers.keys()) notify(kind);
  });
  $("#chatSettings")?.addEventListener("close", () => { for (const kind of watchers.keys()) notify(kind); });
  app.closePanels = () => {
    document.querySelectorAll<HTMLElement>(".panel").forEach((panel) => { panel.hidden = true; });
    $("#btnMembers")!.setAttribute("aria-expanded", "false");
    $("#btnRoomOptions")!.setAttribute("aria-expanded", "false");
  };
  app.togglePanel = (selector) => {
    const panel = $(selector)!, wasHidden = panel.hidden;
    app.closePanels();
    panel.hidden = !wasHidden;
    const trigger = $(selector === "#memberPanel" ? "#btnMembers" : "#btnSettings")!;
    trigger.setAttribute("aria-expanded", String(wasHidden));
    if (wasHidden) {
      app.lastFocus = trigger;
      if (selector === "#memberPanel") void app.loadManageableMembers();
      const heading = panel.querySelector<HTMLElement>("h3")!;
      heading.tabIndex = -1;
      heading.focus();
    }
  };
  app.openTokenBox = () => {
    const box = $<HTMLDialogElement>("#tokenBox")!;
    if (!box.open) box.showModal();
    $("#inToken")!.focus();
  };
}
