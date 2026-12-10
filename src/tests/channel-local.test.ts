import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ServerSettings } from "../config/file-config.ts";
import { databasePath, readState, sendReply, writeState } from "../state/store.ts";
import { openStateDatabase, writeSqliteStateWithDatabase } from "../state/sqlite-state.ts";
import { ensureChannelAccountMember } from "../state/channel-entities.ts";
import { channelRoutes, startChannels, stopChannels, type ChannelsRuntime } from "../server/channels.ts";
import { createLocalChatroomAdapter } from "../server/local-chatroom-adapter.ts";
import type { IngestEvent } from "../../packages/chat-room-channeld/src/public.ts";
import { findResource, listRoomResources, openResource, uploadResource } from "../rooms/resources.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WAV = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);

async function uploadSource(roomId: string, name: string, bytes: Uint8Array) {
  return uploadResource(roomId, name, new Blob([bytes.buffer as ArrayBuffer]).stream(), 1024 * 1024, {
    sessionID: "session-alice",
    name: "Alice",
  });
}

const root = mkdtempSync(path.join(tmpdir(), "chat-room-local-channel-"));
const previousStateDir = process.env.CHAT_ROOM_STATE_DIR;

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.CHAT_ROOM_STATE_DIR;
  else process.env.CHAT_ROOM_STATE_DIR = previousStateDir;
  rmSync(root, { recursive: true, force: true });
});

function settings(configPath: string): ServerSettings {
  return { host: "127.0.0.1", port: "4399", wakeServeUrl: "", channeld: { enabled: true, config: configPath } };
}

function localConfig(
  directory: string,
  rooms: Record<"source" | "ceo" | "other" | "private", string>,
  options: { directSource?: string; autoForward?: boolean } = {},
): string {
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "channeld.yml");
  const directRule = options.directSource ? `
  - id: from-direct
    version: 1
    from: { platform: chatroom, account: center, room: ${options.directSource}, event: message.forward_requested }
    to:
      - { platform: chatroom, account: ceo, room: ${rooms.ceo} }` : "";
  const auto = options.autoForward ? `
autoForward:
  - from: { platform: telegram, account: external, room: chat }
    to: [{ platform: chatroom, account: ceo, room: ${rooms.ceo} }]` : "";
  writeFileSync(file, `stateFile: ignored.sqlite
accounts:
  - id: ceo
    platform: chatroom
    adapter: { native: chatroom }
  - id: other
    platform: chatroom
    adapter: { native: chatroom }
  - id: private
    platform: chatroom
    adapter: { native: chatroom }
rules:
  - id: from-source
    version: 1
    from: { platform: chatroom, account: center, room: ${rooms.source}, event: message.forward_requested }
    to:
      - { platform: chatroom, account: ceo, room: ${rooms.ceo} }
      - { platform: chatroom, account: other, room: ${rooms.other} }
      - { platform: chatroom, account: other, room: ${rooms.source} }
      - { platform: chatroom, account: private, room: ${rooms.private} }
${directRule}${auto}
`);
  return file;
}

function registryEntry(name: string) {
  return { serverUrl: "", apiPrefix: "/api", name, membershipID: `membership-${name}` };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeout = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

function accountMessages(roomId: string, accountId: string) {
  return readState((svc) => svc.getRoom(roomId).messages.filter((message) => message.senderId === accountId));
}

function forward(
  runtime: ChannelsRuntime,
  roomId: string,
  messageId: string,
  target: { platform: string; account: string; room: string },
): Promise<Response | undefined> {
  const url = new URL(`http://center.test/rooms/${roomId}/forward`);
  return channelRoutes(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionID: "session-alice", messageId, target }),
  }), url, runtime);
}

async function bind(runtime: ChannelsRuntime, roomId: string, account: string): Promise<Response | undefined> {
  const url = new URL(`http://center.test/rooms/${roomId}/channel-accounts`);
  return channelRoutes(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionID: "session-alice", platform: "chatroom", account, action: "add" }),
  }), url, runtime);
}

