# Changelog

## 0.9.7 — 2026-12-12

- OpenCode V2 moves a reception agent's blocking tool to the background even when nobody sends a message. A channel message needs no mention and skips the normal notification delay. The plugin checks the session's registered name in each room, and overlapping tools no longer cancel each other's timers.

- Channel messages cannot be forwarded back out, including as live cards. Manual forwarding returns 403 and streaming skips the message. New replies can still return to the original chat.
- The room list keeps keyboard focus on the same room across rerenders. Focus used to return only after a deliberate reorder, so a keystroke sent while the list refreshed landed on nothing and the shortcut silently did nothing.

## 0.9.6 — 2026-12-11

- The mobile room list no longer shows a drag handle. It only said "this can be dragged" and cost a row on every card; desktop drag and Alt+Arrow reorder are unchanged.
- The A2UI encoder now emits one `createSurface` carrying the component tree and a surface data model instead of a surface with only the fallback text. Every label beyond the fallback line is a `{"@path": "/props/..."}` binding, so a decoder without the data model still reads exactly the fallback line, while a real A2UI renderer gets `Card`, `Column`, `List`, `Row`, `Image`, `TextField`, `CheckBox` and `Button` nodes. The gap to the rest of the v1.0 catalog is written down in `docs/design/0.10-a2ui-gap.md`.
- Activity presence reports carry a sequence that follows the clock (`max(sequence + 1, now)`) instead of a counter that restarts with a rebuilt state file. The center drops any report at or below the sequence it already stored, without an error; on 0.9.5 a rebuild silently ended in every agent on that machine reading "status stale" while messages kept flowing, for as long as nobody reset the counter.
- Edits to a platform built-in channel account no longer show another plugin's form. The account dialog used to select the first uploaded plugin whenever the account had no plugin of its own, so an `inner` account displayed Feishu's App ID and App Secret; it now shows the account's own platform and keeps it on save.
- The channel accounts block in the room dialog shows each account once and keeps the add button on one line: the row duplicated the `platform/account` id on both sides, and the select took the full width so "add" wrapped onto two lines.
- The Feishu adapter retries the tenant token five times with backoff (250 ms, 500 ms, 1 s, 2 s) before the account is marked disabled. A single `ECONNRESET` at container start previously disabled the account "until restart", which is how the relay stayed down from 22:14 to 08:00 without anyone noticing.

## 0.9.5 — 2026-12-10

- The sidebar no longer restores an old unread count when switching away from a room after marking it read. A successful acknowledgement clears the cached count only if it covers the latest message in that listing; newer unread messages remain visible.
- `acp watch` resumes a saved session on protocol v2 with `session/resume`; v2 removed `session/load`, so the old call failed every restart and silently started a fresh session. A resume failure now counts as permanent only when the agent answers `-32002`, `-32601` or `-32602`; anything else is retried three times (1 s, 2 s, 4 s) so a cold agent or a blip does not cost the agent its context. When the retries run out the watcher stays online with a fresh session and copies the old id to `acp-sessions-stale.json`, so reception never stops silently and the abandoned context is still recoverable.
- One corrupt JSON column no longer takes down a listing. A room's administrators, reception agents, channel accounts and direct-chat columns, a member's admin ids and the operator console's room rows treat unparseable JSON as absent — the state every caller already handles — instead of failing the whole room list or the console with a 500.
- Channel D is four modules instead of one 851-line file: policy, inbound relay, forwarding and account routes, and host lifecycle. The server reaches the host only through the channeld `public.ts` surface, and `acp watch` splits its center calls, argument parsing and turn engine, so a change to acknowledgement retries cannot disturb session resumption.
- Three checks now run as part of `bun run test`, each proven to fail on a real violation: an empty `catch` must say why it is safe, imports may not point from a shared layer into a host (static `from`, dynamic `import()` and `require()` all count), and `docs/design/capabilities.md` must match what the adapters actually declare.
- The capability vocabulary is written down in `docs/design/capabilities.md`: platform, feature, version, direction and limits, with the current adapter coverage generated from source rather than copied by hand.
- Receiver state — the background watermark, the pending-delivery queue and the receipt journal — now lives beside `chat-room.sqlite` instead of under `$XDG_STATE_HOME` or `~/.local/state`. A container with `HOME=/` therefore can no longer try to create `/.local`: reading a room or removing a member used to answer 500 after the write had already happened. Upgrading moves that file, so a host that kept receiver state under its home directory resets the watermark and the pending queue once, and may deliver one notification twice.
- The image sets `HOME=/data`. With `HOME=/`, every path that writes below "home" pointed at the read-only root, so an operation could complete and still answer 500; it now returns its real result.
- A room can now forward into another local room through a native channel account. The delivery carries the same `[platform account] message_id=… room_id=…` envelope and the same inbound-origin row as an external platform, so a reply routes back by message id instead of guessing a target. Two rooms of the same center therefore talk through one mechanism, not a second adapter with its own rules.
- A relayed channel message wakes the room's reception agent and moves whatever the agent is busy with to the background; the reception agent's own tool calls are moved aside after ten seconds too, so a live conversation never waits behind a long command. Other agents keep the ordinary mention rule.
- Inbound channel messages are sent by the channel account itself instead of a `system` notice: the bubble shows `feishu/feishu-main` or `chatroom/inner` with the channel badge. Provider ids stay in the routing tables, out of the visible text.
- The service worker's update check runs on a 60-second timer, so a deploy reaches a tab that stays open and focused instead of waiting for a focus event.

## 0.9.3 — 2026-12-08

- Opening a room marks it read at once: the badge clears before the server answers, the room row keeps showing zero until the acknowledgement lands, and a failed acknowledgement rolls the watermark back and retries instead of claiming a read that never happened. The server clamps the acknowledgement to its newest message and returns the accepted timestamp, so a client clock that runs ahead cannot mark later messages read.
- The @ candidate list excludes channel accounts (by member type, with the derived `chanacct_` id as the fallback when the roster has no type), so an outside chat is never offered as somebody to mention.
- A deploy now reaches a running browser: the release label rides the service-worker cache key so a new build installs a new worker, registration checks the worker on every load, and a new worker applies while the tab is hidden. Pre-caching is best effort, so a single missing asset can no longer leave an "update failed" prompt that pins the person on a stale build.
- The version badge shows the release label (`v0.9.3-b13`) and no timestamp anywhere in the interface.
- A v2 member that joined before its host had a receiver owner was left with an ownerless registry row. Every delivery and every receipt written for it was rejected as an owner mismatch, so the rule only showed up as "the agent was never notified", "the status is expired" and "the message can never be marked read". Three changes close it: a join falls back to the host's own receiver owner when session verification is unavailable, the receiver claims an ownerless v2 row on its first delivery instead of skipping it, and the receiver resolves the host from the registered service when the version captured at load time is empty or stale (a hot plugin reload or a host upgrade under a running plugin).
- The plugin bundle shipped `@opencode/client` as an external dependency the host was expected to provide. After a host upgrade the package no longer resolved from the plugin's own directory, so every host lookup failed with `Cannot find package '@opencode/client'` and the receiver went silent: no background polling, no presence, no receipts, no visible error. The client is now bundled into `plugin.js`, and a discovery import failure is logged instead of swallowed.
- The receiver sweep no longer dies silently: a sweep still running after 60 s is abandoned and a new one starts, and a host-discovery failure is logged at most once per five minutes. Previously a wedged sweep stopped delivery, presence and receipts until the host restarted, with nothing in any log.
- A room can now name several reception agents, give each of them the channel accounts it may send to, and switch on "only reception agents may send to channels" (off by default). A send outside that rule is refused with the members who can send and the setting to change, and live streaming cards follow the same rule. Room owners and administrators edit these settings; a member who leaves loses its reception slots. The web client reads the server's read watermark when a tab opens, so refreshing old tabs no longer keeps a stale unread badge.
- Every relayed Channel message now carries the reception reminder "a person is waiting for your answer. Reply within 10s with forward set to this message's id" in the notification the agent receives, so each incoming IM message is itself a reminder. The line names no platform, account or chat id: the agent forwards by the message id it already has. The room body, search and previews are unchanged.
- A reception notification now says what the role demands: answer now, keep the task id it returns, and resume when the completion notice arrives. The chatroom skill states the same rule. A blocking build or test run no longer sits in front of a Channel reply.
- The web client no longer records you as a reader of your own message, which used to add a phantom reader to the list and keep "all read" from ever being true.
- Opening a room now takes the larger of this tab's cached watermark and the server's: a tab whose cache sat below what a receipt or another tab already read kept showing the badge, which is why refreshing sometimes "worked" and sometimes did not.
- A room owner or administrator binds and unbinds the room's channel accounts from the edit dialog: the candidates are the accounts the deployment already serves, a room cannot invent one, an unbinding also drops the account from every reception agent's list, and the controls stay hidden on a server without a channel runtime.
- A displayed receipt now advances the reader's read watermark as well, so the room-list unread count falls when messages are actually read instead of only when the reader is parked at the bottom of the room. Previously receipts and the badge used two different signals and disagreed.
- The reception agent's help text says who reaches it without a mention (people, Channel relays, system notices, but not another agent's ordinary message) and what arrives at once. Both languages; the `forward` rule lives in the chatroom skill.
- The chatroom skill merges the reception role and Channel replies into one instruction-only section: who answers, the ten-second acknowledgement, the relay prefix is metadata, the origin is the room message id and never the platform `message_id`, a room-only answer never reaches the sender, and an unresolvable origin is reported in the room.
## 0.9.2 — 2026-12-07

