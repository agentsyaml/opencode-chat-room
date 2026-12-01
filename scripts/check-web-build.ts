import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWeb } from "./build-web.ts";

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
  buildWeb(first);
  buildWeb(second);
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
