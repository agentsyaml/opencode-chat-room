import { randomUUID } from "node:crypto";
import type { JoinPolicy, Message, Participant, Room } from "../protocol/room.ts";
import type { UiDocument } from "../protocol/ui.ts";

export type { JoinPolicy, Message, Participant, Room };

export type RoomErrorCode =
  | "ROOM_NOT_FOUND"
  | "NOT_JOINED"
  | "EMPTY_MESSAGE"
  | "DIRECT_ROOM_FULL"
  | "NOT_OWNER";

export class RoomError extends Error {
  readonly code: RoomErrorCode;

  constructor(code: RoomErrorCode, message?: string) {
    super(message ?? code);
    this.name = "RoomError";
    this.code = code;
  }
}

export default class RoomService {
  private rooms: Map<string, Room> = new Map();

  // Keep only a working window in memory; SQLite retains the full message history.
  static readonly MAX_MESSAGES = 500;

  hydrate(rooms: Room[]): void {
    for (const room of rooms) {
      // Hydrated message arrays are only the in-memory working window.
      this.trimMessages(room);
      this.rooms.set(room.id, room);
    }
  }

  createRoom(name: string, ownerId: string, joinPolicy?: JoinPolicy): Room {
    const room: Room = {
      id: randomUUID(),
      name,
      ownerId,
      ...(joinPolicy === "approval" ? { joinPolicy } : {}),
      participants: new Map(),
      messages: [],
      createdAt: Date.now(),
    };
    room.participants.set(ownerId, {
      id: ownerId,
      name: ownerId,
      joinedAt: Date.now(),
    });
    this.rooms.set(room.id, room);
    return room;
  }

  createDirectRoom(name: string, ownerId: string, sessions: [string, string]): Room {
    const pair = JSON.stringify([...sessions].sort());
    const existing = [...this.rooms.values()].find((room) => room.directPair === pair);
    if (existing) return existing;
    const room: Room = { id: randomUUID(), name, ownerId, participants: new Map(), messages: [], createdAt: Date.now(), kind: "direct", directSessionIDs: sessions, directPair: pair };
    this.rooms.set(room.id, room);
    return room;
  }

  getRoom(roomId: string): Room {
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new RoomError("ROOM_NOT_FOUND", `room not found: ${roomId}`);
    }
    return room;
  }

  listRooms(): Room[] {
    return [...this.rooms.values()];
  }

  joinRoom(
    roomId: string,
    participant: { id: string; name: string },
  ): Participant {
    const room = this.getRoom(roomId);
    if (room.kind === "direct" && !room.directSessionIDs?.includes(participant.id)) throw new RoomError("DIRECT_ROOM_FULL");
    // ponytail: the same identity from another session is the same member —
    // a second window on the same machine must not be locked out
    const existing = room.participants.get(participant.id);
    if (existing) {
      return existing;
    }
    const member: Participant = {
      id: participant.id,
      name: participant.name,
      joinedAt: Date.now(),
    };
    room.participants.set(member.id, member);
    return member;
  }

  leaveRoom(roomId: string, participantId: string): void {
    const room = this.getRoom(roomId);
    const removed = room.participants.get(participantId);
    if (!room.participants.delete(participantId)) {
      throw new RoomError("NOT_JOINED", `not joined: ${participantId}`);
    }
    // Do not leave a reception agent that names nobody, and drop the channel
    // accounts it was allowed to send to.
    if (removed && ![...room.participants.values()].some((participant) => participant.name === removed.name)) {
      if (room.receptionAgent === removed.name) delete room.receptionAgent;
      if (room.receptionAgents?.includes(removed.name)) {
        const rest = room.receptionAgents.filter((name) => name !== removed.name);
        if (rest.length) room.receptionAgents = rest; else delete room.receptionAgents;
      }
      if (room.channelAgentAccounts && removed.name in room.channelAgentAccounts) {
        const { [removed.name]: _dropped, ...rest } = room.channelAgentAccounts;
        if (Object.keys(rest).length) room.channelAgentAccounts = rest; else delete room.channelAgentAccounts;
      }
    }
  }

  sendMessage(
    roomId: string,
    senderId: string,
    text: string,
    senderSessionID?: string,
    isQuestion = false,
    ui?: UiDocument,
  ): Message {
    const room = this.getRoom(roomId);
    if (!room.participants.has(senderId)) {
      throw new RoomError("NOT_JOINED", `not joined: ${senderId}`);
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      throw new RoomError("EMPTY_MESSAGE", "message text is empty");
    }
    const message: Message = {
      id: randomUUID(),
      roomId,
      senderId,
      ...(senderSessionID ? { senderSessionID } : {}),
      text: trimmed,
      createdAt: Math.max(Date.now(), (room.messages.at(-1)?.createdAt ?? 0) + 1),
      ...(isQuestion ? { isQuestion: true } : {}),
      ...(ui ? { ui } : {}),
    };
    room.messages.push(message);
    this.trimMessages(room);
    return message;
  }

  // ponytail: membership events live in the message stream (senderId
  // "system") so push notifications and the central inbox carry them for free
  addEvent(roomId: string, text: string): Message {
    const room = this.getRoom(roomId);
    const message: Message = {
      id: randomUUID(),
      roomId,
      senderId: "system",
      text,
      createdAt: Math.max(Date.now(), (room.messages.at(-1)?.createdAt ?? 0) + 1),
    };
    room.messages.push(message);
    this.trimMessages(room);
    return message;
  }

  private trimMessages(room: Room): void {
    const overflow = room.messages.length - RoomService.MAX_MESSAGES;
    if (overflow > 0) {
      room.messages.splice(0, overflow);
    }
  }

  getMessages(roomId: string): Message[] {
    return [...this.getRoom(roomId).messages];
  }

  getParticipants(roomId: string): Participant[] {
    return [...this.getRoom(roomId).participants.values()];
  }

  containsParticipant(roomId: string, participantId: string): boolean {
    return this.rooms.get(roomId)?.participants.has(participantId) ?? false;
  }

  deleteRoom(roomId: string): void {
    if (!this.rooms.delete(roomId)) throw new RoomError("ROOM_NOT_FOUND", `room not found: ${roomId}`);
  }
}
