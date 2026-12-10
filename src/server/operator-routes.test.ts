import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (!process.env.CHAT_ROOM_OPERATOR_FIXTURE) {
  test("operator API fixtures use an isolated child server", async () => {
    const child = Bun.spawn([process.execPath, "test", "src/server/operator-routes.test.ts"], {
      env: { ...process.env, CHAT_ROOM_OPERATOR_FIXTURE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`${stdout}${stderr}`);
  });
} else {
const OPERATOR = "o".repeat(43);
const SHARED = "shared-operator-test-token";
const G1 = "11111111-1111-4111-8111-111111111111";
const DIRECT = "22222222-2222-4222-8222-222222222222";
const G2 = "33333333-3333-4333-8333-333333333333";
const G3 = "44444444-4444-4444-8444-444444444444";

const previousStateDir = process.env.CHAT_ROOM_STATE_DIR;
const previousToken = process.env.CHAT_ROOM_SERVER_TOKEN;
const previousDatabaseURL = process.env.CHAT_ROOM_DATABASE_URL;
const stateDir = mkdtempSync(path.join(tmpdir(), "chat-room-operator-"));
const here = mkdtempSync(path.join(tmpdir(), "chat-room-operator-here-"));
process.env.CHAT_ROOM_STATE_DIR = stateDir;
process.env.CHAT_ROOM_SERVER_TOKEN = SHARED;
delete process.env.CHAT_ROOM_DATABASE_URL;
delete process.env.CHATROOM_ALLOW_ADMIN;

let createApp: typeof import("./app.ts").createApp;
let app: (req: Request) => Promise<Response>;
let dbState: typeof import("../state/sqlite-state.ts");
let store: typeof import("../state/store.ts");

beforeAll(async () => {
  mkdirSync(path.join(here, "assets", "chat"), { recursive: true });
  writeFileSync(path.join(here, "system.html"), "<!doctype html><title>Operator</title><form></form>");
  writeFileSync(path.join(here, "assets", "chat", "operator.js"), "console.log('operator');");
  writeFileSync(path.join(here, "operator.css"), "body{color:#000}");

  dbState = await import("../state/sqlite-state.ts");
  store = await import("../state/store.ts");
  await dbState.openStateDatabase(store.databasePath());
  await dbState.withStateTransaction(store.databasePath(), (db) => {
    db.query(`INSERT INTO rooms(id,name,owner_id,created_at,kind,owner_membership_id,successor_name,successor_membership_id,admin_names,admin_membership_ids)
      VALUES(?,?,?,?,?,?,?,?,?,?),(?,?,?,?,?,?,?,?,?,?),(?,?,?,?,?,?,?,?,?,?),(?,?,?,?,?,?,?,?,?,?)`).run(
      G1, "__Test_operator", "Alice", 1, "group", "mem-alice", "Alice", "mem-alice", '["Bob"]', '["mem-bob"]',
      DIRECT, "__Test_direct", "Alice", 2, "direct", "mem-direct-alice", null, null, null, null,
      G2, "__Test_other", "Dana", 3, "group", "mem-dana", null, null, null, null,
      G3, "__Test_ownerless", "", 4, "group", null, null, null, null, null,
    );
    db.query("INSERT INTO participants(room_id,id,name,joined_at) VALUES(?,?,?,?),(?,?,?,?),(?,?,?,?),(?,?,?,?)").run(
      G1, "Alice", "Alice", 1, G1, "Bob", "Bob", 2, G1, "Dave", "Dave", 3, G3, "Eve", "Eve", 1,
    );
    const addMember = (room: string, session: string, name: string, membership: string, extra: { protocol?: string; receiver?: string } = {}) =>
      db.query("INSERT INTO registry(room_id,session_id,server_url,api_prefix,protocol,name,receiver_owner_id,membership_id,host,last_read_ts) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(room, session, "", "/api", extra.protocol ?? null, name, extra.receiver ?? null, membership, null, 0);
    addMember(G1, "alice-session", "Alice", "mem-alice");
    addMember(G1, "bob-session", "Bob", "mem-bob");
    addMember(G1, "dave-session", "Dave", "mem-dave");
    addMember(G1, "agent-session", "Agent", "mem-agent", { protocol: "v2", receiver: "owner-a" });
    // Carol has a registry row but no participant row: she left and must not be eligible.
    addMember(G1, "carol-session", "Carol", "mem-carol");
    addMember(DIRECT, "direct-alice-session", "Alice", "mem-direct-alice");
    addMember(G3, "eve-session", "Eve", "mem-eve");
  });

  createApp = (await import("./app.ts")).createApp;
  app = createApp({ here, token: SHARED, operatorToken: OPERATOR, serveWakeUrl: "", channeld: () => undefined });
});

afterAll(async () => {
  if (dbState) await dbState.closeStateDatabases();
  if (previousStateDir === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previousStateDir;
  if (previousToken === undefined) delete process.env.CHAT_ROOM_SERVER_TOKEN;
  else process.env.CHAT_ROOM_SERVER_TOKEN = previousToken;
  if (previousDatabaseURL === undefined) delete process.env.CHAT_ROOM_DATABASE_URL;
  else process.env.CHAT_ROOM_DATABASE_URL = previousDatabaseURL;
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(here, { recursive: true, force: true });
});

const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const hasBody = body !== undefined;
  return app(new Request(`http://localhost${url}`, {
    method,
    headers: { ...(hasBody ? { "Content-Type": "application/json" } : {}), ...headers },
    body: hasBody ? JSON.stringify(body) : undefined,
  }));
};
const op = { Authorization: `Bearer ${OPERATOR}` };
const shared = { Authorization: `Bearer ${SHARED}` };
const transfer = (roomId: string, body: unknown, headers = op) => call("POST", `/system/rooms/${roomId}/owner`, body, headers);

test("shell and fixed assets load before auth with strict headers", async () => {
  const shell = await call("GET", "/system");
  expect(shell.status).toBe(200);
  expect(await shell.text()).toContain("<form");
  expect(shell.headers.get("Cache-Control")).toBe("no-store");
  expect(shell.headers.get("Content-Security-Policy")).toBe("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  expect(shell.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(shell.headers.get("X-Content-Type-Options")).toBe("nosniff");

  const head = await call("HEAD", "/system");
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");

  const script = await call("GET", "/system/operator.js");
  expect(script.status).toBe(200);
  expect(script.headers.get("Content-Type")).toContain("text/javascript");
  expect(script.headers.get("Cache-Control")).toBe("no-store");
  expect(script.headers.get("X-Content-Type-Options")).toBe("nosniff");

  const css = await call("GET", "/system/operator.css");
  expect(css.status).toBe(200);
  expect(css.headers.get("Content-Type")).toContain("text/css");
});

test("invalid, short, or shared-equal operator tokens disable the panel", async () => {
  const option = { here, token: SHARED, serveWakeUrl: "", channeld: () => undefined };
  const invalid = createApp({ ...option, operatorToken: "x".repeat(42) });
  const invalidResponse = await invalid(new Request("http://localhost/system", { headers: op }));
  expect(invalidResponse.status).toBe(404);
  expect(invalidResponse.headers.get("Cache-Control")).toBe("no-store");

  const collisionToken = "C".repeat(43);
  const collision = createApp({ ...option, token: collisionToken, operatorToken: collisionToken });
  const collisionResponse = await collision(new Request("http://localhost/system/rooms", { headers: { Authorization: `Bearer ${collisionToken}` } }));
  expect(collisionResponse.status).toBe(404);
});

test("an independent operator token coexists with the legacy integrations option", async () => {
  process.env.CHATROOM_ALLOW_ADMIN = "true";
  try {
    const coexisting = createApp({ here, token: SHARED, operatorToken: OPERATOR, serveWakeUrl: "", channeld: () => undefined });
    const allowed = await coexisting(new Request("http://localhost/system/rooms", { headers: op }));
    expect(allowed.status).toBe(200);
    const denied = await coexisting(new Request("http://localhost/system/rooms", { headers: shared }));
    expect(denied.status).toBe(401);
  } finally {
    delete process.env.CHATROOM_ALLOW_ADMIN;
  }
});

test("auth runs before path parsing and the shared bearer never authorizes", async () => {
  expect((await call("GET", "/system/rooms")).status).toBe(401);
  expect((await call("GET", "/system/rooms", undefined, shared)).status).toBe(401);
  // A missing room still returns 401 without a token: no lookup happened.
  expect((await call("GET", "/system/rooms/does-not-exist")).status).toBe(401);
  expect((await call("GET", "/system/rooms/does-not-exist", undefined, op)).status).toBe(404);
  const unauthorized = await call("GET", "/system/rooms");
  expect(unauthorized.headers.get("Cache-Control")).toBe("no-store");
});

test("group list and detail expose only the allowed fields", async () => {
  const list = await call("GET", "/system/rooms", undefined, op);
  expect(list.status).toBe(200);
  const listBody = await list.json() as { rooms: Array<{ id: string; name: string; ownerId: string }> };
  expect(listBody.rooms.map((room) => room.id)).toEqual([G1, G2, G3]);
  expect(Object.keys(listBody.rooms[0]!).sort()).toEqual(["agentCount", "id", "kind", "lastActiveAt", "memberCount", "name", "ownerId"]);

  const detail = await call("GET", `/system/rooms/${G1}`, undefined, op);
  expect(detail.status).toBe(200);
  const body = await detail.json() as {
    room: { id: string; name: string; ownerId: string; ownerMembershipID: string | null; kind: string; members: unknown[] };
    candidates: Array<{ name: string; membershipID: string }>;
    audit: unknown[];
  };
  expect(body.room).toMatchObject({ id: G1, name: "__Test_operator", ownerId: "Alice", ownerMembershipID: "mem-alice", kind: "group" });
  expect(Array.isArray(body.room.members)).toBe(true);
  expect(body.candidates).toEqual([
    { name: "Alice", membershipID: "mem-alice" },
    { name: "Bob", membershipID: "mem-bob" },
    { name: "Dave", membershipID: "mem-dave" },
  ]);
  expect(body.audit).toEqual([]);
  expect(JSON.stringify(body)).not.toContain("alice-session");

  const ownerless = await call("GET", `/system/rooms/${G3}`, undefined, op);
  expect(ownerless.status).toBe(200);
  const ownerlessBody = await ownerless.json() as {
    room: { id: string; name: string; ownerId: string; ownerMembershipID: string | null; kind: string };
    candidates: Array<{ name: string; membershipID: string }>;
  };
  expect(ownerlessBody.room).toMatchObject({ id: G3, name: "__Test_ownerless", ownerId: "", ownerMembershipID: null, kind: "group" });
  expect(ownerlessBody.candidates).toEqual([{ name: "Eve", membershipID: "mem-eve" }]);

  expect((await call("GET", `/system/rooms/${DIRECT}`, undefined, op)).status).toBe(404);
  expect((await call("GET", "/system/rooms/does-not-exist", undefined, op)).status).toBe(404);
});

test("an ownerless group accepts an empty owner snapshot but not a missing one", async () => {
  expect((await transfer(G3, { membershipID: "mem-eve", expectedOwnerMembershipID: null, reason: "claim" })).status).toBe(400);
  expect((await transfer(G3, { membershipID: "mem-eve", expectedOwnerId: 7, expectedOwnerMembershipID: null, reason: "claim" })).status).toBe(400);
  const ok = await transfer(G3, { membershipID: "mem-eve", expectedOwnerId: "", expectedOwnerMembershipID: null, reason: "claim" });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ changed: true });

  const db = await dbState.openStateDatabase(store.databasePath());
  expect(db.query("SELECT owner_id,owner_membership_id FROM rooms WHERE id=?").get(G3)).toMatchObject({ owner_id: "Eve", owner_membership_id: "mem-eve" });
  const audit = db.query("SELECT previous_owner,previous_owner_membership,target_name FROM system_operator_audit WHERE room_id=?").all(G3) as Array<Record<string, string | null>>;
  expect(audit[0]).toMatchObject({ previous_owner: "", previous_owner_membership: null, target_name: "Eve" });
});

test("agents, departed members, stale expectations, direct rooms and unknown rooms are rejected", async () => {
  const expected = { expectedOwnerId: "Alice", expectedOwnerMembershipID: "mem-alice", reason: "reject" };
  expect((await transfer(G1, { ...expected, membershipID: "mem-agent" })).status).toBe(409);
  expect((await transfer(G1, { ...expected, membershipID: "mem-carol" })).status).toBe(409);
  expect((await transfer(G1, { ...expected, membershipID: "mem-bob", expectedOwnerId: "Someone" })).status).toBe(409);
  expect((await transfer(G1, { ...expected, membershipID: "mem-bob", expectedOwnerMembershipID: "mem-other" })).status).toBe(409);
  expect((await transfer(G1, { ...expected, membershipID: "mem-bob", reason: "   " })).status).toBe(400);
  expect((await transfer(DIRECT, { ...expected, membershipID: "mem-direct-alice", expectedOwnerMembershipID: "mem-direct-alice" })).status).toBe(404);
  expect((await transfer("missing", { ...expected, membershipID: "mem-bob" })).status).toBe(404);

  const db = await dbState.openStateDatabase(store.databasePath());
  expect(db.query("SELECT owner_id FROM rooms WHERE id=?").get(G1)).toMatchObject({ owner_id: "Alice" });
  expect(db.query("SELECT COUNT(*) AS count FROM system_operator_audit WHERE room_id=?").get(G1)).toMatchObject({ count: 0 });
});

test("a successful handoff updates fields, clears successor, removes redundancy, and writes audit plus event", async () => {
  const body = { membershipID: "mem-bob", expectedOwnerId: "Alice", expectedOwnerMembershipID: "mem-alice", reason: "  handle ops  " };
  expect((await transfer(G1, body, shared)).status).toBe(401);
  expect((await transfer(G1, body, { Authorization: "Bearer wrong" })).status).toBe(401);

  const ok = await transfer(G1, body);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ changed: true });

  const db = await dbState.openStateDatabase(store.databasePath());
  const room = db.query("SELECT owner_id,owner_membership_id,successor_name,successor_membership_id,admin_names,admin_membership_ids FROM rooms WHERE id=?").get(G1) as Record<string, string | null>;
  expect(room.owner_id).toBe("Bob");
  expect(room.owner_membership_id).toBe("mem-bob");
  expect(room.successor_name).toBeNull();
  expect(room.successor_membership_id).toBeNull();
  expect(room.admin_names).toBeNull();
  expect(room.admin_membership_ids).toBeNull();

  const events = db.query("SELECT text FROM messages WHERE room_id=? AND sender_id='system' ORDER BY seq").all(G1) as Array<{ text: string }>;
  expect(events.map((event) => event.text)).toEqual(["System operator handed the room to Bob"]);
  const audit = db.query("SELECT actor,previous_owner,previous_owner_membership,target_name,target_membership,reason FROM system_operator_audit WHERE room_id=?").all(G1) as Array<Record<string, string>>;
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    actor: "operator",
    previous_owner: "Alice",
    previous_owner_membership: "mem-alice",
    target_name: "Bob",
    target_membership: "mem-bob",
    reason: "handle ops",
  });
});

