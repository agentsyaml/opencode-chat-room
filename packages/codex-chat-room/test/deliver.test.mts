import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { deliverOnce, formatPrompt, namedMention, nextInboxTimeout, startDelivery, type SpawnFunction } from "../plugin/lib/deliver.mjs";
import { startCenter } from "./helpers.mjs";

function fakeSpawn(result: { code?: number; stderr?: string } = {}) {
  const calls: Array<{ bin: string; args: string[] }> = [];
  const spawnFn: SpawnFunction = (bin, args) => {
    calls.push({ bin, args: [...args] });
    const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (result.stderr) child.stderr.emit("data", result.stderr);
      child.emit("close", result.code ?? 0);
    });
    return child;
  };
  return { calls, spawnFn };
}

function inbox() {
  return {
    member: true,
    hasMore: false,
    queuedTs: { r1: 100 },
    items: [
      { id: "old", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "alice", text: "old", createdAt: 50 },
      { id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "alice", text: "first", createdAt: 200 },
      { id: "recalled", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "withdrawn", createdAt: 250, recalledAt: 260 },
      { id: "m2", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "second", createdAt: 300 },
      { id: "m3", roomId: "r2", roomName: "dm", roomKind: "direct", senderId: "carol", text: "direct", createdAt: 400 },
    ],
  };
}

