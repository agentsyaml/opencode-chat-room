// Server-operator console. The access token lives in this module only.
import { applyStatic, getLang, setLang, t, type Lang } from "./operator-i18n.js";
import { initManage } from "./operator-manage.js";
import { createApi, parseDetail, parseRooms, type Pending, type RoomDetail, type RoomSummary } from "./operator-api.js";

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
};

const gateView = byId<HTMLElement>("gateView"), gateForm = byId<HTMLFormElement>("gateForm"), tokenInput = byId<HTMLInputElement>("tokenInput"), gateError = byId<HTMLElement>("gateError");
const gateStatus = byId<HTMLElement>("gateStatus"), btnUnlock = byId<HTMLButtonElement>("btnUnlock"), roomsView = byId<HTMLElement>("roomsView"), roomsHeading = byId<HTMLElement>("roomsHeading");
const roomsError = byId<HTMLElement>("roomsError"), roomsStatus = byId<HTMLElement>("roomsStatus"), roomList = byId<HTMLUListElement>("roomList"), roomsEmpty = byId<HTMLElement>("roomsEmpty"), statusSlot = byId<HTMLElement>("roomsStatusSlot");
const btnRefresh = byId<HTMLButtonElement>("btnRefresh"), btnLock = byId<HTMLButtonElement>("btnLock"), detailView = byId<HTMLElement>("detailView"), detailHeading = byId<HTMLElement>("detailHeading");
const detailMeta = byId<HTMLElement>("detailMeta"), detailStatus = byId<HTMLElement>("detailStatus"), detailError = byId<HTMLElement>("detailError"), btnBack = byId<HTMLButtonElement>("btnBack");
const recoverForm = byId<HTMLFormElement>("recoverForm"), candidateList = byId<HTMLElement>("candidateList"), candidateEmpty = byId<HTMLElement>("candidateEmpty"), reasonInput = byId<HTMLTextAreaElement>("reasonInput");
const reasonCount = byId<HTMLElement>("reasonCount"), recoverError = byId<HTMLElement>("recoverError"), btnReview = byId<HTMLButtonElement>("btnReview"), auditList = byId<HTMLUListElement>("auditList");
const roomSearch = byId<HTMLInputElement>("roomSearch"), btnLang = byId<HTMLButtonElement>("btnLang");
const auditEmpty = byId<HTMLElement>("auditEmpty"), confirmDialog = byId<HTMLDialogElement>("confirmDialog"), confirmRoom = byId<HTMLElement>("confirmRoom"), confirmFrom = byId<HTMLElement>("confirmFrom");
const confirmTo = byId<HTMLElement>("confirmTo"), confirmReason = byId<HTMLElement>("confirmReason"), btnCancelConfirm = byId<HTMLButtonElement>("btnCancelConfirm"), btnConfirm = byId<HTMLButtonElement>("btnConfirm");
let token = "";
const api = createApi(() => token);
const request = api.request;
const readJson = api.readJson;
let searchTerm = "";
let rooms: RoomSummary[] = [];
let detail: RoomDetail | null = null;
let selectedRoomId = "";
let lastRoomId = "";
let generation = 0;
let authGeneration = 0;
let busy = false;
let pending: Pending | null = null;
let focusReviewOnClose = true;
let busyEpoch = 0;
const REFRESH_MIN_MS = 150;

const beginBusy = () => { const id = ++busyEpoch; busy = true; return id; };
const endBusy = (id: number) => { if (id === busyEpoch) busy = false; };
const cancelBusy = () => { busyEpoch++; busy = false; };

const show = (node: HTMLElement, visible: boolean) => { node.hidden = !visible; };
const setText = (node: HTMLElement, value: string) => { node.textContent = value; };
const setError = (node: HTMLElement, message: string) => { setText(node, message); node.hidden = !message; };
const setStatus = (node: HTMLElement, message: string) => { setText(node, message); node.hidden = !message; };

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
function formatTime(value: number): string {
  return Number.isFinite(value) && value > 0 ? timeFormat.format(new Date(value)) : t("unknownTime");
}
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const manage = initManage({
  request,
  readJson,
  detail: () => detail,
  reload: reloadDetail,
  deleted: () => { back(); void refreshRooms(); },
  setError: (message) => setError(detailError, message),
  formatTime,
});

