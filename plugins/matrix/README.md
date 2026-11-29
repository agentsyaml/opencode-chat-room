# Matrix adapter

Standalone channel adapter for the room's newline-delimited JSON-RPC protocol
(`initialize`, `start`, `send`, `ping`, `stop`/`shutdown`). One TypeScript file,
no relative imports, `node:` builtins only, deleted-syntax-safe for Node 22.18+
and Node 24 native type stripping.

Text only: no attachments and no native replies.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `MATRIX_HOMESERVER_URL` | required | Base URL, for example `https://matrix.org` (trailing slash is stripped) |
| `MATRIX_ACCESS_TOKEN` | required | Bearer token sent in the `Authorization` header only |
| `MATRIX_INBOUND` | `1` | Set to `0` to disable inbound sync |
| `MATRIX_POLL_TIMEOUT_MS` | `30000` | `/sync` long-poll timeout |
| `MATRIX_HTTP_TIMEOUT_MS` | `10000` | HTTP request timeout added on top of the poll timeout |

```yaml
accounts:
  - id: matrix-main
    platform: matrix
    adapter:
      command: ["node", "/opt/chatroom/matrix-adapter.ts"]
      env:
        MATRIX_HOMESERVER_URL: https://matrix.example.org
        MATRIX_ACCESS_TOKEN: syt_...
```

## Lifecycle

- `initialize` answers with `displayName: "Matrix"` and
  `send: {text: true, format: ["text"], reply: "none"}`. No network work.
- `start` calls `GET /_matrix/client/v3/account/whoami` and stores `user_id`.
  When inbound is enabled it then calls `GET /sync?timeout=0`, keeps only
  `next_batch` (room history is discarded), and long-polls
  `GET /sync?since=<next_batch>&timeout=<MATRIX_POLL_TIMEOUT_MS>`.
- `stop` aborts the in-flight sync and exits 0.

Inbound `m.room.message` events with `msgtype: "m.text"` from other users are
emitted as `message.created` ingests with
`sourceDedupKey: matrix:<room_id>:<event_id>`; own messages, non-text messages,
and state events are skipped. Failed syncs, 5xx, and timeouts retry with
exponential backoff (1s to 30s); 429 waits for `retry_after_ms`.

## Sending

`PUT /_matrix/client/v3/rooms/{room}/send/m.room.message/{txnId}` with
`{msgtype: "m.text", body: text}`. The transaction id is
`chatroom-<sha256(deliveryId or idempotencyKey)[0..32]>`, so a host retry with
the same key reuses the same Matrix transaction and cannot double-post.
`event_id` is returned as the provider message id.

| Response | Receipt |
| --- | --- |
| 2xx with `event_id` | `sent` |
| 429 | `rate_limited` with `retryAfterMs` |
| 5xx, network error, timeout | `retryable` |
| other 4xx | `permanent` |
| non-empty `payload.attachments` | `unsupported` |

## Tests

```sh
bun test plugins/matrix/tests
```

The suite starts a fake homeserver on `127.0.0.1` with an ephemeral port and
spawns a copy of the adapter from a temp directory, so it never touches a real
homeserver.

## Limits

- Encrypted rooms are not supported (no Olm/Megolm); `m.room.encrypted` events
  are ignored.
- Inbound history is not backfilled: a fresh `start` drops everything before
  its initial sync, so messages sent while the adapter is down are not seen.
- The `since` token lives in memory only; a restart performs a new initial sync.
- `/sync` is not narrowed with a server-side filter, so large accounts download
  room state on every sync response.
- Each process handles one account; run one adapter per account.