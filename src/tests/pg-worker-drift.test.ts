import { describe, expect, test } from "bun:test";

// The root state layer and the standalone channeld package each ship a copy of
// the PostgreSQL worker: the package cannot import from the repository root and
// root cannot depend on a published package layout. The copies must not drift.
const rootSql = new URL("../state/pg-sql.mts", import.meta.url);
const rootWorker = new URL("../state/pg-worker.mts", import.meta.url);
const packageDir = new URL("../../packages/chat-room-channeld/src/pg/", import.meta.url);

const asPackage = (text: string): string => text
  .replace('from "./pg-sql.mjs"', 'from "./sql.mjs"')
  .replace('application_name: "opencode-chat-room"', 'application_name: "chat-room-channeld"');

describe("PostgreSQL worker copies", () => {
  test("SQL translator is identical", async () => {
    expect(await Bun.file(rootSql).text())
      .toBe(await Bun.file(new URL("sql.mts", packageDir)).text());
  });

  test("worker differs only in import path and application name", async () => {
    expect(asPackage(await Bun.file(rootWorker).text()))
      .toBe(await Bun.file(new URL("worker.mts", packageDir)).text());
  });
});
