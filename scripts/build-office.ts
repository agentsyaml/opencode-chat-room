// Builds the lazy Office preview bundles under src/server/assets/office.
// Run with: bun scripts/build-office.ts [--quiet]
import { build } from "bun";
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertEchartsLicense, packageFromInput, resolveOfficeLicenses } from "./office-licenses.ts";

const root = path.resolve(import.meta.dir, "..");
const out = path.join(root, "src/server/assets/office");
const viewer = path.join(root, "src/web/office-viewer.ts");
const cache = path.join(root, "node_modules/.cache/office-build");
const quiet = process.argv.includes("--quiet");
const entries = { docx: "renderDocx", xlsx: "renderXlsx", pptx: "renderPptx" };
type Meta = { inputs: Record<string, unknown> };

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await rm(cache, { recursive: true, force: true });
await mkdir(cache, { recursive: true });

try {
  for (const [kind, name] of Object.entries(entries)) {
    await writeFile(path.join(cache, `${kind}.ts`), `export { ${name} as render } from ${JSON.stringify(viewer)};\n`);
  }
  // Build each entry alone: one multi-entry Bun build disables tree shaking here
  // and gives every bundle all three libraries.
  const metas: Meta[] = [];
  for (const kind of Object.keys(entries)) {
    const result = await build({
      entrypoints: [path.join(cache, `${kind}.ts`)],
      outdir: out,
      naming: `${kind}.bundle.js`,
      target: "browser",
      format: "esm",
      minify: true,
      splitting: false,
      define: { "process.env.NODE_ENV": '"production"' },
      metafile: true,
    });
    if (!result.success || !result.metafile) {
      for (const log of result.logs) console.error(log);
      throw new Error(`Office bundle build failed: ${kind}`);
    }
    metas.push(result.metafile as Meta);
  }

  const bundled = new Map<string, string[]>();
  for (const meta of metas) {
    for (const input of Object.keys(meta.inputs)) {
      const found = packageFromInput(input);
      if (found) bundled.set(found.name, [...new Set([...(bundled.get(found.name) ?? []), input])]);
    }
  }
  const packages = new Set(bundled.keys());
  const licenses = path.join(out, "licenses");
  await mkdir(licenses, { recursive: true });
  // Pick licenses deterministically. Directory order differs between macOS and
  // Linux; echarts ships LICENSE, NOTICE and licenses/LICENSE-d3 together, and
  // jszip's dist inlines dependencies that Bun's metafile cannot see.
  const notice = ["Third-party packages bundled into the Office previews.", ""];
  for (const entry of await resolveOfficeLicenses(root, packages, bundled)) {
    for (const file of [entry.license, ...entry.attribution]) {
      if (file.text === undefined) await copyFile(file.source, path.join(licenses, file.target));
      else await writeFile(path.join(licenses, file.target), file.text);
    }
    const versions = entry.versions.length ? ` ${entry.versions.join(", ")}` : "";
    notice.push(`${entry.name}${versions} (${entry.declared}) -> licenses/${entry.license.target}`);
    for (const line of entry.detail) notice.push(`  ${line}`);
    if (entry.attribution.length) notice.push(`  additional: ${entry.attribution.map((file) => `licenses/${file.target}`).join(", ")}`);
  }
  await writeFile(path.join(out, "THIRD-PARTY-NOTICES.txt"), `${notice.join("\n")}\n`);

  // Linux readdir order can put echarts/NOTICE first. Fail the prepack instead
  // of publishing a NOTICE in place of the Apache License text.
  const echarts = await readFile(path.join(licenses, "echarts-LICENSE.txt"), "utf8");
  assertEchartsLicense(echarts);

  const files = (await readdir(out)).filter((file) => file.endsWith(".bundle.js")).sort();
  if (files.length !== 3) throw new Error(`Expected 3 bundles, found ${files.length}.`);
  if (!quiet) {
    for (const file of files) {
      const { size } = await stat(path.join(out, file));
      console.log(`${file}: ${(size / 1024).toFixed(1)} KiB`);
    }
  }
} finally {
  await rm(cache, { recursive: true, force: true });
}