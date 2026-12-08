import { formatRoomPreview } from "./system-messages.js";
import type { App, Room } from "./app-types.js";

const LIST_IDS = ["roomList", "roomListChat"] as const;
let dragging: { roomId: string; joined: boolean } | null = null;
let suppressClickUntil = 0;
let explicitRefresh = false;
let busyCount = 0;
// Only an explicit reorder returns focus to a row; ordinary rerenders must leave the
// caret in the composer instead of pinning it to the row a click landed on.
let keepRowFocus = false;
const clickGuarded = new WeakSet<Element>();

// Capture runs before the refresh button's own click handler, which calls refreshRoomList.
document.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest("#btnRefreshRooms")) explicitRefresh = true;
}, true);

// Escape cancels a drag natively; it must not also close the room drawer.
document.addEventListener("keydown", (event) => {
  if (dragging && event.key === "Escape") event.stopPropagation();
}, true);

export function consumeRoomListRefresh() {
  const value = explicitRefresh;
  explicitRefresh = false;
  return value;
}

export function setRoomListBusy(active: boolean) {
  busyCount = Math.max(0, busyCount + (active ? 1 : -1));
  for (const id of LIST_IDS) {
    const list = document.getElementById(id);
    if (!list) continue;
    if (busyCount) list.setAttribute("aria-busy", "true");
    else list.removeAttribute("aria-busy");
  }
  document.getElementById("btnRefreshRooms")?.classList.toggle("is-refreshing", busyCount > 0);
}

const joinedRoomIds = (app: App, rooms: Room[]) =>
  new Set(rooms.filter((room) => app.state.rooms.has(room.id) || room.joined).map((room) => room.id));

// Joined rooms stay first; the saved order ranks each group, and rooms without a
// saved rank keep their incoming order.
function orderRooms(app: App, rooms: Room[]) {
  const joined = joinedRoomIds(app, rooms);
  const rank = new Map(app.LS.roomOrder.map((id, index) => [id, index]));
  const position = new Map(rooms.map((room, index) => [room.id, index]));
  return [...rooms].sort((left, right) =>
    Number(joined.has(right.id)) - Number(joined.has(left.id)) ||
    (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER) ||
    position.get(left.id)! - position.get(right.id)!);
}

function announce(name: string) {
  let status = document.getElementById("roomOrderStatus");
  if (!status) {
    status = document.createElement("p");
    status.id = "roomOrderStatus";
    status.className = "room-order-status";
    status.setAttribute("aria-live", "polite");
    document.body.append(status);
  }
  status.textContent = name;
}

// Both lists show one order; the renderer keeps focus and scroll on its own.
function rerender(app: App) {
  for (const id of LIST_IDS) {
    const list = document.getElementById(id);
    if (list) app.renderRoomOptions(list, app.state.availableRooms || []);
  }
}

function rankedIds(app: App): string[] {
  const rooms = app.state.availableRooms || [];
  const rank = new Map(app.LS.roomOrder.map((id, index) => [id, index]));
  return [...rooms]
    .sort((left, right) => (rank.get(left.id) ?? 1e9) - (rank.get(right.id) ?? 1e9))
    .map((room) => room.id);
}

function moveRoom(app: App, roomId: string, targetId: string, after = false) {
  const ids = rankedIds(app);
  const from = ids.indexOf(roomId);
  if (from < 0) return;
  const source = ids.splice(from, 1)[0]!;
  const to = ids.indexOf(targetId);
  if (to < 0) return;
  ids.splice(to + (after ? 1 : 0), 0, source);
  if (ids.every((id, index) => id === rankedIds(app)[index])) return;
  app.LS.roomOrder = ids;
  const room = (app.state.availableRooms || []).find((item) => item.id === roomId);
  keepRowFocus = true;
  try { rerender(app); } finally { keepRowFocus = false; }
  if (room) announce(app.t("roomMoved", { name: room.name }));
}

function stepRoom(app: App, roomId: string, joined: boolean, step: number) {
  const rooms = app.state.availableRooms || [], joinedIds = joinedRoomIds(app, rooms);
  // The saved order is the rendered order; the state array may still be raw.
  const rank = new Map(app.LS.roomOrder.map((id, index) => [id, index]));
  const ordered = [...rooms].sort((left, right) =>
    (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER));
  const group = ordered.filter((room) => joinedIds.has(room.id) === joined);
  const index = group.findIndex((room) => room.id === roomId);
  const target = group[index + step];
  if (index < 0 || !target) return;
  moveRoom(app, roomId, target.id);
}

// One insertion line for every drag: an element between rows, never an edge on
// two neighbouring rows (which read as two different drop positions).
let dropLine: HTMLElement | null = null;
let dropAfter = false;

