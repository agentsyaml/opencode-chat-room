import { expect, test } from "bun:test";
import { createV2Setup } from "../runtime/v2-plugin.ts";

async function guard(background: (id: string) => Promise<boolean>) {
  const original = globalThis.fetch;
  const polled = new Set<string>();
  const hooks: Record<string, (input: any) => Promise<void>> = {};
  const setup = createV2Setup({
    runtime: (directory, transport) => ({ protocol: "v2", selfServerUrl: "", selfDirectory: directory, transport, center: { center: "https://center.example", token: "" } }),
    run: (_runtime, callback) => callback(), execute: async () => "", observe: async () => {},
    poll: async ids => { for (const id of ids) polled.add(id); },
    resolveOwner: async () => "verified-owner",
    attachReceiver: ({ transport }) => {
      transport.backgroundSession = background;
      return () => {};
    },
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
  const stop = await setup(context as never);
  return { hooks, polled, stop: async () => { globalThis.fetch = original; await stop(); } };
}

test("V2 refuses the host question dialog only for room members", async () => {
  const { hooks, stop } = await guard(async () => false);
  try {
    globalThis.fetch = Object.assign(async () => Response.json([{ id: "r1", joined: true }]), { preconnect: (() => {}) as never }) as unknown as typeof fetch;
    const before = hooks["execute.before"]!;
    await expect(before({ tool: "question", sessionID: "room-session" })).rejects.toThrow(/room/);
    globalThis.fetch = Object.assign(async () => Response.json([{ id: "r1", joined: false }]), { preconnect: (() => {}) as never }) as unknown as typeof fetch;
    await before({ tool: "question", sessionID: "free-session" });
    await before({ tool: "read", sessionID: "room-session" });
  } finally { await stop(); }
});

test("V2 frees only the reception session within ten seconds without a message", async () => {
  const calls: string[] = [];
  const { hooks, polled, stop } = await guard(async id => { calls.push(id); return true; });
  const before = hooks["execute.before"]!;
  const after = hooks["execute.after"]!;
  const shell = { tool: "shell", sessionID: "desk", id: "long" };
  const short = { ...shell, id: "short" };
  globalThis.fetch = (async (url: string) => Response.json(String(url).endsWith("/registry")
    ? { desk: { name: "Reception" }, other: { name: "Worker" }, fast: { name: "Backup" } }
    : [{ id: "r1", joined: true, receptionAgents: ["Reception", "Backup"] }])) as typeof fetch;
  try {
    const start = performance.now();
    await before(shell);
    await before({ ...shell, sessionID: "other" });
    await before(short);
    await after(short);
    const fast = { ...shell, sessionID: "fast" };
    await before(fast);
    await after(fast);
    await Bun.sleep(1000);
    expect([...polled]).toEqual(["desk"]);
    expect(calls).toEqual([]);
    await Bun.sleep(8000);
    expect(calls).toEqual(["desk"]);
    expect(performance.now() - start).toBeLessThan(10_000);
    await after(shell);
  } finally { await stop(); }
}, 12_000);
