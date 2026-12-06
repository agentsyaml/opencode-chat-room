import { expect, test } from "bun:test";
import { backgroundIfStillQueued } from "../runtime/blocked-watch.ts";

test("a steer still queued after the delay backgrounds the session once", async () => {
  const calls: string[] = [];
  const done = await backgroundIfStillQueued("ses_1", "adm_1", "2.0.0", {
    inbox: async () => { calls.push("inbox"); return new Set(["adm_0", "adm_1"]); },
    background: async () => { calls.push("background"); return { status: "done" }; },
  });
  expect(done).toBe(true);
  expect(calls).toEqual(["inbox", "background"]);
});

test("a consumed steer is not backgrounded", async () => {
  const calls: string[] = [];
  const done = await backgroundIfStillQueued("ses_2", "adm_2", "2.0.0", {
    inbox: async () => { calls.push("inbox"); return new Set(["adm_other"]); },
    background: async () => { calls.push("background"); return { status: "done" }; },
  });
  expect(done).toBe(false);
  expect(calls).toEqual(["inbox"]);
});

test("an unreachable host is left alone", async () => {
  const calls: string[] = [];
  const done = await backgroundIfStillQueued("ses_3", "adm_3", "2.0.0", {
    inbox: async () => { calls.push("inbox"); return undefined; },
    background: async () => { calls.push("background"); return { status: "done" }; },
  });
  expect(done).toBe(false);
  expect(calls).toEqual(["inbox"]);
});

test("a refused background call is not reported as backgrounded", async () => {
  const calls: string[] = [];
  const done = await backgroundIfStillQueued("ses_4", "adm_4", "2.0.0", {
    inbox: async () => new Set(["adm_4"]),
    background: async () => { calls.push("background"); return { status: "skip", reason: "version-mismatch" }; },
  });
  expect(done).toBe(false);
  expect(calls).toEqual(["background"]);
});
