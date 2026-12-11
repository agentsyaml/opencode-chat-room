import { LS } from "./state.js";
import { isRoomAdmin } from "./admin-badge.js";
import type { App, Room } from "./app-types.js";
import { closeOnBackdrop } from "./panels.js";
import { iconNode } from "./icons.js";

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
  receptionAgents?: string[];
  channelSendPolicy?: "all" | "reception";
  channelAgentAccounts?: Record<string, string[]>;
  adminSessionID?: string | null;
  ownerId?: string;
  adminIds?: string[];
  successorId?: string | null;
  openQuestions?: number;
}

type ChannelRoom = Room & { receptionAgents?: string[]; channelSendPolicy?: "all" | "reception"; channelAgentAccounts?: Record<string, string[]> };
interface ChannelAccount { name: string; platform: string; account: string }
interface AvailableAccount { platform: string; account: string }

// A payload from an older server only carries the single reception agent.
const receptionNames = (room: ChannelRoom) => room.receptionAgents ?? (room.receptionAgent ? [room.receptionAgent] : []);
const accountSignature = (map: Record<string, string[]>) => JSON.stringify(Object.keys(map).sort().map((name) => [name, [...(map[name] ?? [])].sort()]));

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

  // Channel sending permissions: reception agents, the policy switch, and the
  // per-agent account ticks. The dialog markup is static, so the single-agent
  // select it ships with is replaced here on startup.
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  // One sprite, one helper: icons.ts owns how a Fluent icon becomes a node.
  const fieldIcon = (name: string) => iconNode(name.replace(/^fluent-|-24$/g, ""), "field-icon");
  const receptionList = el("div", "admin-checklist"); receptionList.id = "editRoomReceptionAgents";
  const agentChannels = el("div"); agentChannels.id = "editRoomAgentChannels";
  const policyInput = el("input"); policyInput.type = "checkbox"; policyInput.id = "editRoomChannelPolicy";
  policyInput.setAttribute("role", "switch"); policyInput.setAttribute("aria-describedby", "editRoomChannelPolicyHint");
  const accountManager = el("fieldset", "admin-fieldset"), accountRows = el("div", "admin-checklist");
  const addSelect = el("select", "admin-select"), addButton = el("button", "btn ghost small"), addRow = el("div");
  const accountStatus = el("p", "hint edit-room-status"); accountStatus.setAttribute("role", "status"); accountStatus.setAttribute("aria-live", "polite");
  let receptionDraft: string[] = [], accountDraft: Record<string, string[]> = {};
  let channelAccounts: ChannelAccount[] = [], channelAvailable: AvailableAccount[] = [];
  let channelAccountsAsked = false, channelEditable = true, channelManageable = true;

  function mountChannelSettings() {
    const field = app.$<HTMLSelectElement>("#editRoomReceptionAgent")?.closest("label.field");
    if (!field) return;
    const oldHint = field.nextElementSibling;
    if (oldHint?.classList.contains("hint")) oldHint.remove();
    const block = el("div"); block.id = "editRoomChannelSettings";
    const agents = el("fieldset", "admin-fieldset"), legend = el("legend", "field-label"), legendText = el("span");
    app.setText(legendText, "receptionAgentsLabel");
    legend.append(fieldIcon("fluent-arrow_reply-24"), legendText);
    const agentsHint = el("p", "hint"); app.setText(agentsHint, "receptionAgentsHint");
    agents.append(legend, receptionList, agentsHint);
    const policy = el("div", "join-policy admin-join-policy"), policyLabel = el("label", "join-policy-label"), policyText = el("span");
    app.setText(policyText, "channelSendPolicyLabel");
    policyLabel.htmlFor = policyInput.id; policyLabel.append(fieldIcon("fluent-lock_closed-24"), policyText);
    policy.append(policyInput, policyLabel);
    const policyHint = el("p", "hint join-policy-hint"); policyHint.id = "editRoomChannelPolicyHint";
    app.setText(policyHint, "channelSendPolicyHint");
    const managerLegend = el("legend", "field-label"), managerTitle = el("span");
    app.setText(managerTitle, "channelMembersTitle");
    managerLegend.append(fieldIcon("fluent-people-24"), managerTitle);
    app.setText(addButton, "channelAccountsAdd");
    addButton.type = "button";
    addRow.className = "admin-account-add";
    addRow.append(addSelect, addButton);
    accountManager.append(managerLegend, accountRows, addRow, accountStatus);
    block.append(agents, policy, policyHint, accountManager, agentChannels);
    field.replaceWith(block);
    receptionList.addEventListener("change", () => { readAgentTicks(); readReceptionDraft(); renderAgentChannels(); });
    agentChannels.addEventListener("change", readAgentTicks);
    // The account select is a picker, not a draft, so it never marks the form dirty.
    addSelect.addEventListener("change", (event) => event.stopPropagation());
    addButton.addEventListener("click", () => {
      const picked = channelAvailable.find((entry) => `${entry.platform}/${entry.account}` === addSelect.value);
      if (picked) void changeAccount(picked.platform, picked.account, "add", addButton);
    });
    accountRows.addEventListener("click", (event) => {
      const button = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>("button[data-platform]") : null;
      if (button) void changeAccount(button.dataset.platform ?? "", button.dataset.account ?? "", "remove", button);
    });
  }

  const readReceptionDraft = () => { receptionDraft = [...receptionList.querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value); };
  function readAgentTicks() {
    for (const fieldset of agentChannels.querySelectorAll<HTMLElement>("fieldset[data-agent]")) {
      const name = fieldset.dataset.agent ?? "";
      accountDraft[name] = [...fieldset.querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value);
    }
  }

  function receptionCandidates(room: ChannelRoom) {
    const members = app.state.memberSessions.get(room.id) ?? [];
    // Only an agent receives; a person or a channel account can never be picked.
    const names = [...new Set(members.filter((member) => member.type === "agent").map((member) => member.name))]
      .sort((left, right) => left.localeCompare(right, app.intlLocale()));
    // A reception agent who left stays visible so an unrelated save does not clear it.
    for (const name of receptionNames(room)) if (!names.includes(name)) names.push(name);
    return names;
  }

  function renderReceptionAgents(room: ChannelRoom) {
    receptionList.replaceChildren(...receptionCandidates(room).map((name) => {
      const label = el("label", "admin-check"), input = el("input"), text = el("span", "", name);
      input.type = "checkbox"; input.value = name; input.disabled = !channelEditable;
      input.checked = receptionDraft.includes(name);
      label.append(input, text); return label;
    }));
    renderAgentChannels();
  }

  function renderAgentChannels() {
    agentChannels.replaceChildren();
    if (!channelAccounts.length) {
      // Explain an empty or failed account list only once the request settled.
      if (channelAccountsAsked) { const empty = el("p", "hint"); app.setText(empty, "channelAccountsEmpty"); agentChannels.append(empty); }
      return;
    }
    for (const name of receptionDraft) {
      const fieldset = el("fieldset", "admin-fieldset"), legend = el("legend", "field-label"), title = el("span");
      fieldset.dataset.agent = name;
      app.setText(title, "channelAccountsForLabel", { name });
      legend.append(title);
      const list = el("div", "admin-checklist"), ticked = accountDraft[name] ?? [];
      for (const account of channelAccounts) {
        const key = `${account.platform}/${account.account}`;
        const label = el("label", "admin-check"), input = el("input"), text = el("span", "", account.name), small = el("small", "", key);
        small.style.marginInlineStart = "auto"; small.style.color = "var(--ink-3)";
        input.type = "checkbox"; input.value = key; input.disabled = !channelEditable; input.checked = ticked.includes(key);
        label.append(input, text, small); list.append(label);
      }
      fieldset.append(legend, list); agentChannels.append(fieldset);
    }
  }

  function renderAccountManager() {
    accountManager.hidden = !channelEditable || !channelManageable;
    accountRows.replaceChildren(...channelAccounts.map((account) => {
      const row = el("div", "admin-check");
      const key = `${account.platform}/${account.account}`;
      // name is the display label; repeat the id only when it says something else.
      row.append(el("span", "", account.name));
      if (account.name !== key) {
        const small = el("small", "", key);
        small.style.marginInlineStart = "auto"; small.style.color = "var(--ink-3)";
        row.append(small);
      }
      const remove = el("button", "btn ghost small", app.t("removeMember"));
      remove.type = "button"; remove.dataset.platform = account.platform; remove.dataset.account = account.account;
      remove.style.marginInlineStart = "auto";
      row.append(remove);
      return row;
    }));
    addSelect.setAttribute("aria-label", `${app.t("channelAccountsAdd")}: ${app.t("channelMembersTitle")}`);
    addSelect.replaceChildren(...channelAvailable.map((entry) => {
      const key = `${entry.platform}/${entry.account}`;
      return new Option(key, key);
    }));
    addSelect.disabled = !channelAvailable.length; addButton.disabled = !channelAvailable.length;
  }

  // The server owns both lists; drop ticks for accounts it no longer has bound.
  function applyAccountLists(accounts: ChannelAccount[], available: AvailableAccount[], canManage = true) {
    channelAccounts = accounts; channelAvailable = available; channelAccountsAsked = true;
    channelManageable = canManage;
    const bound = new Set(channelAccounts.map((account) => `${account.platform}/${account.account}`));
    for (const name of Object.keys(accountDraft)) accountDraft[name] = (accountDraft[name] ?? []).filter((key) => bound.has(key));
    renderAccountManager(); renderAgentChannels();
  }

  const accountList = (data: { accounts?: ChannelAccount[]; available?: AvailableAccount[] }) => ({
    accounts: (Array.isArray(data.accounts) ? data.accounts : [])
      .filter((row) => row && typeof row.name === "string" && typeof row.platform === "string" && typeof row.account === "string"),
    available: (Array.isArray(data.available) ? data.available : [])
      .filter((row) => row && typeof row.platform === "string" && typeof row.account === "string"),
  });
  // A deployment without a channel runtime cannot bind anything: the list stays
  // readable, the controls stay out of the way.
  const canManage = (data: { canManage?: boolean }) => data.canManage !== false;

  async function changeAccount(platform: string, account: string, action: "add" | "remove", button: HTMLButtonElement) {
    const room = app.state.room; if (!room) return;
    accountStatus.textContent = ""; button.disabled = true;
    try {
      const data = await app.api(`/rooms/${encodeURIComponent(room.id)}/channel-accounts`, {
        method: "POST",
        body: JSON.stringify({ sessionID: LS.sessionID, platform, account, action }),
      }) as { accounts?: ChannelAccount[]; available?: AvailableAccount[]; canManage?: boolean };
      applyAccountLists(accountList(data).accounts, accountList(data).available, canManage(data));
    } catch (error) { accountStatus.textContent = errorMessage(error); button.disabled = false; }
  }

  async function loadChannelAccounts(gen: number) {
    const room = app.state.room; if (!room) return;
    try {
      const data = await app.api(`/rooms/${encodeURIComponent(room.id)}/channel-accounts?sessionID=${encodeURIComponent(LS.sessionID)}`) as { accounts?: ChannelAccount[]; available?: AvailableAccount[]; canManage?: boolean };
      if (gen !== generation || !dialog.open) return;
      applyAccountLists(accountList(data).accounts, accountList(data).available, canManage(data));
    } catch {
      if (gen !== generation || !dialog.open) return;
      // Tolerate a failed list: show no accounts and retry on the next open.
      channelAccounts = []; channelAvailable = []; channelAccountsAsked = true;
      renderAccountManager(); renderAgentChannels();
    }
  }

  mountChannelSettings();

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
    const channelRoom: ChannelRoom = room;
    channelEditable = isRoomAdmin(app);
    receptionDraft = receptionNames(channelRoom);
    accountDraft = { ...(channelRoom.channelAgentAccounts ?? {}) };
    channelAccounts = []; channelAvailable = []; channelAccountsAsked = false;
    accountStatus.textContent = "";
    policyInput.checked = (channelRoom.channelSendPolicy ?? "all") === "reception";
    policyInput.disabled = !channelEditable;
    renderReceptionAgents(channelRoom);
    renderAccountManager();
    // The picker needs member types; a cold open fetches them and re-renders.
    if (!(app.state.memberSessions.get(room.id) ?? []).length) {
      void app.loadManageableMembers().then(() => { if (dialog.open) renderReceptionAgents(channelRoom); }, () => undefined);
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
    const gen = ++generation;
    void loadAgents(gen);
    // The per-agent pickers need the accounts bound to this room; load them once per open.
    void loadChannelAccounts(gen);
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
    readReceptionDraft(); readAgentTicks();
    const channelRoom: ChannelRoom = room;
    const sortNames = (names: string[]) => [...names].sort((left, right) => left.localeCompare(right, app.intlLocale()));
    const nextNames = sortNames(receptionDraft);
    const namesChanged = sortNames(receptionNames(channelRoom)).join("\n") !== nextNames.join("\n");
    const sendPolicy = policyInput.checked ? "reception" : "all";
    const policyChanged = sendPolicy !== (channelRoom.channelSendPolicy ?? "all");
    const agentAccounts = Object.fromEntries(nextNames.flatMap((agent) => {
      const keys = (accountDraft[agent] ?? []).filter(Boolean);
      return keys.length ? [[agent, keys]] : [];
    }));
    const accountsChanged = accountSignature(agentAccounts) !== accountSignature(channelRoom.channelAgentAccounts ?? {});
    // The legacy single field rides along so an older server still records one name.
    const legacyAgent = nextNames.length === 1 ? { receptionAgent: nextNames[0]! } : nextNames.length ? {} : { receptionAgent: null };
    const body = {
      sessionID: LS.sessionID, name, description: $<HTMLInputElement>("#editRoomDescription").value.trim(),
      ...(namesChanged ? { receptionAgents: nextNames, ...legacyAgent } : {}),
      ...(policyChanged ? { channelSendPolicy: sendPolicy } : {}),
      ...(namesChanged || accountsChanged ? { channelAgentAccounts: agentAccounts } : {}),
      ...(joinPolicy !== (room.joinPolicy ?? "open") ? { joinPolicy } : {}),
      ...(owner && agentsReady ? { adminSessionID: $<HTMLSelectElement>("#editRoomAdmin").value || null } : {}),
      ...(owner && nextOwner && nextOwner !== room.ownerId ? { ownerId: nextOwner } : {}),
      ...(rosterReady ? { adminIds: checkedAdmins, successorId: $<HTMLSelectElement>("#editRoomSuccessor").value || null } : {}),
    };
    const button = event.submitter instanceof HTMLButtonElement ? event.submitter : null; if (button) button.disabled = true;
    try {
      const updated = await app.api(`/rooms/${encodeURIComponent(room.id)}`, { method: "PATCH", body: JSON.stringify(body) }) as RoomUpdate;
      const meta = { name: updated.name, description: updated.description, joinPolicy: updated.joinPolicy ?? "open", receptionAgent: updated.receptionAgent ?? null, receptionAgents: updated.receptionAgents ?? [], channelSendPolicy: updated.channelSendPolicy ?? "all", channelAgentAccounts: updated.channelAgentAccounts ?? {}, adminSessionID: updated.adminSessionID, ownerId: updated.ownerId, adminIds: updated.adminIds ?? [], successorId: updated.successorId ?? null, openQuestions: updated.openQuestions };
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