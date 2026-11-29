# Discord adapter

One standalone file: `src/discord-adapter.ts`. It speaks the channeld JSON-RPC
frames from `plugins/README.md` over Discord's REST API, has no relative imports,
and uses only `node:` builtins plus global `fetch`, so upload or copy the single
file and point the account at it.

```yaml
accounts:
  - id: discord-main
    platform: discord
    adapter:
      command: ["node", "/opt/chatroom/discord-adapter.ts"]
    env:
      DISCORD_BOT_TOKEN: "..."
      # Optional: poll channels for inbound messages.
      DISCORD_INBOUND: "1"
      DISCORD_INBOUND_CHANNELS: "123456789012345678,234567890123456789"
```

| Variable | Meaning |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Required. Bot token; sent as `Authorization: Bot <token>`. |
| `DISCORD_API_BASE` | API origin and version, default `https://discord.com/api/v10`. |
| `DISCORD_HTTP_TIMEOUT_MS` | Per-request timeout, default 10000. |
| `DISCORD_INBOUND` | `1` starts channel polling. Default off. |
| `DISCORD_INBOUND_CHANNELS` | Comma-separated channel ids accepted inbound. Required when inbound is on. |
| `DISCORD_POLL_INTERVAL_MS` | Delay between polling rounds, default 3000. |

`initialize` performs no network work. `start` calls `GET /users/@me` to validate
the token, then, when inbound is enabled, reads the newest message id of each
channel. Enable the bot's Message Content intent in the Discord developer portal;
without it, REST message content can be empty and inbound messages are skipped.
channel (`GET /channels/<id>/messages?limit=1`) without emitting it. The poller
then calls `GET /channels/<id>/messages?after=<lastId>&limit=50`. Messages from
bots and messages with empty content are skipped; the cursor advances only after
the host commits an ingest, so a failed ingest is retried on the next round with
the same `discord:<channelId>:<messageId>` dedup key. If a channel is empty at
start, its first observed message becomes the baseline instead of history being
replayed.

Outbound sends text with `POST /channels/<channelId>/messages` and returns the
provider message id. A `payload.parent.nativeMessageId` becomes
`message_reference: {message_id}`, i.e. a native Discord reply. Markdown is passed
through as Discord Markdown, and attachments are rejected with `unsupported`.

Discord caps message content at 2000 UTF-16 units. Longer text is split by
Unicode code point into consecutive messages; only the first part carries the
native reply, and the receipt returns the last message id. There is no send
idempotency: if a later part fails, the mapped failure is returned and a retry
resends the earlier parts, so the channel may show duplicates. This is an
in-process beta behavior, not a durable outbox.

HTTP outcomes map to receipts: 2xx `sent`, 429 `rate_limited` with
`retryAfterMs` derived from Discord's `retry_after` seconds, 5xx and
network/timeout errors `retryable`, and other 4xx (including 400, 401, 403, 404)
`permanent`. Logs go to stderr and never include the bot token.

Run the tests with `bun test plugins/discord/tests`. They use a local fake
Discord API and a copied adapter file; no real credentials or external network
are used.