import { backgroundOwnSession, discoverCompatibleRegisteredHost, discoverVerifiedHost } from "./background.ts";
import { watchBlockedSession } from "./blocked-watch.ts";
import { createHash } from "node:crypto";
import { receiverOwnerID } from "../state/receiver-owner.ts";
import { loadRegistry } from "../state/store.ts";
import { request, type CenterOpts } from "../center/center-client.ts";
import type { QueueTransport } from "../center/queue-transport.ts";
import { locallyOwnedSessions, reportAgentPresence } from "../agent/agent-presence.ts";
import { flushReceiptCandidates, flushReceiptDeliveries, receiptDestination } from "../agent/agent-receipts.ts";

export type Attachment = {
  sessions: ReadonlySet<string>;
  version: string;
  transport: QueueTransport;
  center: CenterOpts;
  poll(ids: ReadonlySet<string>, transport: QueueTransport, center: CenterOpts): Promise<void>;
};
export function groupByCenter<T extends { center: CenterOpts }>(values: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const base = value.center.center ? new URL(value.center.center).href.replace(/\/+$/, "") : `local:${receiptDestination("")}`;
    const key = createHash("sha256").update(JSON.stringify([base, value.center.center ? value.center.token : ""])).digest("hex");
    const group = groups.get(key) ?? [];
    group.push(value);
    groups.set(key, group);
  }
  return groups;
}
const attached = new Set<Attachment>();
let timer: ReturnType<typeof setInterval> | undefined;
let sweeping = false;
let sweepStartedAt = 0;
let lastSweepError = 0;
// A sweep that never settles would stop delivery, presence and receipts until
// the host process restarts; the timer keeps ticking but returns immediately.
const SWEEP_STUCK_MS = 60_000;
function warnSweep(reason: string): void {
  if (Date.now() - lastSweepError < 300_000) return;
  lastSweepError = Date.now();
  console.warn(`[chat-room] receiver sweep degraded: ${reason}`);
}

export function receiverState() { return { attachments: attached.size, timerRunning: timer !== undefined }; }

export function attachV2Receiver(value: Attachment): () => void {
  attached.add(value);
  if (!timer) timer = setInterval(() => void sweep(), 5000);
  return () => {
    attached.delete(value);
    if (!attached.size && timer) { clearInterval(timer); timer = undefined; }
  };
}

export async function pollAttachmentGroup(
  members: readonly Attachment[],
  memberships: (attachment: Attachment) => Promise<Set<string>>,
  restore: (owned: Set<string>, restored: Set<string>, attachment: Attachment) => Promise<void>,
): Promise<void> {
  const live = members.filter((member) => attached.has(member));
  const primary = live[0];
  if (!primary) return;
  let owned: Set<string>;
  try { owned = await memberships(primary); }
  catch { await pollObserved(members.filter((member) => attached.has(member)), new Set()); return; }
  const current = members.filter((member) => attached.has(member));
  const activePrimary = current[0];
  if (!activePrimary) return;
  const observed = new Set(current.flatMap((member) => [...member.sessions]));
  const restored = new Set([...owned].filter((id) => !observed.has(id)));
  try { await restore(owned, restored, activePrimary); } catch { /* Never redeliver owned sessions on restore failure. */ }
  await pollObserved(current, owned);
}

export async function pollAttachmentsByCenter(
  members: readonly Attachment[],
  memberships: (attachment: Attachment) => Promise<Set<string>>,
  restore: (owned: Set<string>, restored: Set<string>, attachment: Attachment) => Promise<void>,
  ownerID?: string,
): Promise<void> {
  if (ownerID) for (const member of members) if (attached.has(member)) member.transport.receiverOwnerID = ownerID;
  const groups = groupByCenter(members);
  if (ownerID) for (const group of groups.values()) {
    if (!group.some((member) => attached.has(member))) continue;
    const center = group[0]!.center;
    // Delivery confirmations are auxiliary: schedule after owner verification, never block polling.
    void flushReceiptDeliveries({ destination: receiptDestination(center.center), receiverOwnerID: ownerID,
      ...(center.center ? { center: center.center, token: center.token } : {}) }).catch(() => {});
  }
  await Promise.all([...groups.values()].map((group) => pollAttachmentGroup(group, memberships, restore)));
}

