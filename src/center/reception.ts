// A room's reception agent answers people, relayed IM messages and system
// notices without an @ mention. Another agent's ordinary message stays an
// ordinary message: naming one participant as reception does not make it listen
// to agent chatter, so such a batch is mention-gated as usual.
export function receptionApplies(
  receptionAgent: string | undefined,
  memberName: string | undefined,
  items: ReadonlyArray<{ senderSessionID?: string }>,
  isAgentSession: (sessionID: string) => boolean,
): boolean {
  if (!receptionAgent || !memberName || memberName !== receptionAgent) return false;
  return items.some((item) => !(item.senderSessionID && isAgentSession(item.senderSessionID)));
}
