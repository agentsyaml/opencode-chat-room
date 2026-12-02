// Server-operator ownership console. The access token lives in this module only.
type RoomSummary = { id: string; name: string; ownerId: string };
type Candidate = { name: string; membershipID: string };
type AuditEntry = { createdAt: number; previousOwner: string; targetName: string; reason: string };
type RoomDetail = {
  room: { id: string; name: string; ownerId: string; ownerMembershipID: string | null };
  candidates: Candidate[];
  audit: AuditEntry[];
};
type Pending = {
  roomId: string;
  membershipID: string;
  expectedOwnerId: string;
  expectedOwnerMembershipID: string | null;
  reason: string;
};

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
const auditEmpty = byId<HTMLElement>("auditEmpty"), confirmDialog = byId<HTMLDialogElement>("confirmDialog"), confirmRoom = byId<HTMLElement>("confirmRoom"), confirmFrom = byId<HTMLElement>("confirmFrom");
const confirmTo = byId<HTMLElement>("confirmTo"), confirmReason = byId<HTMLElement>("confirmReason"), btnCancelConfirm = byId<HTMLButtonElement>("btnCancelConfirm"), btnConfirm = byId<HTMLButtonElement>("btnConfirm");
let token = "";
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

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body) headers.set("Content-Type", "application/json");
  return fetch(path, {
    ...init,
    headers,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
}

async function readJson(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { return null; }
}

function parseRooms(value: unknown): RoomSummary[] | null {
  if (!value || typeof value !== "object") return null;
  const list = (value as { rooms?: unknown }).rooms;
  if (!Array.isArray(list)) return null;
  const result: RoomSummary[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const room = item as Record<string, unknown>;
    if (typeof room.id !== "string" || typeof room.name !== "string") continue;
    result.push({
      id: room.id,
      name: room.name,
      ownerId: typeof room.ownerId === "string" ? room.ownerId : "",
    });
  }
  return result;
}

function parseDetail(value: unknown, roomId: string): RoomDetail | null {
  if (!value || typeof value !== "object") return null;
  const root = value as Record<string, unknown>;
  const raw = root.room;
  if (!raw || typeof raw !== "object") return null;
  const room = raw as Record<string, unknown>;
  if (typeof room.id !== "string" || typeof room.name !== "string" || room.id !== roomId) return null;
  const candidates: Candidate[] = [];
  if (Array.isArray(root.candidates)) for (const item of root.candidates) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.name === "string" && typeof candidate.membershipID === "string" && candidate.membershipID) {
      candidates.push({ name: candidate.name, membershipID: candidate.membershipID });
    }
  }
  const audit: AuditEntry[] = [];
  if (Array.isArray(root.audit)) for (const item of root.audit) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    audit.push({
      createdAt: typeof entry.createdAt === "number" ? entry.createdAt : 0,
      previousOwner: typeof entry.previousOwner === "string" ? entry.previousOwner : "",
      targetName: typeof entry.targetName === "string" ? entry.targetName : "",
      reason: typeof entry.reason === "string" ? entry.reason : "",
    });
  }
  return {
    room: {
      id: room.id,
      name: room.name,
      ownerId: typeof room.ownerId === "string" ? room.ownerId : "",
      ownerMembershipID: typeof room.ownerMembershipID === "string" ? room.ownerMembershipID : null,
    },
    candidates,
    audit,
  };
}

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
function formatTime(value: number): string {
  return Number.isFinite(value) && value > 0 ? timeFormat.format(new Date(value)) : "Unknown time";
}
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

function clearDetail() {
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
  setText(detailMeta, roomId ? `Room ${roomId}` : "");
  failDetail(`${failure} Back to rooms and open this room again to review the latest owner.`);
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
  for (const room of rooms) {
    const button = el("button", "room-row");
    button.type = "button";
    button.dataset.roomId = room.id;
    button.append(el("span", "room-name", room.name), el("span", "room-owner", room.ownerId ? `Owner: ${room.ownerId}` : "No owner"));
    button.addEventListener("click", () => void openRoom(room.id));
    const item = el("li");
    item.append(button);
    roomList.append(item);
  }
  show(roomsEmpty, rooms.length === 0);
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
    ? `Room ${detail.room.id} · Owner: ${detail.room.ownerId}`
    : `Room ${detail.room.id} · No owner`;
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
  setStatus(roomsStatus, "Refreshing rooms…");
  const settle = async () => {
    const remaining = REFRESH_MIN_MS - (performance.now() - started);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  };
  try {
    const response = await request("/system/rooms");
    if (response.status === 401) { if (authGen === authGeneration) lock("The server key was rejected. Enter it again."); return; }
    if (response.status === 404) { if (authGen === authGeneration) lock("Operator access is not enabled on this server."); return; }
    const data = response.ok ? await readJson(response) : null;
    await settle();
    if (gen !== generation || authGen !== authGeneration) return;
    if (!response.ok) { setStatus(roomsStatus, ""); setError(roomsError, "The server did not answer as expected. Try again."); return; }
    const next = parseRooms(data);
    if (!next) { setStatus(roomsStatus, ""); setError(roomsError, "The server returned an unexpected room list."); return; }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>(".room-row")?.dataset.roomId : undefined;
    rooms = next;
    renderRooms();
    if (focused) (roomRow(focused) ?? roomsHeading).focus();
    setStatus(roomsStatus, "");
  } catch {
    await settle();
    if (gen === generation && authGen === authGeneration) { setStatus(roomsStatus, ""); setError(roomsError, "The server did not answer. Check the address and try again."); }
  } finally {
    endBusy(busyId);
    if (gen === generation && authGen === authGeneration) { btnRefresh.removeAttribute("aria-disabled"); roomList.setAttribute("aria-busy", "false"); delete statusSlot.dataset.busy; }
  }
}

