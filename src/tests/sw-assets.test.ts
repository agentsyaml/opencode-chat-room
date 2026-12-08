import { expect, test } from "bun:test";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";

test("the service worker precaches every shipped stylesheet and top-level asset", async () => {
  const root = process.cwd();
  const worker = await readFile(path.join(root, "src/server/sw.js"), "utf8");
  const block = worker.match(/const STATIC = \[([\s\S]*?)\];/)?.[1] ?? "";
  const listed = new Set([...block.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? ""));

  const css = (await readdir(path.join(root, "src/server/assets")))
    .filter((name) => name.endsWith(".css"))
    .map((name) => `/assets/${name}`);
  expect(css.length).toBeGreaterThan(0);
  for (const file of css) expect(listed.has(file)).toBe(true);

  // A stale STATIC entry makes cache.addAll reject the whole install.
  for (const file of listed) await access(path.join(root, "src/server", file));

  const html = await readFile(path.join(root, "src/server/chat.html"), "utf8");
  const links = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1] ?? "");
  const linked = links
    .map((link) => link.replace(/[?#].*$/, ""))
    .filter((file) => file.startsWith("/assets/") && !file.startsWith("/assets/chat/"));
  expect(linked.length).toBeGreaterThan(0);
  for (const file of linked) expect(listed.has(file)).toBe(true);
  // CSS and vendor scripts must carry the version or an old worker can serve stale bytes.
  for (const link of links.filter((value) => value.startsWith("/assets/"))) {
    const file = link.replace(/\?.*$/, "");
    if (!file.endsWith(".css") && !/^\/assets\/(?:highlight|marked|dompurify|mermaid)-/.test(file)) continue;
    expect(link.endsWith("?v={{version}}")).toBe(true);
  }
});

test("the service worker opens from cache without re-downloading the release", async () => {
  const root = process.cwd();
  const worker = await readFile(path.join(root, "src/web/sw.ts"), "utf8");

  // A page open must read this worker's own shell; the next worker precaches the next one.
  const shell = worker.match(/if \(url\.pathname === SHELL\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  const shellRead = shell.indexOf("caches.match(SHELL)");
  expect(shellRead).toBeGreaterThan(-1);
  expect(shellRead).toBeLessThan(shell.indexOf("fetch(request)"));

  // A cache hit must not start a background fetch: that would download the whole release
  // on every open while the page still runs the old version.
  const assets = worker.slice(worker.indexOf("if (cached) return cached;"));
  const cachedReturn = assets.indexOf("if (cached) return cached;");
  expect(cachedReturn).toBe(0);
  expect(assets.indexOf("fetch(request)")).toBeGreaterThan(cachedReturn);
  expect(worker).not.toContain("const network = fetch(request)");

  // A single failed asset must not keep the next release from installing forever.
  expect(worker).not.toContain("cache.addAll");
  expect(worker).toContain("for (let attempt = 0; attempt < 2; attempt++)");
  expect(worker).toContain("await Promise.all(targets.map");

  // The panel must know whether install is downloading, complete, or failed, and
  // optional gaps must be reported instead of silently claiming a full cache.
  expect(worker).toContain('type: "OC_PRECACHE"');
  expect(worker).toContain('await report("downloading"');
  // A failed fetch is reported as pending, never thrown: a failed install
  // would keep the browser on a stale build forever.
  expect(worker).toContain('pendingPaths.push(url)');
  expect(worker).toContain('pendingPaths: [SHELL]');
  expect(worker).toContain('await report("ready"');
  expect(worker).toContain('await report("failed")');
});