function clearDetail() {
  manage.reset();
  setText(detailHeading, "");
  setText(detailMeta, "");
  candidateList.replaceChildren();
  auditList.replaceChildren();
  reasonInput.value = "";
  setText(reasonCount, "0");
  setError(detailError, "");
  setError(recoverError, "");
  setStatus(detailStatus, "");
  show(auditEmpty, true);
  recoverForm.hidden = true;
  btnReview.disabled = true;
}

function failDetail(message: string) {
  setStatus(detailStatus, "");
  show(auditEmpty, false);
  setError(detailError, message);
  btnBack.focus();
}

function invalidateDetail(failure: string) {
  const roomId = selectedRoomId;
  const roomName = rooms.find((room) => room.id === roomId)?.name ?? "Room details unavailable";
  detail = null;
  clearDetail();
  setText(detailHeading, roomName);
  setText(detailMeta, roomId ? t("roomLine", { id: roomId }) : "");
  failDetail(`${failure} ${t("invalidateSuffix")}`);
}

function closeConfirm(focusReview: boolean) {
  focusReviewOnClose = focusReview;
  if (confirmDialog.open) confirmDialog.close();
}

function lock(message = "", focus = true) {
  generation++;
  authGeneration++;
  token = "";
  rooms = [];
  detail = null;
  selectedRoomId = "";
  lastRoomId = "";
  pending = null;
  cancelBusy();
  tokenInput.value = ""; reasonInput.value = ""; setText(reasonCount, "0");
  candidateList.replaceChildren(); roomList.replaceChildren(); auditList.replaceChildren();
  setText(confirmRoom, ""); setText(confirmFrom, ""); setText(confirmTo, ""); setText(confirmReason, "");
  clearDetail();
  setError(roomsError, "");
  setStatus(roomsStatus, "");
  setError(gateError, message);
  setStatus(gateStatus, "");
  show(roomsView, false); show(detailView, false); show(gateView, true); show(btnLock, false); show(roomsEmpty, false);
  roomList.setAttribute("aria-busy", "false");
  btnUnlock.disabled = false;
  btnRefresh.removeAttribute("aria-disabled");
  delete statusSlot.dataset.busy;
  closeConfirm(false);
  if (focus) window.requestAnimationFrame(() => tokenInput.focus());
}

function renderRooms() {
  roomList.replaceChildren();
  const term = searchTerm.trim().toLowerCase();
  const visible = term ? rooms.filter((room) => room.name.toLowerCase().includes(term) || room.ownerId.toLowerCase().includes(term)) : rooms;
  for (const room of visible) {
    const button = el("button", "room-row");
    button.type = "button";
    button.dataset.roomId = room.id;
    const main = el("span", "room-main");
    const owner = el("span", "room-owner", room.ownerId ? t("ownerLine", { owner: room.ownerId }) : t("noOwner"));
    const meta = el("span", "room-meta");
    const counts = [t("countMembers", { n: room.memberCount })];
    if (room.agentCount > 0) counts.push(t("countAgents", { n: room.agentCount }));
    if (room.lastActiveAt > 0) counts.push(t("lastActive", { time: formatTime(room.lastActiveAt) }));
    meta.textContent = counts.join(" · ");
    main.append(el("span", "room-name", room.name), owner);
    button.append(main, meta);
    button.addEventListener("click", () => void openRoom(room.id));
    const item = el("li");
    item.append(button);
    roomList.append(item);
  }
  roomsEmpty.textContent = rooms.length === 0 ? t("noRooms") : t("searchEmpty");
  show(roomsEmpty, visible.length === 0);
}

