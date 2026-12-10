import { LS } from "./state.js";
import { canRemoveMember, channelBadge, memberRoleBadge } from "./admin-badge.js";
import { isOwnMessage } from "./messages.js";
import type { App, I18nElement, Member, ReceiptData, Room } from "./app-types.js";

const errorStatus = (error: unknown): number | undefined =>
  error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const activityState = (member: Member): string => {
  const activity: unknown = member.activity;
  if (typeof activity === "object" && activity !== null && "state" in activity && typeof activity.state === "string") return activity.state || "unknown";
  return "unknown";
};

export function initMembers(app: App) {
  const $ = app.$;
  let renderedRoster = "", memberRequest = 0;
  const rosterKey = (room: Room) => JSON.stringify([
    room.id, room.kind, room.ownerId, room.adminIds ?? [], room.adminSessionID, app.state.myName, app.locale,
  ]);

  app.mentionNames = () => {
    const room = app.state.room, members = room && app.state.memberSessions.get(room.id);
    return new Set((members || room?.participants || [])
      // A channel account speaks for an outside chat; it holds no identity to
      // mention, so it must never appear in the @ picker. Participant rows carry
      // no type, so their derived id is the fallback.
      .filter((person) => (person as { type?: string }).type !== "channel")
      .filter((person) => !String((person as { id?: string; sessionID?: string }).sessionID ?? (person as { id?: string }).id ?? "").startsWith("chanacct_"))
      .filter((person) => members ? person.sessionID !== LS.sessionID : person.name !== app.state.myName)
      .map((person) => person.name));
  };

  app.mentionExists = (name: string) => name === "all" || name === app.state.myName || app.mentionNames().has(name);

  app.renderMembers = () => {
    const room = app.state.room, people = room?.participants || [];
    const membersLabel = $<I18nElement>("#btnMembers .action-label");
    if (membersLabel) app.setText(membersLabel, "membersCount", { count: people.length });
    const list = $("#memberList");
    if (!list) return;
    if (!room || renderedRoster !== rosterKey(room)) {
      renderedRoster = "";
      const rows = document.createDocumentFragment();
      for (const person of people) {
        const row = document.createElement("li"), name = document.createElement("span"), time = document.createElement("span");
        name.textContent = person.name;
        time.className = "m-time";
        time.textContent = app.fmtTime(person.joinedAt ?? 0);
        row.append(name, time);
        rows.append(row);
      }
      list.replaceChildren(rows);
      const memberEmpty = $("#memberEmpty");
      if (memberEmpty) memberEmpty.hidden = people.length > 0;
    }
    if (app.mentionActive) app.updateMentionList?.();
    void app.loadManageableMembers();
  };

  app.loadManageableMembers = async () => {
    const room = app.state.room;
    if (!room || app.state.memberApiUnavailable.has(room.id)) return;
    const list = $("#memberList");
    if (!list) return;
    const generation = app.state.pollGeneration, request = ++memberRequest;
    const isCurrent = () => request === memberRequest && current(app, room.id, generation);
    clearTimeout(app.state.memberRefreshTimer);
    try {
      const members = await app.api(`/rooms/${encodeURIComponent(room.id)}/members`) as Member[];
      const active = app.state.room;
      if (!isCurrent() || !active) return;
      const previous = app.state.memberSessions.get(room.id) || [];
      const signature = (items: ReadonlyArray<{ sessionID?: string; name?: string; type?: string }>) => items.map((member) => `${member.sessionID}\0${member.name}\0${member.type}`).sort().join("\u0001");
      const changed = signature(previous) !== signature(members);
      app.state.memberSessions.set(room.id, members);
      if (changed && app.mentionActive) app.updateMentionList?.();
      if (changed && room.kind !== "direct" && room.messages.some((message) => !message.senderSessionID && message.senderId === app.state.myName)) app.rerenderMessages();
      const rows = Array.from<HTMLElement>(list.querySelectorAll("li[data-member-session-id]"));
      const actionKey = rosterKey(active), actionsChanged = renderedRoster !== actionKey;
      if (actionsChanged || signature(rows.map((row) => ({ sessionID: row.dataset.memberSessionId, name: row.dataset.memberName, type: row.dataset.memberType }))) !== signature(members)) {
        const nextRows = document.createDocumentFragment();
        const nextChannels = document.createDocumentFragment();
        const selfIsAgent = members.find((member) => member.sessionID === LS.sessionID)?.type === "agent";
        for (const member of members) {
          // A channel account relays one external account; it is not a person or
          // an agent, so it gets its own section, a channel badge and no actions.
          if (member.type === "channel") {
            const row = document.createElement("li"), identity = document.createElement("span");
            row.dataset.memberSessionId = member.sessionID; row.dataset.memberName = member.name; row.dataset.memberType = member.type;
            identity.className = "member-identity";
            // Existing rooms stored "platform account"; the identity reads as
            // one handle now, so an old row shows platform/account as well.
            identity.append(document.createTextNode(member.name.includes("/") ? member.name : member.name.replace(" ", "/")), channelBadge(app));
            row.append(identity); nextChannels.append(row);
            continue;
          }
          const row = document.createElement("li"), name = document.createElement("span"), identity = document.createElement("span"), actions = document.createElement("span");
          row.dataset.memberSessionId = member.sessionID; row.dataset.memberName = member.name; row.dataset.memberType = member.type;
          name.textContent = member.name; identity.className = "member-identity"; identity.append(name);
          const roleBadge = memberRoleBadge(app, member);
          if (roleBadge) identity.append(roleBadge);
          row.append(identity);
          if (member.type === "agent") row.append(activityBadge(member, app));
          actions.className = "member-actions";
          if (member.sessionID !== LS.sessionID) {
            actions.append(actionButton(member, "messagePrivately", app.startDirect));
            // The backend binds the real membership; the UI only hides impossible actions.
            if (canRemoveMember(app, member, selfIsAgent, LS.sessionID)) actions.append(actionButton(member, "removeMember", app.kickMember));
          }
          row.append(actions); nextRows.append(row);
        }
        list.replaceChildren(nextRows);
        const channelList = $("#channelMemberList"), channelSection = $("#channelMembers");
        if (channelList && channelSection) {
          channelList.replaceChildren(nextChannels);
          channelSection.hidden = channelList.childElementCount === 0;
        }
        const memberEmpty = $("#memberEmpty");
        if (memberEmpty) memberEmpty.hidden = list.childElementCount > 0;
        renderedRoster = actionKey;
      } else for (const member of members) updateActivity(list.querySelector(`[data-member-session-id="${CSS.escape(member.sessionID)}"]`), member, app);
      void app.refreshJoinRequests?.();
      app.queueReceiptObservation?.();
      app.state.memberRefreshTimer = window.setTimeout(() => {
        if (current(app, room.id, generation) && !document.hidden) void app.loadManageableMembers();
      }, 5000);
    } catch (error) {
      if (!isCurrent()) return;
      const status = errorStatus(error);
      if (status === 401) app.openChatSettings();
      else if (status === 404) app.state.memberApiUnavailable.add(room.id);
      else if (current(app, room.id, generation) && !document.hidden) app.state.memberRefreshTimer = window.setTimeout(() => void app.loadManageableMembers(), 5000);
    }
  };

  app.loadVisibleReceipts = async (roomId?: string, generation = app.state.pollGeneration) => {
    if (!roomId || app.state.receiptApiUnavailable.has(roomId) || !current(app, roomId, generation)) return;
    const ids = visibleMessageIDs(app);
    if (!ids.length) return;
    const query = new URLSearchParams({ messageIDs: ids.join(",") });
    try {
      const result = await app.api(`/rooms/${encodeURIComponent(roomId)}/receipts?${query}`);
      if (!current(app, roomId, generation) || !isRecord(result)) return;
      app.renderReceiptData(roomId, (result.receipts as ReceiptData[] | undefined) || []);
    } catch (error) {
      if (errorStatus(error) === 404) app.state.receiptApiUnavailable.add(roomId);
    }
  };
  app.queueReceiptRefresh = () => {
    clearTimeout(app.state.receiptRefreshTimer);
    const roomId = app.state.room?.id, generation = app.state.pollGeneration;
    app.state.receiptRefreshTimer = window.setTimeout(() => void app.loadVisibleReceipts(roomId, generation), 180);
  };
  app.queueReceiptObservation = () => {
    if ((app.state.resizeScrollAdjusting || app.state.layoutScrollAdjusting)
        && performance.now() > app.state.userScrollIntentUntil) return;
    app.state.receiptObservation = { roomId: app.state.room?.id, generation: app.state.pollGeneration };
    if (app.state.receiptObservationFrame) return;
    app.state.receiptObservationFrame = requestAnimationFrame(() => {
      app.state.receiptObservationFrame = 0;
      const target = app.state.receiptObservation;
      app.state.receiptObservation = null;
      if (!target || (app.state.resizeScrollAdjusting || app.state.layoutScrollAdjusting)
          && performance.now() > app.state.userScrollIntentUntil || document.hidden || !document.hasFocus() || !current(app, target.roomId, target.generation)) return;
      void app.loadVisibleReceipts(target.roomId, target.generation);
      void app.ackVisibleMessages(target.roomId, target.generation);
    });
  };
  app.ackVisibleMessages = async (roomId = app.state.room?.id, generation = app.state.pollGeneration) => {
    const room = app.state.room;
    if (!room || room.id !== roomId || app.state.pollGeneration !== generation || app.state.receiptApiUnavailable.has(room.id)) return;
    const self = app.state.memberSessions.get(room.id)?.find((member) => member.sessionID === LS.sessionID);
    if (self?.type !== "human" || !self.membershipID) return;
    const key = `${room.id}\0${self.membershipID}`;
    const acknowledged = app.state.acknowledgedMessages.get(key) || new Set<string>();
    const pending = app.state.pendingAcknowledgements.get(key) || new Set<string>();
    // Your own message is not something you read, and a self receipt would sit
    // in the reader list as a phantom reader of your own words.
    const own = new Set(room.messages.filter((message) => isOwnMessage(message, app, room)).map((message) => message.id));
    const ids = visibleMessageIDs(app).filter((id) => !own.has(id) && !acknowledged.has(id) && !pending.has(id));
    if (!ids.length) return;
    app.state.pendingAcknowledgements.set(key, pending);
    ids.forEach((id) => pending.add(id));
    try {
      const result = await app.api(`/rooms/${encodeURIComponent(room.id)}/receipts`, { method: "POST", body: JSON.stringify({ sessionID: LS.sessionID, membershipID: self.membershipID, messageIDs: ids, evidence: "displayed" }) });
      if (current(app, room.id, generation) && app.state.memberSessions.get(room.id)?.some((member) => member.sessionID === LS.sessionID && member.membershipID === self.membershipID)) {
        const accepted = isRecord(result) && Array.isArray(result.acceptedIDs) ? result.acceptedIDs as string[] : [];
        acknowledgedMessages(app, key, acknowledged, accepted);
        // A displayed receipt is a read: drop those rows from this tab's unread
        // set and let the room list re-read the server count, otherwise the
        // badge keeps counting what the reader just saw.
        const entry = app.state.rooms.get(room.id);
        if (entry && accepted.length) {
          for (const id of accepted) entry.unreadIds.delete(id);
          // The open room's badge is app.state.unread, not the list count, so
          // recompute it here instead of waiting for the next message or scroll.
          if (app.state.room?.id === room.id) {
            app.state.unread = entry.unreadIds.size + (entry.unreadOverflow ? 100 : 0);
            app.updateBadge?.();
          }
          void app.refreshRoomList?.();
        }
      }
    } catch (error) { if (errorStatus(error) === 404) app.state.receiptApiUnavailable.add(room.id); }
    finally { ids.forEach((id) => pending.delete(id)); }
  };

  app.startDirect = async (member: Member) => {
    const source = app.state.room;
    if (!source) return;
    const name = app.state.myName, intent = ++app.state.navigationGeneration;
    try {
      const room = await app.api("/direct", {
        method: "POST",
        body: JSON.stringify({ roomId: source.id, sessionID: LS.sessionID, targetSessionID: member.sessionID }),
      }) as Room;
      app.enterRoom(room, name, intent);
    } catch (error) { app.showSendError("sendFailed", { message: error instanceof Error ? error.message : "" }); }
  };

  app.kickMember = async (member: Member) => {
    if (!(await app.confirmAction(app.t("kickConfirm", { name: member.name })))) return;
    const room = app.state.room;
    if (!room) return;
    try {
      await app.api(`/rooms/${encodeURIComponent(room.id)}/kick`, {
        method: "POST",
        body: JSON.stringify({ sessionID: LS.sessionID, targetSessionID: member.sessionID }),
      });
      await app.refreshRoomMeta();
    } catch (error) { app.showSendError("sendFailed", { message: error instanceof Error ? error.message : "" }); }
  };

  function actionButton(member: Member, label: string, action: (member: Member) => void | Promise<void>) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "member-action";
    button.textContent = app.t(label);
    button.title = `${button.textContent}: ${member.name}`;
    button.addEventListener("click", () => action(member));
    return button;
  }
}

