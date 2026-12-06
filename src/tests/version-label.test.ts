import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { chatVersionLabel, pageRoutes } from "../../src/server/routes/pages.ts";

// The page version is cached per process, so the render test runs in its own
// process where the snapshot package below is the only version it sees.
const childMode = process.env.CHAT_VERSION_LABEL_CHILD === "1";
const full = "v0.8.6-snapshot.ea7597d81cc5";

if (!childMode) {
  test("a snapshot page keeps a short badge and full cache URLs", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, CHAT_VERSION_LABEL_CHILD: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code !== 0) throw new Error(`${stdout}${stderr}`);
    } finally {
      if (child.exitCode === null) { child.kill(); await child.exited.catch(() => {}); }
    }
  }, 30_000);
} else {
  test("version labels shorten only the visible snapshot tag", () => {
    expect(chatVersionLabel(full)).toBe("v0.8.6-snap");
    expect(chatVersionLabel("v0.8.6-snapshot")).toBe("v0.8.6-snap");
    expect(chatVersionLabel("v0.8.6")).toBe("v0.8.6");
    expect(chatVersionLabel("v0.8.7-beta.1")).toBe("v0.8.7-beta.1");
    expect(chatVersionLabel("")).toBe("");
  });

  test("the rendered page and worker keep the exact snapshot version", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "version-label-"));
    try {
      const here = path.join(root, "server");
      await mkdir(here, { recursive: true });
      const source = path.join(import.meta.dir, "../../src/server");
      await Bun.write(path.join(here, "chat.html"), Bun.file(path.join(source, "chat.html")));
      await Bun.write(path.join(here, "sw.js"), Bun.file(path.join(source, "sw.js")));
      await writeFile(path.join(root, "package.json"), JSON.stringify({ version: full.slice(1) }));

      const get = (route: string) => pageRoutes(new Request(`http://local${route}`), new URL(`http://local${route}`), here, false);
      const html = await (await get("/chat"))!.text();
      const worker = await (await get("/sw.js"))!.text();

      expect(html).not.toContain("{{version");
      expect(html.match(/<span class="version-tag" title="([^"]+)">([^<]*)<\/span>/g)).toEqual([
        `<span class="version-tag" title="${full}">v0.8.6-snap</span>`,
        `<span class="version-tag" title="${full}">v0.8.6-snap</span>`,
      ]);
      const assetUrls = [...html.matchAll(/\/assets\/[^"]+\?v=([^"&]+)/g)].map((match) => match[1]);
      expect(assetUrls.length).toBeGreaterThan(0);
      expect(new Set(assetUrls)).toEqual(new Set([full]));
      expect(worker).toContain(`const VERSION = "${full}";`);
      expect(worker).not.toContain("{{version}}");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