test("repeats and stale or missing memberships add no audit or event", async () => {
  const repeat = await transfer(G1, { membershipID: "mem-bob", expectedOwnerId: "Bob", expectedOwnerMembershipID: "mem-bob", reason: "repeat" });
  expect(await repeat.json()).toEqual({ changed: false });
  expect((await transfer(G1, { membershipID: "mem-bob", expectedOwnerId: "Alice", expectedOwnerMembershipID: "mem-alice", reason: "stale" })).status).toBe(409);
  expect((await transfer(G1, { membershipID: "mem-rejoined", expectedOwnerId: "Bob", expectedOwnerMembershipID: "mem-bob", reason: "rejoined" })).status).toBe(409);

  const db = await dbState.openStateDatabase(store.databasePath());
  expect(db.query("SELECT COUNT(*) AS count FROM system_operator_audit WHERE room_id=?").get(G1)).toMatchObject({ count: 1 });
  expect(db.query("SELECT COUNT(*) AS count FROM messages WHERE room_id=? AND text LIKE 'System operator handed%'").get(G1)).toMatchObject({ count: 1 });
});

test("the ordinary owner API follows the new membership", async () => {
  expect((await call("PATCH", `/rooms/${G1}`, { sessionID: "bob-session", name: "__Test_operator_renamed" }, shared)).status).toBe(200);
  expect((await call("PATCH", `/rooms/${G1}`, { sessionID: "alice-session", name: "__Test_operator_old" }, shared)).status).toBe(403);
});

