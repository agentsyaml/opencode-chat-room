import { expect, test } from "bun:test";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const sources = () => [
  "server/sw.ts",
  ...Array.from(new Bun.Glob("server/chat-src/**/*.ts").scanSync(root)),
].sort();

test("frontend suppressions stay empty", async () => {
  const baseline = (await Bun.file(path.join(root, "src/tests/web-ts-suppressions.json")).json()) as string[];
  const suppressed: string[] = [];
  for (const file of sources()) {
    if ((await Bun.file(path.join(root, file)).text()).startsWith("// @ts-nocheck")) suppressed.push(file);
  }
  expect(baseline).toEqual([]);
  expect(suppressed).toEqual([]);
});

test("web build is explicitly transpile-only with a strict-error ratchet", async () => {
  const build = (await Bun.file(path.join(root, "tsconfig.web.json")).json()) as {
    compilerOptions?: { strict?: boolean; noCheck?: boolean; rootDir?: string; outDir?: string };
  };
  expect(build.compilerOptions?.strict).toBe(true);
  expect(build.compilerOptions?.noCheck).toBe(true);
  expect(build.compilerOptions?.rootDir).toBe("server/chat-src");
  expect(build.compilerOptions?.outDir).toBe("server/assets/chat");

  const sw = (await Bun.file(path.join(root, "tsconfig.sw.json")).json()) as {
    compilerOptions?: { strict?: boolean; noCheck?: boolean; rootDir?: string; outDir?: string };
  };
  expect(sw.compilerOptions?.strict).toBe(true);
  expect(sw.compilerOptions?.noCheck).toBe(true);
  expect(sw.compilerOptions?.rootDir).toBe("server");
  expect(sw.compilerOptions?.outDir).toBe("server");

  const check = (await Bun.file(path.join(root, "tsconfig.web.check.json")).json()) as {
    extends?: string;
    compilerOptions?: { strict?: boolean; noImplicitAny?: boolean; noCheck?: boolean; noEmit?: boolean };
  };
  expect(check.extends).toBe("./tsconfig.web.json");
  expect(check.compilerOptions?.strict).toBe(false);
  expect(check.compilerOptions?.noImplicitAny).toBe(false);
  expect(check.compilerOptions?.noCheck).toBe(false);
  expect(check.compilerOptions?.noEmit).toBe(true);

  const swCheck = (await Bun.file(path.join(root, "tsconfig.sw.check.json")).json()) as {
    extends?: string;
    compilerOptions?: { noCheck?: boolean; noEmit?: boolean };
  };
  expect(swCheck.extends).toBe("./tsconfig.sw.json");
  expect(swCheck.compilerOptions?.noCheck).toBe(false);
  expect(swCheck.compilerOptions?.noEmit).toBe(true);

  const ratchet = (await Bun.file(path.join(root, "src/tests/web-types-baseline.json")).json()) as {
    total: number;
    files: Record<string, number>;
  };
  expect(ratchet.total).toBe(0);
  expect(ratchet.files).toEqual({});
});