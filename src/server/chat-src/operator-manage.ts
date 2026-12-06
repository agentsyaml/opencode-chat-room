// Member, join-request, rename, delete, and action-log controls for the operator panel.
import { t } from "./operator-i18n.js";

export type Member = { name: string; role: "owner" | "admin" | "member"; isAgent: boolean; lastSeenAt: number };
export type ActionEntry = { createdAt: number; action: string; target: string; detail: string };
export type JoinRequest = { sessionID: string; participantId: string; name: string; isAgent: boolean; createdAt: number };
export type ManagedDetail = {
  room: { id: string; name: string; ownerId: string; admins: string[]; members: Member[]; pendingJoins: number };
  actions: ActionEntry[];
};

type Host = {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  readJson: (response: Response) => Promise<unknown>;
  detail: () => ManagedDetail | null;
  reload: (notice: string, failure: string) => Promise<void>;
  deleted: () => void;
  setError: (message: string) => void;
  formatTime: (value: number) => string;
};

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
};

const memberList = byId<HTMLUListElement>("memberList"), memberEmpty = byId<HTMLElement>("memberEmpty");
const joinList = byId<HTMLUListElement>("joinList"), joinEmpty = byId<HTMLElement>("joinEmpty");
const actionList = byId<HTMLUListElement>("actionList"), actionEmpty = byId<HTMLElement>("actionEmpty");
const renameForm = byId<HTMLFormElement>("renameForm"), renameInput = byId<HTMLInputElement>("renameInput"), btnRename = byId<HTMLButtonElement>("btnRename");
const deleteForm = byId<HTMLFormElement>("deleteForm"), deleteInput = byId<HTMLInputElement>("deleteInput"), btnDelete = byId<HTMLButtonElement>("btnDelete");

let host: Host | null = null;
let current: ManagedDetail | null = null;
let joins: JoinRequest[] = [];
let busy = false;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

function actionButton(label: string, action: () => void, className = "btn ghost small"): HTMLButtonElement {
  const button = el("button", className, label);
  button.type = "button";
  button.addEventListener("click", () => {
    if (!busy) action();
  });
  return button;
}

async function mutate(path: string, init: RequestInit, failure: string, reloadAfter = true): Promise<boolean> {
  if (!host || busy) return false;
  busy = true;
  renameForm.setAttribute("aria-busy", "true");
  deleteForm.setAttribute("aria-busy", "true");
  host.setError("");
  try {
    const response = await host.request(path, init);
    if (!response.ok) {
      const body = await host.readJson(response);
      const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
        ? (body as { error: string }).error
        : failure;
      host.setError(message);
      return false;
    }
    if (reloadAfter) await host.reload(t("actionDone"), failure);
    return true;
  } catch {
    host.setError(failure);
    return false;
  } finally {
    busy = false;
    renameForm.removeAttribute("aria-busy");
    deleteForm.removeAttribute("aria-busy");
    syncDelete();
  }
}

function renderMembers(detail: ManagedDetail): void {
  memberList.replaceChildren();
  const members = [...detail.room.members].sort((left, right) => {
    const rank = (member: Member) => (member.role === "owner" ? 0 : member.role === "admin" ? 1 : 2);
    return rank(left) - rank(right) || left.name.localeCompare(right.name);
  });
  for (const member of members) {
    const row = el("li", "member-row");
    const name = el("span", "member-name", member.name);
    const badges = el("span", "member-badges");
    badges.append(el("span", `badge role-${member.role}`, t(member.role)));
    if (member.isAgent) badges.append(el("span", "badge agent", t("agent")));
    const seen = el("span", "member-seen", t("lastActive", { time: host!.formatTime(member.lastSeenAt) }));
    const controls = el("span", "member-controls");
    if (member.role !== "owner") {
      const nextRole = member.role === "admin" ? "member" : "admin";
      controls.append(actionButton(member.role === "admin" ? t("revokeAdmin") : t("makeAdmin"), () => {
        void mutate(`/system/rooms/${encodeURIComponent(detail.room.id)}/members/role`, {
          method: "POST",
          body: JSON.stringify({ name: member.name, role: nextRole }),
        }, t("requestFailed"));
      }));
      controls.append(actionButton(t("remove"), () => {
        void mutate(`/system/rooms/${encodeURIComponent(detail.room.id)}/members/remove`, {
          method: "POST",
          body: JSON.stringify({ name: member.name }),
        }, t("requestFailed"));
      }, "btn danger small"));
    }
    const head = el("span", "member-head");
    head.append(name, badges);
    row.append(head, seen, controls);
    memberList.append(row);
  }
  memberEmpty.hidden = members.length > 0;
}

