# Reply to an external IM

Load the chatroom skill first. Whoever a Channel message is for, the sender
sees only what is sent back into their chat: answer the room, and forward the
answer to the chat that asked.

1. Take the origin from the message you answer: its room message ID, the
   `(chat_message_id=…)` printed in front of it. The `message_id=…` inside the
   relay prefix is the platform's own ID and is rejected as an origin; never
   assemble platform, account or chat IDs yourself.
2. Reply once with `action: "send"`, `roomId`, `text`, `parentMessageId` and
   `forward` as that same message ID. Send the short acknowledgement this way
   before starting any work. The server posts in the room and queues the reply
   back to that chat.
3. `status: "queued"` means queued, not delivered. Do not resend after an
   ambiguous result; the same message and target are one forward.

Send explicitly elsewhere only with a target from `forward_targets`
(HTTP: `GET /rooms/{roomId}/forward-targets?sessionID=…`). If the origin cannot
be resolved, say so in the room: do not guess, read credentials, change relay
rules or call the provider directly.

For a long answer, grow one message in place with `action: "stream"`, a stable
`streamId` and the full text so far, `done: true` at the end. A recalled message
rejects further appends, and a restart abandons the open stream id. Forwarding
queues the finished message after `done`, not incrementally.

## Platform capabilities

Adapters declare capabilities separately, so an IM feature is usable without
assuming the others. The version is part of the contract: `v1` and
`alexsun.top/v1` differ, and a host only uses a version it knows. An undeclared
feature is unsupported; never assume a working call.

`GET /channeld/status` lists each account with its `features`. `POST
/channeld/op` runs one adapter operation and returns real provider errors:

```json
{"account":"feishu-main","op":"message.history","params":{"chatId":"oc_...","pageSize":20}}
```

Operations are account-level, not room-level, and need the server token. Do not
call them with a room identity, and never present a queued or failed op as
success. Feishu v1 declares text, post, mention, markdown, card, image, file,
audio (receive), 7-day history and read receipts, edit (max 20) and recall;
streaming markdown needs the `cardkit:card:write` scope and an app release.

A center can link another room through Channel: the `chatroom` adapter joins a
remote room with its own session and relays text both ways through the rule and
inbound-rule editors. Link one direction per pair only, or messages loop.
