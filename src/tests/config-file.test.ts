import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  findRoomConfigFile,
  loadRoomConfig,
  resolveClientSettings,
  resolveServerSettings,
} from "../config/file-config.ts";

const roots: string[] = [];
const temp = () => {
  const root = mkdtempSync(path.join(tmpdir(), "chatroom-config-test-"));
  roots.push(root);
  return root;
};
const envFor = (root: string): NodeJS.ProcessEnv => ({
  HOME: path.join(root, "home"),
  XDG_CONFIG_HOME: path.join(root, "config"),
});
const write = (root: string, name: string, content: string) => {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
};

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("chatroom config files", () => {
  test("reads JSON with server, client, and peer settings", () => {
    const root = temp();
    const file = write(root, "chatroom.json", JSON.stringify({
      url: "https://chat.example",
      token: "top-token",
      server: { host: "127.0.0.1", port: 5001, stateDir: "/data", maxFileSizeMb: 25 },
      client: { participant: "alice", deliveryIntervalMs: 2000, requestTimeoutMs: 3000 },
      p2p: { enabled: true, peers: { beta: { url: "https://beta.example/", token: "peer-token" } } },
    }));
    const config = loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root);
    expect(config?.url).toBe("https://chat.example");
    expect(config?.token).toBe("top-token");
    expect(config?.server?.port).toBe(5001);
    expect(config?.server?.stateDir).toBe("/data");
    expect(config?.client?.participant).toBe("alice");
    expect(config?.client?.deliveryIntervalMs).toBe(2000);
    expect(config?.p2p?.enabled).toBe(true);
    expect(config?.p2p?.peers?.beta).toEqual({ url: "https://beta.example", token: "peer-token" });
  });

  test("reads JSONC comments and trailing commas", () => {
    const root = temp();
    const file = write(root, "chatroom.jsonc", `{
      // shared center
      "url": "https://chat.example",
      "client": { "participant": "alice", },
      /* trailing commas are accepted */
      "server": { "port": 5002, },
    }`);
    const config = loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root);
    expect(config?.url).toBe("https://chat.example");
    expect(config?.client?.participant).toBe("alice");
    expect(config?.server?.port).toBe(5002);
  });

  test("reads YAML", () => {
    const root = temp();
    const file = write(root, "chatroom.yaml", `url: https://yaml.example
token: yaml-token
client:
  participant: bob
  requestTimeoutMs: 4000
`);
    const config = loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root);
    expect(config?.url).toBe("https://yaml.example");
    expect(config?.token).toBe("yaml-token");
    expect(config?.client?.participant).toBe("bob");
    expect(config?.client?.requestTimeoutMs).toBe(4000);
  });

  test("prefers chatroom.json over yaml in the working directory", () => {
    const root = temp();
    write(root, "chatroom.yaml", "url: https://yaml.example\n");
    write(root, "chatroom.json", JSON.stringify({ url: "https://json.example" }));
    const env = envFor(root);
    expect(findRoomConfigFile(env, root)).toBe(path.join(root, "chatroom.json"));
    expect(loadRoomConfig(env, root)?.url).toBe("https://json.example");
  });

  test("uses the user config directory when the working directory has none", () => {
    const root = temp();
    const dir = path.join(root, "config", "chatroom");
    write(dir, "chatroom.yml", "url: https://user.example\n");
    const env = envFor(root);
    expect(findRoomConfigFile(env, path.join(root, "project"))).toBe(path.join(dir, "chatroom.yml"));
    expect(loadRoomConfig(env, path.join(root, "project"))?.url).toBe("https://user.example");
  });

  test("environment overrides the file for clients and servers", () => {
    const root = temp();
    const file = write(root, "chatroom.json", JSON.stringify({
      url: "https://file.example",
      token: "file-token",
      server: { host: "file-host", port: 5003, wakeServeUrl: "https://file-wake.example" },
      client: { token: "client-file-token", wakeServeUrl: "https://client-wake.example" },
    }));
    const env = {
      ...envFor(root),
      CHAT_ROOM_CONFIG: file,
      CHAT_ROOM_SERVER_URL: "https://env.example",
      CHAT_ROOM_SERVER_TOKEN: "env-token",
      CHAT_ROOM_WAKE_SERVE_URL: "https://env-wake.example",
      CHAT_ROOM_SERVER_HOST: "env-host",
      CHAT_ROOM_SERVER_PORT: "5004",
    };
    const config = loadRoomConfig(env, root);
    expect(resolveClientSettings(config, env)).toEqual({
      url: "https://env.example",
      token: "env-token",
      wakeServeUrl: "https://env-wake.example",
      notificationDelayMs: 0,
      notificationJitterMs: 2000,
    });
    expect(resolveServerSettings(config, env)).toMatchObject({
      host: "env-host",
      port: "5004",
      token: "env-token",
      wakeServeUrl: "https://env-wake.example",
    });
  });

  test("notification pacing comes from the file per field, then env, then defaults", () => {
    const root = temp();
    const file = write(root, "chatroom.json", JSON.stringify({
      client: { notificationDelayMs: 500, notificationJitterMs: 1500 },
    }));
    const config = loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root);
    expect(resolveClientSettings(config, envFor(root))).toMatchObject({ notificationDelayMs: 500, notificationJitterMs: 1500 });
    expect(resolveClientSettings(config, { ...envFor(root), CHAT_ROOM_NOTIFICATION_DELAY_MS: "0" }))
      .toMatchObject({ notificationDelayMs: 0, notificationJitterMs: 1500 });
    expect(resolveClientSettings(config, { ...envFor(root), CHAT_ROOM_NOTIFICATION_JITTER_MS: "0" }))
      .toMatchObject({ notificationDelayMs: 500, notificationJitterMs: 0 });
    expect(resolveClientSettings(null, envFor(root))).toMatchObject({ notificationDelayMs: 0, notificationJitterMs: 2000 });
  });

  test("server resolution ignores plugin-only notification env values", () => {
    const root = temp();
    expect(() => resolveServerSettings(null, { ...envFor(root), CHAT_ROOM_NOTIFICATION_DELAY_MS: "not-a-number" })).not.toThrow();
    expect(() => resolveServerSettings(null, { ...envFor(root), CHAT_ROOM_NOTIFICATION_JITTER_MS: "-5" })).not.toThrow();
  });

  test("invalid notification pacing values are rejected without echoing them", () => {
    const root = temp();
    for (const value of ["-1", "1.5", "60001", "abc"]) {
      expect(() => resolveClientSettings(null, { ...envFor(root), CHAT_ROOM_NOTIFICATION_JITTER_MS: value }))
        .toThrow("CHAT_ROOM_NOTIFICATION_JITTER_MS must be an integer from 0 to 60000");
    }
    const file = write(root, "chatroom.json", JSON.stringify({ client: { notificationDelayMs: 60001 } }));
    expect(() => loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root))
      .toThrow("client.notificationDelayMs must be an integer from 0 to 60000");
  });

  test("channeld is opt-in and a config path enables it unless explicitly disabled", () => {
    const root = temp();
    const file = write(root, "chatroom.json", JSON.stringify({
      server: { channeld: { config: "/srv/channeld.yml" } },
    }));
    const config = loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root);
    expect(resolveServerSettings(config, envFor(root)).channeld).toEqual({
      enabled: true,
      config: "/srv/channeld.yml",
      stateFile: undefined,
    });
    expect(resolveServerSettings(config, { ...envFor(root), CHAT_ROOM_CHANNELD: "0" }).channeld?.enabled).toBe(false);
    expect(resolveServerSettings(null, envFor(root)).channeld?.enabled).toBe(false);
  });

  test("explicit config path must exist", () => {
    const root = temp();
    expect(() => loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: path.join(root, "missing.json") }, root))
      .toThrow("CHAT_ROOM_CONFIG file does not exist");
  });

  test("malformed config does not echo its contents", () => {
    const root = temp();
    const file = write(root, "chatroom.json", `{ "token": "super-secret",`);
    try {
      loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root);
      throw new Error("expected malformed config to fail");
    } catch (error) {
      expect((error as Error).message).toContain("not valid JSON/YAML");
      expect((error as Error).message).not.toContain("super-secret");
    }
  });

  test("rejects invalid known fields", () => {
    const root = temp();
    const file = write(root, "chatroom.json", JSON.stringify({ server: { port: 70000 } }));
    expect(() => loadRoomConfig({ ...envFor(root), CHAT_ROOM_CONFIG: file }, root)).toThrow("server.port");
  });
});