async function makeRooms(label: string) {
  const directory = path.join(root, label);
  mkdirSync(directory, { recursive: true });
  process.env.CHAT_ROOM_STATE_DIR = directory;
  return writeState((svc, registry) => {
    const source = svc.createRoom("Source", "Alice");
    const ceo = svc.createRoom("CEO", "Alice");
    const other = svc.createRoom("Other", "Alice");
    const direct = svc.createDirectRoom("Private", "Alice", ["session-alice", "session-bob"]);
    svc.joinRoom(direct.id, { id: "session-alice", name: "Alice" });
    for (const room of [source, ceo, other, direct]) {
      registry[room.id] = { "session-alice": registryEntry("Alice") };
    }
    registry[ceo.id] = { ...registry[ceo.id], "session-bob": registryEntry("Bob") };
    svc.joinRoom(ceo.id, { id: "Bob", name: "Bob" });
    return { source: source.id, ceo: ceo.id, other: other.id, private: direct.id };
  });
}

test("a native local account forwards one explicit room message to one bound room", async () => {
  const directory = path.join(root, "local-channel");
  const rooms = await makeRooms("local-channel");
  const configPath = localConfig(directory, rooms, { directSource: rooms.private });
  const ceoAccount = "chanacct_chatroom_ceo";
  const run = await startChannels(settings(configPath), { deliveryIntervalMs: 10 });
  if (!run) throw new Error("local channel host did not start");
  try {
    const image = await uploadSource(rooms.source, "photo.png", PNG);
    const audio = await uploadSource(rooms.source, "clip.wav", WAV);
    const messageId = await writeState((svc) => svc.sendMessage(
      rooms.source,
      "Alice",
      `**bold** <at>@Alex</at> connect CEO\n[[resource:${image.id}]]\n[[resource:${audio.id}]]`,
      "session-alice",
      false,
    ).id);

    // Only an authorized account binding makes a target available.
    expect((await bind(run, rooms.ceo, "missing-account"))?.status).toBe(403);
    expect((await bind(run, rooms.ceo, "ceo"))?.status).toBe(200);
    expect((await accountMessages(rooms.ceo, ceoAccount)).length).toBe(0);

    // An ordinary message is not a delivery.
    await writeState((svc) => svc.sendMessage(rooms.source, "Alice", "ordinary message", "session-alice"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await accountMessages(rooms.ceo, ceoAccount)).length).toBe(0);

    const first = await forward(run, rooms.source, messageId, { platform: "chatroom", account: "ceo", room: rooms.ceo });
    expect(first?.status).toBe(202);
    const firstEvent = (await first?.json() as { eventId: string }).eventId;
    await waitFor(async () => (await accountMessages(rooms.ceo, ceoAccount)).length === 1);
    const delivered = (await accountMessages(rooms.ceo, ceoAccount))[0]!;
    expect(delivered.text).toContain("**bold** @Alex connect CEO");
    expect(delivered.text).toContain("[Chatroom ceo] message_id=");
    expect(delivered.text).not.toContain(image.id);
    expect(delivered.text).not.toContain(audio.id);
    // A reply addressed to the delivered message must route back to the source room.
    const replyAnchor = await openStateDatabase(databasePath()).then((db) => db.query(
      "SELECT platform, account, chat_id FROM channel_inbound_messages WHERE room_id=? AND message_id=?",)
      .get(rooms.ceo, delivered.id));
    expect(replyAnchor).toEqual({ platform: "chatroom", account: "ceo", chat_id: rooms.source });
    expect(await findResource(rooms.ceo, image.id)).toBeUndefined();
    const targetIDs = [...delivered.text.matchAll(/\[\[resource:([0-9a-f-]{36})\]\]/g)].map((m) => m[1]!);
    expect(targetIDs).toHaveLength(2);
    const copiedImage = await findResource(rooms.ceo, targetIDs[0]!);
    const copiedAudio = await findResource(rooms.ceo, targetIDs[1]!);
    expect(copiedImage).toMatchObject({ mimeType: "image/png", size: PNG.length, uploaderSessionID: ceoAccount });
    expect(copiedImage?.uploaderSessionID).not.toBe("session-alice");
    expect(copiedAudio?.mimeType.startsWith("audio/")).toBe(true);
    const imageBytes = await new Response((await openResource(copiedImage!))!.stream).arrayBuffer();
    expect([...new Uint8Array(imageBytes)]).toEqual([...PNG]);
    expect((await accountMessages(rooms.other, "chanacct_chatroom_other")).length).toBe(0);

    const replay = await forward(run, rooms.source, messageId, { platform: "chatroom", account: "ceo", room: rooms.ceo });
    expect(replay?.status).toBe(202);
    expect((await replay?.json() as { eventId: string }).eventId).toBe(firstEvent);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await accountMessages(rooms.ceo, ceoAccount)).length).toBe(1);
    expect((await listRoomResources(rooms.ceo)).total).toBe(2);

    // Declarative UI keeps target-local actions, never source session metadata.
    const sourceReply = await sendReply(rooms.source, messageId, "session-alice", "reply body");
    expect(sourceReply.status).toBe("ok");
    if (sourceReply.status !== "ok") throw new Error("source reply failed");
    const replyForward = await forward(run, rooms.source, sourceReply.message.id, { platform: "chatroom", account: "ceo", room: rooms.ceo });
    expect(replyForward?.status).toBe(202);
    await waitFor(async () => (await accountMessages(rooms.ceo, ceoAccount)).length === 2);
    const targetReply = (await accountMessages(rooms.ceo, ceoAccount)).find((message) => message.text.includes("reply body"))!;
    const firstTarget = (await accountMessages(rooms.ceo, ceoAccount))[0]!;
    expect(targetReply.answerToMessageID).toBe(firstTarget.id);

    const uiMessageId = await writeState((svc) => svc.sendMessage(
      rooms.source, "Alice", "**Deploy** fallback", "session-alice", false,
      {
        version: "v1",
        component: "card",
        props: { title: "Deploy" },
        fallbackText: "Deploy?",
        actions: [{ id: "approve", label: "Approve", style: "primary" }],
      },
    ).id);
    const uiForward = await forward(run, rooms.source, uiMessageId, { platform: "chatroom", account: "ceo", room: rooms.ceo });
    expect(uiForward?.status).toBe(202);
    await waitFor(async () => (await accountMessages(rooms.ceo, ceoAccount)).length === 3);
    const uiMessage = (await accountMessages(rooms.ceo, ceoAccount)).find((message) => message.ui)!;
    expect(uiMessage.text).toContain("**Deploy** fallback");
    expect(uiMessage.ui).toEqual({
      version: "v1",
      component: "card",
      props: { title: "Deploy" },
      fallbackText: "Deploy?",
      actions: [{ id: "approve", label: "Approve", style: "primary" }],
    });
    expect(uiMessage.senderSessionID).toBeUndefined();
    expect(uiMessage.text).not.toContain("session-alice");
    const sourceCount = (await readState((svc) => svc.getRoom(rooms.source).messages)).length;
    const reply = await sendReply(rooms.ceo, uiMessage.id, "session-bob", "[ui] Approve (approve)");
    expect(reply.status).toBe("ok");
    expect((await readState((svc) => svc.getRoom(rooms.source).messages)).length).toBe(sourceCount);
    const consumed = await readState((svc) => svc.getRoom(rooms.ceo).messages.find((message) => message.id === uiMessage.id));
    expect(consumed?.ui?.actions).toEqual([]);

    const badUiId = await writeState((svc) => svc.sendMessage(
      rooms.source, "Alice", "read-only fallback", "session-alice", false, { version: "v1" } as never).id);
    expect((await forward(run, rooms.source, badUiId, { platform: "chatroom", account: "ceo", room: rooms.ceo }))?.status).toBe(202);
    await waitFor(async () => (await accountMessages(rooms.ceo, ceoAccount)).length === 4);
    const badUi = (await accountMessages(rooms.ceo, ceoAccount)).find((message) => message.text.includes("read-only fallback"))!;
    expect(badUi.ui).toBeUndefined();
    expect(badUi.text).toContain("[UI card omitted: unsupported document]");

    const uiImage = await uploadSource(rooms.source, "ui-only.png", PNG);
    const uiOnlyId = await writeState((svc) => svc.sendMessage(
      rooms.source, "Alice", "UI only", "session-alice", false,
      {
        version: "v1",
        component: "image",
        props: { src: `[[resource:${uiImage.id}]]` },
        fallbackText: "UI only",
        actions: [],
      },
    ).id);
    expect((await forward(run, rooms.source, uiOnlyId, { platform: "chatroom", account: "ceo", room: rooms.ceo }))?.status).toBe(202);
    await waitFor(async () => (await accountMessages(rooms.ceo, ceoAccount)).length === 5);
    const uiOnly = (await accountMessages(rooms.ceo, ceoAccount)).find((message) => message.ui?.component === "image")!;
    const uiMarker = /\[\[resource:([0-9a-f-]{36})\]\]/.exec(String(uiOnly.ui?.props.src))?.[1];
    expect(uiMarker).toBeTruthy();
    expect(uiMarker).not.toBe(uiImage.id);
    expect(await findResource(rooms.ceo, uiMarker!)).toMatchObject({ name: "ui-only.png" });

    // A source cannot forward into itself.
    const selfForward = await forward(run, rooms.source, messageId, { platform: "chatroom", account: "other", room: rooms.source });
    expect(selfForward?.status).toBe(202);
    await waitFor(async () => {
      const texts = await readState((svc) => svc.getRoom(rooms.source).messages.map((message) => message.text));
      return texts.some((text) => text.includes("source and target rooms are the same"));
    });

    // A direct source room cannot start a local relay, even with a bound target.
    const directMessageId = await writeState((svc) =>
      svc.sendMessage(rooms.private, "session-alice", "private source", "session-alice").id);
    const directForward = await forward(run, rooms.private, directMessageId, { platform: "chatroom", account: "ceo", room: rooms.ceo });
    expect(directForward?.status).toBe(202);
    await waitFor(async () => {
      const texts = await readState((svc) => svc.getRoom(rooms.private).messages.map((message) => message.text));
      return texts.some((text) => text.includes("source room cannot forward"));
    });
    expect((await accountMessages(rooms.ceo, ceoAccount)).length).toBe(5);
  } finally {
    await stopChannels(run);
  }
});