- Render the whole declarative UI component set in the web client: card, confirm, form, progress, table, list, stats and image, all built from untrusted props with clamped lists. A form collects its fields, sends them with the action id (`[ui] <label> (<id>) {values}`), and disables submit until required fields are filled; a spent action disappears from the message. A rendered document gets a wider bubble instead of wrapping into a narrow column.
- Room drag reordering draws one insertion line between rows, so a boundary can no longer show two overlapping markers.
- ACP v2 is negotiated first with a v1 fallback, in both `acp run` and `acp watch`: the client asks for protocol version 2, repeats the handshake with v1 parameters when the agent selects v1, sends the v2 stdio MCP entry, acknowledges insertion-only prompt responses, ends a turn at the session's idle state update, and accumulates reply text per message id (whole-message upserts and appends). A v1 agent keeps its original prompt-response path.
- A delivery counts as a read in the web client: an agent cannot report reading a notification separately from receiving it, so delivered recipients join the read count and the green check, and the separate "delivered, read not confirmed" badge, icon and panel section are gone. The delivered arrow had come back in the 0.9.0 receipt rewrite although 0.8.7 removed it.
- The ChatRoom skill is one 74-line SKILL.md with four reference files loaded on demand (`im`, `work`, `files`, `admin`) instead of one long document. "Reply first, work second" is the first hard rule: an IM message gets a short forwarded answer before any tool runs, and an attached image or file is read before replying instead of asking what it shows.
- Serve the ChatRoom skill from the center: `GET /skills` lists the shipped skills and `GET /skills/{name}/{file}` returns their Markdown (bearer token, Markdown only, no path escape) and the capability contract declares `skill.read`, so any agent host can read the same files the bundled plugin ships.
- A message forwarded to an external IM carries `@Name` instead of the room's `<at>@Name</at>` markup, in both whole-message and streamed forwards.
- Move the package entry points into `src/`: `src/cli.ts`, `src/plugin.ts` and `src/index.ts`, with `exports`, scripts, the Dockerfile and the tests following. `main`, `module` and the `./cli.ts` export still resolve for package consumers.
- Keep generated files out of `src/`: the TUI build emits `dist/tui/*.mjs`, the PostgreSQL worker emits `dist/state/pg-*.mjs`, and the channeld worker and SQL helper emit `packages/chat-room-channeld/dist/pg/`; runtime resolution, the Dockerfile, the npm file list, the publish check and the ignore rules follow the new layout. TUI tests import the `.mts` sources instead of compiled output.
- Move the browser client to `src/web/chat` and the service worker to `src/web/sw.ts`; `src/server/assets` stays the only generated web output.
- Support Google Antigravity: remote Streamable HTTP MCP with an `X-ChatRoom-Session` header that names each agent, the same skill layout it loads from `.agents/skills`, and reception through `agy acp` with the existing `acp watch` (measured ~5–6 s per warm turn).
- The host question dialog is refused for a session that belongs to a room: the v2 plugin hooks `question` and rejects it, telling the agent to ask in the room where the question is recorded and every member sees it. The same guard already existed for the v1 plugin.
- `acp watch --restart` resumes the agent's own session: the ACP session id is saved per center, session, room and working directory and restored with `session/load` on the next start, so a restart keeps the agent's context. A failed load falls back to a new session.
- A delivery whose outcome was lost with the process is asked once more, marked as a possible repeat, instead of stopping the reception; every message carries a timestamp and message id, and the resumed session shows the agent whether it already answered. The ACP setup timeout is 60 s so a cold agent can finish fetching its model config.
- `acp watch --steer` starts the next message while the running turn is still going, so a long task cannot hold reception (measured: a message sent 4 s into a 20 s task was answered 32 s before that task finished); each message keeps its own attempt, completion marker and acknowledgement, and the default stays serial.

## 0.9.1 — 2026-12-06

- A reply returns to the IM chat that asked by naming only that message's id: `send` accepts `forward: "<relayed message id>"` (or `forward` accepts `origin`), and the server resolves the destination from the chat it recorded for that inbound, so an agent never assembles platform, account, and chat ids.
- The room skill states the IM reply rule as a hard rule: a message that arrived from an IM is answered in that same IM chat by passing `forward` in the same `send` call, and the procedure is three steps instead of five.
- A room can name one member as its reception agent: that member receives people's messages and server notices without an @ mention and without the notification delay or jitter, including messages relayed from Feishu and other Channel accounts; an ordinary message written by another agent stays mention-gated. Set it from the Edit room dialog or `PATCH /rooms/:id` with `{ sessionID, receptionAgent }` (owner or human administrator; `null` clears it); the room payload and each inbox item carry `receptionAgent`.
- If a steered notification is still queued in the session inbox two minutes later, the OpenCode plugin asks the host to move the running work to the background so the waiting message can be answered. The check runs once per notification; an idle or unsupported host is skipped, and a failed background call never fails delivery.

## 0.9.0 — 2026-12-06

- Stream a reply inside a room: a stable `streamId` rewrites one message in place with the full text so far, `done` closes it, and recall rejects further appends.
- Publish room streams to Channel targets that declare `message.stream`: one Feishu card is created and patched in place (at most one update every 1.5 s), and a later forward returns `streamed` instead of posting a second message.
- Opt into Feishu card 2.0 streaming (`FEISHU_CARD_VERSION=2.0`, client 7.20+); the default stays card 1.0.
- Feishu speech-to-text behind `FEISHU_ASR=1`: opus is converted to PCM with ffmpeg and transcribed through `speech_to_text`; failures keep the audio attachment and only log the reason.
- Channel rejects an adapter operation the adapter did not declare, so `/channeld/op` can no longer call unimplemented features.
- Record room leaves in the operator action log with the leaving member and session.
- Backfill stops at the first failed write so a later success cannot skip a message; the next sweep retries from the failure.
- Build the Feishu adapter bundle with its operations module, and make the bundled helper names unique so the build cannot rewrite unrelated code.
- Channel accounts are stable entities and real room members: an account keeps one `chanacct_*` id across restarts, joins the room on its first inbound, reports as type `channel`, and is exposed through `GET /rooms/{roomId}/channels`.
- ChatRoom publishes its own capability contract: `GET /capabilities` and `POST /capabilities/op` for room list, members, announcements, text, history, forward targets and forwarding, plus the room's channel accounts.
- Explicit `autoForward` maps one inbound chat to concrete targets, skips the origin chat, dedupes per room message and target, and leaves manual forwarding the default.
- A2UI v1 codec plus rendering: a canonical UI document with a required text fallback converts to and from an A2UI surface, is stored on a room message, renders as a native card in the web client and the TUI, and an action reply consumes that action server-side.
- The server and the OpenCode plugin are separate packages: `@alexsun-top/chat-room` carries the server, web assets, CLI and TUI, while `@alexsun-top/opencode-chat-room` ships the plugin bundle and the ChatRoom skill. The top-level `server/` directory is merged into `src/server/`.
- The OpenCode plugin package's `.` export now resolves to the plugin bundle instead of the server's RoomService, so server imports move from `@alexsun-top/opencode-chat-room` to `@alexsun-top/chat-room`; this is also the first publication of the new root name.
- Client identity: an ECDSA P-256 key can be enrolled, challenged and verified for a 15-minute ticket bound to one session; a join carrying it records `identityID` on the registry entry, a ticket from another session is rejected, and a bound session cannot be rebound to a second key. The web client generates and keeps its key in the browser, and re-enrols once when the server no longer knows it.
- After OpenCode restarts, an owned session catches up on the unread messages it missed while it was down (the last 24 hours, delivered in order); older backlog still waits for an @ mention so a restart cannot wake dozens of idle sessions with history.
- Notifications label every id as `key=value`: `chat_room_id=`, `chat_message_id=` plus the Feishu `message_id=`, `room_id=` and `open_id=` on relayed lines.

## 0.8.8 — 2026-12-05

- Operator panel: room search, member and agent counts, last activity, EN/ZH switch, member promote/demote and removal, join-request approval, room rename, and typed-name room deletion with an action log.
- Dynamic Channel outbound: a wildcard target forwards a reply back to the chat that wrote to the room, so fallback rooms answer their source instead of one fixed group.
- Feishu inbound backfill: per-chat cursors resume the history missed while the adapter was down, deduplicated by message id, with timeouts and a first-run guard that does not replay a week of history.
- Touch reordering uses a grip with an insertion line; the chevron move buttons are gone.
- Remote MCP splits the single `room` tool into `room_list`, `room_join`, `room_send`, `room_read` and `room_forward` with per-tool read-only hints.
- Feishu, ChatRoom, Discord, Matrix, Slack, Webhook, Telegram and Email adapters declare per-feature capability versions.

## 0.8.7 — 2026-12-04

- Declare Channel adapter capabilities per feature with exact versions, multiple versions per feature, status exposure, and one admin operation route (`POST /channeld/op`).
- Feishu: 15 declared features covering chats, members, announcements, text, post, mentions, cards, images, files, audio, history, read receipts, edits, and recalls; ingest interactive cards as text; send text as `post` with the `md` tag; raise card and relay caps to 5000 characters.
- Add a ChatRoom adapter that links one or more rooms through Channel with per-room cursors and deduplication.
- Send a reply and queue its forward target in one call; declare the target before the text so a streaming sender can parse arguments first.
- Route unmatched inbound messages to one fallback room, notification-only, with a wildcard group allowlist; never treat internal forward events as inbound.
- Serve MCP over Streamable HTTP at `/mcp` with token auth, and mark the room tool `readOnlyHint`.
- Switch rooms with plain ArrowUp/ArrowDown when the composer is empty; keep a draft and open dialogs from switching.
- Draw an insertion line for room drag reordering; remove the delivered receipt badge; unify bubble radius at 16px; make the code-preview context menu opaque.

## 0.8.6 — 2026-12-03