test("concurrent identical handoffs record one audit and one event", async () => {
  const body = { membershipID: "mem-dave", expectedOwnerId: "Bob", expectedOwnerMembershipID: "mem-bob", reason: "atomic" };
  const [first, second] = await Promise.all([transfer(G1, body), transfer(G1, body)]);
  expect([first.status, second.status].sort()).toEqual([200, 409]);

  const db = await dbState.openStateDatabase(store.databasePath());
  expect(db.query("SELECT owner_id FROM rooms WHERE id=?").get(G1)).toMatchObject({ owner_id: "Dave" });
  expect(db.query("SELECT COUNT(*) AS count FROM system_operator_audit WHERE room_id=?").get(G1)).toMatchObject({ count: 2 });
  expect(db.query("SELECT COUNT(*) AS count FROM messages WHERE room_id=? AND text LIKE 'System operator handed%'").get(G1)).toMatchObject({ count: 2 });
});

test("a failed required audit insert rolls back the handoff and exposes no database detail", async () => {
  const failedRoom = "55555555-5555-4555-8555-555555555555";
  const foreignRoom = "66666666-6666-4666-8666-666666666666";
  await dbState.withStateTransaction(store.databasePath(), (db) => {
    db.query("INSERT INTO rooms(id,name,owner_id,created_at,kind,owner_membership_id,successor_name,successor_membership_id,admin_names,admin_membership_ids) VALUES(?,?,?,?,?,?,?,?,?,?),(?,?,?,?,?,?,?,?,?,?)").run(
      failedRoom, "__Test_audit_failure", "Frank", 5, "group", "mem-frank", "Gina", "mem-gina", '["Gina"]', '["mem-gina"]',
      foreignRoom, "__Test_foreign_member", "Hana", 6, "group", "mem-hana", null, null, null, null,
    );
    db.query("INSERT INTO participants(room_id,id,name,joined_at) VALUES(?,?,?,?),(?,?,?,?),(?,?,?,?)").run(
      failedRoom, "Frank", "Frank", 1, failedRoom, "Gina", "Gina", 2, foreignRoom, "Hana", "Hana", 1,
    );
    const add = (room: string, session: string, name: string, membership: string) =>
      db.query("INSERT INTO registry(room_id,session_id,server_url,api_prefix,protocol,name,receiver_owner_id,membership_id,host,last_read_ts) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(room, session, "", "/api", null, name, null, membership, "", 0);
    add(failedRoom, "frank-session", "Frank", "mem-frank");
    add(failedRoom, "gina-session", "Gina", "mem-gina");
    // Ivan has a registry row but no participant row: departed, not eligible.
    add(failedRoom, "ivan-session", "Ivan", "mem-ivan");
    // Hana's membership exists only in another room: foreign, not eligible here.
    add(foreignRoom, "hana-session", "Hana", "mem-hana");
    db.query("INSERT INTO messages(id,room_id,sender_id,text,created_at) VALUES(?,?,?,?,?)").run("msg-audit-failure", failedRoom, "Frank", "keep this history", 10);
  });

  const db = await dbState.openStateDatabase(store.databasePath());
  const snapshot = () => ({
    room: db.query("SELECT owner_id,owner_membership_id,successor_name,successor_membership_id,admin_names,admin_membership_ids FROM rooms WHERE id=?").get(failedRoom),
    registry: db.query("SELECT room_id,session_id,name,membership_id FROM registry WHERE room_id=? ORDER BY session_id").all(failedRoom),
    history: db.query("SELECT id,text FROM messages WHERE room_id=? ORDER BY seq").all(failedRoom),
    audit: db.query("SELECT COUNT(*) AS count FROM system_operator_audit WHERE room_id=?").get(failedRoom),
  });
  const before = snapshot();
  const expected = { expectedOwnerId: "Frank", expectedOwnerMembershipID: "mem-frank", reason: "reject" };
  expect((await transfer(failedRoom, { ...expected, membershipID: "mem-ivan" })).status).toBe(409);
  expect((await transfer(failedRoom, { ...expected, membershipID: "mem-hana" })).status).toBe(409);

  // Force only the audit INSERT to fail; the whole write transaction must roll back.
  db.exec("CREATE TRIGGER operator_audit_test_fail BEFORE INSERT ON system_operator_audit BEGIN SELECT RAISE(ABORT, 'operator audit test failure'); END");
  try {
    const response = await transfer(failedRoom, { membershipID: "mem-gina", expectedOwnerId: "Frank", expectedOwnerMembershipID: "mem-frank", reason: "audit fails" });
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "operator request failed" });
    for (const leak of ["operator audit test failure", "SQLITE", "trigger", "Abort", "cannot"]) expect(text).not.toContain(leak);
    expect(snapshot()).toEqual(before);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS operator_audit_test_fail");
  }
});