test("delivery queues one prompt per room and advances the watermark", async () => {
  const center = await startCenter(({ method, path }) => {
    if (method === "GET" && path === "/inbox") return [200, inbox()];
    if (method === "POST" && path === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  try {
    const result = await deliverOnce({ url: center.url, token: "" }, "thread-1", { spawnFn: fake.spawnFn });
    assert.deepEqual(result, { delivered: 2, failed: 0 });
    assert.equal(fake.calls.length, 2);
    for (const call of fake.calls) {
      assert.deepEqual(call.args.slice(0, 4), ["queue", "--thread", "thread-1", "--message"]);
      assert.equal(call.args.at(-1), "--resume");
      const prompt = call.args[4] ?? "";
      assert.match(prompt, /^<notification>\n/);
      assert.match(prompt, /- \[.*\] (alice|carol): /);
    }
    const first = fake.calls[0]?.args[4] ?? "";
    assert.doesNotMatch(first, /old/);
    assert.doesNotMatch(first, /withdrawn/);
    assert.match(first, /\(id: m1\) first/);

    const marks = center.requests.filter((r) => r.path === "/queued").map((r) => r.body);
    assert.deepEqual(marks, [
      { roomId: "r1", sessionID: "codex:thread-1", ts: 300 },
      { roomId: "r2", sessionID: "codex:thread-1", ts: 400 },
    ]);
    const poll = center.requests.find((r) => r.path === "/inbox");
    assert.ok(poll);
    assert.equal(poll.query.excludeSelf, "1");
    assert.equal(poll.query.sessionID, "codex:thread-1");
    // Zero delay and jitter keep the original path: no registry lookup.
    assert.equal(center.requests.some((r) => r.path.endsWith("/registry")), false);
  } finally {
    await center.close();
  }
});

test("notifications keep raw <at> mentions and never cut a tag in half", () => {
  const room = { roomId: "r1", roomName: "dev", roomKind: "group", items: [] };
  const tagged = formatPrompt(room, [
    { id: "m1", roomId: "r1", roomName: "dev", senderId: "alice", text: "please review <at>@main</at> now", createdAt: 1000 },
  ]);
  assert.match(tagged, /please review <at>@main<\/at> now/);

  const long = formatPrompt(room, [
    {
      id: "m2",
      roomId: "r1",
      roomName: "dev",
      senderId: "bob",
      text: `${"a".repeat(295)}<at>@main</at> tail`,
      createdAt: 2000,
      answerQuestionExcerpt: "ping <at>@bob</at>",
    },
  ]);
  assert.ok(long.includes(`${"a".repeat(295)}\u2026`), long);
  assert.doesNotMatch(long, /<at>@main/);
  assert.match(long, /Answer to: \u201cping <at>@bob<\/at>\u201d/);

  // The cut can land inside the opening delimiter `<at>`; still stop before it.
  const opening = formatPrompt(room, [
    { id: "m3", roomId: "r1", roomName: "dev", senderId: "bob", text: `${"a".repeat(299)}<at>@main</at>`, createdAt: 3000 },
  ]);
  assert.ok(opening.includes(`${"a".repeat(299)}\u2026`), opening);

  // A mention ending exactly at the budget is kept whole.
  const exact = formatPrompt(room, [
    { id: "m4", roomId: "r1", roomName: "dev", senderId: "bob", text: `${"a".repeat(286)}<at>@main</at> tail`, createdAt: 4000 },
  ]);
  assert.ok(exact.includes(`${"a".repeat(286)}<at>@main</at>\u2026`), exact);
});

test("a failed queue command leaves the watermark alone so the next poll retries", async () => {
  const center = await startCenter(({ method, path }) => {
    if (method === "GET" && path === "/inbox") return [200, inbox()];
    if (method === "POST" && path === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const failing = fakeSpawn({ code: 1, stderr: "no such thread" });
  const logs: string[] = [];
  try {
    const cfg = { url: center.url, token: "" };
    const result = await deliverOnce(cfg, "thread-1", { spawnFn: failing.spawnFn, log: (line) => logs.push(line) });
    assert.deepEqual(result, { delivered: 0, failed: 2 });
    assert.equal(center.requests.filter((r) => r.path === "/queued").length, 0);
    assert.ok(logs.some((line) => line.includes("no such thread")));

    const retry = await deliverOnce(cfg, "thread-1", { spawnFn: fakeSpawn().spawnFn });
    assert.deepEqual(retry, { delivered: 2, failed: 0 });
    assert.equal(center.requests.filter((r) => r.path === "/queued").length, 2);
  } finally {
    await center.close();
  }
});

test("named mentions queue now and other rooms defer without queue or ack", async () => {
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") {
      return [200, {
        member: true,
        hasMore: false,
        queuedTs: {},
        items: [
          { id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "<at>@alice</at> please review", createdAt: 100 },
          { id: "m2", roomId: "r2", roomName: "ops", roomKind: "group", senderId: "bob", text: "broadcast", createdAt: 200 },
        ],
      }];
    }
    if (method === "GET" && (route === "/rooms/r1/registry" || route === "/rooms/r2/registry")) {
      return [200, { "codex:thread-1": { name: "alice" } }];
    }
    if (method === "POST" && route === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  const pending = new Map<string, number>();
  try {
    const result = await deliverOnce({ url: center.url, token: "" }, "thread-1", {
      spawnFn: fake.spawnFn,
      delayMs: 400,
      jitterMs: 2000,
      random: () => 0.5,
      now: () => 1000,
      pendingDeadlines: pending,
    });
    assert.deepEqual(result, { delivered: 1, failed: 0 });
    assert.equal(fake.calls.length, 1);
    assert.match(fake.calls[0]?.args[4] ?? "", /\(id: m1\)/);
    assert.doesNotMatch(fake.calls[0]?.args[4] ?? "", /broadcast/);
    assert.equal(pending.get("r2"), 2400);
    assert.equal(center.requests.filter((r) => r.path === "/queued").length, 1);
  } finally {
    await center.close();
  }
});

test("a later named mention flushes the room early in original order", async () => {
  let pointed = false;
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") {
      const items = [
        { id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "first", createdAt: 100 },
        ...(pointed ? [{ id: "m2", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "<at>@alice</at> second", createdAt: 600 }] : []),
      ];
      return [200, { member: true, hasMore: false, queuedTs: {}, items }];
    }
    if (method === "GET" && route === "/rooms/r1/registry") {
      return [200, { "codex:thread-1": { name: "alice" } }];
    }
    if (method === "POST" && route === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  const pending = new Map<string, number>();
  let now = 0;
  const options = {
    spawnFn: fake.spawnFn,
    delayMs: 1000,
    jitterMs: 0,
    random: () => 0,
    now: () => now,
    pendingDeadlines: pending,
  };
  try {
    const cfg = { url: center.url, token: "" };
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 0, failed: 0 });
    assert.equal(fake.calls.length, 0);
    assert.equal(pending.get("r1"), 1000);

    now = 500;
    pointed = true;
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 1, failed: 0 });
    assert.equal(fake.calls.length, 1);
    const prompt = fake.calls[0]?.args[4] ?? "";
    assert.ok(prompt.indexOf("(id: m1)") < prompt.indexOf("(id: m2)"), prompt);
    assert.equal(pending.size, 0);
    const marks = center.requests.filter((r) => r.path === "/queued").map((r) => r.body);
    assert.deepEqual(marks, [{ roomId: "r1", sessionID: "codex:thread-1", ts: 600 }]);
  } finally {
    await center.close();
  }
});

test("a pending room waits for its deadline without resampling or early ack", async () => {
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") {
      return [200, {
        member: true,
        hasMore: false,
        queuedTs: {},
        items: [{ id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "hello", createdAt: 100 }],
      }];
    }
    if (method === "GET" && route === "/rooms/r1/registry") {
      return [200, { "codex:thread-1": { name: "alice" } }];
    }
    if (method === "POST" && route === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  const pending = new Map<string, number>();
  let now = 0;
  let randomCalls = 0;
  const options = {
    spawnFn: fake.spawnFn,
    delayMs: 0,
    jitterMs: 2000,
    random: () => { randomCalls++; return 0.5; },
    now: () => now,
    pendingDeadlines: pending,
  };
  try {
    const cfg = { url: center.url, token: "" };
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 0, failed: 0 });
    assert.equal(pending.get("r1"), 1000);
    assert.equal(randomCalls, 1);

    now = 999;
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 0, failed: 0 });
    assert.equal(fake.calls.length, 0);
    assert.equal(center.requests.filter((r) => r.path === "/queued").length, 0);

    now = 1000;
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 1, failed: 0 });
    assert.equal(randomCalls, 1);
    assert.equal(pending.size, 0);
    assert.equal(center.requests.filter((r) => r.path === "/queued").length, 1);
  } finally {
    await center.close();
  }
});