function clearDropMark() {
  dropLine?.remove();
  dropLine = null;
}

function markDrop(element: HTMLElement, after: boolean) {
  const row = element.closest("li");
  if (!row) return;
  if (!dropLine) {
    dropLine = document.createElement("li");
    dropLine.className = "room-drop-line";
    dropLine.setAttribute("aria-hidden", "true");
  }
  if (after) row.after(dropLine);
  else row.before(dropLine);
  dropAfter = after;
}

function dropTargetAt(x: number, y: number) {
  const row = document.elementFromPoint(x, y)?.closest<HTMLElement>(".room-row");
  if (!row || !row.dataset.roomId) return null;
  const rect = row.getBoundingClientRect();
  return { el: row, roomId: row.dataset.roomId, after: y > rect.top + rect.height / 2 };
}

// The room rows in the rail and the mobile drawer share one renderer.
export function renderRoomOptions(app: App, list: Element | null, rooms: Room[]) {
    if (!list) return;
    // Keep the scroll offset across frequent rerenders; focus returns only after a reorder.
    const active = document.activeElement;
    const focusedId = keepRowFocus && active && list.contains(active) ? active.closest("li")?.querySelector<HTMLElement>(".room-row")?.dataset.roomId : undefined;
    const scrollTop = list.scrollTop;
    if (!clickGuarded.has(list)) {
      clickGuarded.add(list);
      // A drag release can still emit a click that would join or close the drawer.
      list.addEventListener("click", (event) => {
        if (Date.now() >= suppressClickUntil) return;
        event.preventDefault();
        event.stopPropagation();
      }, true);
    }
    const ordered = orderRooms(app, rooms);
    if (!document.getElementById("roomOrderStatus")) announce("");
    if (rooms === app.state.availableRooms) rooms.splice(0, rooms.length, ...ordered);
    const joinedIds = joinedRoomIds(app, rooms);
    const group = (isJoined: boolean) => ordered.filter((room) => joinedIds.has(room.id) === isJoined);
    const joinedGroup = group(true), otherGroup = group(false);
    list.textContent = "";
    for (const room of ordered) {
      const row = document.createElement("li"), button = document.createElement("button");
      button.type = "button";
      button.dataset.roomId = room.id;
      button.draggable = true;
      button.setAttribute("aria-keyshortcuts", "Alt+Shift+ArrowUp Alt+Shift+ArrowDown");
      const entry = app.state.rooms.get(room.id);
      const joined = Boolean(entry || room.joined);
      const pending = !joined && Boolean(app.state.pendingJoinIds?.has(room.id));
      const approval = !joined && room.joinPolicy === "approval";
      button.className = `room-row${app.state.room?.id === room.id ? " selected" : ""}${joined ? " joined" : ""}`;
      if (app.state.room?.id === room.id) button.setAttribute("aria-current", "page");
      button.title = app.t(joined ? "joined" : pending ? "joinPendingStatus" : approval ? "joinRequired" : "joinAction");
      const name = document.createElement("span");
      name.className = "r-name";
      name.textContent = room.name;
      const kind = document.createElement("span");
      kind.className = "r-kind";
      if (room.kind === "direct") app.setText(kind, "direct");
      const meta = document.createElement("span");
      meta.className = "r-meta";
      const shownRoom = entry?.room || room;
      meta.textContent = app.t("roomMeta", { members: (shownRoom.participants || []).length, count: shownRoom.messages.length });
      const preview = document.createElement("span");
      preview.className = "r-preview";
      preview.textContent = entry ? formatRoomPreview(entry, shownRoom.messages.at(-1), app) : "";
      const status = document.createElement("span");
      status.className = "r-status";
      app.setText(status, joined ? "joined" : pending ? "joinPendingStatus" : approval ? "joinRequired" : "joinAction");
      button.append(name, kind, meta, preview, status);
      // A room this tab never opened has no local unread list; the count comes
      // from the room listing so the number still appears in the sidebar.
      // The server owns the count: a tab-local set only ever described what this
      // tab saw, so keeping the larger of the two left a room at 30 forever
      // after another device, or this tab's own receipts, had already read it.
      const serverUnread = Number(room.unread);
      const unread = entry?.readPending ? 0 : entry && app.state.room?.id !== room.id
        ? (Number.isFinite(serverUnread) ? serverUnread : entry.unreadOverflow ? 100 : entry.unreadIds.size)
        : 0;
      const openQuestions = Number(shownRoom.openQuestions) || 0;
      // Joined rooms an admin owns may hold requests; the marker shares the badge
      // corner with question and unread badges instead of replacing them.
      const requests = joined && app.state.pendingJoinRequests.has(room.id);
      const badges = document.createElement("span");
      badges.className = "r-badges";
      if (requests) {
        const attention = document.createElement("span");
        attention.className = "r-badge r-badge-requests";
        attention.textContent = "!";
        const label = app.t("pendingJoinRequests");
        attention.title = label;
        attention.setAttribute("aria-label", label);
        badges.append(attention);
      }
      // Same badge slot as unread: a pending question shows "?" instead of a count.
      if (unread || openQuestions) {
        const badge = document.createElement("span");
        badge.className = openQuestions ? "r-badge r-badge-question" : "r-badge";
        badge.textContent = openQuestions ? "?" : (unread > 99 ? "99+" : String(unread));
        const label = openQuestions ? app.t("openQuestions", { count: openQuestions }) : app.t("unreadMessages", { count: unread });
        badge.title = label;
        badge.setAttribute("aria-label", label);
        badges.append(badge);
      }
      if (badges.childElementCount) button.append(badges);
      button.addEventListener("click", () => {
        if (Date.now() < suppressClickUntil) return;
        const name = app.state.myName || app.$<HTMLInputElement>("#inName")?.value.trim() || app.t("guest");
        // A protected room must ask before turning a click into a join request.
        if (!joined && approval && !pending && app.confirmAction) {
          void app.confirmAction(app.t("joinApprovalPrompt", { name: room.name })).then((ok) => { if (ok) void app.joinRoom(room.id, name); });
          return;
        }
        void app.joinRoom(room.id, name);
      });
      button.addEventListener("keydown", (event) => {
        if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
        const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
        if (!step) return;
        event.preventDefault();
        event.stopPropagation();
        stepRoom(app, room.id, joined, step);
      });
      // Drag reorders inside one group; the target shows a line so a drag has
      // one unambiguous insertion point. Coarse pointers get a hold-to-drag.
      button.addEventListener("dragstart", (event) => {
        dragging = { roomId: room.id, joined };
        suppressClickUntil = Date.now() + 500;
        event.dataTransfer?.setData("text/plain", room.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        button.classList.add("dragging");
      });
      button.addEventListener("dragend", () => {
        dragging = null;
        suppressClickUntil = Date.now() + 250;
        clearDropMark();
        button.classList.remove("dragging");
      });
      button.addEventListener("dragover", (event) => {
        if (!dragging || dragging.joined !== joined || dragging.roomId === room.id) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        markDrop(button, event.clientY > button.getBoundingClientRect().top + button.offsetHeight / 2);
      });
      button.addEventListener("dragleave", clearDropMark);
      button.addEventListener("drop", (event) => {
        event.preventDefault();
        const source = dragging;
        const after = dropAfter;
        dragging = null;
        clearDropMark();
        if (!source || source.joined !== joined || source.roomId === room.id) return;
        moveRoom(app, source.roomId, room.id, after);
      });
      // A coarse pointer cannot start an HTML5 drag, so the grip runs a pointer drag.
      const grip = document.createElement("span");
      grip.className = "room-grip";
      grip.setAttribute("aria-hidden", "true");
      grip.textContent = "⠿";
      grip.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragging = { roomId: room.id, joined };
        suppressClickUntil = Date.now() + 500;
        button.classList.add("dragging");
        const finish = (up: PointerEvent) => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", finish);
          window.removeEventListener("pointercancel", cancel, true);
          dragging = null;
          suppressClickUntil = Date.now() + 350;
          button.classList.remove("dragging");
          const target = dropTargetAt(up.clientX, up.clientY);
          const after = dropAfter;
          clearDropMark();
          if (target && target.roomId !== room.id) moveRoom(app, room.id, target.roomId, after);
        };
        const cancel = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", finish);
          window.removeEventListener("pointercancel", cancel, true);
          dragging = null;
          button.classList.remove("dragging");
          clearDropMark();
        };
        const move = (point: PointerEvent) => {
          const target = dropTargetAt(point.clientX, point.clientY);
          if (target) markDrop(target.el, target.after);
        };
        window.addEventListener("pointermove", move, { passive: true });
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", cancel, true);
      });
      button.append(grip);
      row.append(button);
      list.append(row);
    }
    list.scrollTop = scrollTop;
    if (focusedId) list.querySelector<HTMLElement>(`.room-row[data-room-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
    // Other rooms' unread changes only reach the title through this rerender.
    app.updateTitle();
    const keyHint = document.getElementById("railKeyHint");
    if (keyHint && list.id === "roomListChat") {
      // Alt+Arrow only cycles joined rooms, so the hint appears once there is a choice.
      const joined = rooms.filter((room) => app.state.rooms.has(room.id) || room.joined).length;
      keyHint.hidden = joined < 2;
    }
  }