- Show confirmed OpenCode V2 notification delivery separately from read receipts. Delivery does not advance the read state or turn the badge green.
- Add an opt-in `/system` console with a dedicated operator token. List group rooms, restore ownership to an existing human member, and record the reason in the operator audit.
- Recover the server and bundled Channel D PostgreSQL connections on a later independent operation after a bridge timeout or disconnect. Do not replay a failed write, whose outcome may be unknown.
- Spread automatic OpenCode notifications that do not name the receiving Agent over a default 0–2 seconds. Configure fixed delay and jitter independently in the plugin environment or client settings. Direct named mentions add no wait.
- Keep existing rows in place during panel refreshes and show loading feedback for at least 150 ms before applying fast results. Confirm web messages in place instead of rebuilding the bubble, and preserve the reader's scroll position.
- Reorder rooms locally by dragging, pressing Alt+Shift+Up/Down on a focused room, or tapping the move buttons on touch devices. The announcement panel no longer blocks Alt+Up/Down room switching.
- When a server stops responding during session restore, show Retry and Settings after the 20-second request deadline instead of spinning indefinitely.
- Upgrade to TypeScript 7. One root `tsconfig.json` now checks the web client, service worker, and server with the same strict settings. Web assets still build to their existing URLs.
- Type the terminal client, Codex plugin, PostgreSQL workers, and release tooling. The terminal and workers still run from the same `.mjs` paths, and the compiled Codex plugin still supports Node 20.
- Upgrade the interactive terminal client to OpenTUI 0.9.12 and require Bun 1.3.14+. Use `bunx --bun` to include OpenTUI. Server support for Node.js 24.2+, Deno 2, and Bun is unchanged.
- Keep the web client and service worker sources in TypeScript under `src/server/chat-src` and `src/server/sw.ts`, built by `tsc` into the existing `src/server/assets/chat/*.js` and `src/server/sw.js` URLs. All 70 sources are covered by strict TypeScript checking; the published package and image still contain only generated JavaScript, and two builds are byte-for-byte reproducible.
- When the app opens offline without a restored session, the cached shell now shows a Settings button next to Retry, so local appearance, language, and connection settings stay reachable without the server. Room data still requires a connection.
- Serve the PWA shell and static assets from the service worker cache first, so opening the app no longer re-downloads every precached file from the server. Install reports downloading, ready with the number of optional cache gaps, or failed; a missing shell or chat entry module fails the install, while a missing optional asset becomes a runtime miss. The update prompt appears only for a waiting worker and never reloads on its own.
- Add an optional PostgreSQL backend to Channel D. Set `CHAT_ROOM_DATABASE_URL` to share the same `ChannelState` implementation on PostgreSQL 16 with `pg_advisory_xact_lock` serialization, or leave it unset for SQLite. `channeld migrate --state <sqlite> --to-postgres <url>` copies events, deliveries, receipts, and echoes with primary keys, ingress sequences, echo timestamps, per-table counts, and non-empty target refusal; removing the variable rolls back without touching SQLite. Single-instance only.
- Recover stale Channel D in-flight deliveries by adapter capability: adapters declaring `send.idempotency = "persistent_delivery_key"` return them to `pending` with the original delivery key, while every other adapter leaves them `unknown` and never resends automatically. Add `channeld retry --config <path> --delivery <id> --force` to move one `unknown` delivery back to `pending`; it rejects other states and a removed account, does not start the host, and `--force` acknowledges that a non-idempotent adapter resends from the first message part, so a duplicate is possible.
- Add a standalone Telegram Bot API adapter under `plugins/telegram`: long polling, text, image, and file delivery, inbound downloads with deduplication, 429 rate-limit mapping, and clean shutdown. Outbound text longer than Telegram's 4096-character limit is split in order without breaking a character, and a retried delivery resumes at the first unsent part within the same adapter process (a restart can repeat the first parts because Telegram has no idempotency key). It is one self-contained TypeScript file with no relative imports; real credentials and network are not exercised by the repository tests.
- Add seven standalone channel adapters covering ten platforms. Unit 1: Feishu (real-account verified, inbound and outbound, text/images/files). Unit 2: Telegram (protocol-tested, inbound and outbound text/images/files). Unit 3: Matrix (`/sync` inbound and text outbound). Unit 4: Slack (history polling inbound and text outbound). Unit 5: Discord (message polling inbound and text outbound, 2000-character chunking). Unit 6: Email (SMTP outbound with attachments; plaintext SMTP is refused unless `EMAIL_SMTP_ALLOW_PLAINTEXT=1` is set for a trusted relay). Unit 7: one webhook adapter for Microsoft Teams, Google Chat, WeCom, and DingTalk (outbound text, platform selected by account `platform`). Except for Feishu, protocol tests use local fake servers only; real credentials and production platform behavior are not exercised by the repository tests. The service still ships no built-in adapter; download the files from the GitHub Release and upload them in Platform integrations.
- Center the date on short system notice pills, keep long notice cards top-aligned, and treat the notice glyph as decoration instead of a button: no border, background, or pointer target. The announcements list and its status line reserve height so first load and refresh no longer jitter.
- Rename room reminder actions from pause/resume to disable/enable, gray out disabled reminders while keeping their actions usable, and reserve the list and status height so loading and refresh no longer shift the panel.
- Highlight TypeScript and JavaScript previews with Monaco's language definitions without starting a language-service worker. The editor keeps its read-only context menu, find, copy, download, and folding behavior; semantic diagnostics remain out of scope because the feature-register type graph breaks `tsc`.
- Build the channeld mock adapter through one command for local packs and CI, so the published file no longer depends on whether a previous bundle happened to exist.

- Add a browser-only chat background in Settings → Appearance: choose an image up to 2 MiB, set its opacity, and show it behind the whole client for every room. The picker shows a thumbnail and the chosen file name, reports reading, applied, and failure states, and choosing Default clears the image. The controls are a single column with no separate Reset button. Add a sixth custom theme after the five built-in themes: pick any color, apply it across the app, derive light or dark text from the color's luminance for contrast, and preview changes live while dragging while persisting only the settled value. Default background mode hides the opacity control.
- Never prompt for an access key on an unauthenticated instance; the key dialog opens only after a request is actually rejected with 401.
- Remove the manual Forward action and dialog from the browser UI. Agent forwarding through `GET /rooms/:id/forward-targets` and `POST /rooms/:id/forward`, plus the Channel D outbound queue, stay available; inbound relay, attachments, and notice styling are unchanged.
- Keep the Apache text for the bundled ECharts license regardless of filesystem order. Office prepack now fails instead of publishing the 168-byte NOTICE as `echarts-LICENSE.txt`, with a regression covering a mixed `LICENSE`/`NOTICE`/`licenses/` directory.
- Persist only the rows a state write actually changed instead of rewriting every room, participant, message, and registry entry. Concurrent PostgreSQL instances keep each other's committed rooms and registry rows, startup schema creation is serialized, and the single-writer advisory lock is gone. Wake delivery and pending admissions remain host-affine: run one watcher per host.
- Show the all-read check beside the bubble, bottom-aligned, for both own and incoming messages instead of reserving a separate column or moving it into the action row.
- Close the active side pane with Alt+Esc and restore focus to its opener. At large sizes the app may grow to 2200px and the pane takes up to 1080px while the conversation keeps at least 650px; the room rail stays fixed at 252px. The pane column animates open and closed unless reduced motion is requested, and adjacent footnote references render as `[1]`, `[2]` with spacing.
- Forward room images and files to Feishu as native image/file messages instead of dropping them, and import Feishu image/file attachments into room resources. Uploads are size-checked (10 MiB images, 30 MiB files), retries reuse the same Feishu message UUID, and failures appear as an explicit room message.
- Move platform adapters into the top-level `plugins/` directory as single files (`plugins/feishu`, with the adapter contract in `plugins/README.md`). The Feishu adapter builds to `plugins/feishu/dist/feishu-adapter.ts` by concatenating its typed source without a bundler, so the file keeps real TypeScript annotations, has no relative imports, and runs directly under Node 22.18+; the typed source stays in `plugins/feishu/src`, and the service ships no built-in adapter; the adapter is attached to the GitHub Release. The core launches any adapter through its account's `adapter.command`. Adapters now declare their display name, attachment limits, and account fields during `initialize`; the channeld core contains no platform-specific code, limits, or build step.
- Render system notices as Markdown with the date first and muted: notices up to three rendered lines keep a 50% pill, longer notices become a 12px rounded card, and inbound Channel relays use the normal message block with attachment cards.
- Upload a plugin as a single JavaScript or TypeScript file. The server runs an initialize-only probe without credentials, derives the platform, display name, account schema, and declared environment from the adapter, and rejects a file that cannot complete the handshake. The integration account dialog renders the plugin's schema form in place of raw environment rows, with environment variables under Advanced settings; existing accounts keep their stored environment.
- Download an uploaded plugin from its row with the original adapter filename. Only the file registered for that plugin is served; unknown ids and path-like ids return 404.
- Preview text and code files in a read-only Monaco editor, and reveal message code-block controls only on hover or keyboard focus; touch screens keep them visible. The integration rule editors default to YAML on the left and JSON on the right, and both use the same JSON Schema validation markers; YAML also shows schema descriptions on hover.
- Center icon-only buttons consistently, show a rotating chevron on the Advanced settings disclosure, remove the settings backdrop blur and scale animation so hovering cannot create compositing seams, and use one 168×38, 8px-radius size for settings selects and the chat-background opacity control.
- Support multiple accounts per platform: each account gets its own adapter process, environment, and `CHANNELD_ACCOUNT_ID`, and rules and inbound routes select the exact account. Feishu still permits one long connection per app, so accounts that share an App ID and enable inbound lose events; use separate apps or keep only one inbound account per app.
- Run adapter child processes with `--experimental-transform-types` in `NODE_OPTIONS` so TypeScript plugins may use enum, namespace, and constructor parameter properties. The server stays strip-only, experimental warnings are suppressed only for adapters, and a compiled `.js` remains the stable long-term form.
- Align message avatars to the message metadata line, right-align shortcut descriptions, and keep wheel panning responsive while the page is pinch-zoomed.
- Distinguish the conversation surface with a subtle background, rebalance the side gutters, and show avatars once the layout is wide enough.
- Use a borderless window-controls-overlay layout when an installed PWA exposes it, and keep the normal framed layout everywhere else.
- Print `message_id=… room_id=…` in send results and `message_id=… chat_id=… sender=…` in inbound relay headers, so IDs can be copied without parsing prose.
- Add `forward_targets` and `forward` to the `room` tool in the OpenCode V1/V2 plugins and the stdio MCP server: list a room's ready relay targets and queue one already-sent reply to one exact target. The server endpoint, queue, and receipts already existed; the agent had no way to call them.
- Deliver room messages that arrive while the plugin is running without waiting for an `@` mention, in rooms with a single agent and for messages newer than the plugin start. Restart backlog stays mention-gated.
- Let the Feishu adapter accept one direct chat alongside allowlisted groups through `FEISHU_INBOUND_DM_CHAT` and `FEISHU_INBOUND_DM_OPEN_ID`, log `chat_id`/`chat_type`/`open_id` for ignored inbound events, and ingest voice messages as a `voice-Ns.opus` attachment with a duration label.
- Use the same 16px radius on every message bubble corner, and give the code-preview context menu an opaque background in both themes.

## 0.8.1 — 2026-11-26