function renderAudit() {
  auditList.replaceChildren();
  const entries = [...(detail?.audit ?? [])].sort((left, right) => right.createdAt - left.createdAt);
  for (const entry of entries) {
    const item = el("li", "audit-row");
    const head = el("p", "audit-head");
    const when = el("time");
    if (Number.isFinite(entry.createdAt) && entry.createdAt > 0) when.dateTime = new Date(entry.createdAt).toISOString();
    when.textContent = formatTime(entry.createdAt);
    const change = el("span", "", `${entry.previousOwner || "No owner"} → ${entry.targetName}`);
    const reason = el("p", "audit-reason", entry.reason || "No reason recorded.");
    head.append(when, change);
    item.append(head, reason);
    auditList.append(item);
  }
  show(auditEmpty, entries.length === 0);
}

function renderDetail() {
  if (!detail) return;
  detailHeading.textContent = detail.room.name;
  detailMeta.textContent = detail.room.ownerId
    ? t("roomOwnerLine", { id: detail.room.id, owner: detail.room.ownerId })
    : t("roomNoOwnerLine", { id: detail.room.id });
  // The current owner is not a recovery target; membership ID guards name reuse.
  const ownerMembershipID = detail.room.ownerMembershipID;
  const candidates = ownerMembershipID
    ? detail.candidates.filter((candidate) => candidate.membershipID !== ownerMembershipID)
    : detail.candidates;
  candidateList.replaceChildren();
  for (const candidate of candidates) {
    const label = el("label", "candidate");
    const input = el("input");
    input.type = "radio";
    input.name = "candidate";
    input.value = candidate.membershipID;
    label.append(input, el("span", "", candidate.name));
    candidateList.append(label);
  }
  show(candidateEmpty, candidates.length === 0);
  reasonInput.value = "";
  setText(reasonCount, "0");
  setError(recoverError, "");
  btnReview.disabled = candidates.length === 0;
  recoverForm.hidden = false;
  renderAudit();
  manage.render(detail);
}

const roomRow = (id: string) => [...roomList.querySelectorAll<HTMLButtonElement>(".room-row")].find((button) => button.dataset.roomId === id);

async function refreshRooms() {
  if (busy || !token) return;
  const authGen = authGeneration;
  const gen = ++generation;
  const busyId = beginBusy();
  const started = performance.now();
  btnRefresh.setAttribute("aria-disabled", "true");
  roomList.setAttribute("aria-busy", "true");
  statusSlot.dataset.busy = "true";
  setError(roomsError, "");
  setStatus(roomsStatus, t("refreshing"));
  const settle = async () => {
    const remaining = REFRESH_MIN_MS - (performance.now() - started);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  };
  try {
    const response = await request("/system/rooms");
    if (response.status === 401) { if (authGen === authGeneration) lock(t("keyRejected")); return; }
    if (response.status === 404) { if (authGen === authGeneration) lock(t("disabled")); return; }
    const data = response.ok ? await readJson(response) : null;
    await settle();
    if (gen !== generation || authGen !== authGeneration) return;
    if (!response.ok) { setStatus(roomsStatus, ""); setError(roomsError, t("listUnexpected")); return; }
    const next = parseRooms(data);
    if (!next) { setStatus(roomsStatus, ""); setError(roomsError, t("listInvalid")); return; }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>(".room-row")?.dataset.roomId : undefined;
    rooms = next;
    renderRooms();
    if (focused) (roomRow(focused) ?? roomsHeading).focus();
    setStatus(roomsStatus, "");
  } catch {
    await settle();
    if (gen === generation && authGen === authGeneration) { setStatus(roomsStatus, ""); setError(roomsError, t("offline")); }
  } finally {
    endBusy(busyId);
    if (gen === generation && authGen === authGeneration) { btnRefresh.removeAttribute("aria-disabled"); roomList.setAttribute("aria-busy", "false"); delete statusSlot.dataset.busy; }
  }
}

