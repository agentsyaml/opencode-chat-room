// Room domain shapes shared by the service layer, center clients, and tests.
// This module is type-only; the RoomService behavior stays in src/rooms.

import type { UiDocument } from "./ui.ts";

export type Participant = {
  id: string;
  name: string;
  joinedAt: number;
};

export type Message = {
  id: string;
  roomId: string;
  senderId: string;
  senderSessionID?: string;
  text: string;
  createdAt: number;
  isQuestion?: boolean;
  answerToMessageID?: string;
  answeredByMessageID?: string;
  // Soft recall: the original text stays in storage for member reveal, while
  // read paths expose the message as a tombstone.
  recalledAt?: number;
  recalledBy?: string;
  // Optional declarative UI; text stays the fallback every client can show.
  ui?: UiDocument;
};

export type JoinPolicy = "open" | "approval";
export type ChannelSendPolicy = "all" | "reception";

export type Room = {
  id: string;
  name: string;
  description?: string;
  // Absent means "open" so rooms created before approvals existed stay open.
  joinPolicy?: JoinPolicy;
  // One member name that is answered without a mention and without pacing.
  receptionAgent?: string;
  // Several reception agents; the single field above is the legacy form.
  receptionAgents?: string[];
  // "all" (default) lets any member send to a channel; "reception" limits it to
  // the reception agents and their own account lists below.
  channelSendPolicy?: ChannelSendPolicy;
  // Reception agent name → the channel accounts ("platform/account") it may
  // send to. A reception agent missing here may send to nothing.
  channelAgentAccounts?: Record<string, string[]>;
  ownerId: string;
  // Server-issued membership binding for the owner and the explicitly chosen successor.
  // Display names remain the public identity; the membership IDs guard against name reuse.
  ownerMembershipID?: string;
  successorId?: string;
  successorMembershipID?: string;
  // Humans authorized by the owner or another admin; the owner is always an admin.
  adminIds?: string[];
  // Server-issued membership bindings matching adminIds, so a same-name session
  // does not inherit delegation. Missing for legacy rooms; names are the fallback.
  adminMembershipIDs?: string[];
  participants: Map<string, Participant>;
  messages: Message[];
  createdAt: number;
  kind?: "group" | "direct";
  directSessionIDs?: string[];
  directPair?: string;
};
/** The room's reception agents in list form; the legacy single name still counts. */
export function receptionAgentNames(
  room: Pick<Room, "receptionAgent" | "receptionAgents"> | undefined,
): string[] {
  if (!room) return [];
  if (room.receptionAgents?.length) return room.receptionAgents;
  return room.receptionAgent ? [room.receptionAgent] : [];
}

/** Channel account keys a reception agent may send to under the "reception" policy. */
export function channelAccountsFor(
  room: Pick<Room, "channelAgentAccounts"> | undefined,
  agentName: string | undefined,
): string[] {
  if (!room?.channelAgentAccounts || !agentName) return [];
  return room.channelAgentAccounts[agentName] ?? [];
}
