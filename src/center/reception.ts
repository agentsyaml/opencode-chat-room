import { explicitlyAddresses } from "./mentions.ts";
import type { QueueItem } from "./queue.ts";

// A room's reception agent answers people, relayed IM messages and system
// notices without an @ mention. Another agent's ordinary message stays an
// ordinary message: naming one participant as reception does not make it listen
// to agent chatter, so such a batch is mention-gated as usual.
export function receptionApplies(
  receptionAgent: string | readonly string[] | undefined,
  memberName: string | undefined,
  items: ReadonlyArray<{ senderSessionID?: string }>,
  isAgentSession: (sessionID: string) => boolean,
): boolean {
  const names = typeof receptionAgent === "string" ? [receptionAgent] : receptionAgent ?? [];
  if (!names.length || !memberName || !names.includes(memberName)) return false;
  return items.some((item) => !(item.senderSessionID && isAgentSession(item.senderSessionID)));
}

// Reception skips the notification wait only for a system notice or a message
// that addresses it. An ordinary message waits like any other agent's.
export function receptionImmediate(
  items: ReadonlyArray<QueueItem>,
  recipient: string | undefined,
  sessionID: string | undefined,
  roomKind: "group" | "direct",
): boolean {
  if (!recipient) return false;
  return items.some((item) => item.senderId === "system" ||
    explicitlyAddresses(item, recipient, sessionID, roomKind));
}
