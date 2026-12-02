import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";

test("every server module is listed in the published files", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const files: string[] = JSON.parse(await Bun.file(path.join(root, "package.json")).text()).files;
  const shipped = (await readdir(path.join(root, "server"), { withFileTypes: true }))
    // sw.ts is source; build:web emits the shipped sw.js.
    .filter((entry) => entry.isFile() && entry.name !== "sw.ts" && /\.(?:ts|js|html|css|webmanifest)$/.test(entry.name) && !entry.name.endsWith(".test.ts"))
    .map((entry) => `server/${entry.name}`);
  // A missing import here makes the published server fail to start, which no test loads.
  const missing = shipped.filter((file) => !files.some((entry) => entry === file || file.startsWith(`${entry}/`)));
  expect(missing).toEqual([]);
});

test("the Monaco editor assets ship with their license", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const manifest = JSON.parse(await Bun.file(path.join(root, "package.json")).text()) as {
    files: string[];
    scripts?: Record<string, string>;
  };
  expect(manifest.files).toContain("server/assets");
  expect(manifest.scripts?.prepack).toContain("scripts/build-monaco.ts --quiet");
  for (const file of ["integration-rules.js", "integration-rules.css", "editor.worker.js", "json.worker.js", "LICENSE", "ThirdPartyNotices.txt"]) {
    expect(await Bun.file(path.join(root, "server/assets/monaco", file)).exists()).toBe(true);
  }
  expect(await Bun.file(path.join(root, "server/assets/monaco/LICENSE")).text()).toContain("MIT License");
});

test("the server package lists channel runtime modules", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const manifest = JSON.parse(await Bun.file(path.join(root, "package.json")).text()) as {
    files: string[];
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  expect(manifest.files).toContain("server/channels.ts");
  expect(manifest.files).toContain("server/assets");
  // Frontend sources build to runtime JS; only the generated JS ships.
  expect(manifest.files).not.toContain("server/sw.ts");
  expect(manifest.files).toContain("!server/assets/chat/**/*.ts");
  expect(manifest.files).toContain("!server/chat-src");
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
  const source = await Bun.file(path.join(root, "server/channels.ts")).text();
  // A bare specifier would become an undeclared runtime dependency.
  expect(source).toContain('from "../packages/chat-room-channeld/src/host.ts"');
  expect(source).not.toContain('from "@alexsun-top/chat-room-channeld');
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
