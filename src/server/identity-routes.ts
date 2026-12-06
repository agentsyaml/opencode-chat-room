// Identity enrolment and login. A client generates a P-256 key, enrols the
// public half, then signs one server nonce to receive a short-lived ticket.
import { randomBytes } from "node:crypto";
import {
  acceptsSignature,
  consumeChallenge,
  createChallenge,
  createIdentity,
  identityPayload,
  identityPublicKey,
  issueTicket,
  keyIdOf,
  readIdentity,
} from "../state/identities.ts";
import { databasePath } from "../state/store.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const IDENTITY_ID = /^idn_[A-Za-z0-9-]{10,64}$/;

async function objectBody(req: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export async function identityRoutes(req: Request, url: URL): Promise<Response | undefined> {
  if (!url.pathname.startsWith("/identities")) return undefined;
  const file = databasePath();

  if (url.pathname === "/identities") {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const body = await objectBody(req);
    const publicKey = typeof body?.publicKey === "string" ? body.publicKey.trim() : "";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!publicKey || publicKey.length > 200) return json({ error: "publicKey must be a base64url SPKI key" }, 400);
    if (!name || name.length > 64) return json({ error: "name must be 1-64 characters" }, 400);
    try {
      keyIdOf(publicKey);
    } catch {
      return json({ error: "publicKey must be an ECDSA P-256 SPKI key" }, 400);
    }
    try {
      const identity = await createIdentity(file, { publicKey, name });
      return json({ identity: { id: identity.id, keyId: identity.keyId, name: identity.name } }, 201);
    } catch {
      return json({ error: "this key is already enrolled" }, 409);
    }
  }

  const challenge = url.pathname.match(/^\/identities\/([^/]+)\/challenge$/);
  if (challenge) {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const id = decodeIdentity(challenge[1]!);
    if (!id) return json({ error: "identity not found" }, 404);
    if (!(await readIdentity(file, id))) return json({ error: "identity not found" }, 404);
    const nonce = randomBytesHex();
    const expiresAt = await createChallenge(file, id, nonce);
    return json({ nonce, expiresAt });
  }

  const verify = url.pathname.match(/^\/identities\/([^/]+)\/verify$/);
  if (verify) {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const id = decodeIdentity(verify[1]!);
    if (!id) return json({ error: "identity not found" }, 404);
    const body = await objectBody(req);
    const nonce = typeof body?.nonce === "string" ? body.nonce.trim() : "";
    const signature = typeof body?.signature === "string" ? body.signature.trim() : "";
    const origin = req.headers.get("origin")?.trim() ?? "";
    const sessionID = typeof body?.sessionID === "string" ? body.sessionID.trim() : "";
    if (!nonce || nonce.length > 128 || !signature || !sessionID || sessionID.length > 128) {
      return json({ error: "nonce, signature and sessionID are required" }, 400);
    }
    const identity = await readIdentity(file, id);
    const publicKey = await identityPublicKey(file, id);
    if (!identity || !publicKey) return json({ error: "identity not found" }, 404);
    if (!acceptsSignature(publicKey, identityPayload(nonce, origin, sessionID), signature)) {
      return json({ error: "signature does not match the challenged key" }, 401);
    }
    if (!(await consumeChallenge(file, id, nonce))) {
      return json({ error: "challenge is expired or already used" }, 409);
    }
    return json(issueTicket(identity, sessionID));
  }

  return json({ error: "not found" }, 404);
}

function decodeIdentity(segment: string): string | undefined {
  try {
    const id = decodeURIComponent(segment);
    return IDENTITY_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function randomBytesHex(): string {
  return randomBytes(32).toString("hex");
}
