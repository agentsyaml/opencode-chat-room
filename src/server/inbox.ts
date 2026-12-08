import { readInboxMessages } from "../state/store.ts";
import type { Message } from "../rooms/room-service.ts";

export type InboxItem = Pick<Message, "id" | "roomId" | "senderId" | "senderSessionID" | "text" | "createdAt" | "ui"> & {
  roomName: string;
  roomKind?: "group" | "direct";
  receptionAgent?: string;
  receptionAgents?: string[];
  answerQuestionExcerpt?: string;
  // Only on the sender's own message in an incremental, room-scoped poll.
  clientMessageID?: string;
};
export type InboxResult = { member: boolean; items: InboxItem[]; queuedTs: Record<string, number>; hasMore: boolean; recallVersion: number; membershipID?: string };

export async function readInbox(sessionID: string, roomFilter: string | null, excludeSelf: boolean, afterTs?: number): Promise<InboxResult> {
  return readInboxMessages(sessionID, roomFilter, excludeSelf, excludeSelf ? 20 : 100, afterTs);
}
