// A steer that is still queued 30 s later means the turn is blocked (a long
// tool, a stalled command). Move that work to the background so the session can
// answer the waiting message. Best effort: an idle or unsupported host is fine.
import { backgroundOwnSession, sessionInboxIDs } from "./background.ts";

export const BLOCKED_AFTER_MS = 30_000;
// One backgrounding per session per window: a long legitimate tool run must not
// detach the same session for every message that arrives while it works.
export const BACKGROUND_COOLDOWN_MS = 5 * 60_000;
const MAX_WATCHED = 100;
const watched = new Map<string, ReturnType<typeof setTimeout>>();
const backgroundedAt = new Map<string, number>();

export type WatchDeps = {
  inbox: (sessionID: string, version: string) => Promise<Set<string> | undefined>;
  background: (sessionID: string, version: string) => Promise<unknown>;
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
  await deps.background(sessionID, version);
  return true;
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
    const last = backgroundedAt.get(sessionID) ?? 0;
    if (Date.now() - last < BACKGROUND_COOLDOWN_MS) return;
    void backgroundIfStillQueued(sessionID, admissionID, version, deps).then((done) => {
      if (!done) return;
      if (backgroundedAt.size >= 200) {
        const oldest = backgroundedAt.keys().next();
        if (!oldest.done) backgroundedAt.delete(oldest.value);
      }
      backgroundedAt.set(sessionID, Date.now());
    }).catch(() => {});
  }, BLOCKED_AFTER_MS);
  timer.unref?.();
  watched.set(key, timer);
}
