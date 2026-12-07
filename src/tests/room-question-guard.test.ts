import { expect, test } from "bun:test";
import { createV2Setup } from "../runtime/v2-plugin.ts";

// A session that belongs to a room must ask in the room; an ordinary session
// keeps the host dialog.
test("V2 refuses the host question dialog only for room members", async () => {
  const hooks: Record<string, (input: any) => Promise<void>> = {};
  const setup = createV2Setup({
    runtime: (directory, transport) => ({ protocol: "v2", selfServerUrl: "", selfDirectory: directory, transport, center: { center: "https://center.example", token: "" } }),
    run: (_runtime, callback) => callback(), execute: async () => "", observe: async () => {}, poll: async () => {},
    resolveOwner: async () => "verified-owner",
    attachReceiver: () => () => {},
  });
  const dispose = async () => {};
  const context = {
    location: { directory: "/isolated/project" }, app: {},
    session: { hook: async (name: string, handler: any) => { hooks[name] = handler; return { dispose }; }, prompt: async () => ({}) },
    skill: { transform: async () => ({ dispose }) },
    tool: {
      transform: async () => ({ dispose }),
      hook: async (name: string, handler: any) => { hooks[name] = handler; return { dispose }; },
    },
    command: { transform: async () => ({ dispose }) }, permission: { assert: async () => {} },
  };
  globalThis.fetch = Object.assign(async () => Response.json([{ id: "r1", joined: true }]), { preconnect: (() => {}) as never }) as unknown as typeof fetch;
  const stop = await setup(context as never);
  try {
    const before = hooks["execute.before"]!;
    await expect(before({ tool: "question", sessionID: "room-session" })).rejects.toThrow(/room/);
    globalThis.fetch = Object.assign(async () => Response.json([{ id: "r1", joined: false }]), { preconnect: (() => {}) as never }) as unknown as typeof fetch;
    await before({ tool: "question", sessionID: "free-session" });
    await before({ tool: "read", sessionID: "room-session" });
  } finally { await stop(); }
});