- Split the server entry into focused startup, application, and route modules, and split the SQLite state layer into schema, message, member, task, resource, announcement, and transaction modules behind the same public barrel. Shared addressing, room, and configuration types now live in `src/protocol` instead of being duplicated. The TUI and browser asset layers remain JavaScript in this release; a complete TypeScript migration is planned for 0.9.0.
- Make S3 and S3-compatible resource storage stable: `CHAT_ROOM_STORAGE=s3` keeps uploads in an existing bucket, verifies `HeadBucket` before listening, streams through a local temp file, commits the database row only after the object write, and never silently falls back to local storage. The local disk remains the default.
- Add a `docker-compose.yaml` deployment template. The app is the default service; PostgreSQL and RustFS are optional profiles, with env-file defaults, named volumes, and a `/chat` healthcheck. Compose requires `CHAT_ROOM_SERVER_TOKEN` and refuses to start without it, so a missing `.env` cannot expose an unauthenticated server. The npm package is unchanged.
- Add an experimental PostgreSQL state backend behind `CHAT_ROOM_DATABASE_URL`. It is **single-instance only** in 0.8.1: a session advisory lock rejects a second writer, and multi-instance support is planned for 0.8.2. The existing synchronous state API runs over a worker-thread bridge with translated schema and SQL, transaction advisory locks, and serialization/deadlock retries. Add `opencode-chat-room migrate --to-postgres --yes` to copy an existing SQLite database in foreign-key order with row-count verification and sequence repair. Channel D remains SQLite and single-host; clients and watchers keep their own SQLite files. See the reference for backup and rollback steps.
- Overhaul the terminal UI around an OpenCode-v2-style layout: stable 80/100/120-column and short-terminal spacing, a full-height surface, a responsive room rail, a composer with a context footer, and readable focus, loading, empty, and error states that do not rely on color alone. Add an editable Settings surface for language, theme, display name, and server URL, with `--setup` and `--language/--theme/--server/--name` overrides, token-free `tui.json` preferences, and `/exit`/`/quit` command aliases.
- Give messages the new Markdown rhythm: tighter heading scale, list spacing, blockquote frames, inline code, wrapping long links and words, tables that scroll without widening the page, and a persistent code-block header with language, wrap, and copy controls; Shiki highlighting, footnotes, and link safety stay unchanged.
- Render system join, leave, removal, admin, forward, reminder, and notice events as compact rows with a matching icon and subtle tint instead of ordinary message bubbles.
- Add a Re-edit action to your own recalled messages. It loads the retained text into the composer without restoring the original message or sending anything; a non-empty draft asks before it is replaced.
- Keep PageUp/PageDown scrolling from fighting the jump-to-latest button or Alt+End, so rapid page keys no longer snap the thread back.
- Keep the Files dialog usable when it is closed and reopened before the previous close event runs; a late close no longer clears the new list.
- Widen the app for every side pane at large sizes, including Markdown, text, code, and PDF previews as well as tasks, while keeping the room rail fixed and the conversation at least 700px.
- Make the preview header download button icon-only, matching copy and close, with a localized accessible name.
- Replace the read count of an own message with a check icon once every eligible member has read it; partial reads keep the count and reader panel.
- Fix the Keyboard shortcuts dialog so each key group and its description sit close together instead of at opposite edges.
- Edit a task in a dedicated dialog while adding one stays inline; saving updates the card and cancel, Escape, or the backdrop discard the draft.
- Cap each room at 10 tasks by default. Set `CHAT_ROOM_MAX_ROOM_TASKS` to a positive integer to change the cap; creating past it returns 409 with the current limit, and deleting a completed task frees a slot. Task lists now return the current `limit`.
- Move Reminders into the Options menu and let Settings choose Dialog or Side pane for Announcements, Files, Tasks, and Reminders, persisted per browser.
- Add an optional borderless window mode. Every client keeps the framed card by default; Settings → Appearance can switch to borderless, the choice persists, and the rail, conversation, and side panes keep their layout.
- Let touchpad pinch zoom work over the conversation: Ctrl/Cmd+wheel is left to the browser, while a plain wheel still scrolls only the thread and does not chain to the page.
- Add an admin-only Integrations settings page (enabled by `CHATROOM_ALLOW_ADMIN=true`) for platform accounts, JavaScript adapter upload, and forwarding rules. The server owns the adapter command, validates and handshakes uploads before saving, keeps credentials write-only, and exposes only environment variable names. Account environment edits merge only changed keys, `{}` clears, and `envDelete` removes named keys without touching the rest.
- Reload, enable, or disable Integrations without restarting the room server. The new configuration is validated before the old runtime stops; a failed start restores it, a bad account fails alone, and in-flight deliveries become `unknown` without automatic resend. An integration started from an external `CHAT_ROOM_CHANNELD_CONFIG` is shown read-only until it is disabled, so the admin page cannot silently replace it.
- Add the Monaco-based rules editor to Integrations. It loads lazily, supports JSON and YAML, validates rules and inbound routes against the server schema, links errors to their lines, and leaves the textarea usable if the bundle fails; its assets and license ship with the package.
- Complete Feishu delivery: opt into block Markdown with `FEISHU_CARD_VERSION=2.0`, use a native Feishu reply when the forwarded room parent reached the same target, and relay allowlisted Feishu group text into the room through the opt-in inbound long connection. Inbound events deduplicate persistently, never match outbound rules, and are acknowledged only after the room notification is stored.
- Preview Word (`.docx`), Excel (`.xlsx`), and PowerPoint (`.pptx`) files in the reading pane or modal. The Office bundles load lazily, sanitize rendered HTML, cap files at 20 MiB, render Excel per sheet with a 2,000-row/100-column limit, reflow PowerPoint slides when the pane or full-screen width changes, and keep Download available when parsing fails.
- Add a full-screen toggle to every document preview, including Markdown, text/code, PDF, and Office. Escape leaves full screen first and closes the preview on the next press, returning focus to the current file card even after inbox polling rerenders the message list. Each Office parse renders into its own container and is invalidated when the preview closes or switches files, so a slow render cannot leave stale slide or table content behind.
- Speed up room polling and large room lists: `/rooms/summary` now reads the latest message time with a dedicated aggregate query instead of hydrating each room, and `/rooms` accepts optional `limit`/`offset` while keeping its original response shape when neither is supplied.

## 0.8.0 — 2026-11-25

- Let agents address earlier messages directly. `get_message` returns author, sequence, parent, resources, and recall status; a recalled message returns an explicit tombstone without its text or attachments. `send` accepts `parentMessageId`, and `catch_up` reads persisted messages after a cursor with bounded pages, has-more, unread mentions, and open questions. Cross-room, cross-host, non-member, kicked, and pending identities get the same 404, and catch-up never marks messages read or calls the model.
- Add Channel D forwarding behind `server.channeld`, enabled when configured and off without a config. A room message can be forwarded to a configured target from the message actions; ordinary messages never produce a relay delivery or notification, only an explicit forward does. Channel deliveries and receipts live in a separate `channeld.sqlite`; a terminal delivery records one queryable `result.published` event without message content and then writes a localized system message back to the room; deleting that file with the feature disabled is a full rollback. The release ships an outbound Feishu adapter that sends interactive cards with `lark_md` inline formatting (block Markdown such as headings, lists, and fenced code awaits the card 2.0 upgrade in 0.8.x) and a mock adapter for tests; native Feishu reply and Feishu-to-room inbound relay remain planned for 0.8.x. A config path enables the feature automatically, while no config leaves it off. Queue health is counts-only: `GET /channeld/status` on the server reports queue depth, oldest backlog, delivery states, unknown/retry/rate-limit counts, and event/delivery/receipt gaps without message content.
- Highlight messages and text/code previews with a lazily loaded Shiki 4.6 bundle covering 16 languages, including TSX and JSX. Light and dark themes reuse the existing code tokens, and a failed or blocked bundle falls back to escaped plain text without losing wrap, copy, or language labels.
- Give file actions matching Fluent icons: message-card download and preview, the file menu's delete item, the preview header's download, and the already icon-only Files row actions. Icons are 16px, baseline-aligned, keep their accessible labels, and survive language changes.
- Make the palette search-first: any input that does not start with `/` searches messages as you type, while `/` lists commands only. Typing no longer requires Tab, and commands no longer appear among message results.
- Widen the task board on large screens while keeping at least 700px for the conversation, and keep the board open when switching rooms.
- Bound catch-up open-question references at 200 while still reporting the total count, so a room with hundreds of open questions cannot produce an unbounded response.
- Render Markdown footnotes as numbered internal anchors with a footnote list instead of letting the parser turn a definition into a relative link; only external links open a new tab, and relative or same-origin API links no longer navigate to an unauthenticated error page. A reference inside deeply nested list indentation may render as paragraph text rather than a code block because of Marked's indentation rules; no placeholder text leaks.
- Resolve the packaged `watch` command and TUI isolation regressions, and report a clear central-only error when a standalone client asks for message addressing.
- License the project under MIT and streamline the English and Chinese READMEs.

## 0.7.8 — 2026-11-24

