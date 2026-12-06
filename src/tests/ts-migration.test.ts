import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
// tsconfig.json uses `//` line comments, so strip them before JSON.parse.
const readConfig = async (file: string) =>
  JSON.parse((await Bun.file(path.join(root, file)).text()).replace(/^\s*\/\/.*$/gm, "")) as {
    compilerOptions?: Record<string, unknown>;
    include?: string[];
    exclude?: string[];
  };

const sources = () => [
  "src/server/sw.ts",
  ...Array.from(new Bun.Glob("src/server/chat-src/**/*.ts").scanSync(root)),
].sort();

const removedConfigs = [
  "tsconfig.web.json",
  "tsconfig.sw.json",
  "tsconfig.web.check.json",
  "tsconfig.sw.check.json",
  "tsconfig.web.strict.json",
  "tsconfig.sw.strict.json",
];

test("frontend sources stay free of @ts-nocheck suppressions", async () => {
  const suppressed: string[] = [];
  for (const file of sources()) {
    if ((await Bun.file(path.join(root, file)).text()).startsWith("// @ts-nocheck")) suppressed.push(file);
  }
  expect(suppressed).toEqual([]);
});

test("root project is the one strict IDE/type-check project", async () => {
  const config = await readConfig("tsconfig.json");
  const compilerOptions = config.compilerOptions ?? {};
  expect(compilerOptions.strict).toBe(true);
  expect(compilerOptions.noUncheckedIndexedAccess).toBe(true);
  expect(compilerOptions.noImplicitOverride).toBe(true);
  expect(compilerOptions.noEmit).toBe(true);
  expect(compilerOptions.lib).toEqual(expect.arrayContaining(["DOM", "DOM.Iterable"]));
  const exclude = config.exclude ?? [];
  expect(exclude).toEqual(expect.arrayContaining(["src/server/assets/chat", "src/server/sw.js"]));
  expect(exclude).not.toContain("src/server/chat-src");
  expect(exclude).not.toContain("src/server/sw.ts");
});

test("no alternate tsconfig files are committed", () => {
  for (const file of removedConfigs) expect(existsSync(path.join(root, file))).toBe(false);
  const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  expect(tracked.status).toBe(0);
  const variants = (tracked.stdout ?? "")
    .split("\0")
    .filter((file) => /(^|\/)tsconfig(?:\..*)?\.json$/.test(file) && file !== "tsconfig.json")
    .filter((file) => existsSync(path.join(root, file)));
  expect(variants).toEqual([]);
});

test("web build uses the shared script for the deployed paths", async () => {
  const pkg = (await Bun.file(path.join(root, "package.json")).json()) as { scripts?: Record<string, string> };
  expect(pkg.scripts?.["build:web"]).toBe("bun scripts/build-web.ts");
  expect(existsSync(path.join(root, "scripts/build-web.ts"))).toBe(true);
});