async function unlock() {
  if (busy) return;
  const candidateToken = tokenInput.value;
  if (!candidateToken.trim()) {
    setError(gateError, "Enter the server access key.");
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
  setStatus(gateStatus, "Checking access…");
  try {
    const response = await request("/system/rooms");
    if (gen !== generation) return;
    if (response.status === 404) { token = ""; setError(gateError, "Operator access is not enabled on this server."); return; }
    if (response.status === 401) { token = ""; setError(gateError, "That key was not accepted. Check it and try again."); tokenInput.focus(); return; }
    if (!response.ok) { token = ""; setError(gateError, "The server did not answer as expected. Try again."); return; }
    const data = await readJson(response);
    if (gen !== generation) return;
    const next = parseRooms(data);
    if (!next) { token = ""; setError(gateError, "The server returned an unexpected room list."); return; }
    rooms = next;
    renderRooms();
    setStatus(gateStatus, "");
    show(gateView, false);
    show(roomsView, true);
    show(btnLock, true);
    roomsHeading.focus();
  } catch {
    if (gen === generation) { token = ""; setError(gateError, "The server did not answer. Check the address and try again."); }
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
  setText(detailMeta, `Room ${room.id}`);
  show(roomsView, false);
  show(detailView, true);
  setStatus(detailStatus, "Loading room…");
  try {
    const response = await request(`/system/rooms/${encodeURIComponent(roomId)}`);
    if (response.status === 401) { if (authGen === authGeneration) lock("The server key was rejected. Enter it again."); return; }
    if (gen !== generation || selectedRoomId !== roomId) return;
    if (response.status === 404) { failDetail("This room is no longer available. Back to rooms and refresh the list."); return; }
    if (!response.ok) { failDetail("The server did not answer as expected. Back to rooms and try again."); return; }
    const data = await readJson(response);
    if (gen !== generation || selectedRoomId !== roomId) return;
    const next = parseDetail(data, roomId);
    if (!next) { failDetail("The server returned an invalid or different room detail. Back to rooms and open this room again."); return; }
    detail = next;
    renderDetail();
    setStatus(detailStatus, "");
    detailHeading.focus();
  } catch {
    if (gen === generation && selectedRoomId === roomId) failDetail("The server did not answer. Check the address and try again, or go back to rooms.");
  }
}

async function reloadDetail(notice: string, failure: string) {
  const roomId = selectedRoomId;
  if (!roomId) return;
  const authGen = authGeneration;
  const gen = ++generation;
  setError(detailError, "");
  setStatus(detailStatus, "Refreshing room…");
  try {
    const response = await request(`/system/rooms/${encodeURIComponent(roomId)}`);
    if (response.status === 401) { if (authGen === authGeneration) lock("The server key was rejected. Enter it again."); return; }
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
  if (!checked) { setError(recoverError, "Choose who should own this room."); candidateList.querySelector<HTMLInputElement>("input")?.focus(); return; }
  const reason = reasonInput.value.trim();
  if (!reason) { setError(recoverError, "Enter a reason for the recovery."); reasonInput.focus(); return; }
  if (reason.length > 200) { setError(recoverError, "Keep the reason under 200 characters."); reasonInput.focus(); return; }
  const candidate = detail.candidates.find((item) => item.membershipID === checked.value);
  if (!candidate) { setError(recoverError, "Choose who should own this room."); return; }
  setError(recoverError, "");
  pending = { roomId: detail.room.id, membershipID: candidate.membershipID, expectedOwnerId: detail.room.ownerId, expectedOwnerMembershipID: detail.room.ownerMembershipID, reason };
  setText(confirmRoom, detail.room.name);
  setText(confirmFrom, detail.room.ownerId || "No owner");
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
    if (response.status === 401) { if (authGen === authGeneration) { closeConfirm(false); lock("The server key was rejected. Enter it again."); } return; }
    if (gen !== generation) return;
    closeConfirm(false);
    pending = null;
    if (response.status === 409) { await reloadDetail("The room or its members changed while you were reviewing it. The latest details are shown below; review them and confirm again.", "The room or its members changed while you were reviewing it. The latest details could not be loaded."); return; }
    const data = response.ok ? await readJson(response) : null;
    if (gen !== generation) return;
    const changed = data && typeof data === "object" && typeof (data as { changed?: unknown }).changed === "boolean" ? (data as { changed: boolean }).changed : null;
    if (changed === true) await reloadDetail("Ownership recovered.", "Ownership was reported as recovered, but the latest details could not be loaded.");
    else if (changed === false) await reloadDetail("No change was needed; that person already owned the room.", "No change was reported, but the latest details could not be loaded.");
    else await reloadDetail("The server did not confirm the change. The latest owner is shown below; review it before trying again.", "The server did not confirm the change, and the latest details could not be loaded.");
  } catch {
    if (gen === generation) { closeConfirm(false); pending = null; await reloadDetail("The server did not confirm the change. The latest owner is shown below; review it before trying again.", "The server did not confirm the change, and the latest details could not be loaded."); }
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
window.addEventListener("pageshow", (event) => { if (event.persisted) lock(); });
window.addEventListener("pagehide", () => lock("", false));
lock("", false);