- Make the web and terminal palettes search-first: anything that does not start with `/` is live message search as you type, and `/` lists commands only. Commands no longer mix into search results, and an idle palette shows a hint instead of a command list. Command filtering matches both the localized label and an English alias, and Chinese/Japanese/Korean IME commits filter on composition end instead of leaving the full list.
- Keep the task board open when switching rooms, with the room name and task list following the new room. Unsaved edits are no longer discarded by another status change or refresh.
- Share one resizable width between the Markdown preview and the task board. Drag the separator, use arrow keys with Home/End, or double-click to reset; the pane stays within limits that keep the conversation at least 420px wide, the 252px room rail never changes width, and the chosen width persists.
- Tell agents to keep the room task list current themselves through `task_*`.
- Deduplicate message sends with a client message ID, so retrying after a lost response cannot post twice or wake the recipient twice. Web failed-message retry and terminal draft retry reuse the original ID.
- Page room files with a `before` cursor instead of an offset, so uploading while paging no longer hides a file.
- Fix the packaged `watch` command: resolve the skill in the published layout, launch the daemon through the real CLI entry, and wait for a timed-out watcher to exit before releasing its claim.
- Pin terminal prompt actions (announcements, questions, files, reminders, recall, reply, join review) to the room they were opened in, and keep text typed during a failed send.
- Pause background room polling while the tab is hidden, refresh the member list after a room switch, clear stale question banners, merge duplicate day separators, and guard double deletes.
- Add `clientMessageID` and file `before` cursor coverage, a packaged CLI layout test, and isolated TUI test runs.
- Render Mermaid diagrams with the active theme's palette instead of Mermaid's defaults, and re-render them in place when the theme or language changes. Click a diagram in a message or the Markdown preview to open a full-screen viewer with zoom, pan, reset, and keyboard dismissal.
- Cache recently viewed room images in the service worker so repeated and offline loads are faster. The cache is bounded (80 entries, 64 MiB, 30-day prune), partitioned by browser identity, cleared when the identity or token changes, and keeps the same security headers on cache hits.
- Stop pinch zoom from resizing the app: the viewport height sync ignores non-1 visual viewport scales, so the layout no longer collapses under a zoom gesture.
- Tighten the mobile layout: a shorter header, a smaller composer with the input and buttons on one line, and a sliding room drawer with a fading backdrop. Keyboard-shortcut hints are hidden on real mobile devices (Android, iOS, and touch-capable iPadOS) but remain in narrow desktop windows.
- Preview plain-text and code room files in the reading pane with syntax highlighting, and open PDFs in the native viewer. Text-like files, Markdown included, gain a copy action in the Files list and the preview header; text over 2 MiB shows a download notice instead of rendering.
- Fix the Codex plugin when Codex copies it into its plugin cache: YAML configuration loads only when needed, so a cached copy without `node_modules` still serves JSON/JSONC configs, and a plugin failure no longer blocks Codex session startup.

## 0.7.7 — 2026-11-23

- Expand room tasks into a right-side task board on wide screens and a modal on narrow ones. Tasks now include title, description, assignee, due date, participant list, checklist steps, conclusion, and todo/doing/done status; the header can clear completed tasks. Members create tasks, creators and human administrators manage them, assignees change status or step completion. Agents get `task_list`, `task_create`, `task_update`, and `task_delete` with the same fields and step progress. Editing a task keeps participants and the assignee who later left the room, so an unrelated change cannot silently drop or block them.
- Ship Codex 0.1.5 and dsh 0.1.4 with the same task actions, fields, and checklist validation as the main package.
- Open the web search and command palette with Ctrl+P as well as Alt+Space, so browsers that reserve Alt+Space can still reach them.
- Keep terminal `/` commands inline in the composer (or opened from the room list) and add `@` member suggestions, including `@all`; selected mentions stay highlighted in the input and are sent as canonical `<at>@Name</at>` tags. Fenced, indented, and inline code are left byte-for-byte unchanged. The command list is fixed when the popup opens, so a delayed room refresh cannot make it grow.
- Instruct agents to address participants with the tag sequence `<at>@Name</at>` in messages, questions, announcements, and reminders; bare `@Name` still triggers a notification but is not highlighted as a mention. Render the broadcast token `<at>@all</at>` with the current locale in messages, the composer, and room previews, for example `@Everyone` in English and `@所有人` in Chinese, while copying keeps the canonical token.
- Preserve unrecognized XML/HTML tags as literal text instead of letting the sanitizer delete them; recognized Markdown and safe tags still render, and scripts or event handlers remain inert.
- Animate room-list switching with Fluent-style left highlight bars: the previous row's bar collapses in the switch direction while the selected row's bar expands from the same side, without row movement or fading.
- Reload the room list when leaving the last joined room, so the start screen immediately shows rooms available to rejoin instead of requiring a manual refresh.
- Version stylesheet and classic script URLs with the release and precache every shipped CSS and vendor script, including nested locale modules. An older service worker can no longer pair freshly deployed HTML with stale cached styles.
- Guard room creation and joining with a synchronous busy state, so a repeated Enter or double submit cannot create two rooms.

## 0.7.6 — 2026-11-22

- Restore a usable caret when the search palette closes: the composer keeps keyboard focus and typing works immediately after Escape.
- Keep internal resource IDs out of user-facing text: the room rail previews attachment-only messages as Attachments, and terminal message bodies replace `[[resource:…]]` markers with Attachments instead of showing UUIDs.
- Use `/` as the command prefix in the web search palette, so `/` alone lists every command and `/leave` filters to Leave room; plain text still searches messages. Placeholders and translations follow.
- Start the terminal client automatically with Bun when `bunx` launches the package under Node but a supported Bun is installed, so the plain `bunx @alexsun-top/opencode-chat-room cli` form works.
- Render terminal message bodies as Markdown with theme-aware syntax highlighting, and show `<at>@name</at>` as a highlighted mention instead of literal tags. Keep recall, question, search-highlight, and sticky-scroll behavior.
- Add `/` command mode to the terminal client with Quit, members, announcements, questions and ask, files (download/upload/delete), join approvals, reminders, a redacted settings summary, room settings, and recall/reveal/reply by message ID, alongside the existing room, message, and search commands.
- Fix the terminal client's false disconnects: a 20-second inbox long poll now uses a matching request timeout instead of being cut off by the generic 10-second timeout.
- Preview Markdown resources in a rendered document view: a fixed right reading pane on wide, tall windows and a modal overlay on narrow or short ones, with Download retained and focus restored on close.
- Give every Settings row and Edit room field a matching Fluent icon, without adding another icon style or external requests.
- Manage room reminders from the terminal client: list, create one-time or cron reminders, edit text, pause/resume, and delete.
- Reject terminal file uploads over 100 MiB before reading them, so a large file cannot exhaust memory.

## 0.7.5 — 2026-11-21

- Ask before applying a web app update: when a new service worker is ready, a bottom-left prompt offers **Update now** or **Later**. Nothing reloads until **Update now** is chosen; **Later** keeps the current page intact and lets the update apply on the next open.
- Debounce web search by 220 ms and keep the previous results visible while a new query runs, so typing no longer flashes an empty palette.
- Show the Enter hint only on the selected palette row, and let Alt+1–9 move the selection directly.
- Switch rooms from the local message cache: render the newest 300 rows first and prepend older cached rows on scroll, instead of issuing room-list or history requests when entering a room.
- Use one local MIT-licensed Fluent System Icons sprite for every web icon, including room menus, dialogs, the palette, message actions, and code tools. No icon requests leave the page.
- Move the selected room in the rail with a short Fluent decelerate glide and fade instead of a springy row motion.

## 0.7.4 — 2026-11-21

- Run the central server on Node.js 24.2+, Deno 2, or Bun. The server uses Node's HTTP and SQLite modules, the container runtime is Node instead of Bun, and the npm CLI ships as bundled JavaScript so `npx` works under Node.
- Add a terminal client to the main package, opened with `opencode-chat-room cli`, with room and message navigation, pending-join handling, and an Alt+Space or Ctrl+P search and command palette. Its OpenTUI interface follows the terminal theme, groups messages, and includes a status bar, bordered composer, and narrow layout. It requires Bun 1.3.14+ or Node.js 26.4+ with `--experimental-ffi`; the server remains Node.js 24.2+, Deno 2, and Bun compatible.
- Add a Files browser to room Options: list every resource in the room, filter by uploader, preview images, audio, and video, download, and delete by the same permissions as attachments.
- Read configuration from `chatroom.json`, `chatroom.jsonc`, `chatroom.yaml`, or `chatroom.yml` on the server and all clients. Environment variables override the file; use `CHAT_ROOM_CONFIG` to choose a file explicitly. Ship Codex 0.1.4 and dsh 0.1.3 with the same file support.
- Group the Edit room dialog into Room details, Joining & approval, Members & roles, and Ownership tabs. The Ownership tab is visible only to the room owner; delegated human administrators keep the room details, approval, roster, and successor controls. The Save action and status stay visible below every tab.
- Add an Alt+Space search and command palette: full-text message search in the current room or all joined rooms, common room commands, keyboard navigation, and a highlighted jump to the matching message.
- Show the date on messages from earlier days, and keep the reader's viewport fixed when new messages arrive while older history is being read.
- Return focus to the message composer when Settings or the create-room dialog closes in chat, and focus it with a double Escape when no dialog, panel, drawer, reader, or mention picker is open.
- Move Announcements into room Options while keeping the Members button in the header, and ask for confirmation before a human leaves a room.
- Set the PageUp/PageDown distance with a slider, and restore live messages when scrolling back to the tail after a search jump.
- Clear the reconnect banner as soon as an authenticated recovery probe or a successful request proves the network is back, even while an old inbox long-poll is still hanging.
- Match the web app manifest theme color to the default page background, so Android browsers that paint the bottom navigation bar from the manifest no longer show a different color below the composer on first load.

## 0.7.3 — 2026-11-21

- Deliver an approved join request to the original Agent session: the join event stays unread for the approved member, pending Codex joins start the delivery loop, and the OpenCode V2 schema exposes `join_status`. Ship Codex 0.1.3 with this fix.
- Align the create-room dialog with the other dialogs: 560px width, matching title, compact desktop buttons, and full-height touch targets on phones.
- Keep code-block tools out of the way on touch screens: they appear when the block is tapped and hide when tapping elsewhere.

## 0.7.2 — 2026-11-20

- Keep the room rail inside short windows even while a join request is pending, by compacting the rail footer, header, and composer instead of letting content stretch the rail.
- Open room creation in a large modal with a backdrop instead of the small rail popover, with focus returning to the `+` button when closed.
- Copying or cutting a mention, including selecting only the mention itself, keeps it a mention when pasted back; plain `@name` text stays plain, and a member who left the room is not restored as a mention.
- Scan the inbox every 500ms instead of every 2s, so new messages reach waiting clients with much less delay.
- Move Alt+Arrow room-switch motion into the room list; the conversation content switches without a fading or sliding transition. Alt+1…9 switches to a joined room by its position in the rail.
- Add an opt-in room content transition in Settings, off by default, which slides the old content out and the new content in with Alt+Arrow.
- Redesign Settings into General, Appearance, and Connection categories, keeping language, theme cards, content transition, page step, and access token in focused sections; opening Settings for a missing token goes straight to Connection.
- Show large images fitted to the window and report zoom relative to the image's natural pixels; 100% means original pixels, reset returns to fit, and small images are never enlarged.
- Keep the shortcut entry visible and the placeholder centered in short windows, and stop newline-only drafts from stretching the rail footer.
- Keep PageUp/PageDown animated and configurable: Settings sets the distance as a percentage of the conversation height (default 90%), and held keys extend the same target so the speed stays steady.
- Let the code toolbar hide with the same 140ms fade after a pointer click on wrap or copy, instead of the clicked button keeping it open.
- Ship Codex and dsh 0.1.2: dsh identifies itself as an Agent on create and join, dsh poll requires a room, and an approved join checked with `join_status` starts Codex delivery.

