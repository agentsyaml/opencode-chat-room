// Installed PWAs opt into the Window Controls Overlay through the manifest. Only a
// visible overlay gets the drag strip and titlebar inset; every other surface keeps
// its normal layout with no dead drag area.
const PROPS = ["top", "left", "width", "height"] as const;
export const WCO_VISIBILITY_CHANGE = "wco-visibilitychange";

// Chromium returns a DOMRect; x/y are the same edges as left/top and survive
// incomplete DOM typings in Bun builds.
type TitlebarRect = { x: number; y: number; width: number; height: number };

type WindowControlsOverlay = {
  visible: boolean;
  getTitlebarAreaRect?: () => TitlebarRect;
  addEventListener(type: "geometrychange", listener: () => void): void;
};

export function initWindowControls() {
  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay;
  if (!overlay) return;
  const root = document.documentElement;
  let drag: HTMLDivElement | null = null;
  let visible = false;

  const sync = () => {
    const next = overlay.visible === true;
    if (next) {
      // Real browsers resolve env(titlebar-area-*) first; the variables are a fallback
      // for browsers that expose the overlay without the CSS environment values.
      const rect = overlay.getTitlebarAreaRect?.();
      if (rect) {
        const area = { top: rect.y, left: rect.x, width: rect.width, height: rect.height };
        for (const name of PROPS) root.style.setProperty(`--wco-${name}`, `${area[name]}px`);
      }
      root.dataset.wco = "true";
      if (!drag) {
        drag = document.createElement("div");
        drag.className = "wco-drag";
        drag.setAttribute("aria-hidden", "true");
        document.body.append(drag);
      }
    } else {
      delete root.dataset.wco;
      for (const name of PROPS) root.style.removeProperty(`--wco-${name}`);
      drag?.remove();
      drag = null;
    }
    // Only a visibility flip changes the native caption color; a resize keeps it.
    if (next !== visible) {
      visible = next;
      root.dispatchEvent(new Event(WCO_VISIBILITY_CHANGE));
    }
  };

  overlay.addEventListener("geometrychange", sync);
  sync();
}