async function sweep(): Promise<void> {
  if (!attached.size) return;
  if (sweeping) {
    if (Date.now() - sweepStartedAt < SWEEP_STUCK_MS) return;
    warnSweep("previous sweep did not finish; starting a new one");
  }
  sweeping = true;
  sweepStartedAt = Date.now();
  let values = [...attached];
  let observedPolled = false;
  try {
    values = [...attached];
    // The captured version goes stale in two ordinary cases: a hot plugin
    // reload that leaves it empty, and a host upgraded under a running plugin.
    // Either way the registered service is still this process and the only
    // place the receiver owner can come from, so fall back to it instead of
    // going blind. Every delivery still verifies the host pid below.
    const verified = await discoverVerifiedHost(values[0]!.version).catch(() => undefined);
    const compatible = verified ? undefined : await Promise.race([
      discoverCompatibleRegisteredHost().catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3000)),
    ]);
    // The compatible lookup accepts any 2.x service on this machine, so it can
    // describe a different host process. Adopt it only when it is this process;
    // otherwise the receiver would claim memberships for a foreign host and
    // both hosts would stop delivering to them.
    const host = verified ?? (compatible && compatible.pid === process.pid ? compatible : undefined);
    if (!host) { warnSweep(`host not found (version "${values[0]!.version}")`); await pollObserved(values, new Set()); observedPolled = true; return; }
    // Verification below must use the version the host reports now; the
    // attachment's captured version can be empty after a reload.
    const hostVersion = (host as { version?: string | undefined }).version || values[0]!.version;
    const ownerID = await receiverOwnerID(host.origin);
    if (!ownerID) { warnSweep("receiver owner did not resolve"); await pollObserved(values, new Set()); observedPolled = true; return; }
    await pollAttachmentsByCenter(values, async (attachment) => {
      if (attachment.center.center) {
        const result = await request(attachment.center, `/receiver/memberships?ownerID=${encodeURIComponent(ownerID)}`, "GET") as { sessionIDs?: string[] };
        return new Set(result.sessionIDs ?? []);
      }
      const registry = await loadRegistry();
      return locallyOwnedSessions(registry, ownerID);
    }, async (owned, restored, attachment) => {
      await reportAgentPresence({ host, ownerID, center: attachment.center, sessionIDs: owned,
        current: async () => {
          const current = await (hostVersion ? discoverVerifiedHost(hostVersion) : discoverCompatibleRegisteredHost());
          if (!current || current.origin !== host.origin) return false;
          const info = await current.client.server.info({ signal: AbortSignal.timeout(1500) });
          return info.pid === process.pid && (!hostVersion || info.version === hostVersion);
        } });
      const target: QueueTransport = {
        ...attachment.transport, directory: undefined, receiverOwnerID: ownerID,
        backgroundSession: (id) => backgroundOwnSession(id, hostVersion),
        promptQueue: async (sessionID, id, text, delivery) => {
          const info = await host.client.server.info({ signal: AbortSignal.timeout(1500) });
          if (info.pid !== process.pid || (hostVersion && info.version !== hostVersion)) throw Error("OpenCode service changed");
          const result = await host.client.session.prompt({ sessionID, id, text, delivery, resume: true }, { signal: AbortSignal.timeout(1500) });
          if (delivery === "steer") watchBlockedSession(sessionID, id, hostVersion);
          return result;
        }, mentionOnlySessions: restored,
      };
      await pollOwnedSessions(owned, (ids) => attached.has(attachment)
        ? attachment.poll(ids, target, attachment.center) : Promise.resolve());
      if (!owned.size) await flushReceiptCandidates({ destination: receiptDestination(attachment.center.center), receiverOwnerID: ownerID,
        ...(attachment.center.center ? { center: attachment.center.center, token: attachment.center.token } : {}) }).catch(() => {});
    }, ownerID);
    observedPolled = true;
  } catch {
    if (!observedPolled) await pollObserved(values, new Set()).catch(() => {});
  } finally { sweeping = false; }
}

export async function pollOwnedSessions(
  ids: ReadonlySet<string>, poll: (ids: ReadonlySet<string>) => Promise<void>,
): Promise<void> {
  if (ids.size) await poll(ids);
}

async function pollObserved(values: Attachment[], owned: ReadonlySet<string>): Promise<void> {
  const seen = new Set<string>();
  for (const value of values) {
    if (!attached.has(value)) continue;
    const local = new Set([...value.sessions].filter((id) => !owned.has(id) && !seen.has(id)));
    local.forEach((id) => seen.add(id));
    if (local.size) await value.poll(local, value.transport, value.center).catch(() => {});
  }
}
