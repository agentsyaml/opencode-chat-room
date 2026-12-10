// Every `catch` must either do something or say why swallowing is safe.
// A bare `catch {}` is how a failure becomes invisible: nothing in the log,
// nothing in the interface, and no clue when the behaviour goes missing.
//
// Usage: bun scripts/check-silent-catch.ts [dir...]   (defaults to src)
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const roots = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
const scan = roots.length ? roots : ["src"];
const failures: string[] = [];

function* files(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
      yield* files(full);
    } else if (entry.endsWith(".ts")) {
      // Test teardown kernels swallow on purpose: the browser or process is
      // already gone, and a reason on every cleanup line is noise.
      if (full.includes(`${path.sep}tests${path.sep}`) || entry.endsWith(".test.ts")) continue;
      yield full;
    }
  }
}

// Index just past the end of a string/comment starting at i, or i when the
// character is ordinary code.
function skip(text: string, i: number): { end: number; kind: "code" | "comment" } {
  const two = text.slice(i, i + 2);
  if (two === "//") {
    const stop = text.indexOf("\n", i);
    return { end: stop === -1 ? text.length : stop, kind: "comment" };
  }
  if (two === "/*") {
    const stop = text.indexOf("*/", i + 2);
    return { end: stop === -1 ? text.length : stop + 2, kind: "comment" };
  }
  const quote = text[i];
  if (quote === '"' || quote === "'" || quote === "`") {
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === "\\") j += 2;
      else if (text[j] === quote) return { end: j + 1, kind: "code" };
      else j += 1;
    }
    return { end: text.length, kind: "code" };
  }
  return { end: i + 1, kind: "code" };
}

// The body of the catch block that opens at `start`, and whether it holds a
// statement or only a comment.
function catchBody(text: string, start: number): { body: string; hasStatement: boolean } {
  let depth = 0;
  let hasStatement = false;
  let i = start;
  while (i < text.length) {
    const step = skip(text, i);
    if (step.kind === "comment") {
      i = step.end;
      continue;
    }
    const char = text[i] ?? "";
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(start, i + 1), hasStatement };
    } else if (depth >= 1 && !/\s/.test(char)) hasStatement = true;
    i = step.end;
  }
  return { body: text.slice(start), hasStatement };
}

for (const root of scan) {
  for (const file of files(root)) {
    const text = readFileSync(file, "utf8");
    const pattern = /\bcatch\b/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      let cursor = match.index + match[0].length;
      while (/\s/.test(text[cursor] ?? "")) cursor += 1;
      // Optional binding: catch (error) { ... }
      if (text[cursor] === "(") {
        let depth = 0;
        while (cursor < text.length) {
          const step = skip(text, cursor);
          if (step.kind === "comment") { cursor = step.end; continue; }
          if (text[cursor] === "(") depth += 1;
          if (text[cursor] === ")") { depth -= 1; if (depth === 0) { cursor += 1; break; } }
          cursor = step.end;
        }
        while (/\s/.test(text[cursor] ?? "")) cursor += 1;
      }
      if (text[cursor] !== "{") continue;
      const { body, hasStatement } = catchBody(text, cursor);
      if (hasStatement) continue;
      const explained = /\/\/|\/\*/.test(body.slice(1, -1));
      if (!explained) {
        const line = text.slice(0, match.index).split("\n").length;
        failures.push(`${path.relative(process.cwd(), file)}:${line}`);
      }
    }
  }
}

if (failures.length) {
  console.error(`silent catch without a reason (${failures.length}):`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("silent catch: ok");
