// A message that is still queued after two minutes means the turn is blocked (a
// hung tool or command). Move that work to the background so the waiting message
// can be answered. Best effort: an idle or unsupported host is fine.
import { backgroundOwnSession, sessionInboxIDs } from "./background.ts";

export const BLOCKED_AFTER_MS = 2 * 60_000;
const MAX_WATCHED = 100;
const watched = new Map<string, ReturnType<typeof setTimeout>>();

export type WatchDeps = {
  inbox: (sessionID: string, version: string) => Promise<Set<string> | undefined>;
  background: (sessionID: string, version: string) => Promise<{ status: string } | undefined>;
};

/** Background the session only when that admission is still queued. */
export async function backgroundIfStillQueued(
  sessionID: string,
  admissionID: string,
  version: string,
  deps: WatchDeps = { inbox: sessionInboxIDs, background: backgroundOwnSession },
): Promise<boolean> {
  const pending = await deps.inbox(sessionID, version);
  if (!pending?.has(admissionID)) return false;
  // A host that refused the call did not background anything; report that so
  // the caller does not treat a no-op as success.
  const result = await deps.background(sessionID, version);
  return result?.status === "done";
}

function forget(key: string): void {
  const timer = watched.get(key);
  if (timer) clearTimeout(timer);
  watched.delete(key);
}

export function watchBlockedSession(
  sessionID: string,
  admissionID: string,
  version: string,
  deps?: WatchDeps,
  delayMs = BLOCKED_AFTER_MS,
): void {
  if (!version || !admissionID) return;
  const key = `${sessionID}:${admissionID}`;
  if (watched.has(key)) return;
  if (watched.size >= MAX_WATCHED) {
    const oldest = watched.keys().next();
    if (!oldest.done) forget(oldest.value);
  }
  const timer = setTimeout(() => {
    watched.delete(key);
    void backgroundIfStillQueued(sessionID, admissionID, version, deps).catch(() => {});
  }, delayMs);
  timer.unref?.();
  watched.set(key, timer);
}