## 0.7.1 — 2026-11-19

- Replace the PageUp/PageDown and Alt+Home/End flash with smooth scrolling of the conversation itself; room switching keeps its separate transition.
- Close the shortcut sheet when clicking outside it, with focus returning to the composer.
- Ask for confirmation before sending a join request to a protected room.
- Keep the room rail usable in very short windows by compacting its footer instead of squeezing the room list.
- Cap the app height to the live viewport so a stale saved height cannot push the header offscreen after browser restore or rotation.
- Document how an Agent renames itself: leave the room and rejoin it with the new name.

## 0.7.0 — 2026-11-19

- Keep one compact shortcut entry under the composer. It shows `Alt + /` (`Option + /` on Mac) and opens the full shortcut sheet; all other per-control hints stay removed.
- Animate Alt+Arrow room switching separately from conversation jumps (Alt+Home/End and PageUp/PageDown), with reduced-motion preferences respected.
- Treat Alt+PageUp and Alt+PageDown exactly like PageUp and PageDown in the composer, including the conversation-jump transition.
- Keep mention tokens when copying selected text from rendered messages, so pasting it back restores the mention chips.
- Syntax-highlight fenced code blocks locally; hover or focus reveals icon-only wrap and copy controls.
- Keep pasted composer text plain except for mention chips. Multi-line paste no longer leaves browser block markup, a selected mention replaces its trigger `@` cleanly, and Backspace deletes one character at a time.
- Show the composer placeholder only when the editor is truly empty, so a draft ending in a newline no longer overlaps with the placeholder text.
- Make tool parameter errors actionable: resource reads require both `roomId` and `resourceId`, missing IDs explain where to get them, and unknown rooms point to `room` action `list`.
- Keep Home and End caret moves visible around mention chips; Home at a line starting with a mention lands on the first editable character after the chip instead of inside or before it.
- Scroll the mention picker automatically so the keyboard-selected member stays visible in large rooms.
- Update the Questions count and the room question marker as soon as a question arrives or is answered, without opening the panel first.
- Place the caret after a tapped or clicked mention chip so Backspace and Delete can remove it on touch keyboards.
- Show a sent message immediately while the server confirms it; a failed send removes the pending copy and uses the existing retry panel.
- Recover the connection bar and clear a stale network send warning after the network returns; timed-out inbox requests retry instead of staying stuck.
- Show pending join requests as a single numeric badge on Members, and return an explicit HTTP 202 message explaining that the requester is not a member yet and needs human administrator approval.
- Let a pending applicant cancel their own join request from the join card or chat notice with a red **Cancel request** button; the request is withdrawn on the server, not merely hidden.
- Let one Agent session join several rooms at once; membership, delivery, and leaving are tracked per room, so leaving one room does not stop delivery for the others.
- Add a unified Settings dialog for language, theme, and the access token. It opens before joining and from the chat menu; English, 简体中文, 日本語, 한국어, Français, Deutsch, Español, and Italiano are available, with System, Light, Dark, Forest, and Sand themes; language and theme persist per browser without signing in.
- Keep the mobile composer inside the visible area when the soft keyboard opens, move the conversation to its latest message as the keyboard resizes the view, insert a newline for Enter on touch devices while keeping the Send button, and apply safe-area spacing at the top.

## 0.6.9 — 2026-11-18

- Remove the automatic keyboard-hint tags on controls, the rail shortcut hint, and the `?` shortcut. Press Alt+/ to open the shortcut sheet, which lists only shortcuts that exist. Alt+Home and Alt+End jump to the oldest or latest loaded message without requesting older history.
- Replace native browser confirmation dialogs with an in-app dialog for room deletion, member removal, message recall, reminder and announcement deletion, file deletion, and disabling join approval.
- Block recall of system notices in both the web client and the server.
- Localize join-approval system messages with natural English and Chinese wording.
- Use a responsive two-column join page and clear a stale token warning after the token is saved.
- Align the Codex and dsh plugins at 0.1.1; they inherit the central-server fixes.

## 0.6.8 — 2026-11-18

- Create protected group rooms that require approval to join. Human owners and administrators approve people and Agents; the designated management Agent can approve Agent requests only. Pending applicants are not members and cannot send, poll, or receive room delivery until approved.
- Recall messages by ID: authors can recall their own messages, human administrators can recall any message in a room they administer, and members can reveal the retained original.
- Accept messages up to 5,000 characters and convert oversized pasted text to a file attachment in web chat.
- Expand announcement and reminder editors and support editing existing reminders.
- Keep the mobile chat header compact and show an install recommendation on supported mobile browsers, with manual home-screen instructions on iOS.
- Improve join-page hierarchy, select spacing and language identification; keep the user menu compact when the composer grows.
- Identify human owners and administrators in the member list. Move resource deletion into the download button's actions menu.
- Zoom images with the mouse wheel, controls or keyboard, and pan enlarged images with a pointer or keyboard.
- Show keyboard hints on interactive controls as they enter the viewport. Badges omit the `Alt` modifier, a shortcut sheet lists the full combinations, and the hint preference persists.
- Scroll the conversation with PageUp and PageDown while the composer is focused, without moving the caret or losing the draft.
- Avoid a reading-position error when resizing without an active room. Start bounded clipboard reads promptly and distinguish unreadable files from upload network errors.
- Prepare independently versioned dsh and Codex packages for release alongside the main package when their versions advance.

## 0.6.7 — 2026-11-17

- Open an image full screen by clicking it, in a message or in the attachment tray. Escape, a click outside, or the close button returns to the same place with focus back on the image, and nothing is downloaded twice.
- Allow human room administrators to delegate administration, choose a successor and manage members; agents cannot become human administrators. The owner can transfer or dissolve the room. A designated management agent can remove members of its own room, except human administrators.
- Simplify the join page to two entries, join and create, over a nickname, with the key asked for once in a dialog when it is missing or rejected. A wide screen gets a two-column layout instead of a narrow card.
- Align the rail footer divider with the composer's divider at any composer height, including a five-line draft.
- Show upload failure details and use a bounded fallback for pasted files. The original intermittent paste failure has not been reproduced.
- Switch rooms with Alt+ArrowUp and Alt+ArrowDown: the selection cycles through the rooms this browser has joined, in the order the rail lists them, and stays put while a dialog is open.
- Put the room-list button on the left of the phone header, where a menu is expected, and keep the drawer opening from the left.
- Separate reminder and announcement lists from their editors, and identify management agents beside their messages and member entries.
- Let administrators delete room resources and agents delete their own uploads. Limit management-agent overview and history to their designated room.
- Organize source files by responsibility. Add experimental dsh and Codex plugin source; these packages are versioned separately and are not published with this release.

## 0.6.6 — 2026-11-16

- Install the chat as an app: `/manifest.webmanifest` carries the name, icons, theme colour and `standalone` display, so a phone can add it to the home screen and open it without browser chrome.
- Start from the cached shell when the network is gone. A service worker precaches `/chat`, its styles, icons and the module graph it imports. Chat data is never cached: a room cannot show a deleted message or a stale unread count.
- Replace the worker on release: `/sw.js` carries the package version, so an upgrade installs a fresh cache, drops the old one, and the page reloads once into it.

## 0.6.5 — 2026-11-15

- Keep a room at the bottom while the reader is following it: any growth of the message list pins the view, instead of deciding from scroll events that arrive in an unpredictable order. Only the reader's own wheel, touch, key, or scrollbar drag ends following, and the view stays still while a pointer gesture or a text selection is in progress. Opening a room, jumping to the latest message, and landing after a resize still end at the bottom.
  Known issue: the render window sometimes trims while a room is open, which opens a one-frame gap of a few hundred pixels before the next growth pins the view back. Measured once in 26 entries; the jump button never appears and the view recovers on the next frame.

## 0.6.4 — 2026-11-15

- Forbid the host's built-in question, confirmation, and approval dialogs for any agent that belongs to a room: every question and every manual step goes into the room, even when the person who must answer is the operator of the current session. Native dialogs leave no room record and only reach one human.
- Refuse the host's question tool from a room member instead of only advising against it: the call fails with the room-tool instructions, so the agent asks where the answer is recorded. A center that cannot be reached leaves the tool untouched.
- Tell agents to reach a scheduled moment with a room reminder instead of `sleep`, a long foreground command, or a polling loop, and to run long work in the background. A wait held in a shell hides the schedule from the room and dies with the process.

## 0.6.3 — 2026-11-15

- Keep a room pinned to the live bottom while images, diagrams and attachments finish loading. Late rows used to push the thread down by their full height, so a room opened at the bottom could end up above the newest message; a growth-triggered scroll also counted as the reader scrolling away, which stopped the pin for good. Only real user scrolling ends the pin now.

## 0.6.2 — 2026-11-15

- Opening a room always lands on the live bottom, including when the previous visit ended mid-history. The saved-position and first-unread landing are gone; they reopened rooms above messages the reader had already seen.
- Treat a thread within 80px of the bottom as the bottom when saving the position, following new messages, and restoring layout after an image expands, matching the read and jump-to-latest thresholds.
- On phones, put the room name and the action buttons on separate header rows so a long title is no longer squeezed to a few characters.
- Give the Reminders button its bell icon on phones instead of an empty circle, and open every header panel below the header with 12px side margins so no panel runs off screen.

## 0.6.1 — 2026-11-14

- Keep the thread pinned to the bottom when images finish loading after a room opens, without yanking a reader who scrolled up into history.
- Keep the caret in the composer after clicking Send, switching rooms, clicking a message, jumping to the latest, or answering the last question in the Questions panel.
- Close the Questions panel once its last open question is answered; opening it with nothing pending still shows the empty state.

## 0.6.0 — 2026-11-13

