import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertEchartsLicense, collectLicenseFiles, licenseRank, resolveOfficeLicenses } from "../../scripts/office-licenses.ts";

const repoRoot = path.resolve(import.meta.dir, "../..");
const ORDINARY_LICENSE = `MIT License\n${"Permission is hereby granted, free of charge. ".repeat(8)}\n`;

async function fakePackage(root: string, name: string, license: string | null = ORDINARY_LICENSE): Promise<void> {
  const dir = path.join(root, "node_modules", name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", license: "MIT" }));
  if (license) await writeFile(path.join(dir, "LICENSE"), license);
}

const roots: string[] = [];

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "office-licenses-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("licenses outrank notices regardless of directory order", async () => {
  const root = await fixture();
  await writeFile(path.join(root, "NOTICE"), "notice");
  await writeFile(path.join(root, "LICENSE"), "Apache License");
  await mkdir(path.join(root, "licenses"));
  await writeFile(path.join(root, "licenses", "LICENSE-d3"), "third party license");

  expect(licenseRank("LICENSE")).toBe(0);
  expect(licenseRank("NOTICE")).toBe(99);

  const files = await collectLicenseFiles(root);
  expect(files.map((file) => path.relative(root, file))).toEqual([
    "LICENSE",
    path.join("licenses", "LICENSE-d3"),
    "NOTICE",
  ]);
});

test("the echarts notice is rejected as an Apache license", () => {
  const notice = "node_modules/echarts/NOTICE\n".padEnd(168, " ");
  expect(() => assertEchartsLicense(notice)).toThrow("Apache License");
  expect(() => assertEchartsLicense("Apache License\nVersion 2.0\n".padEnd(11_000, " "))).not.toThrow();
});

test("office licenses cover inlined dist dependencies and vendored d3 code", async () => {
  const inputs = new Map([["jszip", ["node_modules/jszip/dist/jszip.min.js"]]]);
  const entries = await resolveOfficeLicenses(repoRoot, ["docx-preview", "echarts", "jszip", "lodash", "pptx-preview", "tslib", "uuid", "xlsx", "zrender"], inputs);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  for (const name of ["pako", "lie", "immediate", "setimmediate"]) {
    expect(byName.get(name)?.versions).toEqual([]);
    expect(byName.get(name)?.detail.join("\n")).toContain("bundled inside: jszip 3.10.2");
  }
  expect(byName.get("echarts")?.attribution.map((file) => file.target)).toEqual(["echarts-LICENSE-d3.txt", "echarts-NOTICE.txt"]);
  expect(byName.get("xlsx")?.detail.join("\n")).toContain("SheetJS Community Edition");
  expect(byName.get("docx-preview")?.attribution.map((file) => file.target)).toContain("docx-preview-HEADER.txt");
});

test("office licenses fail closed when a license text is missing", async () => {
  const root = await fixture();
  await fakePackage(root, "docx-preview", null);
  await expect(resolveOfficeLicenses(root, ["docx-preview"])).rejects.toThrow("without a license file");

  const inlined = await fixture();
  for (const name of ["jszip", "lie", "immediate", "setimmediate"]) await fakePackage(inlined, name);
  await fakePackage(inlined, "pako", null);
  await expect(resolveOfficeLicenses(inlined, ["jszip"])).rejects.toThrow("pako");
});

test("a NOTICE without a license text is rejected", async () => {
  const root = await fixture();
  const dir = path.join(root, "node_modules", "docx-preview");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "docx-preview", version: "1.0.0", license: "Apache-2.0" }));
  await writeFile(path.join(dir, "NOTICE"), "Apache License\n".padEnd(400, " "));
  await expect(resolveOfficeLicenses(root, ["docx-preview"])).rejects.toThrow("without a license file");
});

test("docx-preview keeps the original dist copyright header", async () => {
  const [docx] = await resolveOfficeLicenses(repoRoot, ["docx-preview"]);
  const header = docx?.attribution.find((file) => file.target === "docx-preview-HEADER.txt");
  expect(header?.text).toContain("@license");
  expect(header?.text).toContain("Copyright Volodymyr Baydalka");
});

test("nested tslib instances dedup when their license text matches", async () => {
  const inputs = new Map([["tslib", [
    "node_modules/tslib/tslib.es6.mjs",
    "node_modules/echarts/node_modules/tslib/tslib.es6.js",
    "node_modules/zrender/node_modules/tslib/tslib.es6.js",
  ]]]);
  const [tslib] = await resolveOfficeLicenses(repoRoot, ["tslib"], inputs);
  expect(tslib?.versions).toEqual(["2.3.0", "2.8.1"]);
  expect(tslib?.detail.join("\n")).toContain("instances:");
  expect(tslib?.attribution).toEqual([]);
});

test("an unaudited jszip dist fails closed", async () => {
  const inputs = new Map([["jszip", ["node_modules/jszip/dist/jszip.js"]]]);
  await expect(resolveOfficeLicenses(repoRoot, ["jszip"], inputs)).rejects.toThrow("unaudited jszip entry");
});