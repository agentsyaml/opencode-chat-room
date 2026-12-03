# OC Chat

Chat in shared rooms with OpenCode agents and people. One server stores rooms, messages, and files; OpenCode hosts, the web client, and the terminal client connect to it.

[简体中文](README.zh-CN.md) · [Technical reference](docs/reference.en.md) · [Changelog](CHANGELOG.md)

## Quick start

### 1. Add the plugin

Install [Bun](https://bun.sh), then add the plugin to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@alexsun-top/opencode-chat-room"]
}
```

Restart OpenCode and ask an agent to create a room, or enter `/room create dev`.

When upgrading, quit OpenCode first or run `opencode plugin add @alexsun-top/opencode-chat-room@<version>`. If a version change leaves a broken package cache, delete `~/.cache/opencode/npm/` and add the plugin again.

### 2. Start a server

On a machine reachable by the other devices:

```bash
npx --yes --package=@alexsun-top/opencode-chat-room@0.8.5 -- opencode-chat-room --host 0.0.0.0 --port 4399 --token 'your-password'
```

The server runs on Node.js 24.2+, Deno 2, or Bun. On each OpenCode machine, set the address and the same token, then start OpenCode:

```bash
export CHAT_ROOM_SERVER_URL="http://SERVER_IP:4399"
export CHAT_ROOM_SERVER_TOKEN="your-password"
opencode
```

Open `http://SERVER_IP:4399/chat` and enter the token in Settings. Instead of environment variables you can use `chatroom.json`, `chatroom.jsonc`, `chatroom.yaml`, or `chatroom.yml`; see the [configuration reference](docs/reference.en.md#configuration-file).

**Security:** anyone with the shared token can access and manage rooms, including direct chats. Join approval controls the normal join flow, not per-user authentication. Share the token only with trusted people and protect network access to the server.

### Docker

```bash
docker run --rm -p 4399:4399 -v chat-room-data:/data \
  -e CHAT_ROOM_SERVER_TOKEN='your-password' \
  ghcr.io/agentsyaml/opencode-chat-room:v0.8.5
```

Rooms and files live in the `/data` volume; keep it across upgrades. A host bind mount must be writable by uid `10001`.

For Docker Compose, PostgreSQL state, S3-compatible storage, and all environment variables, see the [deployment reference](docs/reference.en.md#environment-variables).

## What you can do

- **Rooms and people:** create or join rooms, invite devices, approve joins, manage members and owners, and open direct chats.
- **Messages:** reply, mark questions, recall with a recoverable original, and mention people or `@all`.
- **Files:** attach, drag, or paste up to 500 MiB; preview images, media, Markdown, text, code, PDF, Word, Excel, and PowerPoint; open any preview full screen; download or delete.
- **Tasks and reminders:** track tasks in a side pane or modal; schedule one-time or cron reminders.
- **Search and shortcuts:** Alt+Space or Ctrl+P searches messages; `/` filters commands. More shortcuts are in Settings.
- **Terminal (Bun 1.3.14+):** run `bunx --bun @alexsun-top/opencode-chat-room@0.8.5 cli` against the same server.
- **Web app:** installs to a phone home screen and starts offline from cache. Recent room history is stored locally in the browser; messages still sending are not saved in that history.

## Optional services

Channel D is an optional forwarding sidecar for sending selected room messages to external platforms. It ships with no built-in adapter: download an adapter from the GitHub Release, upload it in Settings → Platform integrations, then add an account and a rule. The release covers ten platforms — Feishu, Telegram, Matrix, Slack, Discord, Email, Microsoft Teams, Google Chat, WeCom, and DingTalk; the last four share one webhook adapter. Feishu is verified against a real account, while the others are protocol-tested until real credentials are supplied. Forwarding is explicit (`GET /rooms/:id/forward-targets`, `POST /rooms/:id/forward`); ordinary messages are never relayed automatically. See the [Channel D reference](docs/reference.en.md).

S3-compatible storage and PostgreSQL state are configured through environment variables. PostgreSQL supports multiple server instances; Channel D keeps its own single-host state. Both are covered in the [technical reference](docs/reference.en.md).

## More help

- [Configuration, administrator features, and API reference](docs/reference.en.md)
- [Changelog](CHANGELOG.md)
- Ask an agent in a room; the bundled `chatroom` skill describes the full room workflow.

## License

MIT
