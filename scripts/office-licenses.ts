// License selection for the generated Office preview bundles.
// Kept separate so the Linux readdir-order regression is testable.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

export type LicenseAttachment = { source: string; target: string; text?: string };

export type PackageLicense = {
  name: string;
  versions: string[];
  declared: string;
  license: LicenseAttachment;
  attribution: LicenseAttachment[];
  detail: string[];
};

export function licenseRank(name: string): number {
  const lower = name.toLowerCase();
  if (lower === "license" || lower === "licence") return 0;
  if (lower === "copying") return 1;
  if (/^licen[cs]e/.test(lower)) return 2;
  return 99;
}

export async function collectLicenseFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const licenses = entries
    .filter((entry) => entry.isFile() && licenseRank(entry.name) < 99)
    .sort((left, right) => licenseRank(left.name) - licenseRank(right.name) || left.name.localeCompare(right.name))
    .map((entry) => path.join(dir, entry.name));
  const notices = entries
    .filter((entry) => entry.isFile() && /^notice/i.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => path.join(dir, entry.name));
  const nestedDirs = entries
    .filter((entry) => entry.isDirectory() && /^licen[cs]es$/i.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  const nested: string[] = [];
  for (const entry of nestedDirs) nested.push(...await collectLicenseFiles(path.join(dir, entry.name)));
  return [...licenses, ...nested, ...notices];
}

export function assertEchartsLicense(text: string): void {
  // Linux readdir order can put echarts/NOTICE before LICENSE; never publish
  // the 168-byte notice as if it were the Apache License.
  if (!/Apache License/i.test(text) || Buffer.byteLength(text) < 10_000) {
    throw new Error("Office prepack copied the echarts NOTICE instead of its Apache License");
  }
}

// A prebuilt browser bundle inlines its own dependencies, so Bun's metafile only
// reports the dist file. The SHA pins the audited graph: any other dist must be
// re-audited before its hidden dependencies can be listed here.
export const INLINED_IN: Record<string, Array<{ name: string; declaredBy: string }>> = {
  jszip: [
    { name: "pako", declaredBy: "jszip" },
    { name: "lie", declaredBy: "jszip" },
    { name: "immediate", declaredBy: "lie" },
    { name: "setimmediate", declaredBy: "jszip" },
  ],
};

const AUDITED_DIST: Record<string, { entry: string; file: string; sha256: string }> = {
  jszip: {
    entry: "node_modules/jszip/dist/jszip.min.js",
    file: "dist/jszip.min.js",
    sha256: "7f839b2d4688b845c105ebf5d2f9803075f91ea0fe72bdaac176c3a04dd3d2c1",
  },
};

// Bun's minifier drops plain @license headers, so copy the dist header verbatim.
const DIST_HEADERS: Record<string, { file: string; target: string }> = {
  "docx-preview": { file: "dist/docx-preview.mjs", target: "docx-preview-HEADER.txt" },
};

// pako declares "MIT AND Zlib" but ships only its MIT text; the zlib terms live
// in the zlib.js derived sources that pako bundles.
const EXTRA: Record<string, LicenseAttachment[]> = {
  pako: [{ source: path.join(import.meta.dir, "office-licenses/zlib-LICENSE.txt"), target: "pako-ZLIB.txt" }],
};

// Distribution-level facts a package.json cannot express.
const NOTES: Record<string, string> = {
  "docx-preview": "dist @license header (Copyright Volodymyr Baydalka) preserved verbatim from the bundled dist",
  xlsx: "SheetJS Community Edition tarball; inlined ssf/cfb/crc32 sections carry SheetJS copyright under the same license",
};

const LICENSE_LABELS: Record<string, string> = { license: "LICENSE", licence: "LICENCE", copying: "COPYING", notice: "NOTICE" };

export function licenseTarget(name: string, source: string): string {
  const base = path.basename(source).replace(/\.(?:md|markdown|txt)$/i, "");
  return `${name.replace("/", "-")}-${LICENSE_LABELS[base.toLowerCase()] ?? base}.txt`;
}

