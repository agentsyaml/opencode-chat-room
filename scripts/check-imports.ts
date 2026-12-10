// Dependencies may only point inwards: shared data and protocol code never
// reach up into a server, a browser, or a host adapter. Without this check the
// next refactor quietly reverses the layering the plugin split depends on.
//
// Usage: bun scripts/check-imports.ts
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const RULES: Array<{ from: string; to: string; why: string; allow?: string }> = [
  { from: "src/state/", to: "src/server/", why: "state is shared by every host" },
  { from: "src/state/", to: "src/web/", why: "state is shared by every host" },
  { from: "src/state/", to: "src/acp/", why: "state is shared by every host" },
  { from: "src/state/", to: "src/center/", why: "state is shared by every host" },
  { from: "src/protocol/", to: "src/server/", why: "protocol is shared by every host" },
  { from: "src/protocol/", to: "src/web/", why: "protocol is shared by every host" },
  { from: "src/protocol/", to: "src/acp/", why: "protocol is shared by every host" },
  { from: "src/web/", to: "src/server/", why: "the browser cannot import the server" },
  { from: "src/web/", to: "src/acp/", why: "the browser cannot import a host adapter" },
  { from: "src/web/", to: "src/center/", why: "the browser cannot import the center" },
  {
    from: "src/",
    to: "packages/chat-room-channeld/src/",
    allow: "packages/chat-room-channeld/src/public.ts",
    why: "the center talks to the host through its public surface, not its internals",
  },
  { from: "packages/chat-room-channeld/", to: "src/server/", why: "an adapter talks to the center over HTTP" },
  { from: "packages/chat-room-channeld/", to: "src/web/", why: "an adapter has no browser" },
];

function* files(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
      yield* files(full);
    } else if (entry.endsWith(".ts") || entry.endsWith(".mts")) {
      yield full;
    }
  }
}

const failures: string[] = [];

for (const rule of RULES) {
  let exists = true;
  try { statSync(rule.from); } catch { exists = false; }
  if (!exists) continue;
  for (const file of files(rule.from)) {
    if (file.includes(`${path.sep}tests${path.sep}`) || file.endsWith(".test.ts")) continue;
    const text = readFileSync(file, "utf8");
    // Static imports, re-exports and dynamic imports all create the same
    // dependency: a lazy import() is not weaker than a top-level one.
    const specifiers = [
      ...text.matchAll(/from\s+["']([^"']+)["']/g),
      ...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
      ...text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']/g),
    ];
    for (const match of specifiers) {
      const target = path.resolve(path.dirname(file), match[1]!).split(path.sep).join("/");
      const relative = path.relative(process.cwd(), target).split(path.sep).join("/");
      if (rule.allow && relative === rule.allow) continue;
      if (relative.startsWith(rule.to) || relative.includes(`/${rule.to}`)) {
        const line = text.slice(0, match.index).split("\n").length;
        failures.push(`${path.relative(process.cwd(), file)}:${line} → ${rule.to} (${rule.why})`);
      }
    }
  }
}

if (failures.length) {
  console.error(`forbidden import direction (${failures.length}):`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("import direction: ok");