test("an unbound or direct target never receives the forward", async () => {
  const directory = path.join(root, "local-channel-denied");
  const rooms = await makeRooms("local-channel-denied");
  const configPath = localConfig(directory, rooms);
  let runtime: ChannelsRuntime | undefined;
  try {
    runtime = await startChannels(settings(configPath), { deliveryIntervalMs: 10 });
    const run = runtime!;
    const media = await uploadSource(rooms.source, "denied.png", PNG);
    const messageId = await writeState((svc) => svc.sendMessage(
      rooms.source, "Alice", `should not arrive\n[[resource:${media.id}]]`, "session-alice").id);

    const unbound = await forward(run, rooms.source, messageId, { platform: "chatroom", account: "other", room: rooms.other });
    expect(unbound?.status).toBe(202);
    await waitFor(async () => {
      const texts = await readState((messageSvc) => messageSvc.getRoom(rooms.source).messages.map((message) => message.text));
      return texts.some((text) => text.includes("target room is not bound"));
    });
    expect((await accountMessages(rooms.other, "chanacct_chatroom_other")).length).toBe(0);
    expect((await listRoomResources(rooms.other)).total).toBe(0);

    const privateForward = await forward(run, rooms.source, messageId, { platform: "chatroom", account: "private", room: rooms.private });
    expect(privateForward?.status).toBe(202);
    await waitFor(async () => {
      const texts = await readState((messageSvc) => messageSvc.getRoom(rooms.source).messages.map((message) => message.text));
      return texts.some((text) => text.includes("direct rooms do not accept"));
    });
    expect((await readState((svc) => svc.getRoom(rooms.private).messages)).length).toBe(0);
    expect((await listRoomResources(rooms.private)).total).toBe(0);
  } finally {
    await stopChannels(runtime);
  }
});