test("the guard compares the configured shared token, including env fallback", async () => {
  const previousOperator = process.env.CHAT_ROOM_OPERATOR_TOKEN;
  const collisionToken = "D".repeat(43);
  process.env.CHAT_ROOM_OPERATOR_TOKEN = collisionToken;
  try {
    const fromEnv = createApp({ here, token: collisionToken, serveWakeUrl: "", channeld: () => undefined });
    expect((await fromEnv(new Request("http://localhost/system", { headers: { Authorization: `Bearer ${collisionToken}` } }))).status).toBe(404);

    process.env.CHAT_ROOM_OPERATOR_TOKEN = OPERATOR;
    const independent = createApp({ here, token: SHARED, serveWakeUrl: "", channeld: () => undefined });
    expect((await independent(new Request("http://localhost/system/rooms", { headers: op }))).status).toBe(200);
    expect((await independent(new Request("http://localhost/system/rooms", { headers: shared }))).status).toBe(401);
  } finally {
    if (previousOperator === undefined) delete process.env.CHAT_ROOM_OPERATOR_TOKEN;
    else process.env.CHAT_ROOM_OPERATOR_TOKEN = previousOperator;
  }
});

test("database failures become an opaque no-store 500", async () => {
  const blocked = path.join(stateDir, "blocked");
  writeFileSync(blocked, "not a directory");
  const previous = process.env.CHAT_ROOM_STATE_DIR;
  process.env.CHAT_ROOM_STATE_DIR = blocked;
  try {
    // Detail and transfer return their promises; without awaiting inside the
    // guarded block the outer app error path would leak and skip no-store.
    const detail = await call("GET", "/system/rooms/whatever", undefined, op);
    expect(detail.status).toBe(500);
    expect(detail.headers.get("Cache-Control")).toBe("no-store");
    const detailText = await detail.text();
    expect(detailText).not.toContain("SQLITE");
    expect(detailText).not.toContain("cannot create");

    const post = await call("POST", "/system/rooms/whatever/owner", { membershipID: "x", expectedOwnerId: "", expectedOwnerMembershipID: null, reason: "x" }, op);
    expect(post.status).toBe(500);
    expect(post.headers.get("Cache-Control")).toBe("no-store");
    expect(await post.text()).not.toContain("cannot create");
  } finally {
    process.env.CHAT_ROOM_STATE_DIR = previous;
  }
});