test("a named match stays expired when its queue attempt fails", async () => {
  let pointed = false;
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") {
      const items = [
        { id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "first", createdAt: 100 },
        ...(pointed ? [{ id: "m2", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "<at>@alice</at> now", createdAt: 600 }] : []),
      ];
      return [200, { member: true, hasMore: false, queuedTs: {}, items }];
    }
    if (method === "GET" && route === "/rooms/r1/registry") {
      return [200, { "codex:thread-1": { name: "alice" } }];
    }
    return undefined;
  });
  const failing = fakeSpawn({ code: 1, stderr: "queue unavailable" });
  const pending = new Map<string, number>();
  const now = 500;
  let randomCalls = 0;
  const options = {
    spawnFn: failing.spawnFn,
    delayMs: 1000,
    jitterMs: 0,
    random: () => { randomCalls++; return 0.5; },
    now: () => now,
    pendingDeadlines: pending,
    log: () => {},
  };
  try {
    const cfg = { url: center.url, token: "" };
    await deliverOnce(cfg, "thread-1", { ...options, now: () => 0 });
    assert.equal(pending.get("r1"), 1000);

    pointed = true;
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 0, failed: 1 });
    assert.equal(pending.get("r1"), 500);
    assert.equal(failing.calls.length, 1);

    pointed = false;
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 0, failed: 1 });
    assert.equal(pending.get("r1"), 500);
    assert.equal(failing.calls.length, 2);
    assert.equal(randomCalls, 1);
  } finally {
    await center.close();
  }
});

test("startDelivery waits between immediate nonempty pending scans", async () => {
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") {
      return [200, {
        member: true,
        hasMore: false,
        queuedTs: {},
        items: [{ id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "hello", createdAt: 100 }],
      }];
    }
    if (method === "GET" && route === "/rooms/r1/registry") {
      return [200, { "codex:thread-1": { name: "alice" } }];
    }
    if (method === "POST" && route === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  const delivery = startDelivery({
    cfg: { url: center.url, token: "" },
    threadID: "thread-1",
    spawnFn: fake.spawnFn,
    delayMs: 0,
    jitterMs: 60000,
    random: () => 0.5,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 450));
    const scans = center.requests.filter((r) => r.path === "/inbox").length;
    assert.ok(scans >= 1, `expected at least one scan, got ${scans}`);
    assert.ok(scans <= 3, `pending scans were not bounded: ${scans}`);
    assert.equal(fake.calls.length, 0);
  } finally {
    delivery.stop();
    await center.close();
  }
});

test("a recalled or disappeared room is dropped from pending", async () => {
  let items: Array<Record<string, unknown>> = [
    { id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "hello", createdAt: 100 },
  ];
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") return [200, { member: true, hasMore: false, queuedTs: {}, items }];
    if (method === "GET" && route === "/rooms/r1/registry") {
      return [200, { "codex:thread-1": { name: "alice" } }];
    }
    if (method === "POST" && route === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  const pending = new Map<string, number>();
  let now = 0;
  const options = {
    spawnFn: fake.spawnFn,
    delayMs: 1000,
    jitterMs: 0,
    random: () => 0,
    now: () => now,
    pendingDeadlines: pending,
  };
  try {
    const cfg = { url: center.url, token: "" };
    await deliverOnce(cfg, "thread-1", options);
    assert.equal(pending.get("r1"), 1000);

    now = 200;
    items = [{ ...items[0], recalledAt: 150 }];
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 0, failed: 0 });
    assert.equal(pending.size, 0);

    now = 1000;
    assert.deepEqual(await deliverOnce(cfg, "thread-1", options), { delivered: 0, failed: 0 });
    assert.equal(fake.calls.length, 0);
    assert.equal(center.requests.filter((r) => r.path === "/queued").length, 0);
  } finally {
    await center.close();
  }
});

