import { request } from "../center/center-client.ts";
import { receptionAgentNames, type Room } from "../protocol/room.ts";
import { isReceptionSession } from "../state/store.ts";
import type { V2Runtime } from "./v2-plugin.ts";
import { backgroundResult, type QueueTransport } from "../center/queue-transport.ts";

export function receptionWatch(
  eligible: (sessionID: string) => Promise<boolean>,
  background: NonNullable<QueueTransport["backgroundSession"]>,
  poll?: (sessionID: string) => Promise<void>,
) {
  type Run = { deadline: ReturnType<typeof setTimeout>; check?: ReturnType<typeof setTimeout> };
  const pending = new Map<string, Run>();
  const checking = new Set<string>();
  function finish(sessionID: string, id: string) {
    const key = `${sessionID}:${id}`;
    const run = pending.get(key);
    if (!run) return;
    clearTimeout(run.deadline);
    clearTimeout(run.check);
    pending.delete(key);
  }
  return {
    start(sessionID: string, id: string) {
      const key = `${sessionID}:${id}`;
      if (pending.has(key)) return;
      // Reserve two seconds of the ten-second ceiling for membership and host RPCs.
      const timer = setTimeout(async () => {
        try {
          if (!await eligible(sessionID) || pending.get(key) !== run) return;
          const result = backgroundResult(await background(sessionID));
          if (result.status !== "done") console.warn(`[chat-room] reception background ${result.status}: ${result.reason}`);
        } catch {
          console.warn("[chat-room] reception check or background request failed");
        } finally {
          if (pending.get(key) === run) finish(sessionID, id);
        }
      }, 8000);
      timer.unref?.();
      const run: Run = { deadline: timer };
      pending.set(key, run);
      // While a reception tool blocks, do not wait for the five-second global sweep.
      if (!poll) return;
      const check = async (first: boolean) => {
        try {
          if (first && !await eligible(sessionID)) return;
          if (pending.get(key) !== run) return;
          if (!checking.has(sessionID)) {
            checking.add(sessionID);
            try { await poll(sessionID); }
            finally { checking.delete(sessionID); }
          }
          if (pending.get(key) === run) run.check = setTimeout(() => void check(false), 500);
        } catch {
          // The normal receiver and independent deadline remain active.
        }
      };
      run.check = setTimeout(() => void check(true), 500);
      run.check.unref?.();
    },
    finish,
    dispose() {
      for (const run of pending.values()) {
        clearTimeout(run.deadline);
        clearTimeout(run.check);
      }
      pending.clear();
    },
  };
}

export async function receptionOf({ center }: V2Runtime, sessionID: string): Promise<boolean> {
  if (!center.center) return isReceptionSession(sessionID);
  const rooms = await request(center, `/rooms?sessionID=${encodeURIComponent(sessionID)}&receptionOnly=1`, "GET");
  if (!Array.isArray(rooms)) return rooms?.reception === true;
  // Older centers ignore receptionOnly. Resolve each joined name from its registry.
  for (const room of rooms as (Room & { joined: boolean })[]) {
    const names = receptionAgentNames(room);
    if (!room.joined || !names.length) continue;
    const registry = await request(center, `/rooms/${encodeURIComponent(room.id)}/registry`, "GET") as Record<string, { name: string }>;
    const member = registry[sessionID];
    if (member && names.includes(member.name)) return true;
  }
  return false;
}
