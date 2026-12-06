import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { identityPayload } from "../state/identities.ts";

const root = mkdtempSync(path.join(tmpdir(), "chat-room-identities-"));
const previous = process.env.CHAT_ROOM_STATE_DIR;
process.env.CHAT_ROOM_STATE_DIR = root;

const { identityRoutes } = await import("../server/identity-routes.ts");
const { roomActionRoutes } = await import("../server/routes/room-actions.ts");
const { openStateDatabase } = await import("../state/sqlite-database.ts");
const store = await import("../state/store.ts");

afterAll(() => {
  if (previous === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    sign: (payload: string) => sign("sha256", Buffer.from(payload), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  };
}

async function call(method: string, pathname: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = (await identityRoutes(
    new Request(`http://chat.invalid${pathname}`, {
      method,
      headers: { "content-type": "application/json", origin: "http://chat.invalid" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    new URL(`http://chat.invalid${pathname}`),
  ))!;
  return { status: response.status, body: await response.json() };
}

test("enrol, challenge and verify issue one ticket", async () => {
  const key = keypair();
  const enrolled = await call("POST", "/identities", { publicKey: key.publicKey, name: "Tallinn" });
  expect(enrolled.status).toBe(201);
  const id = enrolled.body.identity.id as string;
  expect(id.startsWith("idn_")).toBe(true);

  const again = await call("POST", "/identities", { publicKey: key.publicKey, name: "Other" });
  expect(again.status).toBe(409);

  const challenge = await call("POST", `/identities/${id}/challenge`);
  expect(challenge.status).toBe(200);
  const nonce = challenge.body.nonce as string;
  const payload = identityPayload(nonce, "http://chat.invalid", "s-1");

  const bad = await call("POST", `/identities/${id}/verify`, {
    nonce, sessionID: "s-1", signature: key.sign("wrong payload"),
  });
  expect(bad.status).toBe(401);

  const noSession = await call("POST", `/identities/${id}/verify`, {
    nonce, signature: key.sign(identityPayload(nonce, "http://chat.invalid", "")),
  });
  expect(noSession.status).toBe(400);

  const verified = await call("POST", `/identities/${id}/verify`, {
    nonce, sessionID: "s-1", signature: key.sign(payload),
  });
  expect(verified.status).toBe(200);
  expect(typeof verified.body.ticket).toBe("string");

  const replay = await call("POST", `/identities/${id}/verify`, {
    nonce, sessionID: "s-1", signature: key.sign(payload),
  });
  expect(replay.status).toBe(409);
});

test("a signature made for another origin is rejected", async () => {
  const key = keypair();
  const enrolled = await call("POST", "/identities", { publicKey: key.publicKey, name: "Origin" });
  const id = enrolled.body.identity.id as string;
  const challenge = await call("POST", `/identities/${id}/challenge`);
  const nonce = challenge.body.nonce as string;
  const response = (await identityRoutes(
    new Request(`http://chat.invalid/identities/${id}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://other.invalid" },
      body: JSON.stringify({
        nonce, sessionID: "s-1",
        signature: key.sign(identityPayload(nonce, "http://chat.invalid", "s-1")),
      }),
    }),
    new URL(`http://chat.invalid/identities/${id}/verify`),
  ))!;
  expect(response.status).toBe(401);
});

test("a verified ticket binds the identity to the join", async () => {
  const key = keypair();
  const enrolled = await call("POST", "/identities", { publicKey: key.publicKey, name: "Bound" });
  const id = enrolled.body.identity.id as string;
  const challenge = await call("POST", `/identities/${id}/challenge`);
  const nonce = challenge.body.nonce as string;
  const verified = await call("POST", `/identities/${id}/verify`, {
    nonce, sessionID: "s-identity", signature: key.sign(identityPayload(nonce, "http://chat.invalid", "s-identity")),
  });
  const ticket = verified.body.ticket as string;

  const roomId = await store.writeState((service) => service.createRoom("Identity room", "Owner").id);
  const response = (await roomActionRoutes(
    new Request(`http://chat.invalid/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://chat.invalid" },
      body: JSON.stringify({ sessionID: "s-identity", participantId: "Bound", participantName: "Bound", identityTicket: ticket }),
    }),
    new URL(`http://chat.invalid/rooms/${roomId}/join`),
    "http://chat.invalid",
  ))!;
  expect(response.status).toBe(201);
  const registry = await store.loadRegistry();
  expect(registry[roomId]?.["s-identity"]?.identityID).toBe(id);

  // The ticket is bound to s-identity; another session cannot replay it.
  const wrongSession = await roomActionRoutes(
    new Request(`http://chat.invalid/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://chat.invalid" },
      body: JSON.stringify({ sessionID: "s-other", participantId: "Other", participantName: "Other", identityTicket: ticket }),
    }),
    new URL(`http://chat.invalid/rooms/${roomId}/join`),
    "http://chat.invalid",
  );
  expect(wrongSession!.status).toBe(403);

  // An already bound session cannot be rebound to a second key.
  const other = keypair();
  const otherEnrolled = await call("POST", "/identities", { publicKey: other.publicKey, name: "Other" });
  const otherChallenge = await call("POST", `/identities/${otherEnrolled.body.identity.id}/challenge`);
  const otherNonce = otherChallenge.body.nonce as string;
  const otherVerified = await call("POST", `/identities/${otherEnrolled.body.identity.id}/verify`, {
    nonce: otherNonce, sessionID: "s-identity",
    signature: other.sign(identityPayload(otherNonce, "http://chat.invalid", "s-identity")),
  });
  const swap = await roomActionRoutes(
    new Request(`http://chat.invalid/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://chat.invalid" },
      body: JSON.stringify({ sessionID: "s-identity", participantId: "Bound", participantName: "Bound", identityTicket: otherVerified.body.ticket }),
    }),
    new URL(`http://chat.invalid/rooms/${roomId}/join`),
    "http://chat.invalid",
  );
  expect(swap!.status).toBe(403);

  // Re-joining without a ticket keeps the binding already recorded.
  const rejoin = await roomActionRoutes(
    new Request(`http://chat.invalid/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://chat.invalid" },
      body: JSON.stringify({ sessionID: "s-identity", participantId: "Bound", participantName: "Bound" }),
    }),
    new URL(`http://chat.invalid/rooms/${roomId}/join`),
    "http://chat.invalid",
  );
  expect(rejoin!.status).toBe(201);
  expect((await store.loadRegistry())[roomId]?.["s-identity"]?.identityID).toBe(id);
});

test("rejects a key that is not ECDSA and an unknown identity", async () => {
  const unsupported = await call("POST", "/identities", { publicKey: "AAAA", name: "x" });
  expect(unsupported.status).toBe(400);
  const missing = await call("POST", "/identities/idn_missing0000x/challenge");
  expect(missing.status).toBe(404);
});

test("a new challenge sweeps expired nonces", async () => {
  const key = keypair();
  const enrolled = await call("POST", "/identities", { publicKey: key.publicKey, name: "Sweeper" });
  const id = enrolled.body.identity.id as string;
  const stale = await call("POST", `/identities/${id}/challenge`);
  expect(stale.status).toBe(200);
  // Same connection the identity store uses, so the sweep sees this identity.
  const db = await openStateDatabase(store.databasePath());
  db.query("UPDATE identity_challenges SET expires_at = ? WHERE nonce = ?").run(Date.now() - 60_000, stale.body.nonce);
  expect((await call("POST", `/identities/${id}/challenge`)).status).toBe(200);
  const row = db.query("SELECT COUNT(*) AS count FROM identity_challenges WHERE expires_at < ?").get(Date.now()) as {
    count: number;
  };
  expect(Number(row.count)).toBe(0);
});
