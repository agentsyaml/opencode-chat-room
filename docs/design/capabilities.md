# Capability design

ChatRoom describes what a side can do as **versioned features**, not as booleans.
The same vocabulary is used in both directions: an adapter declares what its
platform can do, and the center declares what ChatRoom itself can do when it
acts as a platform.

## Vocabulary rules

- Two levels, verb then noun: `message.<kind>` and `chat.<thing>`.
- One concept, one id. `message.image`, `message.file` and `message.audio` are
  separate kinds, not `message.attachment` with a type field; a new id is only
  added after the existing table has been checked for the same meaning.
- A platform feature maps to an existing id only when the semantics match:
  the same addressed object, the same ordering, the same mutation model. A
  platform that can "quote" but cannot address the quoted message does not earn
  `message.mention` or `message.reply`; it stays unsupported.
- A contract that only one platform can satisfy is prefixed (`feishu/card`) and
  never becomes a general id by convenience.

## The unit: a feature id plus versions

```json
{
  "message.text": [{ "version": "v1", "direction": "both" }],
  "message.image": [{ "version": "v1", "direction": "both", "limits": { "maxBytes": 10485760 } }],
  "message.file": [{ "version": "v1", "direction": "both", "limits": { "maxBytes": 52428800 } }],
  "message.stream": [{ "version": "v1", "direction": "send" }]
}
```

- **id** names a contract, not a platform: `message.text`, `message.forward`,
  `chat.members`, `skill.read`. A platform-specific contract uses a prefix,
  `feishu/card`; matching is exact, never prefix-based.
- **version** is matched exactly (`v1`, `v2`, `domain/v3`). An adapter may
  declare several versions of one feature; the host picks the highest it
  supports and refuses the rest. A new version therefore never requires
  dropping the old one.
- **direction** says `receive` (the side can deliver it to us), `send` (we can
  send it), or `both`. A host must not offer a send-only feature as an inbound
  path.
- **limits** carries numbers the host must respect: byte caps, member caps,
  cursor modes. The host enforces them; an adapter is not trusted to.

Undeclared means unsupported. There is no default-on feature and no "try it and
see": the host checks `selectFeature()` before every capability-driven call and
answers `did not declare <id>` otherwise.

## What an adapter declares

`AdapterCapabilities` in `packages/chat-room-channeld/src/protocol.ts`, sent in
the `initialize` handshake:

| field | meaning |
| --- | --- |
| `displayName` | how the account is labelled in the room settings |
| `features` | the feature id → versions table above |
| `attachments` | `kinds` (`image`/`file`) and `imageMaxBytes` / `fileMaxBytes` |
| `account.schema` / `account.env` | the settings fields the operator fills in; the key is the env variable the adapter reads, `type: "secret"` is masked |
| `send` | `text`, `format` (`text`/`markdown`), `reply` (`native`/`none`), and `idempotency` |

The handshake also carries `protocolVersions` and `eventSchemas`. A host that
does not know the adapter's protocol major refuses to start it and records the
reason instead of spawning it anyway.

## What the center declares

ChatRoom answers `GET /capabilities` with its own feature table
(`src/server/capabilities.ts`), so an outside agent can drive a room exactly as
it would drive any IM: `chat.list`, `chat.members`, `message.text`,
`message.history`, `message.forward`, `message.forward_targets`,
`chat.announcement`, `skill.read`. Each entry names the room action that
implements it; a feature the server does not implement is absent rather than
declared and failing later.

## Rules this buys

- A missing capability degrades explicitly: text-only platforms still get the
  message with a notice, and the notice is a decision the host made from the
  declaration, not a guess from an error response.
- Platform facts stay out of the host: no `if (platform === "feishu")` in the
  queue, retry or audit path.
- A platform can grow a feature without touching the host, and the host can
  raise its supported version without breaking adapters that still serve `v1`.

## Gaps this document does not cover yet (0.10)

- `adapterVersion` and `capabilitiesVersion` are not in the handshake yet; only
  the per-feature versions are. A structural change to the capability object
  itself currently has no negotiation.
- There is no "partial support" marker: a feature is either declared or not,
  and a platform that supports it with a caveat has to omit it.
- The cross-platform matrix (which platform implements which feature id) is not
  written down; it is the input for deciding what to implement next.

## What exists today

Read from the adapters, not from the plan. Counts are declared feature ids.

<!-- capabilities:start -->
| side | count | ids |
| --- | --- | --- |
| center | 9 | `chat.list`, `chat.members`, `chat.channels`, `chat.announcement`, `message.text`, `message.history`, `message.forward`, `message.forward_targets`, `skill.read` |
| feishu | 16 | `chat.list`, `chat.members`, `chat.announcement`, `message.text`, `message.post`, `message.mention`, `message.markdown`, `message.card`, `message.stream`, `message.image`, `message.file`, `message.audio`, `message.history`, `message.read_receipt`, `message.edit`, `message.recall` |
| slack | 2 | `message.text`, `message.markdown` |
| telegram | 3 | `message.text`, `message.image`, `message.file` |
| discord | 2 | `message.text`, `message.markdown` |
| matrix | 1 | `message.text` |
| email | 3 | `message.text`, `message.image`, `message.file` |
| webhook | 2 | `message.text`, `message.markdown` |
| chatroom (adapter) | 2 | `chat.list`, `message.text` |
<!-- capabilities:end -->

The skew is the useful signal: reply quoting, mentions, streaming, recall and
read receipts exist only for Feishu, so every other platform degrades to plain
text today. That is the list to work from, in that order.