async function unlock() {
  if (busy) return;
  const candidateToken = tokenInput.value;
  if (!candidateToken.trim()) {
    setError(gateError, t("keyMissing"));
    tokenInput.focus();
    return;
  }
  tokenInput.value = "";
  token = candidateToken;
  authGeneration++;
  const gen = ++generation;
  const busyId = beginBusy();
  btnUnlock.disabled = true;
  setError(gateError, "");
  setStatus(gateStatus, t("checking"));
  try {
    const response = await request("/system/rooms");
    if (gen !== generation) return;
    if (response.status === 404) { token = ""; setError(gateError, t("disabled")); return; }
    if (response.status === 401) { token = ""; setError(gateError, t("keyRefused")); tokenInput.focus(); return; }
    if (!response.ok) { token = ""; setError(gateError, t("listUnexpected")); return; }
    const data = await readJson(response);
    if (gen !== generation) return;
    const next = parseRooms(data);
    if (!next) { token = ""; setError(gateError, t("listInvalid")); return; }
    rooms = next;
    renderRooms();
    setStatus(gateStatus, "");
    show(gateView, false);
    show(roomsView, true);
    show(btnLock, true);
    roomsHeading.focus();
  } catch {
    if (gen === generation) { token = ""; setError(gateError, t("offline")); }
  } finally {
    if (gen === generation) { endBusy(busyId); btnUnlock.disabled = false; }
    setStatus(gateStatus, "");
  }
}

async function openRoom(roomId: string) {
  if (busy) return;
  const room = rooms.find((item) => item.id === roomId);
  if (!room) return;
  lastRoomId = roomId;
  selectedRoomId = roomId;
  detail = null;
  pending = null;
  const authGen = authGeneration;
  const gen = ++generation;
  clearDetail();
  setText(detailHeading, room.name);
  setText(detailMeta, t("roomLine", { id: room.id }));
  show(roomsView, false);
  show(detailView, true);
  setStatus(detailStatus, t("loading"));
  try {
    const response = await request(`/system/rooms/${encodeURIComponent(roomId)}`);
    if (response.status === 401) { if (authGen === authGeneration) lock(t("keyRejected")); return; }
    if (gen !== generation || selectedRoomId !== roomId) return;
    if (response.status === 404) { failDetail(t("goneRoom")); return; }
    if (!response.ok) { failDetail(t("detailUnexpected")); return; }
    const data = await readJson(response);
    if (gen !== generation || selectedRoomId !== roomId) return;
    const next = parseDetail(data, roomId);
    if (!next) { failDetail(t("invalidateDetail")); return; }
    detail = next;
    renderDetail();
    setStatus(detailStatus, "");
    detailHeading.focus();
  } catch {
    if (gen === generation && selectedRoomId === roomId) failDetail(t("detailOffline"));
  }
}

async function reloadDetail(notice: string, failure: string) {
  const roomId = selectedRoomId;
  if (!roomId) return;
  const authGen = authGeneration;
  const gen = ++generation;
  setError(detailError, "");
  setStatus(detailStatus, t("refreshingRoom"));
  try {
    const response = await request(`/system/rooms/${encodeURIComponent(roomId)}`);
    if (response.status === 401) { if (authGen === authGeneration) lock(t("keyRejected")); return; }
    if (gen !== generation || selectedRoomId !== roomId) return;
    const data = response.ok ? await readJson(response) : null;
    if (gen !== generation || selectedRoomId !== roomId) return;
    const next = parseDetail(data, roomId);
    if (!next) { invalidateDetail(failure); return; }
    detail = next;
    renderDetail();
    setStatus(detailStatus, notice);
    detailHeading.focus();
  } catch {
    if (gen === generation && selectedRoomId === roomId) invalidateDetail(failure);
  }
}

function review(event: Event) {
  event.preventDefault();
  if (!detail || busy) return;
  const checked = candidateList.querySelector<HTMLInputElement>('input[name="candidate"]:checked');
  if (!checked) { setError(recoverError, t("chooseOwner")); candidateList.querySelector<HTMLInputElement>("input")?.focus(); return; }
  const reason = reasonInput.value.trim();
  if (!reason) { setError(recoverError, t("reasonMissing")); reasonInput.focus(); return; }
  if (reason.length > 200) { setError(recoverError, t("reasonLong")); reasonInput.focus(); return; }
  const candidate = detail.candidates.find((item) => item.membershipID === checked.value);
  if (!candidate) { setError(recoverError, t("chooseOwner")); return; }
  setError(recoverError, "");
  pending = { roomId: detail.room.id, membershipID: candidate.membershipID, expectedOwnerId: detail.room.ownerId, expectedOwnerMembershipID: detail.room.ownerMembershipID, reason };
  setText(confirmRoom, detail.room.name);
  setText(confirmFrom, detail.room.ownerId || t("noOwner"));
  setText(confirmTo, candidate.name);
  setText(confirmReason, reason);
  btnConfirm.disabled = false;
  btnCancelConfirm.disabled = false;
  focusReviewOnClose = true;
  confirmDialog.showModal();
  btnCancelConfirm.focus();
}

