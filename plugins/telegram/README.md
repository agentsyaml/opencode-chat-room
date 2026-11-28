# Telegram adapter

One standalone file: `src/telegram-adapter.ts`; the GitHub Release also attaches it as `telegram-adapter.ts` for download and upload through Platform integrations. It speaks the channeld JSON-RPC
frames from `plugins/README.md` and has no relative imports, so upload or copy
the single file and point the account at it.

```yaml
accounts:
  - id: telegram-main
    platform: telegram
    adapter:
      command: ["node", "/opt/chatroom/telegram-adapter.ts"]
    env:
      TELEGRAM_BOT_TOKEN: "123456:..."
      # Optional: enable inbound group messages.
      TELEGRAM_INBOUND: "1"
      TELEGRAM_INBOUND_CHATS: "-1001234567890"
```

| Variable | Meaning |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Required. BotFather token. |
| `TELEGRAM_INBOUND` | `1` starts the long-poll loop. Default off. |
| `TELEGRAM_INBOUND_CHATS` | Comma-separated chat ids accepted inbound. Required when inbound is on. |
| `TELEGRAM_BASE_URL` | Override the Bot API origin for a proxy or test server. |
| `TELEGRAM_HTTP_TIMEOUT_MS` | Per-request timeout, default 10000. |
| `TELEGRAM_POLL_TIMEOUT_S` | Long-poll wait, default 25. |

Outbound supports text, photos, and documents up to Telegram's limits (10 MiB
image, 50 MiB file) with native replies. Body text is sent as plain text, so
room Markdown markers arrive literally instead of risking a parse error. Text
longer than Telegram's 4096-character limit is split at code points and sent in
order; only the first part carries the native reply.

Within one adapter process, send progress is keyed by `deliveryId` (falling back
to `idempotencyKey`) and a hash of the chat and ordered parts, so a retry after
a partial send resumes at the first unsent part. A completed delivery returns
the stored provider message id without another request. The cache is in memory
and capped at 64 entries: an adapter restart can resend the first parts because
Telegram has no idempotency key.

Inbound accepts text, captions, the largest photo, and documents. Downloads use
`getFile` into a private temporary file; the adapter deletes it after the host
acknowledges the ingest. Deduplication is `telegram:<chatId>:<messageId>`.

Run the tests with `bun test plugins/telegram/tests`. They use a local fake Bot
API; real credentials and real network behavior are not exercised.