// ECC identities: a client proves control of a P-256 key once, then presents a
// short-lived ticket. There is no password and no per-server key reuse.
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";
import { openStateDatabase } from "./sqlite-database.ts";

export type Identity = {
  id: string;
  keyId: string;
  name: string;
  createdAt: number;
  revokedAt: number | null;
};

const TICKET_TTL_MS = 15 * 60_000;
const MAX_TICKETS = 500;

type Ticket = { identityId: string; sessionId: string; expiresAt: number };
const tickets = new Map<string, Ticket>();

async function ensureTables(file: string): Promise<void> {
  const db = await openStateDatabase(file);
  db.exec(`CREATE TABLE IF NOT EXISTS identities (
    id TEXT PRIMARY KEY,
    key_id TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS identity_challenges (
    nonce TEXT PRIMARY KEY,
    identity_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  )`);
}

function rowIdentity(row: Record<string, unknown>): Identity {
  return {
    id: String(row.id),
    keyId: String(row.key_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
  };
}

/** Import a base64url SPKI key so an unusable key fails at enrolment, not at
 * the first login attempt. Throws when the key is not ECDSA. */
export function keyIdOf(publicKey: string): string {
  const der = Buffer.from(publicKey, "base64url");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ec") throw new Error("publicKey must be an ECDSA key");
  return createHash("sha256").update(der).digest("base64url").slice(0, 32);
}

export async function createIdentity(
  file: string,
  input: { publicKey: string; name: string },
): Promise<Identity> {
  await ensureTables(file);
  const keyId = keyIdOf(input.publicKey);
  const id = `idn_${randomUUID()}`;
  const createdAt = Date.now();
  const db = await openStateDatabase(file);
  db.query("INSERT INTO identities (id, key_id, public_key, name, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, keyId, input.publicKey, input.name, createdAt);
  return { id, keyId, name: input.name, createdAt, revokedAt: null };
}

export async function readIdentity(file: string, id: string): Promise<Identity | undefined> {
  await ensureTables(file);
  const db = await openStateDatabase(file);
  const row = db.query("SELECT * FROM identities WHERE id = ?").get(id) as Record<string, unknown> | null;
  return row && row.revoked_at === null ? rowIdentity(row) : undefined;
}

export async function identityPublicKey(file: string, id: string): Promise<string | undefined> {
  await ensureTables(file);
  const db = await openStateDatabase(file);
  const row = db.query("SELECT public_key FROM identities WHERE id = ? AND revoked_at IS NULL").get(id) as
    | { public_key: string }
    | null;
  return row?.public_key;
}

export async function createChallenge(file: string, identityId: string, nonce: string): Promise<number> {
  await ensureTables(file);
  const now = Date.now();
  const expiresAt = now + 60_000;
  const db = await openStateDatabase(file);
  // Used and expired nonces never get deleted otherwise; sweep them here so the
  // table cannot grow without bound.
  db.query("DELETE FROM identity_challenges WHERE expires_at < ?").run(now);
  db.query("INSERT INTO identity_challenges (nonce, identity_id, expires_at) VALUES (?, ?, ?)")
    .run(nonce, identityId, expiresAt);
  return expiresAt;
}

/** Consume a challenge exactly once; expired or reused nonces return false. */
export async function consumeChallenge(file: string, identityId: string, nonce: string): Promise<boolean> {
  await ensureTables(file);
  const db = await openStateDatabase(file);
  const result = db.query(
    "UPDATE identity_challenges SET used_at = ? WHERE nonce = ? AND identity_id = ? AND used_at IS NULL AND expires_at >= ?",
  ).run(Date.now(), nonce, identityId, Date.now());
  return result.changes === 1;
}

/** The exact string a client signs. The origin stops a challenge replayed on
 * another deployment of the same code; the session stops a ticket minted here
 * from binding a different participant session. */
export function identityPayload(nonce: string, origin: string, sessionId: string): string {
  return `chat-room-identity:v1\n${nonce}\n${origin}\n${sessionId}`;
}

export function acceptsSignature(publicKey: string, payload: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec") return false;
    // WebCrypto and Node both produce IEEE P1363 (raw r||s); accept exactly that.
    return verifySignature("sha256", Buffer.from(payload), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

export function issueTicket(identity: Identity, sessionId: string): { ticket: string; expiresAt: number } {
  const ticket = randomUUID();
  if (tickets.size >= MAX_TICKETS) {
    const oldest = tickets.keys().next();
    if (!oldest.done) tickets.delete(oldest.value);
  }
  const expiresAt = Date.now() + TICKET_TTL_MS;
  tickets.set(ticket, { identityId: identity.id, sessionId, expiresAt });
  return { ticket, expiresAt };
}

export function readTicket(ticket: string): { identityId: string; sessionId: string } | undefined {
  const found = tickets.get(ticket);
  if (!found || found.expiresAt < Date.now()) {
    if (found) tickets.delete(ticket);
    return undefined;
  }
  return { identityId: found.identityId, sessionId: found.sessionId };
}
