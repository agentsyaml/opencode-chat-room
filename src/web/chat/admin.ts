import { LS } from "./state.js";
import { isRoomAdmin } from "./admin-badge.js";
import type { App, Room } from "./app-types.js";
import { closeOnBackdrop } from "./panels.js";

interface RegistryAgent {
  name: string;
  sessionID?: string;
  membershipID?: string;
  protocol?: string;
  receiverOwnerID?: string;
  host?: string;
}

type AgentEntry = RegistryAgent & { sessionID: string };
interface RoomUpdate {
  name?: string;
  description?: string;
  joinPolicy?: string;
  receptionAgent?: string | null;
  adminSessionID?: string | null;
  ownerId?: string;
  adminIds?: string[];
  successorId?: string | null;
  openQuestions?: number;
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

// Owners and delegated humans manage settings; the agent designation comes from
// the room payload and room owners manage it here instead of an operator token.
export function initAdmin(app: App) {
  // The chat shell owns these ids for the page lifetime.
  const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => app.$<T>(selector) as T;
  const dialog = $<HTMLDialogElement>("#editRoomDialog");
  let agents: AgentEntry[] = [], people: RegistryAgent[] = [], generation = 0, agentsReady = false, rosterReady = false, opener: HTMLElement | null = null;
  // Only a real input marks the form dirty; the registry fills controls without events,
  // so a late GET can never make a draft typed during it look untouched.
  let dirty = false;
  const tabs = [...dialog.querySelectorAll<HTMLElement>('[role="tab"]')];

  // One tab stop for the visible tabs; arrow keys move selection like a native tab widget.
  const activateTab = (name: string | undefined, { focus = false }: { focus?: boolean } = {}) => {
    for (const tab of tabs) {
      const selected = tab.dataset.editRoomTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = document.getElementById(tab.getAttribute("aria-controls") ?? "");
      if (panel) panel.hidden = !selected;
      if (selected && focus) tab.focus();
    }
  };
  const onTabKey = (event: KeyboardEvent) => {
    const items = tabs.filter((tab) => !tab.hidden), index = event.target instanceof HTMLElement ? items.indexOf(event.target) : -1;
    if (index < 0) return;
    const step = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : 0;
    const target = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : step ? (index + step + items.length) % items.length : -1;
    if (target < 0) return;
    event.preventDefault();
    activateTab(items[target]?.dataset.editRoomTab, { focus: true });
  };
  for (const tab of tabs) {
    tab.addEventListener("click", () => activateTab(tab.dataset.editRoomTab));
    tab.addEventListener("keydown", onTabKey);
  }

  // Only people can own a room: agents carry a protocol, a host, or a receiver binding.
  const isPerson = (entry: RegistryAgent) => Boolean(entry?.name) && !entry.protocol && !entry.host && !entry.receiverOwnerID;
  function renderOwnerOptions(room: Room) {
    const select = $<HTMLSelectElement>("#editRoomOwner");
    const names = [...new Set(people.map((person) => person.name))];
    if (room.ownerId && !names.includes(room.ownerId)) names.unshift(room.ownerId);
    select.replaceChildren(...names.map((name) => new Option(name, name)));
    select.value = room.ownerId || names[0] || "";
  }

  function renderAdminIds(room: Room) {
    const list = $("#editRoomAdminIds"), chosen = new Set(room.adminIds ?? []);
    const names = [...new Set(people.map((person) => person.name))].filter((name) => name !== room.ownerId);
    list.replaceChildren();
    for (const name of names) {
      const label = document.createElement("label"), input = document.createElement("input"), text = document.createElement("span");
      label.className = "admin-check"; input.type = "checkbox"; input.value = name; input.checked = chosen.has(name); text.textContent = name;
      label.append(input, text); list.append(label);
    }
    $("#editRoomAdminIdsEmpty").hidden = names.length > 0;
  }

  function renderSuccessorOptions(room: Room) {
    const select = $<HTMLSelectElement>("#editRoomSuccessor");
    const names = [...new Set(people.map((person) => person.name))].filter((name) => name !== room.ownerId);
    select.replaceChildren(new Option(app.t("successorNone"), ""), ...names.map((name) => new Option(name, name)));
    select.value = room.successorId && names.includes(room.successorId) ? room.successorId : "";
  }

  function renderReceptionOptions(room: Room) {
    const select = $<HTMLSelectElement>("#editRoomReceptionAgent");
    const members = app.state.memberSessions.get(room.id) ?? [];
    // Only an agent receives; a person or a channel account can never be picked.
    const names = [...new Set(members.filter((member) => member.type === "agent").map((member) => member.name))]
      .sort((left, right) => left.localeCompare(right, app.intlLocale()));
    // A reception agent who left stays visible so an unrelated save does not clear it.
    if (room.receptionAgent && !names.includes(room.receptionAgent)) names.push(room.receptionAgent);
    select.replaceChildren(new Option(app.t("receptionAgentNone"), ""), ...names.map((name) => new Option(name, name)));
    select.value = room.receptionAgent && names.includes(room.receptionAgent) ? room.receptionAgent : "";
  }

  async function loadAgents(gen: number) {
    const room = app.state.room; if (!room) return;
    const select = $<HTMLSelectElement>("#editRoomAdmin");
    select.replaceChildren(new Option(app.t("noAdminAgent"), ""));
    agentsReady = false;
    try {
      const registry = await app.api(`/rooms/${encodeURIComponent(room.id)}/registry`) as Record<string, RegistryAgent>;
      if (gen !== generation || !dialog.open) return;
      agents = Object.entries(registry).map(([sessionID, value]) => ({ sessionID, ...value }))
        .filter((agent) => agent.membershipID && (agent.protocol === "v1" || agent.protocol === "v2" || agent.receiverOwnerID || agent.host));
      for (const agent of agents) select.append(new Option(agent.name, agent.sessionID));
      select.value = agents.some((agent) => agent.sessionID === room.adminSessionID) ? room.adminSessionID ?? "" : "";
      people = Object.values(registry).filter(isPerson);
      renderOwnerOptions(room);
      renderAdminIds(room);
      renderSuccessorOptions(room);
      agentsReady = true; rosterReady = true;
    } catch (error) { if (gen === generation) $("#editRoomStatus").textContent = errorMessage(error); }
  }

  function open() {
    const room = app.state.room; if (!room) return;
    dirty = false;
    $<HTMLInputElement>("#editRoomName").value = room.name;
    $<HTMLInputElement>("#editRoomDescription").value = room.description || "";
    $<HTMLInputElement>("#editRoomJoinPolicy").checked = room.joinPolicy === "approval";
    $("#editRoomStatus").textContent = "";
    people = []; agentsReady = false; rosterReady = false;
    renderOwnerOptions(room);
    renderAdminIds(room);
    $("#editRoomAdminIdsEmpty").hidden = true;
    renderSuccessorOptions(room);
    renderReceptionOptions(room);
    // The picker needs member types; a cold open fetches them and re-renders.
    if (!(app.state.memberSessions.get(room.id) ?? []).length) {
      void app.loadManageableMembers().then(() => { if (dialog.open) renderReceptionOptions(room); }, () => undefined);
    }
    const owner = isOwner();
    // The Ownership tab only exists for the owner; its fields stay in the form for everyone.
    dialog.dataset.owner = owner ? "true" : "false";
    $("#editRoomTabOwnership").hidden = !owner;
    $("#editRoomOwnerOnly").hidden = !owner;
    $("#editRoomOwnerOnlyNote").hidden = owner;
    activateTab("details");
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active.getClientRects().length ? active : $("#btnRoomOptions");
    dialog.showModal();
    $<HTMLInputElement>("#editRoomName").focus();
    void loadAgents(++generation);
  }

  const isOwner = () => Boolean(app.state.room) && app.state.myName === app.state.room?.ownerId;

  const ownerDialog = $<HTMLDialogElement>("#ownerOnlyDialog");
  // The entry never disappears: a member who is neither owner nor admin gets a plain explanation.
  function showOwnerOnly() {
    app.setText($("#ownerOnlyNote"), "roomOwnerOnlyNote", { owner: app.state.room?.ownerId || "" });
    ownerDialog.showModal();
  }
  $("#btnEditRoom").addEventListener("click", () => {
    app.closePanels();
    if (isRoomAdmin(app)) open();
    else showOwnerOnly();
  });
  $("#btnCloseOwnerOnly").addEventListener("click", () => ownerDialog.close());
  $("#btnOwnerOnlyOk").addEventListener("click", () => ownerDialog.close());
  // A plain explanation, not a form: a backdrop click dismisses it.
  closeOnBackdrop(ownerDialog, () => ownerDialog.close());
  $("#btnCloseEditRoom").addEventListener("click", () => dialog.close());
  $("#btnCancelEditRoom").addEventListener("click", () => dialog.close());
  // A backdrop click closes an untouched form; edits and a save in flight hold it.
  closeOnBackdrop(dialog, () => {
    if (dirty || $<HTMLButtonElement>("#editRoomForm button[type=submit]").disabled) return;
    dialog.close();
  });
  for (const type of ["input", "change"]) {
    $("#editRoomForm").addEventListener(type, () => { dirty = true; });
  }
  dialog.addEventListener("close", () => {
    const target = opener;
    opener = null;
    if (target?.isConnected && target.getClientRects().length) target.focus({ preventScroll: true });
  });
  $("#editRoomForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const room = app.state.room; if (!room) return;
    const name = $<HTMLInputElement>("#editRoomName").value.trim();
    if (!name) { $("#editRoomStatus").textContent = app.t("roomNameRequired"); return; }
    // Until the registry loads, empty rosters are placeholders, not revocations.
    const owner = isOwner(), nextOwner = $<HTMLSelectElement>("#editRoomOwner").value;
    const checkedAdmins = [...$("#editRoomAdminIds").querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value);
    const joinPolicy = $<HTMLInputElement>("#editRoomJoinPolicy").checked ? "approval" : "open";
    if (joinPolicy !== (room.joinPolicy ?? "open") && joinPolicy === "open" && !(await app.confirmAction(app.t("joinPolicyOpenConfirm")))) return;
    const receptionAgent = $<HTMLSelectElement>("#editRoomReceptionAgent").value || null;
    const body = {
      sessionID: LS.sessionID, name, description: $<HTMLInputElement>("#editRoomDescription").value.trim(),
      ...(receptionAgent !== (room.receptionAgent ?? null) ? { receptionAgent } : {}),
      ...(joinPolicy !== (room.joinPolicy ?? "open") ? { joinPolicy } : {}),
      ...(owner && agentsReady ? { adminSessionID: $<HTMLSelectElement>("#editRoomAdmin").value || null } : {}),
      ...(owner && nextOwner && nextOwner !== room.ownerId ? { ownerId: nextOwner } : {}),
      ...(rosterReady ? { adminIds: checkedAdmins, successorId: $<HTMLSelectElement>("#editRoomSuccessor").value || null } : {}),
    };
    const button = event.submitter instanceof HTMLButtonElement ? event.submitter : null; if (button) button.disabled = true;
    try {
      const updated = await app.api(`/rooms/${encodeURIComponent(room.id)}`, { method: "PATCH", body: JSON.stringify(body) }) as RoomUpdate;
      const meta = { name: updated.name, description: updated.description, joinPolicy: updated.joinPolicy ?? "open", receptionAgent: updated.receptionAgent ?? null, adminSessionID: updated.adminSessionID, ownerId: updated.ownerId, adminIds: updated.adminIds ?? [], successorId: updated.successorId ?? null, openQuestions: updated.openQuestions };
      const entry = app.state.rooms.get(room.id);
      if (entry) { Object.assign(entry.room, meta); app.state.room = entry.room; }
      const listed = app.state.availableRooms?.find((item) => item.id === room.id);
      if (listed) Object.assign(listed, meta);
      app.renderHead();
      app.renderMembers();
      app.rerenderMessages();
      app.renderRoomOptions($("#roomList"), app.state.availableRooms || []);
      app.renderRoomOptions($("#roomListChat"), app.state.availableRooms || []);
      if ((updated.joinPolicy ?? "open") === "approval") void app.refreshJoinRequests?.();
      else app.clearJoinRequests?.();
      app.cacheRoomSoon?.(room.id);
      dialog.close();
    } catch (error) { $("#editRoomStatus").textContent = errorMessage(error); }
    finally { if (button) button.disabled = false; }
  });
}