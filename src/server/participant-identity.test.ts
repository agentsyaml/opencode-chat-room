import { expect, test } from "bun:test";
import { matchesParticipant, participantIDFor } from "./participant-identity.ts";

test("a stale slug id still matches its display name", () => {
  expect(matchesParticipant("qwen-omni", "Qwen Omni")).toBe(true);
});

test("an exact id or name match also counts", () => {
  expect(matchesParticipant("Qwen Omni", "Qwen Omni")).toBe(true);
  expect(matchesParticipant("chat-review", "chat-review")).toBe(true);
});

test("a different member is not matched", () => {
  expect(matchesParticipantGuard()).toBe(false);
});

function matchesParticipantGuard() {
  return matchesParticipant("chat-room", "chat-review");
}

test("slug building is stable for names with punctuation", () => {
  expect(participantIDFor("  Feishu feishu-main ")).toBe("feishu-feishu-main");
});
