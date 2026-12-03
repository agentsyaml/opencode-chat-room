import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RuleConfig, RuleTarget } from "../src/config.ts";
import type { IngestEvent } from "../src/protocol.ts";
import { openState, type ChannelState } from "../src/state.ts";

const roots: string[] = [];

function tempFile(): string {
  const root = mkdtempSync(path.join(tmpdir(), "channeld-portable-"));
  roots.push(root);
  return path.join(root, "state.sqlite");
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function event(eventId = "evt-1", sourceDedupKey = "dedup-1"): IngestEvent {
  return {
    schemaVersion: 1,
    eventId,
    kind: "message.created",
    source: { platform: "mock", accountId: "a", roomId: "in" },
    actor: { platform: "mock", identityNamespace: "mock", nativeUserId: "u1" },
    sourceDedupKey,
    receivedAt: "2026-01-01T00:00:00.000Z",
    content: { text: "hello" },
  };
}

const RULE: RuleConfig = {
  id: "relay",
  version: 1,
  from: { platform: "mock", account: "a", room: "in" },
  transforms: [],
  to: [{ platform: "mock", account: "b", room: "out" }],
  onMissingParent: "quote_or_unthreaded",
  onUnsupported: "text_with_notice",
};

function target(account: string, room = "out"): RuleTarget {
  return { platform: "mock", account, room };
}

function enqueue(state: ChannelState, eventId: string, account: string): string {
  const created = state.enqueueDeliveries(eventId, RULE, [target(account)], ["payload"])[0]!;
  return created.deliveryId;
}

describe("portable state SQL", () => {
  test("account prefixes with LIKE wildcards match literally", () => {
    const state = openState(tempFile());
    state.commitIngest(event());
    enqueue(state, "evt-1", "a_b");
    enqueue(state, "evt-1", "axb");
    const now = Date.now() + 60_000;

    expect(state.nextPendingDelivery("mock/a_b", now)?.target).toBe("mock/a_b/out");
    expect(state.nextPendingDelivery("mock/axb", now)?.target).toBe("mock/axb/out");
    expect(state.pauseAccountDeliveries("mock/axb", "paused")).toBe(1);
    expect(state.nextPendingDelivery("mock/axb", now)).toBeUndefined();
    expect(state.nextPendingDelivery("mock/a_b", now)?.target).toBe("mock/a_b/out");
    state.close();
  });

  test("abandon keeps configured accounts and abandons the rest", () => {
    const state = openState(tempFile());
    state.commitIngest(event());
    const keep = enqueue(state, "evt-1", "keep_me");
    const drop = enqueue(state, "evt-1", "other");
    const abandoned = state.abandonUnconfiguredDeliveries(["mock/keep_me"]);
    expect(abandoned.map((row) => row.deliveryId)).toEqual([drop]);
    expect(state.getDelivery(drop)?.state).toBe("unknown");
    expect(state.getDelivery(keep)?.state).toBe("pending");
    state.close();
  });

  test("echo ordering uses created_at and upgrades legacy tables idempotently", () => {
    const file = tempFile();
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE channel_echoes (
      endpoint TEXT NOT NULL,
      native_message_id TEXT NOT NULL,
      logical_message_id TEXT NOT NULL,
      delivery_id TEXT,
      PRIMARY KEY (endpoint, native_message_id)
    )`);
    legacy.exec(`INSERT INTO channel_echoes (endpoint, native_message_id, logical_message_id, delivery_id)
      VALUES ('mock', 'legacy-1', 'legacy', 'legacy-delivery'),
             ('mock', 'legacy-2', 'legacy', 'legacy-delivery')`);
    legacy.close();

    let state = openState(file);
    expect(state.findProviderMessage("mock", "legacy")).toBe("legacy-2");
    state.commitIngest(event());
    const first = enqueue(state, "evt-1", "b");
    state.recordSent({
      deliveryId: first,
      attemptId: "attempt-1",
      providerMessage: "native-1",
      observedAt: 1_000,
      echo: { endpoint: "mock", nativeMessageId: "native-1", logicalMessageId: "logical-1" },
    });
    state.close();

    const upgraded = new DatabaseSync(file);
    const columns = upgraded.prepare("PRAGMA table_info(channel_echoes)").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain("created_at");
    const legacyRows = upgraded.prepare(
      "SELECT native_message_id, created_at FROM channel_echoes WHERE logical_message_id = 'legacy' ORDER BY created_at ASC",
    ).all() as Array<{ native_message_id: string; created_at: number }>;
    expect(legacyRows.map((row) => row.native_message_id)).toEqual(["legacy-1", "legacy-2"]);
    expect(Number(legacyRows[0]?.created_at)).toBeGreaterThan(0);
    upgraded.close();

    state = openState(file);
    state.commitIngest(event("evt-2", "dedup-2"));
    const second = enqueue(state, "evt-2", "b");
    state.recordSent({
      deliveryId: second,
      attemptId: "attempt-2",
      providerMessage: "native-2",
      observedAt: 2_000,
      echo: { endpoint: "mock", nativeMessageId: "native-2", logicalMessageId: "logical-1" },
    });
    expect(state.findProviderMessage("mock", "logical-1")).toBe("native-2");
    expect(state.findEcho("mock", "native-1")).toBe("logical-1");
    state.close();
  });

  test("package build emits the PostgreSQL worker into dist and publishes src", async () => {
    const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json() as {
      files: string[];
      scripts: Record<string, string>;
    };
    expect(manifest.scripts["build"]).toContain("--ignoreConfig");
    expect(manifest.scripts["build"]).toContain("--outDir dist");
    expect(manifest.scripts["build"]).toContain("src/*/*.mts");
    expect(manifest.files).toEqual(expect.arrayContaining(["dist", "src", "!src/pg/*.mjs"]));
    expect(manifest.files).not.toContain("tsconfig.build.json");
    for (const name of ["worker", "sql"]) {
      expect(await Bun.file(new URL(`../src/pg/${name}.mts`, import.meta.url)).exists()).toBe(true);
    }
  });
});
