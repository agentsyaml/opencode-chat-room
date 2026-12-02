import { expect, test } from "bun:test";
import { directlyMentions, explicitlyAddresses, explicitlyMentions } from "../center/mentions.ts";
import type { QueueItem } from "../center/queue.ts";

const item = (id: string | undefined, text: string): QueueItem => ({ id, senderId: "system", text, createdAt: 1 });
const user = (text: string): QueueItem => ({ id: "m", senderId: "alice", text, createdAt: 1 });

test("only reminder system messages support explicit mentions", () => {
  expect(explicitlyMentions(item("ordinary", "@Alice"), "Alice")).toBe(false);
  expect(explicitlyMentions(item("reminder:123", "@Alice"), "Alice")).toBe(true);
  expect(explicitlyMentions(item("reminder:123", "@all"), "Alice")).toBe(true);
  expect(explicitlyAddresses(item("reminder:123", "Reminder without a name"), "Alice", "alice", "direct")).toBe(false);
  expect(explicitlyAddresses(item("reminder:123", "@Alice"), "Alice", "alice", "direct")).toBe(true);
  expect(explicitlyAddresses(item("reminder:123", "@all"), "Alice", "alice", "direct")).toBe(true);
  expect(explicitlyAddresses(item("ordinary", "@Alice"), "Alice", "alice", "direct")).toBe(false);
});

test("reserved recipient names cannot turn a broadcast into a direct mention", () => {
  expect(directlyMentions(user("@all run"), "all")).toBe(false);
  expect(directlyMentions(user("<at>@所有人</at> run"), "所有人")).toBe(false);
  expect(directlyMentions(user("@agent run"), "agent")).toBe(true);
  // Eligibility stays unchanged: the reserved-named member still receives broadcasts.
  expect(explicitlyMentions(user("@all run"), "all")).toBe(true);
});
