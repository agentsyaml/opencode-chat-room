#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { accountKey } from "./stats.ts";
import { log } from "./log.ts";

function readVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of ["../package.json", "../../package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(path.resolve(here, candidate), "utf8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version) return parsed.version;
    } catch {
      // Try the next layout.
    }
  }
  return "0.0.0";
}

const VERSION = readVersion();

const USAGE = `chat-room-channeld ${VERSION}

Relay chat-room events to external IM accounts through adapter child processes.

Usage:
  chat-room-channeld --config <path>         Run the relay host
  chat-room-channeld run --config <path>     Same as the default command
  chat-room-channeld check --config <path>   Validate a config file only
  chat-room-channeld status --config <path>  Print queue and integrity counts
  chat-room-channeld retry --config <path> --delivery <id> --force
                                              Retry one unknown delivery; --force may duplicate
  chat-room-channeld migrate --state <sqlite> --to-postgres <url>
                                              Copy an existing SQLite store into PostgreSQL
  chat-room-channeld mock                    Run the mock adapter on stdio
  chat-room-channeld --version, -v           Print the version
  chat-room-channeld --help, -h              Print this help
`;

class UsageError extends Error {}

type Command = "run" | "check" | "status" | "migrate" | "mock" | "retry";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`chat-room-channeld ${VERSION}\n`);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }

  const rest = [...argv];
  let command: Command = "run";
  const first = rest[0];
  if (first === "run" || first === "check" || first === "status" || first === "migrate" || first === "mock" || first === "retry") {
    command = rest.shift() as Command;
  }

  let configPath: string | undefined;
  let statePath: string | undefined;
  let toPostgres: string | undefined;
  let deliveryId: string | undefined;
  let forceRetry = false;
  while (rest.length > 0) {
    const arg = rest.shift() as string;
    if (arg === "--config") {
      const value = rest.shift();
      if (!value) throw new UsageError("--config requires a path");
      configPath = value;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
      if (!configPath) throw new UsageError("--config requires a path");
    } else if (arg === "--state") {
      const value = rest.shift();
      if (!value) throw new UsageError("--state requires a path");
      statePath = value;
    } else if (arg.startsWith("--state=")) {
      statePath = arg.slice("--state=".length);
      if (!statePath) throw new UsageError("--state requires a path");
    } else if (arg === "--to-postgres") {
      const value = rest.shift();
      if (!value) throw new UsageError("--to-postgres requires a URL");
      toPostgres = value;
    } else if (arg.startsWith("--to-postgres=")) {
      toPostgres = arg.slice("--to-postgres=".length);
      if (!toPostgres) throw new UsageError("--to-postgres requires a URL");
    } else if (arg === "--delivery") {
      const value = rest.shift();
      if (!value) throw new UsageError("--delivery requires an id");
      deliveryId = value;
    } else if (arg.startsWith("--delivery=")) {
      deliveryId = arg.slice("--delivery=".length);
      if (!deliveryId) throw new UsageError("--delivery requires an id");
    } else if (arg === "--force") {
      forceRetry = true;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }

  if (command === "mock") {
    if (configPath) throw new UsageError("mock does not accept --config");
    const { runMockAdapter } = await import("./mock-adapter.ts");
    await runMockAdapter();
    return;
  }

  if (command === "migrate") {
    if (!toPostgres) throw new UsageError("migrate requires --to-postgres <url>");
    if (!statePath) throw new UsageError("migrate requires --state <sqlite path>");
    const { migrateToPostgres } = await import("./pg/migrate.ts");
    const report = migrateToPostgres(statePath, toPostgres);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  if (!configPath) throw new UsageError(`${command} requires --config <path>`);
  const config = loadConfig(configPath);
  if (command === "check") {
    process.stdout.write(`config ok: ${config.accounts.length} accounts, ${config.rules.length} rules\n`);
    return;
  }
  if (command === "status") {
    const { readChannelStats, readChannelStatsFromPostgres } = await import("./state.ts");
    const url = process.env.CHAT_ROOM_DATABASE_URL?.trim();
    const stats = url ? readChannelStatsFromPostgres(url) : readChannelStats(config.stateFile);
    process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
    return;
  }
  if (command === "retry") {
    if (!deliveryId) throw new UsageError("retry requires --delivery <id>");
    const { openState } = await import("./state.ts");
    const state = openState(config.stateFile);
    try {
      const delivery = state.getDelivery(deliveryId);
      if (!delivery) throw new UsageError(`delivery not found: ${deliveryId}`);
      if (delivery.state !== "unknown") {
        throw new UsageError(`delivery ${deliveryId} is ${delivery.state}; only unknown can be retried`);
      }
      const key = accountKey(delivery.target);
      if (!config.accounts.some((account) => `${account.platform}/${account.id}` === key)) {
        throw new UsageError(`account ${key} is not configured; add it back before retrying`);
      }
      if (!forceRetry) {
        throw new UsageError("retry may resend from the first part and duplicate; pass --force");
      }
      state.markDelivery(deliveryId, "pending");
      process.stdout.write(`${JSON.stringify({ deliveryId, state: "pending" })}\n`);
    } finally {
      state.close();
    }
    return;
  }

  const { createHost } = await import("./host.ts");
  const host = createHost(config);
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void host.stop().then(() => {
      log.info("shutdown complete");
      process.exitCode = 0;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    await host.start();
  } catch (error) {
    await host.stop();
    throw error;
  }
  log.info(`relay running; state=${process.env.CHAT_ROOM_DATABASE_URL?.trim() ? "postgres" : config.stateFile}`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof UsageError ? 2 : 1;
  process.stderr.write(`chat-room-channeld: ${message}\n`);
  if (error instanceof UsageError) process.stderr.write(USAGE);
  process.exitCode = code;
});