import type { App, Message, Room } from "./app-types.js";
import { isUnreadMessage } from "./messages.js";
import { LOADED_MESSAGE_LIMIT } from "./state.js";
import { setRoomPreview } from "./system-messages.js";

interface Inbox {
  member?: boolean;
  items?: Message[];
  recallVersion?: number;
  hasMore?: boolean;
}

export async function watchRoom(roomId: string, app: App) {
  const entry = app.state.rooms.get(roomId);
  if (!entry || app.state.room?.id === roomId) return;
  try {
    const query = new URLSearchParams({ sessionID: app.LS.sessionID, roomId, excludeSelf: "0", timeout: "0" });
    query.set("afterTs", String(entry.receivedTs || 0));
    const result = await app.api(`/inbox?${query}`) as Inbox;
    if (app.state.rooms.get(roomId) !== entry) return;
    if (result.member === false) { await app.removeJoinedRoom(roomId, { reason: false }); return; }
    if (result.member !== true || !Array.isArray(result.items) || app.state.room?.id === roomId) return;
    const previousReceivedTs = entry.receivedTs || 0;
    const sawSystem = result.items.some((message) => message.senderId === "system");
    const sawQuestion = result.items.some((message) => message.isQuestion || message.answerToMessageID);
    const before = new Set(entry.room.messages.map((message) => message.id));
    for (const message of result.items) {
      if (message.createdAt > entry.readTs && isUnreadMessage(message, app, entry.room, entry.name) && !entry.unreadIds.has(message.id)) entry.unreadIds.set(message.id, message);
      if (message.answerQuestionExcerpt && message.answerToMessageID && entry.unreadIds.get(message.answerToMessageID)?.isQuestion) entry.unreadIds.delete(message.answerToMessageID);
      if (!before.has(message.id)) entry.room.messages.push({ ...message, roomId });
      if (message.answerQuestionExcerpt && message.answerToMessageID) app.settleQuestionAnswer?.(roomId, message.answerToMessageID, message);
      if (message.createdAt >= entry.previewAt) setRoomPreview(entry, message);
    }
    entry.receivedTs = result.items.reduce((latest, message) => Number.isSafeInteger(message.createdAt) ? Math.max(latest, message.createdAt) : latest, previousReceivedTs);
    const recallVersion = Number(result.recallVersion);
    const recallVersionChanged = Number.isFinite(recallVersion) && recallVersion !== (entry.recallVersion ?? 0);
    entry.unreadOverflow = Boolean(result.hasMore);
    if (sawSystem || sawQuestion || result.hasMore || recallVersionChanged) {
      const latest = await app.api(`/rooms/${encodeURIComponent(roomId)}`) as Room;
      if (app.state.rooms.get(roomId) !== entry || app.state.room?.id === roomId) return;
      if (Number.isFinite(Number(latest.recallVersion))) entry.recallVersion = Number(latest.recallVersion);
      entry.room.participants = latest.participants;
      entry.room.openQuestions = latest.openQuestions;
      if (sawQuestion) {
        const roomList = app.$("#roomList"), roomListChat = app.$("#roomListChat");
        if (roomList) app.renderRoomOptions(roomList, app.state.availableRooms || []);
        if (roomListChat) app.renderRoomOptions(roomListChat, app.state.availableRooms || []);
      }
      entry.room.messages = [...new Map([...entry.room.messages, ...latest.messages].map((message) => [message.id, message])).values()].sort((a, b) => a.createdAt - b.createdAt).slice(-LOADED_MESSAGE_LIMIT);
      for (const message of latest.messages) if (message.recalledAt) app.applyRecall?.(roomId, { messageID: message.id, recalledAt: message.recalledAt, recalledBy: message.recalledBy });
      const newest = latest.messages.at(-1);
      if (newest && newest.createdAt >= entry.previewAt) setRoomPreview(entry, newest);
      // A full refresh pages past the inbox window; count what arrived since the last look.
      for (const message of latest.messages) {
        if (message.answeredByMessageID) entry.unreadIds.delete(message.id);
        if (message.createdAt > previousReceivedTs && message.createdAt > entry.readTs && isUnreadMessage(message, app, entry.room, entry.name) && !entry.unreadIds.has(message.id)) entry.unreadIds.set(message.id, message);
      }
      if (newest && Number.isSafeInteger(newest.createdAt)) entry.receivedTs = Math.max(entry.receivedTs, newest.createdAt);
    }
    if (entry.room.messages.length > LOADED_MESSAGE_LIMIT) entry.room.messages.splice(0, entry.room.messages.length - LOADED_MESSAGE_LIMIT);
    app.cacheRoomSoon?.(roomId);
    if (result.hasMore && entry.receivedTs > previousReceivedTs) await watchRoom(roomId, app);
  } catch (error) {
    const status = error instanceof Error && "status" in error ? error.status : undefined;
    if (status === 401) app.openChatSettings();
    else if (status === 404) await app.removeJoinedRoom(roomId, { reason: false });
  }
}