async function distHeader(file: string): Promise<string> {
  const match = /^\s*\/\*[\s\S]*?\*\//.exec(await readFile(file, "utf8"));
  if (!match || !/@license/i.test(match[0])) throw new Error(`Office previews found no original @license header in ${file}; refusing to package.`);
  return match[0];
}

async function packageLicense(dir: string, name: string): Promise<PackageLicense> {
  const info = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { version?: string; license?: string };
  const version = info.version || "unknown";
  if (name === "pptx-preview") {
    const source = path.join(import.meta.dir, "office-licenses/pptx-preview-LICENSE.txt");
    return { name, versions: [version], declared: "ISC declared; upstream custom terms", license: { source, target: licenseTarget(name, "LICENSE") }, attribution: [], detail: [] };
  }
  const files = await collectLicenseFiles(dir);
  const primary = files[0];
  // A package that ships only NOTICE has no license text; never publish the notice as one.
  if (!primary || licenseRank(path.basename(primary)) >= 99) throw new Error(`Office previews bundle ${name} without a license file; refusing to package.`);
  // Reject stub or empty texts instead of shipping a license name as the terms.
  if ((await readFile(primary, "utf8")).trim().length < 200) {
    throw new Error(`Office previews found no usable license text for ${name}; refusing to package.`);
  }
  const attribution: LicenseAttachment[] = [
    ...files.slice(1).map((source) => ({ source, target: licenseTarget(name, source) })),
    ...(EXTRA[name] ?? []),
  ];
  const header = DIST_HEADERS[name];
  if (header) {
    const source = path.join(dir, header.file);
    attribution.push({ source, target: header.target, text: await distHeader(source) });
  }
  return {
    name,
    versions: [version],
    declared: info.license || "unknown",
    license: { source: primary, target: licenseTarget(name, primary) },
    attribution,
    detail: NOTES[name] ? [`note: ${NOTES[name]}`] : [],
  };
}

// Bun reports every bundled file; the last node_modules segment is the instance
// actually used, which may be nested rather than hoisted.
export function packageFromInput(input: string): { name: string; dir: string } | null {
  const normalized = input.replaceAll("\\", "/");
  const marker = "node_modules/";
  const index = normalized.lastIndexOf(marker);
  if (index < 0) return null;
  const parts = normalized.slice(index + marker.length).split("/");
  const name = parts[0]?.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : parts[0];
  if (!name || name.startsWith(".")) return null;
  return { name, dir: normalized.slice(0, index + marker.length + name.length) };
}

async function dependencyRange(dirs: Map<string, string[]>, declaredBy: string, dep: string): Promise<string | undefined> {
  for (const dir of dirs.get(declaredBy) ?? []) {
    const info = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    if (info.dependencies?.[dep]) return info.dependencies[dep];
  }
  return undefined;
}

