# Email adapter

One standalone file: `src/email-adapter.ts`. It speaks the channeld JSON-RPC
frames from `plugins/README.md`, has no relative imports and no dependencies
beyond Node builtins, so upload or copy the single file and point the account at
it. Outbound SMTP only; there is no IMAP or inbound subscription.

```yaml
accounts:
  - id: email-main
    platform: email
    adapter:
      command: ["node", "/opt/chatroom/email-adapter.ts"]
    env:
      EMAIL_SMTP_HOST: "smtp.example.com"
      EMAIL_FROM: "Chat room <room@example.com>"
      EMAIL_SMTP_USER: "room@example.com"   # optional, pair with PASS
      EMAIL_SMTP_PASS: "app-password"
```

| Variable | Meaning |
| --- | --- |
| `EMAIL_SMTP_HOST` | Required. SMTP server hostname. |
| `EMAIL_SMTP_PORT` | Default 587. |
| `EMAIL_SMTP_SECURE` | `1` connects with TLS directly (port 465). Default `0` uses plain TCP and upgrades with STARTTLS when advertised. |
| `EMAIL_SMTP_ALLOW_PLAINTEXT` | `1` permits sending when the server does not offer STARTTLS. Off by default because message content and credentials would cross the network in cleartext; use only on a trusted local relay. |
| `EMAIL_SMTP_USER` / `EMAIL_SMTP_PASS` | Optional. Set both or neither; AUTH LOGIN is used. |
| `EMAIL_FROM` | Required. Envelope sender and `From` header; may include a display name. |
| `EMAIL_TIMEOUT_MS` | Socket and operation timeout, default 15000. |
| `EMAIL_SUBJECT_PREFIX` | Default `[Chat room]`. Set an empty value to disable. |

`start` only validates configuration; the SMTP connection is opened per `send`.
Recipients are `target.room` addresses. The subject is the prefix plus the first
line of the text, truncated to 120 characters. Text is sent as UTF-8 base64. With
attachments the message becomes `multipart/mixed`: one text part and one base64
part per file, using `payload.attachment.mimeType` or
`application/octet-stream`. Missing or unreadable files and totals over 25 MiB
are permanent failures.

`Message-ID` is derived deterministically from `deliveryId` (falling back to
`idempotencyKey`), so retries of the same delivery share an id. SMTP itself has
no idempotency key: a retry after an `unknown` receipt can still deliver a
duplicate, which the stable `Message-ID` may let the receiving client collapse.
Replies are `sent` on 2xx, `retryable` on 4xx or a pre-DATA network failure,
`permanent` on 5xx, and `unknown` when the connection fails after the DATA
terminator. Credentials and message bodies are never logged.

Run the tests with `bun test plugins/email/tests`. They spawn the adapter under
Node against a local fake SMTP server; no external network is used.