async function loadJoins(roomId: string): Promise<void> {
  if (!host) return;
  const response = await host.request(`/system/rooms/${encodeURIComponent(roomId)}/join-requests`).catch(() => null);
  if (!response || !response.ok) { joins = []; return; }
  const body = await host.readJson(response);
  const list = body && typeof body === "object" ? (body as { requests?: unknown }).requests : null;
  joins = Array.isArray(list) ? list.filter((item): item is JoinRequest =>
    !!item && typeof item === "object" &&
    typeof (item as JoinRequest).sessionID === "string" &&
    typeof (item as JoinRequest).name === "string") : [];
}

function renderJoins(detail: ManagedDetail): void {
  joinList.replaceChildren();
  for (const request of joins) {
    const row = el("li", "join-row");
    const head = el("span", "join-head");
    head.append(el("span", "join-name", request.name), el("span", "badge", request.isAgent ? t("agent") : t("member")));
    const when = el("span", "join-time", t("lastActive", { time: host!.formatTime(request.createdAt) }));
    const controls = el("span", "join-controls");
    for (const [label, decision, className] of [[t("approve"), "approve", "btn primary small"], [t("deny"), "deny", "btn ghost small"]] as const) {
      controls.append(actionButton(label, () => {
        void mutate(`/system/rooms/${encodeURIComponent(detail.room.id)}/join-requests/${encodeURIComponent(request.sessionID)}/${decision}`, {
          method: "POST",
          body: JSON.stringify({}),
        }, t("requestFailed"));
      }, className));
    }
    row.append(head, when, controls);
    joinList.append(row);
  }
  joinEmpty.hidden = joins.length > 0;
}

function renderActions(detail: ManagedDetail): void {
  actionList.replaceChildren();
  const entries = [...detail.actions].sort((left, right) => right.createdAt - left.createdAt);
  for (const entry of entries) {
    const row = el("li", "audit-row");
    const head = el("p", "audit-head");
    const when = el("time");
    if (Number.isFinite(entry.createdAt) && entry.createdAt > 0) when.dateTime = new Date(entry.createdAt).toISOString();
    when.textContent = host!.formatTime(entry.createdAt);
    head.append(when, el("span", "", `${entry.action}${entry.target ? ` · ${entry.target}` : ""}`));
    const detailLine = el("p", "audit-reason", entry.detail || "");
    row.append(head);
    if (entry.detail) row.append(detailLine);
    actionList.append(row);
  }
  actionEmpty.hidden = entries.length > 0;
}

function syncDelete(): void {
  const name = current?.room.name ?? "";
  btnDelete.disabled = !name || deleteInput.value !== name || busy;
  deleteInput.placeholder = name;
}

export function initManage(next: Host): { render: (detail: ManagedDetail) => void; reset: () => void } {
  host = next;
  renameForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const detail = current;
    const name = renameInput.value.trim();
    if (!detail || !name) return;
    void mutate(`/system/rooms/${encodeURIComponent(detail.room.id)}/rename`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }, t("requestFailed"));
  });
  deleteForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const detail = current;
    if (!detail || busy || deleteInput.value !== detail.room.name) { syncDelete(); return; }
    void mutate(`/system/rooms/${encodeURIComponent(detail.room.id)}`, {
      method: "DELETE",
      body: JSON.stringify({ name: deleteInput.value }),
    }, t("requestFailed"), false).then((done) => { if (done) host!.deleted(); });
  });
  deleteInput.addEventListener("input", syncDelete);

  return {
    render(detail) {
      current = detail;
      renameInput.value = detail.room.name;
      deleteInput.value = "";
      host!.setError("");
      renderMembers(detail);
      renderActions(detail);
      joins = [];
      renderJoins(detail);
      syncDelete();
      void loadJoins(detail.room.id).then(() => {
        if (current?.room.id === detail.room.id) { renderJoins(detail); }
      });
    },
    reset() {
      current = null;
      joins = [];
      memberList.replaceChildren();
      joinList.replaceChildren();
      actionList.replaceChildren();
      memberEmpty.hidden = false;
      joinEmpty.hidden = false;
      actionEmpty.hidden = false;
      renameInput.value = "";
      deleteInput.value = "";
      btnDelete.disabled = true;
    },
  };
}