function current(app: App, roomId: string | undefined, generation: number) {
  return app.state.room?.id === roomId && app.state.pollGeneration === generation && app.$("#chatView")?.hidden === false;
}

function visibleMessageIDs(app: App) {
  const thread = app.$("#thread");
  if (!thread || document.hidden || !document.hasFocus() || app.$("#chatView")?.hidden !== false) return [];
  const top = thread.getBoundingClientRect().top + thread.clientTop, bottom = top + thread.clientHeight;
  const overlays = Array.from(document.querySelectorAll(".panel:not([hidden]), #mentionPicker:not([hidden]), #railRoomForm:not([hidden])"))
    .map((node) => node.getBoundingClientRect());
  return Array.from<HTMLElement>(thread.querySelectorAll("[data-msg-id]")).filter((row) => {
    const rect = row.getBoundingClientRect();
    return rect.bottom > top && rect.top < bottom && !overlays.some((overlay) => rect.left < overlay.right && rect.right > overlay.left && rect.top < overlay.bottom && rect.bottom > overlay.top);
  }).map((row) => row.dataset.msgId).filter((id): id is string => typeof id === "string" && !id.startsWith("pending-"));
}

function acknowledgedMessages(app: App, key: string, set: Set<string>, ids: string[]) {
  ids.forEach((id) => set.add(id));
  app.state.acknowledgedMessages.set(key, set);
}

function activityBadge(member: Member, app: App) {
  const badge = document.createElement("span");
  updateActivityBadge(badge, member, app);
  return badge;
}

function updateActivity(row: Element | null, member: Member, app: App) {
  if (!row) return;
  let badge = row.querySelector<HTMLElement>(".member-activity");
  if (member.type !== "agent") { badge?.remove(); return; }
  if (!badge) { badge = activityBadge(member, app); row.insertBefore(badge, row.querySelector(".member-actions")); }
  updateActivityBadge(badge, member, app);
}

function updateActivityBadge(badge: HTMLElement, member: Member, app: App) {
  const state = activityState(member);
  badge.className = `member-activity ${state}`;
  badge.textContent = app.t(`activity_${state}`);
  badge.title = app.t(`activityHint_${state}`);
  badge.setAttribute("aria-label", `${badge.textContent}. ${badge.title}`);
}
