import { expect, test } from "bun:test";
import { formatNotificationLines } from "../state/store.ts";
import { withMessageIds } from "../center/message-ids.ts";

const at = 1_700_000_000_000;

test("a relayed Channel message carries the 10s reminder", () => {
  // Production renders the id prefix first, so the reminder must survive it.
  const { lines } = formatNotificationLines(withMessageIds([
    { id: "abc", createdAt: at, senderId: "system", text: "[Feishu feishu-main] message_id=om_x room_id=oc_y open_id=ou_z: 在吗" },
  ]));
  expect(lines[0]).toContain("om_x");
  const reminder = lines.find((line) => line.includes("a person is waiting for your answer"))!;
  expect(reminder).toContain("forward set to this message's id");
  // The reminder must not hand the agent a rebuilt platform/account/chat target.
  expect(reminder).not.toContain("feishu-main");
  expect(reminder).not.toContain("oc_y");
});

test("an ordinary message carries no reminder", () => {
  const { lines } = formatNotificationLines([{ createdAt: at, senderId: "bob", text: "hello" }]);
  expect(lines.some((line) => line.includes("a person is waiting for your answer"))).toBe(false);
});

test("only a scheduled reminder interrupts a running turn", async () => {
  const { needsImmediateReply } = await import("../center/center-inbox.ts");
  const relay = "[Feishu feishu-main] message_id=om_x room_id=oc_y open_id=ou_z: 在吗";
  expect(needsImmediateReply({ id: "abc", senderId: "system", text: relay })).toBe(false);
  // A membership or admin event is a system row with an ordinary id.
  expect(needsImmediateReply({ id: "def", senderId: "system", text: "chat-review joined the room" })).toBe(false);
  expect(needsImmediateReply({ id: "reminder:1", senderId: "system", text: "窗口开始" })).toBe(true);
});
