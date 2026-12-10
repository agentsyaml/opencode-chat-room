// Channel send policy: who in a room may send to which external account, and
// why a send is refused. This is room state, not transport, so it stays in the
// server when the relay host moves behind a channel plugin.
import { databasePath } from "../state/store.ts";
import { openStateDatabase } from "../state/sqlite-state.ts";

/** Registry + participant join: a stale registry row after a kick is not a member. */
export async function memberName(roomId: string, sessionID: string): Promise<string | undefined> {
  const db = await openStateDatabase(databasePath());
  const row = db.query(
    `SELECT g.name FROM registry g
     JOIN rooms r ON r.id = g.room_id
     JOIN participants p ON p.room_id = g.room_id
       AND p.id = CASE WHEN r.kind = 'direct' THEN g.session_id ELSE g.name END
     WHERE g.room_id = ? AND g.session_id = ?`,
  ).get(roomId, sessionID) as { name: string } | null;
  return row?.name;
}

export type ChannelPolicy = {
  policy: "all" | "reception";
  agents: string[];
  accounts: Record<string, string[]>;
};

export async function readChannelPolicy(roomId: string): Promise<ChannelPolicy | undefined> {
  const db = await openStateDatabase(databasePath());
  const row = db.query(
    "SELECT reception_agent, reception_agents, channel_send_policy, channel_agent_accounts FROM rooms WHERE id=?",
  ).get(roomId) as {
    reception_agent: string | null;
    reception_agents: string | null;
    channel_send_policy: string | null;
    channel_agent_accounts: string | null;
  } | null;
  if (!row) return undefined;
  const legacy = row.reception_agent ? [String(row.reception_agent)] : [];
  return {
    policy: row.channel_send_policy === "reception" ? "reception" : "all",
    agents: parseNames(row.reception_agents) ?? legacy,
    accounts: parseAccounts(row.channel_agent_accounts),
  };
}

// A corrupted column must not take the room's channel sends down with it: this
// is read on every send. The two columns degrade differently on purpose.
// `reception_agents` falls back to the legacy single-agent column, which is the
// value that room had before a multi-agent list existed - the same authority,
// not a wider one. `channel_agent_accounts` cannot inherit anything: a missing
// list means no account is ticked, so reception sends are refused, never
// allowed.
function parseNames(text: string | null): string[] | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : undefined;
  } catch {
    // Unreadable is treated as absent, so the room's legacy agent still applies.
    return undefined;
  }
}

function parseAccounts(text: string | null): Record<string, string[]> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const accounts: Record<string, string[]> = {};
    for (const [name, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(list)) accounts[name] = list.filter((key): key is string => typeof key === "string");
    }
    return accounts;
  } catch {
    // Unreadable means no account is ticked, so reception sends are refused.
    return {};
  }
}

/** Members that may send to this exact account key; empty means nobody can. */
export function channelSenders(policy: ChannelPolicy, key: string): string[] {
  if (policy.policy === "reception") return policy.agents.filter((name) => (policy.accounts[name] ?? []).includes(key));
  return policy.agents;
}

/** Why this member may not send to this target, with enough detail to act on it. */
export async function channelSendDenial(
  roomId: string,
  sessionID: string,
  target: { platform: string; account: string },
): Promise<{ error: string; hint: string; account: string; allowedMembers: string[] } | undefined> {
  const policy = await readChannelPolicy(roomId);
  if (!policy || policy.policy === "all") return undefined;
  const name = await memberName(roomId, sessionID);
  const key = `${target.platform}/${target.account}`;
  const allowed = channelSenders(policy, key);
  if (name && allowed.includes(name)) return undefined;
  const who = allowed.length
    ? `Only ${allowed.join(", ")} can send to ${key}.`
    : `Nobody in this room can send to ${key} yet.`;
  const next = name && policy.agents.includes(name)
    ? `Ask a room administrator to tick ${key} for you in the room's reception settings.`
    : "Ask a room administrator to make you a reception agent with this channel account, or to allow every member to send.";
  return {
    error: `only reception agents may send to channels in this room; ${key} is not one of yours`,
    hint: `${who} ${next}`,
    account: key,
    allowedMembers: allowed,
  };
}