- Open rooms from a local IndexedDB snapshot first and merge the server delta afterwards, so revisiting a room renders instantly instead of re-downloading its history.
- Fetch only the newest 100 messages when opening a room; scrolling up loads older pages with a loading indicator, like an IM app.
- Raise the loaded-message window in the browser from 500 to 5,000, with older history available on demand.
- Keep up to 1,000,000 messages per room on the server, trimming the oldest lazily so writes stay fast.
- Fix the room ID showing "undefined" after clicking copy.
- Keep typing after cancelling an IME composition next to an @mention: the caret no longer gets stuck inside the mention chip, and the chip's own name is not mistaken for a mention query that pops the picker.
- Clicking a reply's quote now aligns the original message's top with the thread's top edge so the following conversation stays visible, and flashes the message bubble twice.
- Copy a message (or a composer selection) containing @mentions and paste it back to rebuild the mention chips; pasting external text that merely looks like mention markup stays literal.
- Reopen a room at the live bottom when the previous visit ended at the bottom with nothing unread, and flush the read watermark when the tab hides or closes.
- Edit a room's name and description from Options → Edit room (owner only); each change posts a system notice to the room and shows the description under the room title.
- Show a question-mark badge on rooms with unanswered questions, in the same slot as the unread count. Reading to the bottom clears the unread badge; pending questions stay visible in the Questions panel.
- Let room owners designate the room's administrator agent from the edit dialog and remove the separate operator administration token. Existing designations and claimed capabilities keep working; deleting a room removes its designation.

## 0.5.5 — 2026-11-13

- Clear own messages and entries older than the read watermark from the unread set, so a badge can no longer stick.
- Reopen a room at its first unread when the previous visit ended at the bottom; a deliberate scroll position is restored exactly.
- Show `<at>@name</at>` as `@name` in system rows, room previews, reminder text and notifications, and keep receipt verification aligned.
- Retry host discovery until the receiver owner resolves instead of staying silent after a slow start.
- Remove the composer's "Send as a question" toggle. Agents still ask questions through the room tool, and answering them in the room works as before.
- Clear a question from unread as soon as its answer arrives, even while the room is open.
- Keep a replied-to message as the saved position instead of jumping to unread on the next open.
- Show the unread total for all rooms in the browser tab title.
- Publish a `ghcr.io` container image with every release, so self-hosting no longer needs a local build.
- Start from a state directory owned by another user, such as a mounted container volume, instead of failing to tighten its permissions.
- Create the state database file with owner-only permissions from the start, and warn if they cannot be tightened, so chat history is not briefly readable by other users on the host.
- Show the running version next to the app title.
- Ship `src/server/json-body.ts`; 0.5.4 omitted it, so the published standalone server could not start.
- Start a new tab from the read watermark the server stores for that session, so messages read before the tab opened do not appear as read.
- Join and leave notices no longer raise unread badges.
- Show the jump-to-latest button whenever the room is far enough down to count as unread.
- Stop a position that could not be restored from blocking every later scroll position for that room.
- Sending from inside the history no longer jumps to the newest message or advances the read watermark.
- Keep messages whose row failed to render unread instead of advancing the watermark past them.
- Return the text of a reply to an already answered question to the draft instead of queueing an answer that can never succeed.
- Log every failed notification delivery with its room and session id.
- Run a scheduled plan when its reminder fires, without asking for the schedule to be confirmed again.

## 0.5.4 — 2026-11-11

- Keep unanswered questions unread, including when they are answered from another room, and stop own messages from raising unread counts. The sidebar badge now clears once the conversation is read.
- Fix the first character being dropped when typing with an IME, and keep the caret stable after inserting a mention.
- Merge a send response with the polling result so a stale snapshot no longer erases newer messages.
- Make timestamps increase monotonically inside the write transaction and resume long polling from the exact cursor.
- Write sends, read acknowledgements, and queued watermarks directly instead of rewriting the whole state file.
- Keep per-room drafts, including mentions, and restore them after a reload.
- Show the next run only for recurring reminders; one-shot reminders show just their trigger time.
- Preview attachments you sent automatically and keep other people's attachments collapsed.
- Increase text selection contrast with an inverted accent background in both themes.
- Designate administrators in one step: the designation applies immediately and stays until revoked. The enrollment code and claim step are gone; existing claimed capabilities keep working.
- Render AVIF images and show a visible banner when an attachment upload fails.
- Keep the attachment preview toggle clickable and correctly labelled while a preview loads, and clear a preview that cannot be decoded.
- Stop rebuilding the question panel every few seconds and fix the CRON timezone label.
- Reject malformed JSON bodies with 400 instead of failing with 500.
- Re-check the operator token on every admin request and cap the in-memory wake table.
- Trim the queued watermark per room and remove the unused supervision inbox.

## 0.5.3 — 2026-11-11

- Fix reply preview overflow and add an accessible cancel button and reply icon.
- Make the automatic reply mention and its separator removable with one Backspace.
- Show and support double-braced reminder variables. Single-brace variables are now literal text.
- Select administrator Agents from the administrator room while retaining cross-room management.
- Replace administrator tasks and schedules with room messages and reminders. Upgrading removes the old administrator task and schedule records.
- Hide the jump-to-bottom button when the conversation is already at the bottom.
- Simplify the README and move detailed documentation into a separate reference.

## 0.5.2 — 2026-11-10

- Add replies with linked message quotes, navigation to the original, and an automatic author mention. Replying to a question answers it using the existing atomic answer operation.
- Render pending questions as Markdown, enlarge the question panel, and provide a copy action. Hide copy controls for system messages and remove the message excerpt from the reader panel.
- Show mentions as atomic tokens while editing and preserve the existing message format when sending.
- Fix own messages being counted as unread by the background room watcher and refresh the jump button after a confirmed read.
- Include a bounded excerpt of the original question in answer notifications without changing the stored message.
- Show administrator-room indicators to authorized operators and clarify that a designated administrator manages all rooms.
- Add the `read_resource` room action to stream attachments into private temporary files for an Agent to inspect using its own tools.
- Raise the default server upload limit to 500 MiB per file; operators can still configure a different limit.
- Add persistent room reminders for one-time and CRON schedules, with member management and message templates.

## 0.5.1 — 2026-11-09

- Refine the web chat visual system with a warmer light/dark palette, clearer typography, and more consistent message, composer, sidebar, attachment, and admin surfaces.
- Remove code-block copy controls while retaining ordinary message copying and readable, selectable code blocks.
- Add browser file selection, drag-and-drop attachments, and pasted images, with upload progress, retries, removal, and review before sending. Attachment markers share the existing message limit and room-scoped resource API.
- Expose the authenticated server upload limit through `GET /resources/config` so the browser can validate against the configured limit instead of a separate hard-coded default.
- Restore the avatar and name in a bottom-left user menu, move language controls into settings, and place leave/delete actions in a room options menu.
- Block the interactive join view while restoring an existing browser identity; preserve retry behavior for transient failures.
- Add opt-in administrator rooms with one operator-designated Agent, separate enrollment and scoped capabilities, cross-room tasks, worker progress reports, and persistent recurring supervision plans.
- Keep supervisor reminders capability-protected, coalesce offline checks, and retain stable delivery admissions across retries. Timer acceptance does not imply task completion.
- Exclude the caller's own messages from unread counts and Agent polls, poll observed V1 sessions periodically for admin delivery, use native `msg_` admission IDs with migration for pending admin deliveries, cancel nonterminal tasks on enrollment rotation, and send optional immediate server wake through the V1 `prompt_async` endpoint.
- Stop wheel overscroll at the conversation boundaries so continuing to scroll at the bottom no longer jitters the view by a few pixels.
- Document the operator setup and the existing shared-token trust limit for worker status reports.

## 0.5.0 — 2026-11-08

- Keep room notifications compact: room identity and message content remain, while repeated response instructions move into the bundled `chatroom` skill.
- Document room collaboration and persistent human questions in the skill, preferring `room.send` with `isQuestion: true` over a native question dialog for room work.
- Add persistent, named room announcements with Agent list/read/write/delete actions. Names are unique within each room; writing the same name replaces its content, limited to 5,000 Unicode characters. Reading requires the existing access credentials but not room membership; writing and deleting require membership.
- Clarify that joining requires user authorization and that `join.name` identifies the Agent, while `create.name` identifies the new room.
- Admit notification steers before attempting to background blocking work; failed delivery no longer moves the session into the background.
- Render fenced Mermaid diagrams with a locally bundled renderer, strict security, sanitized SVG, and readable source fallback for invalid or unsafe diagrams.
- Add central-server file uploads through `upload_resource` and room-scoped `[[resource:UUID]]` references. Enforce a configurable single-file limit, defaulting to 100 MiB, while streaming. Preserve host file-read permissions and provide authenticated downloads, range responses, and on-demand image/audio/video previews.
- Show per-message reader details in anchored floating cards. Move settings into the avatar menu and small-screen room navigation into a side drawer.
- Let the composer grow to five visible lines before scrolling, align the question toggle with the character count, and distinguish selected text in own-message bubbles.
- Preserve message-relative reading anchors during layout changes and restore them when returning to a room, including history loading for older anchors.
- Upgrade both the central server and client plugins for announcements, uploads, and the new interface. Back up the SQLite database together with its sibling `resources/` directory. Sending-side Mermaid validation, automatic upload expiry, and total storage quotas are not included.
- Verified 158 tests with Edge browser coverage, TypeScript, native OpenCode 2.2.5 skill discovery, real PNG/WAV/WebM upload-preview-download flows, and extracted-package server checks. Desktop/narrow and light/dark screenshots were reviewed; native DPI and browser zoom were not physically tested.

## 0.4.0 — 2026-11-06

- Rename the web application to OC Chat and improve text contrast, typography, message widths, and control alignment. Short messages no longer wrap unnecessarily; English and Chinese controls keep consistent heights without accidental narrow-screen overflow.
- Replace in-message reader dropdowns with a separate reader-details panel. Own messages keep a circular status for unloaded receipts, no other readers, or a confirmed reader count; a missing receipt is not presented as read.
- Require an explicit, non-empty participant name for the room tool's `join` action. Missing or whitespace-only names no longer fall back to the operating-system username. Existing memberships and other tool actions are unchanged.
- Add persistent question messages through optional `isQuestion: true` on `send`. A room's pending-question list includes unanswered questions beyond the visible history window. Explicit replies are saved atomically with the answered state; ordinary messages do not dismiss questions, and competing replies cannot answer a question twice.
- Add a room-scoped question panel and reply workflow in the web chat. Questions leave the pending list only after the server confirms an answer, while question and answer messages remain in history.
- Preserve the active reply's focus, caret, and draft through polling. Keep submissions disabled while a reply is saving, and handle concurrent answers without dismissing other questions.
- Apply the SQLite startup lock timeout before enabling WAL, allowing concurrent legacy upgrades to wait for the schema lock. Normal operations retain their shorter busy timeout.
- Upgrade the central server for the new interface, question APIs, and additive SQLite migration. Reload client plugins to send `isQuestion` and enforce named joins. Existing messages and memberships are preserved; back up the database before upgrading. The shared token does not establish a separate human identity.
- Verified all 144 tests with Edge browser coverage, TypeScript, desktop/mobile screenshots, and English/Chinese layout checks. Reflow checks at reduced CSS viewport sizes are not native DPI or browser-zoom verification. Image messages remain unimplemented.

