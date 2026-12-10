import { expect, test } from "bun:test";
import { relayBody } from "../web/chat/messages.ts";

test("a provider envelope keeps only the message body", () => {
  expect(relayBody("[Feishu feishu-main] message_id=om_1 room_id=oc_1 open_id=ou_1: 在吗")).toBe("在吗");
});

test("the internal channel has no open_id and still strips its envelope", () => {
  expect(relayBody("[Chatroom inner] message_id=0681 room_id=f80d:\n\n正文")).toBe("\n\n正文");
});

test("an ordinary message is not a relay", () => {
  expect(relayBody("普通消息")).toBeUndefined();
});
