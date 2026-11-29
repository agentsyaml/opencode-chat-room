# Webhook adapter

One standalone file: `src/webhook-adapter.ts`; copy it anywhere and point the
account at it. It speaks the channeld JSON-RPC frames from `plugins/README.md`
and has no relative imports or dependencies, so Node 22.18+/24 runs it through
native type stripping.

```yaml
accounts:
  - id: teams-room
    platform: teams
    adapter:
      command: ["node", "/opt/chatroom/webhook-adapter.ts"]
    env:
      WEBHOOK_URL: "https://example.webhook.office.com/webhookb2/..."
```

Four platform profiles share the adapter. The profile comes from the host's
`initialize` platform name, falling back to `CHANNELD_PLATFORM`:

| Profile | Display name | Sends | Text limit |
| --- | --- | --- | --- |
| `teams` | Microsoft Teams | `{text}` | 28000 characters |
| `googlechat` | Google Chat | `{text}` | 4096 characters |
| `wecom` | WeCom | `{msgtype:"markdown",markdown:{content}}` | 2048 bytes |
| `dingtalk` | DingTalk | `{msgtype:"markdown",markdown:{title:"Chat room",text}}` | 20000 bytes |

| Variable | Meaning |
| --- | --- |
| `WEBHOOK_URL` | Required. Full incoming-webhook URL, `http` or `https`. |
| `WEBHOOK_TIMEOUT_MS` | Per-request timeout, default 10000. |
| `CHANNELD_PLATFORM` | Profile fallback when `initialize` reports another platform name. |

Outbound only: `start` validates `WEBHOOK_URL` and opens no inbound
subscription. `payload.text` is sent as Markdown by default; WeCom and DingTalk
also accept `payload.format: "text"` (or `"markdown"`) to choose their message
shape. Attachments return `unsupported`. Text over the profile limit returns
`permanent` without splitting, because webhook retries have no idempotency.

Response mapping: 2xx with no non-zero `errcode` is `sent` (webhooks return no message id); 429 is
`rate_limited` with `retryAfterMs` from the `Retry-After` header (seconds) or
JSON `retryAfterMs` / `retry_after` / `retryAfter`; 5xx, network errors and
timeouts are `retryable`; other 4xx are `permanent` with a short detail. The
adapter never logs the webhook URL.

WeCom and DingTalk answer some failures with HTTP 200 plus a non-zero `errcode`;
this adapter parses the JSON body and returns `permanent` with a sanitized
provider message, so a failed webhook is not reported as sent. Teams and Google
Chat 2xx bodies are treated as sent unless they contain a non-zero `errcode`.

Run the tests with `bun test plugins/webhook/tests`. They use a local fake
server on `127.0.0.1` and spawn a copied adapter from a temp directory; real
webhooks and credentials are not exercised.