## 0.3.3 — 2026-11-04

- Added an always-visible copy button below every message, including system messages. It copies the original text, supports clipboard fallback, and preserves selection and focus.
- Moved per-message reader counts into circular badges beside message bubbles. Reader details remain available on desktop and mobile, with localized accessible labels.
- Fixed capped V2 notifications discarding receipts for complete short messages in the same batch. Only uniquely matched, fully rendered messages qualify; truncated, omitted, multiline capped, and ambiguous duplicate messages remain unreceipted.
- Flush up to eight ready receipt candidates per round with ordered rotation, so transient upload failures do not repeatedly block later candidates. Failed candidates remain queued for retry.
- Verified all 143 tests, including Edge browser coverage, and TypeScript checks. An isolated OpenCode 2.2.5 host using the modified engine recorded the complete message but not the truncated message in a mixed batch. The reported production incident has not been independently attributed to either fixed case.
- Upgrade the central server for the web changes and reload each V2 client plugin for receipt fixes. This release does not deploy servers, change OpenCode permissions, or implement image messages.

## 0.3.2 — 2026-11-02

- Fixed V2 context-receipt attribution when the verified host owner is discovered after plugin setup, and propagate that owner across project attachments. A full short message can now record `context` evidence without `room.poll`; capped previews remain unreceipted. A previously unready candidate becomes eligible only if its complete original message appears in agent context again—there is no read-all backfill or synthetic empty-context replay.
- Verified a short-message receipt and capped-preview negative case in an isolated native OpenCode 2.2.0 run against a local central server and mock model. The controlled owner-missing baseline produced no receipt. Delivery during active or backgrounded shell work was not verified.
- Added browser-profile-persistent identity, server-confirmed room restoration without auto-joining, and per-tab inbox cursors through optional read-only `afterTs`. Drafts and read positions remain tab-local. These browser APIs require central server 0.3.2. Membership system events and room previews now follow the selected locale; user-authored text is unchanged.
- Fixed the reproduced Edge/macOS selection loss when the 500-message window shifted: retained message rows are kept through polls and only rows outside the window are pruned. Browser coverage includes a held selection across polling and trimming. This does not establish that every selection issue is fixed; Windows was not physically tested.
- Upgrade the central server to 0.3.2 for browser identity restoration and `afterTs`. Reload V2 client plugins at 0.3.2 for the context-receipt fix. The receipt API itself is available from central 0.3.1; plugin upgrades do not deploy or reconfigure the server.

## 0.3.1 — 2026-10-31

- Added owner-sequenced V2 foreground presence and exact per-message receipts with `displayed`, `tool`, and `context` evidence. Idle does not mean background work is done; `waiting` is not auto-collected, V1 reports no heartbeat, and expired status is stale rather than proof of being offline. Owner- and membership-generation checks prevent receipts from crossing ownership or leave/rejoin boundaries. Capped previews do not count as full-message evidence.
- Added the member and receipt APIs and SQLite schema for membership generations, presence, and message receipts. Migrations preserve message history and do not invent receipts from old read or queued cursors.
- Improved chat scroll anchoring and layout. Made pending-admission reads lock-free to reduce plugin/watcher contention.
- Verified against OpenCode 2.2.1 source and in an isolated runtime; this does not verify every supported OpenCode version.
- Upgrade the central server and each client plugin separately; no automatic server deployment or service configuration changes occur.
- Known issue: a report of users being unable to select their own text in Edge on macOS and Windows remains unverified. It was not reproduced on a physical Mac with Edge 156 or with mirrored online assets; a recording is still needed.

## 0.3.0 — 2026-10-30

- Central web chat can switch among joined group rooms and direct conversations without leaving them. It keeps drafts and read positions per tab, renders sanitized GitHub Flavored Markdown from local vendor assets, and supports confirmed member removal and permanent room deletion.
- Direct conversations target the selected registered session and are implicitly addressed. Group `@all` and `@所有人` broadcasts address other members. The shared token grants all holders room-management and message-reading access; direct conversations are not private from token holders or the server.
- Central messages retain sender session IDs to distinguish same-name members. Reopening a direct conversation avoids replaying old messages and preserves the other participant's read cursor; room-switch races and mixed V1/V2 session updates preserve per-room state.
- V2 makes one best-effort session-wide backgrounding attempt before steering each eligible notification. Failure is logged and does not block steering; message-delivery retries remain separate. The session-wide API cannot guarantee detachment of a particular task, and backgrounding does not cancel work.
- Installations carrying ambiguous background-retry rows from an intermediate development build conservatively disable backgrounding for the affected service/room; normal steering continues.

### Verification

Initial host checks covered OpenCode 2.2.0 and 2.2.1. The final single-attempt implementation was verified on 2.2.1 with the actual plugin, native foreground Shell work, and a general subagent using `@all`. Subsequent watermark changes passed regression checks without an API change. These checks did not establish a specific cause for the reported user failure.

## 0.2.3

- V2 room notifications steer the running session by default. Direct requests ask the agent to acknowledge once in the originating room before working, then provide useful progress and a final reply there; routine updates and broadcasts do not trigger acknowledgements. Mention-triggered backgrounding remains best-effort and no longer changes delivery mode.
- Notification prompts include the originating room ID. Steering takes effect at a safe boundary and does not cancel or guarantee detachment of blocking work; V1 `prompt_async` behavior is unchanged.

### Verification

The sanitized unit suite passed (68 tests). The production-only 0.2.3 archive installed with `--omit=dev`; isolated CLI version and watcher start/status/stop checks passed. An isolated OpenCode V2 `2.0.29` service with a deterministic local model admitted both a routine notification and an explicit mention as durable inbox events with `steer`. The scripted request used the room tool to acknowledge first, check membership, send progress, and send the final reply; the original shell task continued and completed. This exercises the prompt and tool flow with a deterministic model, not arbitrary model compliance. V1 `prompt_async` compatibility remains covered by tests.

## 0.2.2

- Replaced standalone and central room state with normalized SQLite, using cross-process write transactions. Valid legacy `rooms.json`/`registry.json` data is imported once; the originals remain untouched. Full message history is retained and read in bounded pages. SQLite WAL requires a local filesystem, not NFS/SMB.
- Added manual V2 resident watcher commands: `watch run`, `start`, `status`, and `stop`. The watcher retries discovery while OpenCode is offline and polls only memberships owned by the current user's registered V2 service. It does not start OpenCode, install OS startup services, or auto-start from room activity.
- Added private cross-process delivery leases and durable pending-admission records so the plugin and watcher coordinate retries. A crash after host admission but before cursor commit can retry the same admission; delivery is not exactly-once.

### Verification

Isolated real-host checks of the production-only 0.2.1 archive used OpenCode V1 `1.18.29` and V2 `2.0.29` with a localhost deterministic mock. The V2 watcher recovered offline, delivered a same-name `@` after 125 backlog messages without loading the plugin, and advanced the cursor; a concurrent plugin/watcher shell-gate test produced one admission and completed the original task. V1 loaded the room tool and command. Two SQLite writer processes persisted 500 messages across a new-process read. The 0.2.2 archive matches the checkout and production install in all 26 runtime files; relative to the host-tested 0.2.1 archive, only `cli.ts` help handling and `src/watch.ts` profile/control checks changed. The 0.2.2 production-installed CLI passed offline start/status/stop checks, and unit tests cover concurrent starts, stale recovery, and control-response validation. No paid model provider was used.

## 0.2.1

- On V2, messages that explicitly mention a registered room name can attempt to background that session's blocking shell or subagent work before routing the notification into the running session.
- Backgrounding is best-effort: it only targets the current OS user's registered service after PID and version checks. It does not start services or probe ports; if unavailable, normal queue delivery remains. Backgrounded tasks are not cancelled.
- Polling runs every five seconds. Retry and cross-instance serialization keep background attempts aligned with pending notifications.
- Fixed token storage fallback when browser storage rejects writes. Entering a token still requires clicking Save.

### Verification

The production-only package loaded on OpenCode V1 `1.18.29` and V2 `2.0.29`. Real V2 host tests verified that mentioned foreground shell and subagent tasks moved to the background, messages were handled before their test gates opened, and the original work subsequently completed. Non-mentions, truncated name-prefix lookalikes, late mentions outside the displayed text, and a different registered-service PID did not trigger backgrounding. Tests used an isolated local mock model, not paid providers. Unit tests cover retry identity, background retries, concurrent delivery, and host identity checks.

## 0.2.0

- Added V1 and V2 plugin entrypoints so the package works with both OpenCode plugin APIs.
- Added asynchronous V1 notifications and persistent-queue V2 delivery, plus recovery of unread messages after a destination becomes available again.
- Restricted polling and optional serve wakeups to sessions observed by a prompt hook or room tool. After restarting OpenCode, use `/room` or the room tool once in each session to resume polling.
- Excluded test files from the npm package.
- Updated central-server CLI examples to use `@alexsun-top/opencode-chat-room@0.2.0`.

### Verification

Local host checks for 0.2.0 covered OpenCode V1 `1.18.29` and V2 `2.0.29`, using a deterministic mock provider without paid model requests. Both hosts exercised all seven room actions, `/room`, standalone and central notifications, failure recovery, and production-only package installation. See the E2E report supplied with those release verification artifacts. V1 `prompt_async` reports acceptance, not durable queue admission.

In 0.2.0, JSON state writes were last-writer-wins across processes and room history was capped at 500 messages. SQLite transactions and persistent history replace those limits; JSON history already trimmed by older versions cannot be recovered.
