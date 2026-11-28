import { writeSync } from "node:fs";
import type { RuleConfig, RuleTarget } from "../../src/config.ts";
import type { IngestEvent } from "../../src/protocol.ts";
import { openState } from "../../src/state.ts";

// Crash fixture: open the configured backend, persist one event and delivery,
// print the ids, then die with SIGKILL without close or cleanup.

const statePath = process.argv[2];
if (!statePath) throw new Error("state path required");

const event: IngestEvent = {
  schemaVersion: 1,
  eventId: "evt-crash",
  kind: "message.created",
  source: { platform: "mock", accountId: "a", roomId: "in" },
  actor: { platform: "mock", identityNamespace: "mock", nativeUserId: "u1" },
  sourceDedupKey: "dedup-crash",
  receivedAt: "2026-01-01T00:00:00.000Z",
  content: { text: "crash" },
};

const rule: RuleConfig = {
  id: "crash-rule",
  version: 1,
  from: { platform: "mock", account: "a", room: "in" },
  transforms: [],
  to: [{ platform: "mock", account: "b", room: "out" }],
  onMissingParent: "quote_or_unthreaded",
  onUnsupported: "text_with_notice",
};

const target: RuleTarget = { platform: "mock", account: "b", room: "out" };

const state = openState(statePath);
state.commitIngest(event);
const created = state.enqueueDeliveries(event.eventId, rule, [target], [JSON.stringify({ text: "crash" })])[0];
if (!created) throw new Error("delivery was not enqueued");

writeSync(1, `${JSON.stringify({ eventId: event.eventId, deliveryId: created.deliveryId })}\n`);
process.kill(process.pid, "SIGKILL");