test("a direct conversation still waits unless it is named", async () => {
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") {
      return [200, {
        member: true,
        hasMore: false,
        queuedTs: {},
        items: [{ id: "m1", roomId: "r1", roomName: "dm", roomKind: "direct", senderId: "bob", text: "hello", createdAt: 100 }],
      }];
    }
    if (method === "GET" && route === "/rooms/r1/registry") {
      return [200, { "codex:thread-1": { name: "alice" } }];
    }
    if (method === "POST" && route === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  const pending = new Map<string, number>();
  try {
    const result = await deliverOnce({ url: center.url, token: "" }, "thread-1", {
      spawnFn: fake.spawnFn,
      delayMs: 100,
      jitterMs: 0,
      random: () => 0,
      now: () => 0,
      pendingDeadlines: pending,
    });
    assert.deepEqual(result, { delivered: 0, failed: 0 });
    assert.equal(pending.get("r1"), 100);
    assert.equal(fake.calls.length, 0);
  } finally {
    await center.close();
  }
});

test("delivery stops before queueing when asked", async () => {
  const center = await startCenter(({ method, path: route }) => {
    if (method === "GET" && route === "/inbox") {
      return [200, {
        member: true,
        hasMore: false,
        queuedTs: {},
        items: [{ id: "m1", roomId: "r1", roomName: "dev", roomKind: "group", senderId: "bob", text: "hello", createdAt: 100 }],
      }];
    }
    if (method === "POST" && route === "/queued") return [200, { ok: true }];
    return undefined;
  });
  const fake = fakeSpawn();
  const pending = new Map<string, number>([["r1", 0]]);
  try {
    const result = await deliverOnce({ url: center.url, token: "" }, "thread-1", {
      spawnFn: fake.spawnFn,
      delayMs: 100,
      jitterMs: 0,
      now: () => 100,
      pendingDeadlines: pending,
      shouldStop: () => true,
    });
    assert.deepEqual(result, { delivered: 0, failed: 0 });
    assert.equal(fake.calls.length, 0);
    assert.equal(center.requests.filter((r) => r.path === "/queued").length, 0);
  } finally {
    await center.close();
  }
});

test("nextInboxTimeout caps pending polls near 500ms", () => {
  assert.equal(nextInboxTimeout(new Map(), 0), 15000);
  assert.equal(nextInboxTimeout(new Map([["a", 1500]]), 0), 500);
  assert.equal(nextInboxTimeout(new Map([["a", 200]]), 0), 200);
  assert.equal(nextInboxTimeout(new Map([["a", 0]]), 0), 0);
  assert.equal(nextInboxTimeout(new Map([["a", 3000], ["b", 2000]]), 0), 500);
});

test("namedMention follows the 300-character preflight and system rules", () => {
  const item = (text: string, extra: Record<string, unknown> = {}) => ({
    id: "m1", senderId: "bob", text, createdAt: 1, ...extra,
  });
  assert.equal(namedMention(item("<at>@alice</at> hi"), "alice", "codex:thread-1"), true);
  assert.equal(namedMention(item(`<at>@alice</at> ${"a".repeat(300)}`), "alice", "codex:thread-1"), true);
  assert.equal(namedMention(item(`${"a".repeat(286)}<at>@alice</at>`), "alice", "codex:thread-1"), false);
  assert.equal(namedMention(item(`${"a".repeat(285)}<at>@alice</at>`), "alice", "codex:thread-1"), true);
  assert.equal(namedMention(item("<at>@all</at> hi"), "alice", "codex:thread-1"), false);
  assert.equal(namedMention(item("<at>@all</at> hi"), "all", "codex:thread-1"), false);
  assert.equal(namedMention(item("<at>@所有人</at> hi"), "所有人", "codex:thread-1"), false);
  assert.equal(namedMention(item("<at>@all-hands</at> hi"), "all-hands", "codex:thread-1"), true);
  assert.equal(namedMention(item("<at>@alice</at> hi", { senderId: "system" }), "alice", "codex:thread-1"), false);
  assert.equal(namedMention(item("<at>@alice</at> hi", { senderId: "system", id: "reminder:1" }), "alice", "codex:thread-1"), true);
  assert.equal(namedMention(item("<at>@alice</at> hi", { senderSessionID: "codex:thread-1" }), "alice", "codex:thread-1"), false);
});
