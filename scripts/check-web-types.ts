import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const work = mkdtempSync(path.join(tmpdir(), "chat-web-types-"));
const copyTree = (source: string, target: string) => {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(to, { recursive: true });
      copyTree(from, to);
    } else if (entry.name.endsWith(".ts")) {
      const text = readFileSync(from, "utf8").replace(/^\/\/ @ts-nocheck\n/, "");
      writeFileSync(to, text);
    }
  }
};
const run = (config: string) => {
  const result = spawnSync(
    process.execPath,
    [path.join(root, "node_modules/typescript/bin/tsc"), "-p", config, "--pretty", "false"],
    { cwd: work, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
};
try {
  mkdirSync(path.join(work, "server/chat-src"), { recursive: true });
  writeFileSync(
    path.join(work, "server/sw.ts"),
    readFileSync(path.join(root, "server/sw.ts"), "utf8").replace(/^\/\/ @ts-nocheck\n/, ""),
  );
  copyTree(path.join(root, "server/chat-src"), path.join(work, "server/chat-src"));
  for (const file of ["tsconfig.web.json", "tsconfig.web.check.json", "tsconfig.sw.json", "tsconfig.sw.check.json"]) {
    copyFileSync(path.join(root, file), path.join(work, file));
  }
  const output = `${run("tsconfig.web.check.json")}${run("tsconfig.sw.check.json")}`;
  const counts = new Map<string, number>();
  for (const line of output.split("\n")) {
    const match = /^(server\/(?:chat-src\/.+?|sw\.ts))\(\d+,\d+\): error TS\d+/.exec(line);
    if (match) counts.set(match[1]!, (counts.get(match[1]!) ?? 0) + 1);
  }
  const baseline = JSON.parse(readFileSync(path.join(root, "src/tests/web-types-baseline.json"), "utf8")) as {
    total: number;
    files: Record<string, number>;
  };
  const files = Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
  let total = 0;
  for (const count of counts.values()) total += count;
  if (process.argv.includes("--update")) {
    writeFileSync(
      path.join(root, "src/tests/web-types-baseline.json"),
      `${JSON.stringify({ total, files }, null, 2)}\n`,
    );
    process.stdout.write(`web types baseline updated: ${total} errors in ${counts.size} files\n`);
    process.exit(0);
  }
  const increased: string[] = [];
  for (const [file, count] of counts) {
    if (count > (baseline.files[file] ?? 0)) increased.push(`${file}: ${baseline.files[file] ?? 0} -> ${count}`);
  }
  if (total > baseline.total || increased.length > 0) {
    process.stderr.write(
      `web types regressed: ${total} errors in ${counts.size} files (baseline ${baseline.total} in ${Object.keys(baseline.files).length})\n` +
        `${increased.join("\n")}\n`,
    );
    process.exit(1);
  }
  process.stdout.write(
    `web types: ${total} errors in ${counts.size} files (baseline ${baseline.total} in ${Object.keys(baseline.files).length})\n`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}