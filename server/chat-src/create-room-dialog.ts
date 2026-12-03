import type { App, I18nElement } from "./app-types.js";
import { closeOnBackdrop } from "./panels.js";

// The rail "+" opens a large modal instead of a small popover, so the create
// form has room for its name, join policy, and inline validation.
export function initCreateRoomDialog(app: App) {
  const dialog = app.$<HTMLDialogElement>("#createRoomDialog");
  const input = app.$<HTMLInputElement>("#inRoomNameChat");
  const approval = app.$<HTMLInputElement>("#inApprovalRequiredChat");
  const error = app.$<I18nElement>("#createRoomError");
  const trigger = app.$("#btnNewRoom");
  if (!dialog || !input || !error || !trigger) return;
  let opener: HTMLElement | null = null;
  let restoreFocus = true;

  const close = (restore = true) => {
    if (!dialog.open) return;
    restoreFocus = restore;
    trigger.setAttribute("aria-expanded", "false");
    dialog.close();
  };

  app.showCreateRoomError = (key, values = {}) => {
    app.setText(error, key, values);
    error.dataset.errorKey = key;
    error.hidden = false;
  };
  app.hideCreateRoomError = () => { error.hidden = true; delete error.dataset.errorKey; };
  app.openCreateRoomDialog = () => {
    opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : trigger;
    app.hideCreateRoomError();
    if (!dialog.open) dialog.showModal();
    trigger.setAttribute("aria-expanded", "true");
    input.focus();
    input.select();
  };
  app.closeCreateRoomDialog = (restore = true) => close(restore);

  dialog.addEventListener("cancel", () => trigger.setAttribute("aria-expanded", "false"));
  dialog.addEventListener("close", () => {
    const target = opener, restore = restoreFocus;
    opener = null;
    restoreFocus = true;
    trigger.setAttribute("aria-expanded", "false");
    app.hideCreateRoomError();
    if (!restore) return;
    if (app.focusChatComposer?.({ force: true })) return;
    if (target?.isConnected) target.focus({ preventScroll: true });
  });
  app.$("#btnCloseCreateRoom")?.addEventListener("click", () => close());
  app.$("#btnCancelCreateRoom")?.addEventListener("click", () => close());
  // A typed name, a changed policy, or an in-flight create holds the form open.
  closeOnBackdrop(dialog, () => {
    if (!input.value && !approval?.checked && !app.state.joinBusy) close();
  });
  input.addEventListener("input", app.hideCreateRoomError);
}