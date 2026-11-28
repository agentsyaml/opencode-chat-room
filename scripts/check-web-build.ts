import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const tsc = path.join(root, "node_modules/typescript/bin/tsc");

function run(config: string, outDir: string) {
  const result = spawnSync(process.execPath, [tsc, "-p", config, "--outDir", outDir], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    process.stderr.write(result.stdout + result.stderr);
    process.exit(result.status ?? 1);
  }
}

function build(dir: string) {
  run("tsconfig.web.json", path.join(dir, "chat"));
  run("tsconfig.sw.json", path.join(dir, "sw"));
}

function hashes(dir: string) {
  const files = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".js"))
    .sort();
  return new Map(files.map((file) => [
    file,
    createHash("sha256").update(readFileSync(path.join(dir, file))).digest("hex"),
  ]));
}

const first = mkdtempSync(path.join(os.tmpdir(), "chat-room-web-a-"));
const second = mkdtempSync(path.join(os.tmpdir(), "chat-room-web-b-"));
try {
  build(first);
  build(second);
  const left = hashes(first);
  const right = hashes(second);
  const names = new Set([...left.keys(), ...right.keys()]);
  const changed = [...names].filter((name) => left.get(name) !== right.get(name));
  if (changed.length) {
    console.error(`web build is not reproducible: ${changed.join(", ")}`);
    process.exit(1);
  }
  console.log(`web build reproducible: ${left.size} files`);
} finally {
  rmSync(first, { recursive: true, force: true });
  rmSync(second, { recursive: true, force: true });
}