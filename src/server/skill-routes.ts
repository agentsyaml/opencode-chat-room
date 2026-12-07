// The ChatRoom skill is host-agnostic content, not a property of one plugin:
// any agent can read the same files the bundled plugin ships, so the center
// serves them read-only. Only Markdown inside skills/ is reachable.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$/;
const DIR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Source run: src/server/skill-routes.ts -> <repo>/skills.
// Bundled CLI: dist/cli.js -> <package>/skills.
function skillsRoot(): string | null {
  for (const candidate of ["../../skills", "../skills"]) {
    const dir = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(dir)) return dir;
  }
  return null;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function markdown(file: string): Promise<Response | undefined> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return undefined;
  return new Response(text, {
    headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-cache" },
  });
}

async function listSkills(root: string): Promise<Array<{ name: string; files: string[] }>> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const skills: Array<{ name: string; files: string[] }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !NAME.test(entry.name)) continue;
    const files = await readdir(path.join(root, entry.name), { recursive: true }).catch(() => []);
    const markdownFiles = files
      .map((file) => String(file).split(path.sep).join("/"))
      .filter((file) => {
        const parts = file.split("/");
        return FILE.test(parts.at(-1)!) && parts.slice(0, -1).every((part) => DIR.test(part));
      })
      .sort();
    if (markdownFiles.includes("SKILL.md")) skills.push({ name: entry.name, files: markdownFiles });
  }
  return skills.sort((left, right) => left.name.localeCompare(right.name));
}

/** Read-only skill hosting. Returns undefined for any other route. */
export async function skillRoutes(req: Request, url: URL): Promise<Response | undefined> {
  if (url.pathname === "/skills") {
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    const root = skillsRoot();
    if (!root) return json({ error: "skills are not installed" }, 404);
    return json({ skills: await listSkills(root) });
  }
  const match = url.pathname.match(/^\/skills\/([^/]+)(?:\/(.+))?$/);
  if (!match) return undefined;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const name = match[1]!;
  if (!NAME.test(name)) return json({ error: "invalid skill name" }, 400);
  const root = skillsRoot();
  if (!root) return json({ error: "skills are not installed" }, 404);
  const rest = match[2] ?? "SKILL.md";
  const parts = rest.split("/");
  if (!FILE.test(parts.at(-1)!) || !parts.slice(0, -1).every((part) => DIR.test(part))) {
    return json({ error: "invalid skill file" }, 400);
  }
  const file = path.join(root, name, ...parts);
  const skillRoot = path.join(root, name);
  if (!file.startsWith(`${skillRoot}${path.sep}`)) return json({ error: "invalid skill file" }, 400);
  return (await markdown(file)) ?? json({ error: "skill file not found" }, 404);
}