async function licenseSignature(entry: PackageLicense): Promise<string> {
  const parts: string[] = [];
  for (const file of [entry.license, ...entry.attribution]) parts.push(file.text ?? await readFile(file.source, "utf8"));
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

export async function resolveOfficeLicenses(root: string, packages: Iterable<string>, entries = new Map<string, string[]>()): Promise<PackageLicense[]> {
  const direct = [...new Set(packages)].sort();
  const dirs = new Map<string, string[]>();
  const addDir = (name: string, dir: string) => {
    dirs.set(name, [...new Set([...(dirs.get(name) ?? []), dir])]);
  };
  for (const input of [...entries.values()].flat()) {
    const found = packageFromInput(input);
    if (found) addDir(found.name, found.dir);
  }
  for (const name of direct) if (!dirs.has(name)) addDir(name, path.join(root, "node_modules", name));

  if (entries.size > 0) {
    for (const [host, audit] of Object.entries(AUDITED_DIST)) {
      if (!direct.includes(host)) continue;
      const hostEntries = [...new Set(entries.get(host) ?? [])];
      if (hostEntries.length !== 1 || !hostEntries[0]!.replaceAll("\\", "/").endsWith(audit.entry)) {
        throw new Error(`Office previews bundle an unaudited ${host} entry (${hostEntries.join(", ") || "none"}); re-audit its inlined dependencies.`);
      }
      const hostDir = dirs.get(host)?.[0];
      if (!hostDir) throw new Error(`Office previews cannot locate ${host}; re-audit its inlined dependencies.`);
      const digest = createHash("sha256").update(await readFile(path.join(hostDir, audit.file))).digest("hex");
      if (digest !== audit.sha256) throw new Error(`Office previews bundle an unaudited ${host} build (sha256 ${digest}); re-audit its inlined dependencies.`);
    }
  }

  const hostOf = new Map<string, string[]>();
  for (const host of direct) {
    for (const dep of INLINED_IN[host] ?? []) {
      for (const hostDir of dirs.get(host) ?? []) {
        let dir: string;
        if (entries.size > 0) {
          try {
            dir = path.dirname(Bun.resolveSync(`${dep.name}/package.json`, hostDir));
          } catch {
            throw new Error(`Office previews cannot resolve ${dep.name} next to ${host}; re-audit its inlined dependencies.`);
          }
        } else {
          dir = path.join(root, "node_modules", dep.name);
        }
        addDir(dep.name, dir);
        hostOf.set(dep.name, [...new Set([...(hostOf.get(dep.name) ?? []), host])]);
      }
    }
  }

  const hostMeta = new Map<string, { version: string; entry: string }>();
  for (const [host, audit] of Object.entries(AUDITED_DIST)) {
    const hostDir = dirs.get(host)?.[0];
    if (!hostDir) continue;
    const info = JSON.parse(await readFile(path.join(hostDir, "package.json"), "utf8")) as { version?: string };
    hostMeta.set(host, { version: info.version || "unknown", entry: audit.entry });
  }

  const resolved: PackageLicense[] = [];
  const targets = new Set<string>();
  for (const name of [...dirs.keys()].sort()) {
    const instances = [...new Set(dirs.get(name) ?? [])].sort();
    const found = await Promise.all(instances.map((dir) => packageLicense(dir, name)));
    const first = found[0]!;
    const signatures = await Promise.all(found.map(licenseSignature));
    if (new Set(signatures).size > 1) {
      throw new Error(`Office previews bundle ${name} instances with differing license texts; audit and split the notice entries.`);
    }
    const detail = [...first.detail];
    const hosts = hostOf.get(name) ?? [];
    let versions = [...new Set(found.flatMap((entry) => entry.versions))].sort();
    if (hosts.length > 0) {
      const host = hosts[0]!;
      const meta = hostMeta.get(host);
      const declaredBy = (INLINED_IN[host] ?? []).find((dep) => dep.name === name)?.declaredBy ?? host;
      const range = await dependencyRange(dirs, declaredBy, name);
      detail.push(`bundled inside: ${host} ${meta?.version ?? "unknown"} (${meta?.entry ?? "entry unknown"})`);
      detail.push(`version: not asserted; ${declaredBy} declares ${range ?? "an unknown range"}`);
      detail.push(`license: verbatim from installed ${name} ${versions.join(", ")}`);
      versions = [];
    } else if (instances.length > 1) {
      detail.push(`instances: ${found.map((entry, index) => `${entry.versions[0]} (${path.relative(root, instances[index]!)})`).join(", ")}`);
    }
    const entry: PackageLicense = { name, versions, declared: first.declared, license: first.license, attribution: first.attribution, detail };
    for (const file of [entry.license, ...entry.attribution]) {
      if (targets.has(file.target)) throw new Error(`Office license target collision: ${file.target}`);
      targets.add(file.target);
    }
    resolved.push(entry);
  }
  return resolved;
}
