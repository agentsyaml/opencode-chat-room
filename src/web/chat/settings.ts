// Browser settings shared by the join page and the chat: language, theme, window frame, and the optional token.
import type { App } from "./app-types.js";
import { closeOnBackdrop } from "./panels.js";
import { WCO_VISIBILITY_CHANGE } from "./window-controls.js";

export const THEMES = ["system", "light", "dark", "forest", "sand", "custom"];
const DEFAULT_CUSTOM_THEME = "#22695c";
const validColor = (value: string): string => /^#[0-9a-f]{6}$/i.test(value) ? value : DEFAULT_CUSTOM_THEME;
// Relative luminance, so a dark choice gets the dark palette instead of dark text on it.
const isDarkColor = (color: string): boolean => {
  const channels = (color.slice(1).match(/../g) || []).map((part) => {
    const value = parseInt(part, 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const [r = 0, g = 0, b = 0] = channels;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.4;
};

// Use plain RGB for the native caption, even when CSS uses color-mix().
const toSRGB = (color: string): string => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context) return color;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
};

export function initSettings(app: App) {
  const $ = app.$;
  const dialog = $<HTMLDialogElement>("#chatSettings");
  if (!dialog) return;
  const tokenInput = $<HTMLInputElement>("#inTokenChat"), tokenHint = $("#tokenHint");
  if (!tokenInput) return;
  const contentInput = $<HTMLInputElement>("#inContentTransition");
  const pageInput = $<HTMLInputElement>("#inPageStep"), pageValue = $("#pageStepValue");
  const frameSelect = $<HTMLSelectElement>("#inWindowFrame");
  const panelInputs = [...dialog.querySelectorAll<HTMLSelectElement>("[data-panel-mode]")];
  if (document.body.dataset.integrationsAdmin !== "true") {
    $("#settingsTabIntegrations")?.remove();
    $("#settingsPanelIntegrations")?.remove();
  }
  const tabs = [...dialog.querySelectorAll<HTMLElement>('[role="tab"]')];
  const customColorInput = $<HTMLInputElement>("#inCustomThemeColor");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  let opener: HTMLElement | null = null;
  let customFrame = 0;
  let customPersistTimer = 0;
  let pendingCustomColor = "";
  const CUSTOM_COLOR_PERSIST_DELAY = 300;

  const customColor = () => validColor(app.LS.customTheme);
  const paintCustomColor = (color: string) => {
    document.documentElement.style.setProperty("--custom-bg", color);
    document.documentElement.dataset.customDark = String(isDarkColor(color));
    if (customColorInput) customColorInput.value = color;
  };
  const syncCustomColor = () => {
    const color = customColor();
    paintCustomColor(color);
    return color;
  };
  // Live drags coalesce to one paint per frame; storage and theme metadata wait.
  const clearCustomSchedules = () => {
    if (customFrame) cancelAnimationFrame(customFrame);
    customFrame = 0;
    clearTimeout(customPersistTimer);
    customPersistTimer = 0;
    pendingCustomColor = "";
  };
  const scheduleCustomPaint = (color: string) => {
    pendingCustomColor = color;
    if (customFrame) return;
    customFrame = requestAnimationFrame(() => {
      customFrame = 0;
      paintCustomColor(pendingCustomColor);
    });
  };
  const commitCustomColor = (color: string) => {
    clearCustomSchedules();
    app.LS.customTheme = color;
    if (document.documentElement.dataset.theme === "custom") {
      paintCustomColor(color);
      syncThemeColor();
    } else applyTheme("custom", true);
  };

  const syncThemeColor = () => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const root = document.documentElement;
    if (!meta) return;
    if (root.dataset.wco === "true") {
      // Keep the OS-painted caption area on the exact strip color.
      const strip = getComputedStyle(document.body).backgroundColor;
      if (strip) meta.content = toSRGB(strip);
      return;
    }
    const token = root.dataset.windowFrame === "borderless" ? "--surface" : "--bg";
    const background = root.dataset.theme === "custom" ? customColor() : getComputedStyle(root).getPropertyValue(token).trim();
    if (background) meta.content = background;
  };
  // Initial paint syncs through applyTheme below; runtime overlay toggles arrive here.
  document.documentElement.addEventListener(WCO_VISIBILITY_CHANGE, syncThemeColor);
  const syncThemeInputs = () => {
    const stored = THEMES.includes(app.LS.theme) ? app.LS.theme : "system";
    for (const input of dialog.querySelectorAll<HTMLInputElement>('input[name="theme"]')) input.checked = input.value === stored;
    if (customColorInput) customColorInput.value = customColor();
  };
  const syncPanelInputs = () => {
    for (const select of panelInputs) select.value = app.panelMode(select.dataset.panelMode || "");
  };
  const applyTheme = (value: string, persist: boolean) => {
    clearCustomSchedules();
    const theme = THEMES.includes(value) ? value : "system";
    syncCustomColor();
    document.documentElement.dataset.theme = theme;
    if (persist) app.LS.theme = theme;
    syncThemeInputs();
    syncThemeColor();
  };
  app.setTheme = (value) => applyTheme(value, true);
  app.settingsOpen = () => dialog.open;

  const framePreference = () => app.LS.windowFrame === "borderless" ? "borderless" : "framed";
  const applyWindowFrame = (mode: "framed" | "borderless", persist: boolean) => {
    const preference = mode === "borderless" ? "borderless" : "framed";
    document.documentElement.dataset.windowFrame = preference;
    if (frameSelect) frameSelect.value = preference;
    if (persist) app.LS.windowFrame = preference;
    syncThemeColor();
  };
  app.setWindowFrame = (value) => applyWindowFrame(value, true);

  // One tab stop for the whole tablist; arrow keys move selection like a native tab widget.
  const activateTab = (name: string | undefined, { focus = false }: { focus?: boolean } = {}) => {
    for (const tab of tabs) {
      const selected = tab.dataset.settingsTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = document.getElementById(tab.getAttribute("aria-controls") || "");
      if (panel) panel.hidden = !selected;
      if (selected && focus) tab.focus();
    }
    if (name === "integrations") app.loadIntegrations?.();
  };
  const onTabKey = (event: KeyboardEvent) => {
    const index = event.target instanceof HTMLElement ? tabs.indexOf(event.target) : -1;
    if (index < 0) return;
    const step = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : 0;
    const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : step ? (index + step + tabs.length) % tabs.length : -1;
    if (target < 0) return;
    event.preventDefault();
    activateTab(tabs[target]?.dataset.settingsTab, { focus: true });
  };
  for (const tab of tabs) {
    tab.addEventListener("click", () => activateTab(tab.dataset.settingsTab));
    tab.addEventListener("keydown", onTabKey);
  }

  const open = ({ token = false }: { token?: boolean } = {}) => {
    app.closePanels?.();
    syncThemeInputs();
    syncPanelInputs();
    applyWindowFrame(framePreference(), false);
    if (contentInput) contentInput.checked = app.LS.contentTransition;
    if (pageInput) pageInput.value = String(app.LS.pageStep);
    if (pageValue) pageValue.textContent = `${app.LS.pageStep}%`;
    tokenInput.value = app.LS.token;
    if (tokenHint) tokenHint.hidden = !token;
    if (dialog.open) {
      if (token) {
        activateTab("connection");
        tokenInput.focus();
      }
      return;
    }
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    opener?.setAttribute("aria-expanded", "true");
    activateTab(token ? "connection" : "general");
    dialog.showModal();
    (token ? tokenInput : $("#localeSelectSettings"))?.focus();
  };
  app.openSettings = () => open();
  app.openChatSettings = () => open({ token: true });

  $("#btnSettings")?.addEventListener("click", () => app.openSettings());
  $("#btnJoinSettings")?.addEventListener("click", () => app.openSettings());
  const close = () => {
    opener?.setAttribute("aria-expanded", "false");
    dialog.close();
  };
  $("#btnCloseSettings")?.addEventListener("click", close);
  closeOnBackdrop(dialog, () => {
    if (tokenInput.value === app.LS.token && !app.hasIntegrationDraft?.()) close();
  });
  dialog.addEventListener("cancel", () => opener?.setAttribute("aria-expanded", "false"));
  pageInput?.addEventListener("input", () => {
    app.LS.pageStep = Number(pageInput.value);
    pageInput.value = String(app.LS.pageStep);
    if (pageValue) pageValue.textContent = `${app.LS.pageStep}%`;
  });
  customColorInput?.addEventListener("input", () => {
    const color = validColor(customColorInput.value);
    scheduleCustomPaint(color);
    clearTimeout(customPersistTimer);
    customPersistTimer = window.setTimeout(() => {
      customPersistTimer = 0;
      commitCustomColor(validColor(customColorInput.value));
    }, CUSTOM_COLOR_PERSIST_DELAY);
  });
  // Release commits the final color and flushes both the paint and storage at once.
  customColorInput?.addEventListener("change", () => {
    commitCustomColor(validColor(customColorInput.value));
  });
  dialog.addEventListener("change", (event) => {
    if (event.target instanceof HTMLInputElement && event.target.name === "theme") app.setTheme(event.target.value);
    if (frameSelect && event.target === frameSelect) app.setWindowFrame(frameSelect.value === "borderless" ? "borderless" : "framed");
    if (event.target instanceof HTMLSelectElement && event.target.dataset.panelMode) {
      app.setPanelMode(event.target.dataset.panelMode, event.target.value as "dialog" | "pane");
    }
    if (contentInput && event.target === contentInput) app.LS.contentTransition = contentInput.checked;
    if (pageInput && event.target === pageInput) {
      app.LS.pageStep = Number(pageInput.value);
      pageInput.value = String(app.LS.pageStep);
      if (pageValue) pageValue.textContent = `${app.LS.pageStep}%`;
    }
  });
  dialog.addEventListener("close", () => {
    const target = opener;
    opener = null;
    if (target?.isConnected) target.setAttribute("aria-expanded", "false");
    if (app.focusChatComposer?.({ force: true })) return;
    if (target?.isConnected) target.focus({ preventScroll: true });
  });
  // The palette follows the system through its media query; only the browser chrome needs a nudge.
  scheme.addEventListener("change", () => { if (app.LS.theme === "system") syncThemeColor(); });

  applyTheme(app.LS.theme, false);
  applyWindowFrame(framePreference(), false);
}
