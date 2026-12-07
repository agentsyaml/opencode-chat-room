// ponytail: library surface — the room domain model; server and host plugins
// are separate entry points
export { default as RoomService, RoomError } from "./rooms/room-service.ts";
export type {
  Message,
  Participant,
  Room,
  RoomErrorCode,
} from "./rooms/room-service.ts";