test("automatic and untargeted forwards cannot reach a local account", async () => {
  const directory = path.join(root, "local-channel-auto");
  const rooms = await makeRooms("local-channel-auto");
  const autoConfig = localConfig(directory, rooms, { autoForward: true });
  await expect(startChannels(settings(autoConfig))).rejects.toThrow("autoForward cannot target local account");

  const configPath = localConfig(directory, rooms);
  const badRulePath = path.join(directory, "bad-rule.yml");
  writeFileSync(badRulePath, (await Bun.file(configPath).text()).replace(", event: message.forward_requested", ""));
  await expect(startChannels(settings(badRulePath))).rejects.toThrow("concrete chatroom/center forward source");
  let runtime: ChannelsRuntime | undefined;
  try {
    runtime = await startChannels(settings(configPath), { deliveryIntervalMs: 10 });
    const run = runtime!;
    expect((await bind(run, rooms.ceo, "ceo"))?.status).toBe(200);
    const source = { platform: "chatroom", accountId: "center", roomId: rooms.source };
    const event: IngestEvent = {
      schemaVersion: 1,
      eventId: "auto-local-test",
      kind: "message.forward_requested",
      source,
      actor: { platform: "chatroom", identityNamespace: "session", nativeUserId: "channel-auto" },
      sourceDedupKey: "auto:local-test",
      selectedMessage: { endpoint: source, nativeMessageId: "source-message", text: "auto should not arrive",
      },
      requestedTarget: { platform: "chatroom", accountId: "ceo", roomId: rooms.ceo },
      receivedAt: new Date().toISOString(),
      content: { text: '<at>@Alex</at> auto should not arrive' },
    };
    await run.host.ingest(event);
    const { requestedTarget: _target, ...untargeted } = event;
    await run.host.ingest({
      ...untargeted,
      eventId: "untargeted-local-test",
      sourceDedupKey: "untargeted:local-test",
      actor: { platform: "chatroom", identityNamespace: "session", nativeUserId: "session-alice" },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await accountMessages(rooms.ceo, "chanacct_chatroom_ceo")).length).toBe(0);
  } finally {
    await stopChannels(runtime);
  }
});


