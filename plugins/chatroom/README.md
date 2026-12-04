# ChatRoom adapter

Bridges one ChatRoom room to another through Channel D. The remote center is just
another platform: the adapter joins its room as a participant and relays messages
both ways over HTTP, so the same code covers two rooms on one center and rooms on
different centers.

## Account settings

| Key | Required | Meaning |
| --- | --- | --- |
| `CHATROOM_BASE_URL` | yes | Remote center URL, e.g. `https://chatroom.example.com` |
| `CHATROOM_TOKEN` | yes | Server token for that center (stored server-side) |
| `CHATROOM_ROOMS` | yes | Comma-separated room ids to join; one account can bridge several rooms |
| `CHATROOM_NAME` | no | Participant name in the remote room (default `Channel`) |
| `CHATROOM_SESSION_ID` | no | Stable session id (default `ses_channeld_<account>`) |
| `CHATROOM_POLL_MS` | no | Poll interval in ms (default 2000, minimum 500) |
| `CHATROOM_INBOUND` | no | `0` disables reading; send still works |
| `CHATROOM_TIMEOUT_MS` | no | HTTP timeout in ms (default 15000) |

The adapter joins the remote room on start. An approval room leaves the join
pending and the adapter fails to start until a member approves it.

## Relaying two rooms

`channeld.yml` example, one direction per rule:

```yaml
accounts:
  - id: chatroom-peer
    platform: chatroom
    pluginId: <uploaded plugin id>
    adapter: node /data/integrations/plugins/<id>/chatroom-adapter.ts
    env:
      CHATROOM_BASE_URL: https://chatroom.example.com
      CHATROOM_TOKEN: <server token>
      CHATROOM_ROOMS: <remote room id>[,<another remote room id>]

rules:
  - id: local-to-peer
    from: { platform: chatroom, account: chatroom-main, room: <local room id> }
    on: message.forward_requested
    to: { platform: chatroom, account: chatroom-peer, room: <remote room id> }

inbound:
  - from: { platform: chatroom, account: chatroom-peer, room: <remote room id> }
    to: { platform: chatroom, account: chatroom-main, room: <local room id> }
```

## Loop prevention

Do not add the reverse direction as well. A symmetric pair forwards each message
back and forth until a hop limit stops it. The adapter only ignores messages it
sent itself, so a second adapter on the other side with its own rule creates a
loop. If a round trip is required, route it through distinct rooms and a rule that
does not accept forwarded events.

## Limits

Text only. Attachments, rich text, mentions, cards and edits are not relayed in
v1; a forwarded message carries its text and drops everything else.
