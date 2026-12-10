// The capability table in docs/design/capabilities.md is read from the
// adapters themselves. Hand-copied tables rot on the first new feature, and a
// stale table is worse than none: it says a capability exists when it does not.
//
// Usage: bun scripts/check-capabilities.ts [--write]
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ADAPTERS: Array<{ label: string; file: string }> = [
  { label: "feishu", file: "plugins/feishu/src/feishu-adapter.ts" },
  { label: "slack", file: "plugins/slack/src/slack-adapter.ts" },
  { label: "telegram", file: "plugins/telegram/src/telegram-adapter.ts" },
  { label: "discord", file: "plugins/discord/src/discord-adapter.ts" },
  { label: "matrix", file: "plugins/matrix/src/matrix-adapter.ts" },
  { label: "email", file: "plugins/email/src/email-adapter.ts" },
  { label: "webhook", file: "plugins/webhook/src/webhook-adapter.ts" },
  { label: "chatroom (adapter)", file: "plugins/chatroom/src/chatroom-adapter.ts" },
];

const doc = "docs/design/capabilities.md";
const START = "<!-- capabilities:start -->";
const END = "<!-- capabilities:end -->";

function declared(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const start = text.indexOf("features: {");
  if (start < 0) return [];
  // The block ends at the first closing brace at the same indentation.
  let depth = 0;
  let end = start;
  for (let index = text.indexOf("{", start); index < text.length; index++) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) { end = index; break; }
    }
  }
  const block = text.slice(start, end);
  return [...block.matchAll(/"([a-z]+\.[a-zA-Z_]+)":/g)].map((match) => match[1]!);
}

function centerFeatures(): string[] {
  const text = readFileSync("src/server/capabilities.ts", "utf8");
  const start = text.indexOf("CHATROOM_FEATURES");
  const block = text.slice(start, text.indexOf("};", start));
  return [...block.matchAll(/"([a-z]+\.[a-zA-Z_]+)":/g)].map((match) => match[1]!);
}

function cell(ids: string[]): string {
  return ids.length ? ids.map((id) => `\`${id}\``).join(", ") : "—";
}

function table(): string {
  const rows = [["side", "count", "ids"], ["center", String(centerFeatures().length), cell(centerFeatures())]];
  for (const adapter of ADAPTERS) {
    const ids = declared(adapter.file);
    rows.push([adapter.label, String(ids.length), cell(ids)]);
  }
  return [
    "| side | count | ids |",
    "| --- | --- | --- |",
    ...rows.slice(1).map((row) => `| ${row[0]} | ${row[1]} | ${row[2]} |`),
  ].join("\n");
}

const generated = table();
const text = readFileSync(doc, "utf8");
const start = text.indexOf(START);
const end = text.indexOf(END);
if (start < 0 || end < 0) {
  console.error(`${doc} is missing the ${START} / ${END} markers`);
  process.exit(1);
}
const current = text.slice(start + START.length, end).trim();

if (process.argv.includes("--write")) {
  writeFileSync(doc, `${text.slice(0, start + START.length)}\n${generated}\n${text.slice(end)}`);
  console.log(`capabilities: wrote ${ADAPTERS.length + 1} rows`);
  process.exit(0);
}

if (current !== generated) {
  console.error("capabilities: the table no longer matches the adapters (run with --write)");
  console.error(`--- documented ---\n${current}\n--- actual ---\n${generated}`);
  process.exit(1);
}
console.log("capabilities: ok");
