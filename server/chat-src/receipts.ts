import { pointerOrSelectionActive } from "./message-window.js";
import { icon } from "./icons.js";
import type { App, Message, ReceiptData, ReceiptDelivery, ReceiptReader } from "./app-types.js";

const READ_ALL_ICON = icon("checkmark", "message-read-check");
const DELIVERED_ICON = icon("arrow_download", "message-delivered-icon");

// Receipt rows carry fields the API sends but the shared receipt shape omits.
interface ReceiptReaderDetail extends ReceiptReader {
  evidence?: string;
  currentMember?: boolean;
}

export function initReceipts(app: App): void {
  const $ = app.$, panel = $("#readerPanel")!;
  let selectedID = "", trigger: HTMLButtonElement | null = null;
  app.createReceiptButton = (message, own) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "message-readers";
    button.dataset.messageId = message.id;
    button.dataset.ownMessage = String(own);
    button.setAttribute("aria-haspopup", "true");
    button.setAttribute("aria-controls", "readerPanel");
    updateButton(button, message, own);
    return button;
  };
  app.renderReceiptData = (roomId, receipts) => {
    const thread = $("#thread")!, edge = thread.getBoundingClientRect();
    const atBottom = !pointerOrSelectionActive(app) && thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 2;
    const anchor = [...$("#msgList")!.querySelectorAll<HTMLElement>("[data-msg-id]")].find((node) => node.getBoundingClientRect().bottom > edge.top);
    const anchorId = anchor?.dataset.msgId, anchorTop = anchor ? anchor.getBoundingClientRect().top - edge.top : 0;
    for (const receipt of receipts) app.state.receipts.set(`${roomId}\0${receipt.messageID}`, receipt);
    for (const button of $("#msgList")!.querySelectorAll<HTMLButtonElement>(".message-readers")) {
      const message = app.state.room?.messages.find((item) => item.id === button.dataset.messageId);
      if (message) updateButton(button, message);
    }
    if (atBottom) thread.scrollTop = thread.scrollHeight;
    else if (anchorId) {
      const next = $("#msgList")!.querySelector(`[data-msg-id="${CSS.escape(anchorId)}"]`);
      if (next) thread.scrollTop += next.getBoundingClientRect().top - thread.getBoundingClientRect().top - anchorTop;
    }
    if (selectedID) { renderPanel(); positionPanel(); }
  };
  $("#msgList")!.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".message-readers") : null;
    if (!button) return;
    if (selectedID === button.dataset.messageId) close(true);
    else open(button.dataset.messageId || "", button);
  });
  $("#btnCloseReaders")!.addEventListener("click", () => close(true));
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (selectedID && !(target instanceof Element && target.closest("#readerPanel, .message-readers"))) close(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.altKey && selectedID) { event.preventDefault(); close(true); }
  });
  window.addEventListener("resize", positionPanel);
  window.addEventListener("scroll", positionPanel, true);

  function open(id: string, button: HTMLButtonElement): void {
    selectedID = id; trigger = button;
    button.setAttribute("aria-expanded", "true");
    panel.hidden = false; renderPanel(); positionPanel();
    requestAnimationFrame(() => panel.focus({ preventScroll: true }));
  }
  function close(restoreFocus: boolean): void {
    if (!selectedID) return;
    const previous = trigger;
    selectedID = ""; trigger = null;
    previous?.setAttribute("aria-expanded", "false");
    panel.hidden = true;
    if (restoreFocus && previous?.isConnected) previous.focus({ preventScroll: true });
  }
  function positionPanel(): void {
    if (!selectedID || panel.hidden) return;
    if (!trigger?.isConnected) return close(false);
    const anchor = trigger.getBoundingClientRect(), margin = 12;
    if (anchor.bottom <= 0 || anchor.top >= innerHeight) return close(false);
    const width = Math.min(320, innerWidth - margin * 2);
    panel.style.width = `${width}px`;
    const belowSpace = innerHeight - margin - anchor.bottom - 8;
    const aboveSpace = anchor.top - margin - 8;
    const placeBelow = belowSpace >= aboveSpace;
    panel.style.maxHeight = `${Math.max(0, placeBelow ? belowSpace : aboveSpace)}px`;
    const height = panel.getBoundingClientRect().height;
    const left = Math.max(margin, Math.min(anchor.right - width, innerWidth - width - margin));
    const top = placeBelow ? anchor.bottom + 8 : anchor.top - height - 8;
    panel.style.left = `${left}px`; panel.style.top = `${top}px`;
  }
  function renderPanel(): void {
    const room = app.state.room;
    const message = room?.messages.find((item) => item.id === selectedID);
    if (!room || !message) return close(false);
    const readers = readersFor(message), deliveries = deliveriesFor(message);
    $("#readerCount")!.textContent = readerStatus(message, readers);
    const list = $("#readerList")!; list.textContent = "";
    const members = app.state.memberSessions.get(room.id) || [];
    for (const reader of readers) {
      const row = document.createElement("li"), name = document.createElement("span"), evidence = document.createElement("span");
      const duplicates = members.filter((member) => member.name === reader.name).length > 1 || readers.filter((item) => item.name === reader.name).length > 1;
      name.textContent = `${reader.name}${duplicates ? ` · ${reader.sessionID.slice(0, 8)}` : ""}${reader.currentMember === false ? ` · ${app.t("departedMember")}` : ""}`;
      evidence.textContent = app.t(`receiptEvidence_${reader.evidence}`);
      row.dataset.readerSessionId = reader.sessionID;
      row.append(name, evidence); list.append(row);
    }
    // Delivery is a separate, weaker proof: it never joins the read count or the
    // green check, only tells the author the notification reached the session.
    const deliveredGroup = $("#deliveredGroup")!, deliveredList = $("#deliveredList")!;
    deliveredGroup.hidden = !deliveries.length; deliveredList.textContent = "";
    if (deliveries.length) {
      const text = app.t("receiptDeliveredCount", { count: deliveries.length });
      $("#deliveredCount")!.textContent = text;
      deliveredList.setAttribute("aria-label", text);
      for (const delivery of deliveries) {
        const row = document.createElement("li"), name = document.createElement("span"), status = document.createElement("span");
        const duplicates = members.filter((member) => member.name === delivery.name).length > 1
          || deliveries.filter((item) => item.name === delivery.name).length > 1;
        name.textContent = `${delivery.name}${duplicates ? ` · ${delivery.sessionID.slice(0, 8)}` : ""}`;
        status.textContent = app.t("receiptDeliveredRow");
        row.dataset.deliveredSessionId = delivery.sessionID;
        row.append(name, status); deliveredList.append(row);
      }
    }
  }
  function updateButton(button: HTMLButtonElement, message: Message, own = button.dataset.ownMessage === "true"): void {
    const readers = readersFor(message), count = readers.length, known = hasReceiptData(message);
    const deliveries = deliveriesFor(message);
    // A message needs no receipt from its own author: the check means every other
    // known member read it, for incoming and outgoing messages alike. Delivery is
    // deliberately absent from this rule, so it can never turn the badge green.
    const allRead = known && readByEveryone(message, readers);
    const status = readerStatus(message, readers);
    const showDelivered = own && !count && deliveries.length > 0;
    const label = allRead ? app.t("receiptAllRead")
      : showDelivered ? app.t("receiptDeliveredCount", { count: deliveries.length })
      : status;
    button.hidden = !own && count === 0;
    if (allRead) button.innerHTML = READ_ALL_ICON;
    else if (showDelivered) button.innerHTML = DELIVERED_ICON;
    else button.textContent = String(count || (known ? 0 : "…"));
    button.dataset.readerState = allRead ? "all" : count ? "read" : showDelivered ? "delivered" : known ? "empty" : "unknown";
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-expanded", String(selectedID === message.id));
    button.title = label;
  }
  function readByEveryone(message: Message, readers: ReceiptReader[]): boolean {
    const senderID = message.senderSessionID || (app.state.room?.kind === "direct" ? message.senderId : "");
    // Without a resolvable author the author cannot be excluded, so "everyone"
    // is never provable; keep the count instead of inventing a self receipt.
    if (!senderID) return false;
    // Only human/agent members must read. A known other kind (e.g. a channel
    // account) never holds the check back; a missing type is a real legacy
    // member and stays required so a partial roster cannot turn green.
    const eligible = (app.state.memberSessions.get(app.state.room?.id ?? "") || []).filter((member) =>
      member.sessionID && member.sessionID !== senderID && (!member.type || member.type === "human" || member.type === "agent"));
    if (!eligible.length) return false;
    const seen = new Set(readers.map((reader) => reader.sessionID));
    return eligible.every((member) => seen.has(member.sessionID));
  }
  function readersFor(message: Message): ReceiptReaderDetail[] {
    const key = receiptKey(message);
    const senderID = message.senderSessionID || (app.state.room?.kind === "direct" ? message.senderId : "");
    return (app.state.receipts.get(key)?.readers || []).filter((reader) => reader.sessionID !== senderID);
  }
  // A delivery already followed by a read receipt is no longer "read not
  // confirmed"; showing it twice would overstate the weaker evidence.
  function deliveriesFor(message: Message): ReceiptDelivery[] {
    const key = receiptKey(message);
    const roomID = app.state.room?.id || message.roomId || "";
    const senderID = message.senderSessionID || (app.state.room?.kind === "direct" ? message.senderId : "");
    const selfID = app.LS.sessionID;
    const roster = new Map((app.state.memberSessions.get(roomID) || []).map((member) => [member.sessionID, member]));
    const read = new Set(readersFor(message).map((reader) => reader.sessionID));
    return (app.state.receipts.get(key)?.deliveredTo || []).filter((item) => {
      if (item.sessionID === senderID || item.sessionID === selfID || read.has(item.sessionID)) return false;
      // A missing roster entry must not hide a backend-validated recipient; only
      // an explicitly known non-human/non-agent kind is excluded here.
      const type = (roster.get(item.sessionID) as { type?: string } | undefined)?.type;
      return !type || type === "human" || type === "agent";
    });
  }
  function hasReceiptData(message: Message): boolean { return app.state.receipts.has(receiptKey(message)); }
  function receiptKey(message: Message): string { return `${app.state.room?.id || message.roomId || ""}\0${message.id}`; }
  function readerStatus(message: Message, readers: ReceiptReader[]): string {
    if (readers.length) return app.t("receiptCount", { count: readers.length });
    return app.t(hasReceiptData(message) ? "receiptNone" : "receiptNotLoaded");
  }
}
