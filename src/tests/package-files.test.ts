import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";

// npm files semantics: a "!pattern" entry removes matching paths from the tarball.
function filesGlob(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A bare directory pattern also removes everything under it.
  return new RegExp(`^${re}(?:/.*)?$`);
}

test("no files exclusion removes a required server module", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const files: string[] = JSON.parse(await Bun.file(path.join(root, "package.json")).text()).files;
  const required = (await readdir(path.join(root, "src/server"), { withFileTypes: true }))
    // sw.ts is source; build:web emits the shipped sw.js.
    .filter((entry) => entry.isFile() && entry.name !== "sw.ts" && /\.(?:ts|js|html|css|webmanifest)$/.test(entry.name) && !entry.name.endsWith(".test.ts"))
    .map((entry) => `src/server/${entry.name}`);
  // "src" in files makes inclusion unconditional, so only a "!" entry can drop a module.
  const exclusions = files.filter((entry) => entry.startsWith("!")).map((entry) => filesGlob(entry.slice(1)));
  const excluded = required.filter((file) => exclusions.some((re) => re.test(file)));
  expect(excluded).toEqual([]);
  // Sanity: an exclusion pattern must actually match its target, or the guard is dead.
  expect(filesGlob("src/tests").test("src/tests/package-files.test.ts")).toBe(true);
});

test("the Monaco editor assets ship with their license", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const manifest = JSON.parse(await Bun.file(path.join(root, "package.json")).text()) as {
    files: string[];
    scripts?: Record<string, string>;
  };
  expect(manifest.files).toContain("src/server/assets");
  expect(manifest.scripts?.prepack).toContain("scripts/build-monaco.ts --quiet");
  for (const file of ["integration-rules.js", "integration-rules.css", "editor.worker.js", "json.worker.js", "LICENSE", "ThirdPartyNotices.txt"]) {
    expect(await Bun.file(path.join(root, "src/server/assets/monaco", file)).exists()).toBe(true);
  }
  expect(await Bun.file(path.join(root, "src/server/assets/monaco/LICENSE")).text()).toContain("MIT License");
});

test("the server package lists channel runtime modules", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const manifest = JSON.parse(await Bun.file(path.join(root, "package.json")).text()) as {
    files: string[];
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  expect(manifest.files).toContain("src/server/channels.ts");
  expect(manifest.files).toContain("src/server/assets");
  // Frontend sources build to runtime JS; only the generated JS ships.
  expect(manifest.files).not.toContain("src/web/sw.ts");
  expect(manifest.files).toContain("!src/server/assets/chat/**/*.ts");
  expect(manifest.files).toContain("!src/web");
  expect(manifest.scripts?.prepack).toContain("scripts/build-monaco.ts --quiet");
  expect(manifest.files).toContain("packages/chat-room-channeld/src");
  expect(manifest.files).toContain("packages/chat-room-channeld/dist/mock-adapter.js");
  expect(manifest.files?.some((entry) => entry.startsWith("plugins/"))).toBe(false);
  expect(manifest.files).not.toContain("plugins/feishu/dist/feishu-adapter.js");
  expect(manifest.files).not.toContain("packages/chat-room-channeld/dist/feishu-adapter.js");
  expect(manifest.files).not.toContain("packages/chat-room-channeld/dist/feishu-adapter.ts");
  expect(manifest.scripts?.prepack).toContain("build:channeld-mock");
  expect(manifest.scripts?.prepack).not.toContain("build:adapter-feishu");
  expect(manifest.scripts?.["build:adapter-feishu"]).toContain("scripts/build-feishu-adapter.ts");
  expect(manifest.scripts?.["build:adapter-feishu"]).not.toContain("bun build");
  expect(manifest.scripts?.prepack).not.toContain("build:channeld-feishu");
  expect(manifest.dependencies ?? {}).not.toHaveProperty("@alexsun-top/chat-room-channeld");
  expect(manifest.files.some((file) => file.includes("@alexsun-top/chat-room-adapter-feishu"))).toBe(false);
  expect(manifest.dependencies ?? {}).not.toHaveProperty("@alexsun-top/chat-room-adapter-feishu");
  const source = await Bun.file(path.join(root, "src/server/channels.ts")).text();
  // A bare specifier would become an undeclared runtime dependency. The whole
  // host surface comes through public.ts, so the center never imports a deep
  // file that a replacement host would not have.
  expect(source).toContain('from "../../packages/chat-room-channeld/src/public.ts"');
  expect(source).not.toContain('from "@alexsun-top/chat-room-channeld');
  expect(source).not.toContain("/chat-room-channeld/src/host.ts");
});

test("the channeld mock adapter has one build path", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const channeld = path.join(root, "packages/chat-room-channeld");
  const scripts = async (file: string) =>
    (JSON.parse(await Bun.file(file).text()) as { scripts?: Record<string, string> }).scripts ?? {};
  const rootScripts = await scripts(path.join(root, "package.json"));
  const channeldScripts = await scripts(path.join(channeld, "package.json"));
  // npm pack, CI publish, and root prepack must all reach this one build.
  expect(channeldScripts.prepack).toBe("bun run build");
  expect(channeldScripts.build).toContain("bun run build:mock");
  expect(channeldScripts["build:mock"]).toContain("--outfile dist/mock-adapter.js");
  expect(rootScripts["build:channeld-mock"]).toBe("bun run --cwd packages/chat-room-channeld build:mock");
  const workflow = await Bun.file(path.join(root, ".github/workflows/publish.yml")).text();
  expect(workflow).not.toContain("packages/chat-room-channeld build");
  // The root package ships only this file, so a relative import would be missing.
  const bundled = Bun.file(path.join(channeld, "dist/mock-adapter.js"));
  if (await bundled.exists()) expect(await bundled.text()).not.toMatch(/(?:\bfrom|import\()\s*"\.\//);
});
