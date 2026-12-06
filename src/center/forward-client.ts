// Manual Channel D forward calls over the center's existing routes. The
// caller's actual session is the only identity; this never selects a target
// itself or claims a queued event was delivered.
import { request, type CenterOpts } from "./center-client.ts";

export type ForwardTarget = { platform: string; account: string; room: string };

// Matches the center's endpoint identifier rule.
const TARGET_IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;

export function isForwardTarget(value: unknown): value is ForwardTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.platform === "string" && TARGET_IDENTIFIER.test(raw.platform)
    && typeof raw.account === "string" && TARGET_IDENTIFIER.test(raw.account)
    && typeof raw.room === "string" && TARGET_IDENTIFIER.test(raw.room);
}

export async function runForwardAction(
  opts: CenterOpts,
  args: { action: string; roomId?: string; messageId?: string; target?: unknown; origin?: unknown },
  sessionID: string,
): Promise<string> {
  if (!args.roomId) {
    return "error: roomId is required; use a room UUID from the room list, not the room name";
  }
  const root = `/rooms/${encodeURIComponent(args.roomId)}`;
  if (args.action === "forward_targets") {
    const result = await request(opts, `${root}/forward-targets?sessionID=${encodeURIComponent(sessionID)}`, "GET");
    return JSON.stringify({ targets: Array.isArray(result.targets) ? result.targets : [] });
  }
  if (!args.messageId) {
    return "error: messageId is required; use the full message ID returned by send or poll";
  }
  // An origin is the id of the relayed message being answered: the server finds
  // the chat from its own record, so the caller never names platform/account/room.
  const origin = typeof args.origin === "string" && args.origin.trim() ? args.origin.trim() : undefined;
  if (!origin && !isForwardTarget(args.target)) {
    return "error: pass origin (the relayed message id) or one target from forward_targets";
  }
  const result = await request(opts, `${root}/forward`, "POST", {
    sessionID,
    messageId: args.messageId,
    ...(origin ? { origin } : { target: args.target }),
  });
  // 2xx means queued only; a missing eventId is not a confirmed queue.
  if (typeof result.eventId !== "string" || !result.eventId) {
    return "error: forward request was not queued";
  }
  return JSON.stringify({ status: "queued", eventId: result.eventId });
}
