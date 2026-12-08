import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const pkgRoot = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(pkgRoot, "../..");

test("the plugin bundle is built", () => {
  const bundle = path.join(pkgRoot, "dist/plugin.js");
  expect(statSync(bundle).size).toBeGreaterThan(0);
});

test("the packaged skill matches the repository skill", () => {
  const packaged = readFileSync(path.join(pkgRoot, "skills/chatroom/SKILL.md"), "utf8");
  const source = readFileSync(path.join(repoRoot, "skills/chatroom/SKILL.md"), "utf8");
  expect(packaged).toBe(source);
});

test("the package ships only the bundle and skills", () => {
  const manifest = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as {
    files: string[];
    exports: Record<string, string>;
  };
  // test/ is intentionally absent, so the test itself never ships.
  expect(manifest.files).toEqual(["dist", "skills"]);
  for (const target of Object.values(manifest.exports)) {
    expect(target).toBe("./dist/plugin.js");
  }
});

test("the bundle carries the host client instead of importing it", () => {
  const bundle = readFileSync(path.join(pkgRoot, "dist/plugin.js"), "utf8");
  // A host upgrade stopped exposing @opencode/client to plugins; an external
  // import there silently killed discovery, delivery, presence and receipts.
  expect(/(from\s+"|import\()"@opencode\/client(\/service)?"/.test(bundle)).toBe(false);
  // The host-provided plugin API stays external, as the host expects.
  expect(bundle.includes('from "@opencode-ai/plugin"')).toBe(true);
});
