// Channel D integration: opt-in forwarding from a room message to an external
// IM endpoint through the channeld relay host. The host keeps its own SQLite
// file, so disabling the feature (or deleting channeld.sqlite) is a full rollback.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ServerSettings } from "../config/file-config.ts";
import {
  adminMessage,
  persistRoomSettings,
  readAdminBody,
  type ChannelSettingsPatch,
} from "./channel-settings.ts";
import { handleIntegrationAdmin } from "./channel-integration.ts";
import { databasePath, writeState } from "../state/store.ts";
import { writeSqliteStateWithDatabase } from "../state/sqlite-state.ts";
import { ensureChannelAccountMember } from "../state/channel-entities.ts";
import { plainMentions } from "../protocol/mention-text.ts";
import { joinRoomMember } from "./room-join.ts";
import {
  EVENT_SCHEMA_VERSION,
  createHost,
  inboundRoomText,
  inboundRoutes,
  parseConfig,
  sanitizeAccountError,
  targetKey,
  validateTargets,
  type ChannelConfig,
  type Endpoint,
  type IngestEvent,
  type RuleTarget,
  type ChannelHost,
  type SpawnAdapter,
  isTerminalDeliveryState,
  type DeliveryRow,
  type ReceiptRow,
  AdapterProcess,
} from "../../packages/chat-room-channeld/src/public.ts";
import { forwardAttachments, inboundAttachments, prepareSendPayload } from "./channel-attachments.ts";
import { createLocalChatroomAdapter } from "./local-chatroom-adapter.ts";
import { channelRoutes } from "./channel-routes.ts";
import { createInboundRelay } from "./channel-inbound.ts";

export { publishStream, channelRoutes, type ChannelRuntimeSource } from "./channel-routes.ts";
export { createInboundRelay } from "./channel-inbound.ts";

export type ChannelsRuntime = {
  host: ChannelHost;
  config: ChannelConfig;
};

export type ChannelDeps = {
  spawnAdapter?: SpawnAdapter;
  deliveryIntervalMs?: number;
};

export type { ChannelSettingsPatch } from "./channel-settings.ts";
export type ChannelControllerDeps = ChannelDeps & {
  env?: NodeJS.ProcessEnv;
  persistSettings?: (next: ChannelSettingsPatch) => Promise<boolean> | boolean;
};
export interface ChannelController {
  readonly runtime: ChannelsRuntime | undefined;
  readonly enabled: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  handle(req: Request, url: URL): Promise<Response | undefined>;
}

// A disabled mid-send account records terminal `unknown` without a receipt.
export type DeliveryResultCallback = (
  event: IngestEvent | undefined,
  delivery: DeliveryRow,
  receipt: ReceiptRow | undefined,
) => void;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_SESSION = 128;
const MAX_REQUEST_ID = 200;

/** Load a channeld YAML config, with the center owning the state file path. */
function loadChannelConfig(file: string, stateFile: string): ChannelConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(`channeld config: cannot read ${file}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    throw new Error(`channeld config: ${file} is not valid YAML/JSON`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`channeld config: ${file} must contain a mapping`);
  }
  // Override any YAML stateFile: a stale path must never point at the room database.
  return parseConfig({ ...(raw as Record<string, unknown>), stateFile });
}

function resolveChannelStateFile(stateDir: string, configured: string | undefined): string {
  const file = configured
    ? (path.isAbsolute(configured) ? configured : path.resolve(stateDir, configured))
    : path.join(stateDir, "channeld.sqlite");
  if (path.resolve(file) === path.join(stateDir, "chat-room.sqlite")) {
    throw new Error("chatroom config: server.channeld.stateFile must not be the room database");
  }
  return file;
}

function deliverySystemMessage(delivery: DeliveryRow, receipt: ReceiptRow | undefined): string {
  if (delivery.state === "sent") return `Forwarded to ${delivery.target}`;
  const raw = receipt?.detail || delivery.lastError || receipt?.state || delivery.state;
  // A receipt detail is provider-echoed text: redact credentials and shorten it
  // before it lands in a room system message.
  const reason = sanitizeAccountError(String(raw)) || delivery.state;
  return `Forward to ${delivery.target} failed: ${reason}`;
}

/**
 * Build the terminal-delivery publisher. One system message per delivery, and
 * only for a forward event that came from this center.
 */
export function createDeliveryResultHandler(): DeliveryResultCallback {
  const notified = new Set<string>();
  return (event, delivery, receipt) => {
    if (!isTerminalDeliveryState(delivery.state)) return;
    if (notified.has(delivery.deliveryId)) return;
    const source = event?.source;
    if (
      event?.kind !== "message.forward_requested"
      || source?.platform !== "chatroom"
      || source.accountId !== "center"
    ) return;
    notified.add(delivery.deliveryId);
    if (notified.size > 500) {
      const oldest = notified.values().next().value;
      if (oldest) notified.delete(oldest);
    }
    const text = deliverySystemMessage(delivery, receipt);
    void writeState((svc) => {
      svc.addEvent(source.roomId, text);
    }).catch((error: unknown) => {
      console.warn(`[chat-room] could not write the channeld result message: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
}

