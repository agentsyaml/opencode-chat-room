import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const tsc = path.join(root, "node_modules/typescript/bin/tsc");

// TypeScript 7 needs every option on the command line once --ignoreConfig is set.
// These mirror the previous browser and service-worker emit settings exactly.
const common = [
  "--ignoreConfig",
  "--target", "ES2022",
  "--module", "ESNext",
  "--moduleResolution", "Bundler",
  "--lib", "ES2022,DOM,DOM.Iterable",
  "--strict",
  "--noCheck",
  "--skipLibCheck",
  "--forceConsistentCasingInFileNames",
  "--removeComments", "false",
  "--newLine", "lf",
];

const sources = (dir: string) =>
  readdirSync(path.join(root, dir), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts"))
    .sort()
    .map((file) => path.join(root, dir, file));

const run = (args: string[]) => {
  const result = spawnSync(process.execPath, [tsc, ...common, ...args], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
};

/** Builds the browser bundle and service worker. `outBase` is used by the reproducibility check. */
export function buildWeb(outBase?: string) {
  const out = outBase ? path.resolve(outBase) : undefined;
  run([
    "--rootDir", path.join(root, "src/server/chat-src"),
    "--outDir", out ? path.join(out, "chat") : path.join(root, "src/server/assets/chat"),
    ...sources("src/server/chat-src"),
  ]);
  run([
    "--rootDir", path.join(root, "src/server"),
    "--outDir", out ? path.join(out, "sw") : path.join(root, "src/server"),
    path.join(root, "src/server/sw.ts"),
    path.join(root, "src/server/chat-src/globals.d.ts"),
    path.join(root, "src/server/chat-src/sw-globals.d.ts"),
  ]);
}

if (import.meta.main) {
  const index = process.argv.indexOf("--out");
  buildWeb(index >= 0 ? process.argv[index + 1] : undefined);
}
