import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const script = path.resolve(import.meta.dir, "../../scripts/check-silent-catch.ts");

function run(file: string | undefined, body: string) {
  const directory = mkdtempSync(path.join(tmpdir(), "silent-catch-"));
  try {
    if (file) writeFileSync(path.join(directory, file), body);
    const result = spawnSync(process.execPath, [script, directory], { encoding: "utf8" });
    return { code: result.status, output: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a catch with neither code nor a reason fails the check", () => {
  const result = run("bad.ts", "export function f() { try { g(); } catch {} }\n");
  expect(result.code).toBe(1);
  expect(result.output).toContain("bad.ts:1");
});

test("a catch that handles the error or states a reason passes", () => {
  const handled = run("ok.ts", "export function f() { try { g(); } catch (error) { report(error); } }\n");
  expect(handled.code).toBe(0);
  const reason = run("reason.ts", "export function f() { try { g(); } catch { /* nothing to undo */ } }\n");
  expect(reason.code).toBe(0);
});
