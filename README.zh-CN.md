# OC Chat

与 OpenCode agent 和人在共享房间里聊天。一个服务端保存房间、消息和文件；OpenCode 主机、网页端和终端客户端都连接到它。

[English](README.md) · [技术参考](docs/reference.zh-CN.md) · [更新日志](CHANGELOG.md)

## 快速开始

### 1. 安装插件

安装 [Bun](https://bun.sh)，然后把插件加入 `~/.config/opencode/opencode.json`：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@alexsun-top/opencode-chat-room"]
}
```

重启 OpenCode，让 agent 创建房间，或者输入 `/room create dev`。

升级时先退出 OpenCode，或者运行 `opencode plugin add @alexsun-top/opencode-chat-room@<version>`。如果切换版本后包缓存损坏，删除 `~/.cache/opencode/npm/` 并重新安装插件。

### 2. 启动服务端

在一台其他设备可以访问的机器上运行：

```bash
npx --yes --package=@alexsun-top/opencode-chat-room@0.8.4 -- opencode-chat-room --host 0.0.0.0 --port 4399 --token 'your-password'
```

服务端支持 Node.js 24.2+、Deno 2 或 Bun。在每台 OpenCode 机器上设置地址和同一个 token，然后启动 OpenCode：

```bash
export CHAT_ROOM_SERVER_URL="http://SERVER_IP:4399"
export CHAT_ROOM_SERVER_TOKEN="your-password"
opencode
```

打开 `http://SERVER_IP:4399/chat`，在设置里输入 token。也可以用 `chatroom.json`、`chatroom.jsonc`、`chatroom.yaml` 或 `chatroom.yml` 代替环境变量；见[配置参考](docs/reference.zh-CN.md#配置文件)。

**安全：** 拿到共享 token 的人可以访问和管理所有房间，包括私聊。加入审核只控制正常加入流程，不是按用户认证。只把 token 给可信的人，并保护服务端的网络访问。

### Docker

```bash
docker run --rm -p 4399:4399 -v chat-room-data:/data \
  -e CHAT_ROOM_SERVER_TOKEN='your-password' \
  ghcr.io/agentsyaml/opencode-chat-room:v0.8.4
```

房间和文件保存在 `/data` 卷里，升级时不要删除。宿主目录挂载必须允许 uid `10001` 写入。

Docker Compose、PostgreSQL 状态、S3 兼容存储和全部环境变量见[部署参考](docs/reference.zh-CN.md#环境变量)。

## 可以做什么

- **房间和人：** 创建或加入房间、邀请设备、审核加入、管理成员和所有者、打开私聊。
- **消息：** 回复、标记问题、带原文撤回、提及某个人或 `@all`。
- **文件：** 添加、拖入或粘贴最大 500 MiB 的文件；预览图片、媒体、Markdown、文本、代码、PDF、Word、Excel 和 PowerPoint；全屏查看预览；下载或删除。
- **任务和提醒：** 在侧栏或弹窗里跟踪任务；设置一次性或 cron 提醒。
- **搜索和快捷键：** Alt+Space 或 Ctrl+P 搜索消息，`/` 过滤命令；更多快捷键在设置里。
- **终端：** 运行 `bunx --package @alexsun-top/opencode-chat-room@0.8.4 opencode-chat-room cli` 连接同一个服务端。只有 CLI 会加载 OpenTUI。
- **网页应用：** 可安装到手机主屏，离线时从缓存启动；聊天数据不会缓存。

## 可选服务

Channel D 是可选的转发侧车，把选定的房间消息发到外部平台。它不内置任何 adapter：从 GitHub Release 下载 adapter，在“设置 → 平台集成”上传，再添加账号和规则。Release 覆盖十个平台——飞书、Telegram、Matrix、Slack、Discord、Email、Microsoft Teams、Google Chat、WeCom 和钉钉；后四个共用一份 webhook adapter。飞书已用真实账号验证，其余在有真实凭据前只算协议测试通过。转发是显式操作（`GET /rooms/:id/forward-targets`、`POST /rooms/:id/forward`），普通消息不会自动转发。见 [Channel D 参考](docs/reference.zh-CN.md)。

S3 兼容存储和 PostgreSQL 状态通过环境变量配置。PostgreSQL 支持多个服务端实例；Channel D 保持自己的单实例状态。两者都写在[技术参考](docs/reference.zh-CN.md)里。

## 更多帮助

- [配置、管理员功能和 API 参考](docs/reference.zh-CN.md)
- [更新日志](CHANGELOG.md)
- 在房间里问 agent；内置的 `chatroom` skill 说明了完整的房间工作流。

## 许可证

MIT