async function confirmRecovery() {
  if (!pending || busy) return;
  const job = pending;
  const authGen = authGeneration;
  const gen = generation;
  const busyId = beginBusy();
  btnConfirm.disabled = true;
  btnCancelConfirm.disabled = true;
  try {
    const response = await request(`/system/rooms/${encodeURIComponent(job.roomId)}/owner`, {
      method: "POST",
      body: JSON.stringify({ membershipID: job.membershipID, expectedOwnerId: job.expectedOwnerId, expectedOwnerMembershipID: job.expectedOwnerMembershipID, reason: job.reason }),
    });
    if (response.status === 401) { if (authGen === authGeneration) { closeConfirm(false); lock(t("keyRejected")); } return; }
    if (gen !== generation) return;
    closeConfirm(false);
    pending = null;
    if (response.status === 409) { await reloadDetail(t("conflict"), t("conflictFail")); return; }
    const data = response.ok ? await readJson(response) : null;
    if (gen !== generation) return;
    const changed = data && typeof data === "object" && typeof (data as { changed?: unknown }).changed === "boolean" ? (data as { changed: boolean }).changed : null;
    if (changed === true) await reloadDetail(t("recovered"), t("recoveredFail"));
    else if (changed === false) await reloadDetail(t("noChange"), t("noChangeFail"));
    else await reloadDetail(t("unconfirmed"), t("unconfirmedFail"));
  } catch {
    if (gen === generation) { closeConfirm(false); pending = null; await reloadDetail(t("unconfirmed"), t("unconfirmedFail")); }
  } finally { endBusy(busyId); }
}

function back() {
  generation++;
  const target = lastRoomId;
  detail = null;
  selectedRoomId = "";
  pending = null;
  cancelBusy();
  clearDetail();
  show(detailView, false);
  show(roomsView, true);
  btnRefresh.removeAttribute("aria-disabled");
  roomList.setAttribute("aria-busy", "false");
  delete statusSlot.dataset.busy;
  closeConfirm(false);
  (roomRow(target) ?? roomsHeading).focus();
}

gateForm.addEventListener("submit", (event) => { event.preventDefault(); void unlock(); });
roomSearch.addEventListener("input", () => { searchTerm = roomSearch.value; renderRooms(); });
btnLang.addEventListener("click", () => {
  const next: Lang = getLang() === "en" ? "zh" : "en";
  setLang(next);
  applyStatic();
  btnLang.textContent = t("langLabel");
  if (!detailView.hidden && detail) renderDetail();
  else if (!roomsView.hidden) renderRooms();
});
btnLock.addEventListener("click", () => lock());
btnRefresh.addEventListener("click", () => void refreshRooms());
btnBack.addEventListener("click", back);
recoverForm.addEventListener("submit", review);
reasonInput.addEventListener("input", () => setText(reasonCount, String(reasonInput.value.length)));
btnCancelConfirm.addEventListener("click", () => { if (!busy) closeConfirm(true); });
btnConfirm.addEventListener("click", () => void confirmRecovery());
confirmDialog.addEventListener("cancel", (event) => { if (busy) event.preventDefault(); else focusReviewOnClose = true; });
confirmDialog.addEventListener("close", () => {
  if (!busy) pending = null;
  const shouldFocus = focusReviewOnClose;
  focusReviewOnClose = true;
  if (shouldFocus && !detailView.hidden) btnReview.focus();
});
applyStatic();
btnLang.textContent = t("langLabel");
window.addEventListener("pageshow", (event) => { if (event.persisted) lock(); });
window.addEventListener("pagehide", () => lock("", false));
lock("", false);