/** Parse and fully validate a config before an old runtime is touched. */
function loadValidChannelConfig(settings: ServerSettings): ChannelConfig {
  const configPath = settings.channeld.config;
  if (!configPath) {
    throw new Error(
      "chatroom config: server.channeld is enabled but no config file is set (server.channeld.config or CHAT_ROOM_CHANNELD_CONFIG)",
    );
  }
  const stateDir = path.dirname(databasePath());
  const stateFile = resolveChannelStateFile(stateDir, settings.channeld.stateFile);
  const config = loadChannelConfig(configPath, stateFile);
  validateTargets(config);
  return config;
}

/** External accounts keep the injected or default child-process adapter. */
function depsSafeSpawn(deps: ChannelDeps): SpawnAdapter {
  return deps.spawnAdapter ?? ((account, context) => new AdapterProcess({ ...context, account }));
}

async function activateRuntime(
  config: ChannelConfig,
  deps: ChannelDeps,
): Promise<ChannelsRuntime | undefined> {
  mkdirSync(path.dirname(config.stateFile), { recursive: true, mode: 0o700 });
  const autoSink: {
    publish: (origin: RuleTarget, roomId: string, message: { id: string; text: string; createdAt: number }, targets: RuleTarget[]) => Promise<void>;
  } = { publish: async () => {} };
  const inbound = createInboundRelay(config, autoSink);
  const external: SpawnAdapter = depsSafeSpawn(deps);
  const host = createHost(config, {
    spawnAdapter: (account, context) =>
      "native" in account.adapter ? createLocalChatroomAdapter(account) : external(account, context),
    deliveryIntervalMs: deps.deliveryIntervalMs,
    onDeliveryResult: createDeliveryResultHandler(),
    prepareSendPayload,
    ...inbound,
  });
  autoSink.publish = async (origin, roomId, message, targets) => {
    const source: Endpoint = { platform: "chatroom", accountId: "center", roomId };
    // This runs after the inbound relay committed; an attachment failure here
    // must never roll that commit back or make the provider retry.
    let attachments: Awaited<ReturnType<typeof forwardAttachments>> = [];
    try {
      attachments = await forwardAttachments(roomId, message.text);
    } catch (error) {
      console.warn(`[chat-room] automatic forward attachments failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const target of targets) {
      const requestedTarget: Endpoint = {
        platform: target.platform,
        accountId: target.account,
        roomId: target.room,
      };
      if (origin.platform === target.platform && origin.account === target.account && origin.room === target.room) continue;
      const event: IngestEvent = {
        schemaVersion: EVENT_SCHEMA_VERSION,
        eventId: `auto-${randomUUID()}`,
        kind: "message.forward_requested",
        source,
        actor: { platform: "chatroom", identityNamespace: "session", nativeUserId: "channel-auto" },
        // A retry of the same room message and target stays one delivery.
        sourceDedupKey: `auto:${message.id}:${targetKey(requestedTarget)}`,
        selectedMessage: { endpoint: source, nativeMessageId: message.id, text: plainMentions(message.text) },
        requestedTarget,
        occurredAt: new Date(message.createdAt).toISOString(),
        receivedAt: new Date().toISOString(),
        content: { text: plainMentions(message.text), ...(attachments.length ? { attachments } : {}) },
      };
      try {
        await host.ingest(event);
      } catch (error) {
        console.warn(`[chat-room] automatic forward failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  try {
    await host.start();
  } catch (error) {
    console.warn(`[chat-room] channeld disabled: ${error instanceof Error ? error.message : String(error)}`);
    // A partially started host may still own adapters or the state file.
    await stopChannels({ host, config });
    return undefined;
  }
  return { host, config };
}

/**
 * Start the relay host when `server.channeld.enabled` is on. A missing or
 * invalid config fails startup; an adapter start failure only disables channels.
 */
export async function startChannels(
  settings: ServerSettings,
  deps: ChannelDeps = {},
): Promise<ChannelsRuntime | undefined> {
  if (!settings.channeld?.enabled) return undefined;
  return activateRuntime(loadValidChannelConfig(settings), deps);
}

export async function stopChannels(
  runtime: ChannelsRuntime | undefined,
  options: { abortInFlight?: boolean } = {},
): Promise<void> {
  if (!runtime) return;
  try {
    await runtime.host.stop(options);
  } catch (error) {
    console.warn(`[chat-room] channeld stop failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function createChannelController(
  initial: ServerSettings,
  deps: ChannelControllerDeps = {},
): ChannelController {
  const env = deps.env ?? process.env;
  let settings: ServerSettings = { ...initial, channeld: { ...initial.channeld } };
  let runtime: ChannelsRuntime | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  // Admin mutations run one at a time so a reload cannot race enable/disable.
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  const persist = async (next: ChannelSettingsPatch): Promise<boolean> => {
    try {
      if (deps.persistSettings) return await deps.persistSettings(next);
      return await persistRoomSettings(env, next);
    } catch {
      return false;
    }
  };
  const withConfig = (config: string | undefined): ServerSettings =>
    config ? { ...settings, channeld: { ...settings.channeld, enabled: true, config } } : settings;

  const disableCore = async (): Promise<Response> => {
    const old = runtime;
    runtime = undefined;
    await stopChannels(old, { abortInFlight: true });
    settings = { ...settings, channeld: { ...settings.channeld, enabled: false } };
    const persisted = await persist({ enabled: false, config: settings.channeld.config });
    return json({ enabled: false, persisted, restartRequired: !persisted });
  };

  const activateCore = async (configPath: string): Promise<Response> => {
    let config: ChannelConfig;
    try {
      config = loadValidChannelConfig(withConfig(configPath));
    } catch (error) {
      return json({ error: adminMessage(error) }, 400);
    }
    const previousRuntime = runtime;
    const previous = previousRuntime ? { settings, config: previousRuntime.config } : undefined;
    runtime = undefined;
    if (previousRuntime) await stopChannels(previousRuntime, { abortInFlight: true });

    let next: ChannelsRuntime | undefined;
    try {
      next = await activateRuntime(config, deps);
    } catch (error) {
      console.warn(`[chat-room] relay restart failed: ${adminMessage(error)}`);
    }
    if (next) {
      runtime = next;
      settings = withConfig(configPath);
      const persisted = await persist({ enabled: true, config: configPath });
      return json({ enabled: true, persisted, restartRequired: !persisted });
    }

    if (previous) {
      let restored: ChannelsRuntime | undefined;
      try {
        restored = await activateRuntime(previous.config, deps);
      } catch (error) {
        console.warn(`[chat-room] relay restore failed: ${adminMessage(error)}`);
      }
      if (restored) {
        runtime = restored;
        settings = previous.settings;
        return json({
          error: "relay failed to start; previous configuration restored",
          enabled: true,
          restored: true,
        }, 502);
      }
    }
    settings = { ...settings, channeld: { ...settings.channeld, enabled: false } };
    const persisted = await persist({ enabled: false, config: settings.channeld.config });
    return json({
      error: previous
        ? "relay failed to start and the previous runtime could not be restored"
        : "relay failed to start",
      enabled: false,
      persisted,
      restartRequired: !persisted,
    }, 500);
  };

  const handle = async (req: Request, url: URL): Promise<Response | undefined> => {
    const adminPath = url.pathname === "/channeld/reload"
      || url.pathname === "/channeld/enable"
      || url.pathname === "/channeld/disable"
      || url.pathname === "/channeld/op";
    const integrationPath = url.pathname === "/channeld/plugins"
      || url.pathname.startsWith("/channeld/plugins/")
      || url.pathname === "/channeld/integration";
    if (!adminPath && !integrationPath) return channelRoutes(req, url, runtime);
    if (env.CHATROOM_ALLOW_ADMIN !== "true") return undefined;
    if (integrationPath) {
      return serial(() => handleIntegrationAdmin(req, url, {
        enabled: () => Boolean(runtime),
        runtime: () => runtime,
        activate: activateCore,
        disable: disableCore,
      }));
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

    if (url.pathname === "/channeld/disable") return serial(disableCore);

    if (url.pathname === "/channeld/op") {
      if (!runtime) return json({ error: "relay is disabled; enable it first" }, 409);
      const raw = await req.json().catch(() => undefined) as Record<string, unknown> | undefined;
      const account = typeof raw?.account === "string" ? raw.account.trim() : "";
      const op = typeof raw?.op === "string" ? raw.op.trim() : "";
      if (!account || !op) return json({ error: "account and op are required" }, 400);
      const params = raw?.params && typeof raw.params === "object" && !Array.isArray(raw.params)
        ? raw.params as Record<string, unknown>
        : {};
      try {
        return json({ ok: true, result: await runtime.host.runOp(account, op, params) });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502);
      }
    }

    const body = await readAdminBody(req);
    if (!body.ok) return json({ error: "invalid request body" }, 400);
    const configPath = body.config ?? settings.channeld.config;
    if (!configPath) {
      return json({ error: "relay has no configuration path; provide one with {config}" }, 400);
    }
    if (url.pathname === "/channeld/reload" && !runtime) {
      return json({ error: "relay is disabled; enable it first" }, 409);
    }
    if (url.pathname === "/channeld/enable" && runtime && (!body.config || body.config === settings.channeld.config)) {
      const persisted = await persist({ enabled: true, config: settings.channeld.config });
      return json({ enabled: true, persisted, restartRequired: !persisted });
    }
    return serial(() => activateCore(configPath));
  };

  return {
    get runtime() {
      return runtime;
    },
    get enabled() {
      return Boolean(runtime);
    },
    start: () => serial(async () => {
      runtime = await startChannels(settings, deps);
    }),
    stop: () => serial(async () => {
      const old = runtime;
      runtime = undefined;
      await stopChannels(old);
    }),
    handle,
  };
}