test("an unbind during copy leaves no visible target resource", async () => {
  const rooms = await makeRooms("local-channel-unbind");
  const source = await uploadSource(rooms.source, "race.png", PNG);
  await writeSqliteStateWithDatabase(databasePath(), (svc, _registry, db) =>
    ensureChannelAccountMember(db, svc, { platform: "chatroom", account: "ceo", roomId: rooms.ceo }));
  const adapter = createLocalChatroomAdapter({
    id: "ceo",
    platform: "chatroom",
    adapter: { native: "chatroom" },
  }, {
    beforePublish: async () => {
      await writeSqliteStateWithDatabase(databasePath(), (_svc, _registry, db) => {
        db.query("DELETE FROM channel_account_rooms WHERE channel_account_id=? AND room_id=?")
          .run("chanacct_chatroom_ceo", rooms.ceo);
      });
    },
  });
  const result = await adapter.send("dlv-test", "att-1", "unbind-copy", {
    platform: "chatroom",
    accountId: "ceo",
    roomId: rooms.ceo,
  }, {
    text: `race\n[[resource:${source.id}]]`,
    source: { platform: "chatroom", accountId: "center", roomId: rooms.source },
  });
  expect(result.state).toBe("permanent");
  expect((await listRoomResources(rooms.ceo)).total).toBe(0);
  expect((await readState((svc) => svc.getRoom(rooms.ceo).messages.filter((message) => message.senderId === "chanacct_chatroom_ceo"))).length).toBe(0);
});