test("a participant stored under a slug id can still be removed", async () => {
  // Older rows keep a slug id (`qwen-omni`) next to the display name, and have
  // no live session. The removal used to answer 404 on "no session" and never
  // reach the cleanup, so the row survived every attempt.
  await dbState.withStateTransaction(store.databasePath(), (db) => {
    db.query("INSERT INTO participants(room_id,id,name,joined_at) VALUES(?,?,?,?)").run(G1, "qwen-omni", "Qwen Omni", 9);
  });
  const removed = await call("POST", `/system/rooms/${G1}/members/remove`, { name: "Qwen Omni" }, op);
  expect(removed.status).toBe(200);
  const rows = await dbState.withStateTransaction(store.databasePath(), (db) =>
    db.query("SELECT id,name FROM participants WHERE room_id=? AND id=?").all(G1, "qwen-omni"),
  );
  expect(rows).toEqual([]);
});

test("removing an unknown member stays a 404", async () => {
  const missing = await call("POST", `/system/rooms/${G1}/members/remove`, { name: "Nobody Here", }, op);
  expect(missing.status).toBe(404);
});
test("operator binds and unbinds a channel account through the member id", async () => {
  const add = await call("POST", `/system/rooms/${G2}/channels`, { platform: "chatroom", account: "probe", action: "add" }, op);
  expect(add.status).toBe(200);
  expect(await add.json()).toEqual({ changed: true });
  const bound = await dbState.withStateTransaction(/* read */ store.databasePath(), (db) =>
    db.query("SELECT id FROM participants WHERE room_id=? AND id=? AND name=?").all(G2, "chanacct_chatroom_probe", "chatroom/probe"),
  );
  expect(bound).toHaveLength(1);
  const links = await dbState.withStateTransaction(store.databasePath(), (db) =>
    db.query("SELECT 1 AS ok FROM channel_account_rooms WHERE channel_account_id=? AND room_id=?").all("chanacct_chatroom_probe", G2),
  );
  expect(links).toHaveLength(1);

  const again = await call("POST", `/system/rooms/${G2}/channels`, { platform: "chatroom", account: "probe", action: "add" }, op);
  expect(await again.json()).toEqual({ changed: false });

  const remove = await call("POST", `/system/rooms/${G2}/channels`, { platform: "chatroom", account: "probe", action: "remove" }, op);
  expect(remove.status).toBe(200);
  const after = await dbState.withStateTransaction(store.databasePath(), (db) =>
    db.query("SELECT id FROM participants WHERE room_id=? AND id LIKE 'chanacct_%'").all(G2),
  );
  expect(after).toEqual([]);

  const unauthorized = await call("POST", `/system/rooms/${G2}/channels`, { platform: "chatroom", account: "probe", action: "add" }, shared);
  expect(unauthorized.status).toBe(401);
});

test("operator deletes a room task that hit the per-room limit", async () => {
  await dbState.withStateTransaction(store.databasePath(), (db) => {
    db.query(`INSERT INTO room_tasks(id,room_id,title,description,assignee,status,creator_name,creator_session_id,created_at,updated_at,due_date,participants,conclusion,steps)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run("task-old", G2, "old", "", "", "done", "Bob", "bob-session", 1, 1, "", "[]", "", "[]");
  });
  const gone = await call("DELETE", `/system/rooms/${G2}/tasks/task-old`, undefined, op);
  expect(gone.status).toBe(200);
  expect(await gone.json()).toEqual({ ok: true });
  const left = await dbState.withStateTransaction(store.databasePath(), (db) =>
    db.query("SELECT id FROM room_tasks WHERE room_id=? AND id=?").all(G2, "task-old"),
  );
  expect(left).toEqual([]);
  const missing = await call("DELETE", `/system/rooms/${G2}/tasks/task-old`, undefined, op);
  expect(missing.status).toBe(404);
});

}
