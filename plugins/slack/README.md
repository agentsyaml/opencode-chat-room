# Slack adapter

One standalone file: `src/slack-adapter.ts`. It speaks the channeld JSON-RPC
frames from `plugins/README.md`, uses only `node:` builtins and global `fetch`,
and has no relative imports, so copy or upload the single file and point the
account at it.

```yaml
accounts:
  - id: slack-main
    platform: slack
    adapter:
      command: ["node", "/opt/chatroom/slack-adapter.ts"]
    env:
      SLACK_BOT_TOKEN: "xoxb-..."
      # Optional: poll channel history for inbound messages.
      SLACK_INBOUND: "1"
      SLACK_INBOUND_CHANNELS: "C0123456789,C9876543210"
```

| Variable | Meaning |
| --- | --- |
| `SLACK_BOT_TOKEN` | Required. Bot user OAuth token. |
| `SLACK_API_BASE` | Web API base, default `https://slack.com/api`. |
| `SLACK_HTTP_TIMEOUT_MS` | Per-request timeout, default 10000. |
| `SLACK_INBOUND` | `1` starts history polling. Default off. |
| `SLACK_INBOUND_CHANNELS` | Comma-separated channel IDs accepted inbound. Required when inbound is on. |
| `SLACK_POLL_INTERVAL_MS` | Delay between history polls, default 3000. |

`start` validates the token with `auth.test`. Outbound sends use
`chat.postMessage` with `{channel, text}` and set `thread_ts` when the delivery
has a native parent. Body text is sent as-is, so room Markdown reaches Slack
literally. Attachments are not supported and return `unsupported`.

Inbound uses the Web API rather than Socket Mode. For each configured channel
the adapter reads the latest message once at start as a baseline, then polls
`conversations.history` with `oldest=<lastTs>&inclusive=false&limit=50` and
ingests messages oldest first. Bot messages and non-`thread_broadcast` subtypes
are skipped; plain messages and thread broadcasts from users are emitted.
Deduplication is `slack:<channelId>:<ts>`. The cursor advances only after the
host acknowledges an ingest, so a failed commit is retried on the next poll.

Required scopes: `chat:write` for sends, plus `channels:history` or
`groups:history` for inbound channels. The bot must be a member of each private
channel it polls; Slack reports `not_in_channel` otherwise, which maps to a
permanent send failure.

HTTP and Slack errors map to receipts: HTTP 429 and Slack `ratelimited` /
`rate_limited` become `rate_limited` with `Retry-After` seconds when present;
`invalid_auth`, `channel_not_found`, and `not_in_channel` are `permanent`;
5xx, network failures, and timeouts are `retryable`; other Slack errors are
permanent unless they are transient service errors. The token is never logged.

Run the tests with `bun test plugins/slack/tests`. They use a local fake Web API;
real credentials and real Slack behavior are not exercised.