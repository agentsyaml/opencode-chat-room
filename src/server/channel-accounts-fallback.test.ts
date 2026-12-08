import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

if (!process.env.CHAT_ROOM_CHANNEL_ACCOUNTS_FIXTURE) {
  test("channel account list fixtures run with isolated server configuration", async () => {
    const child = Bun.spawn([process.execPath, "test", "src/server/channel-accounts-fallback.test.ts"], {
      env: { ...process.env, CHAT_ROOM_CHANNEL_ACCOUNTS_FIXTURE: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`${stdout}${stderr}`);
  });
} else {
  const directory = mkdtempSync(path.join(tmpdir(), "chat-room-channel-accounts-"));
  const previousDirectory = process.env.CHAT_ROOM_STATE_DIR;
  process.env.CHAT_ROOM_STATE_DIR = directory;
  const store = await import("../state/store.ts");
  const { roomManagement } = await import("./newrooms.ts");
  const roomID = await store.writeState((service, registry) => {
    const room = service.createRoom("__Test_channel_accounts", "owner");
    registry[room.id] = { member: { serverUrl: "", apiPrefix: "", name: "member" } };
    return room.id;
  });
  const call = (path: string) => roomManagement(new Request(`http://localhost${path}`), new URL(`http://localhost${path}`));

  afterAll(() => {
    if (previousDirectory === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
    else process.env.CHAT_ROOM_STATE_DIR = previousDirectory;
    rmSync(directory, { recursive: true, force: true });
  });

  test("a deployment without a channel runtime answers with an unmanageable list", async () => {
    const response = await call(`/rooms/${roomID}/channel-accounts?sessionID=member`);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ accounts: [], available: [], canManage: false });
  });

  test("a non-member cannot read the account list", async () => {
    expect((await call(`/rooms/${roomID}/channel-accounts?sessionID=outsider`))?.status).toBe(404);
  });
}
