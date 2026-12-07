import { expect, test } from "bun:test";

import { skillRoutes } from "../server/skill-routes.ts";

const get = (path: string, method = "GET") => skillRoutes(new Request(`http://chat.local${path}`, { method }), new URL(`http://chat.local${path}`));

test("the center lists the shipped skills and serves their Markdown read-only", async () => {
  const listed = await get("/skills");
  expect(listed?.status).toBe(200);
  const body = (await listed!.json()) as { skills: Array<{ name: string; files: string[] }> };
  const chatroom = body.skills.find((skill) => skill.name === "chatroom");
  expect(chatroom).toBeDefined();
  expect(chatroom!.files).toContain("SKILL.md");
  expect(chatroom!.files).toContain("references/im.md");

  const skill = await get("/skills/chatroom");
  expect(skill?.status).toBe(200);
  expect(skill!.headers.get("content-type")).toContain("text/markdown");
  expect(await skill!.text()).toContain("# ChatRoom");

  const reference = await get("/skills/chatroom/references/im.md");
  expect(reference?.status).toBe(200);
  expect(await reference!.text()).toContain("forward");
});

test("skill hosting never reaches outside the skills directory", async () => {
  expect((await get("/skills/chatroom/..%2F..%2Fpackage.json"))?.status).toBe(400);
  expect((await get("/skills/chatroom/package.json"))?.status).toBe(400);
  expect((await get("/skills/chatroom/nope.md"))?.status).toBe(404);
  // A literal ../ is normalized away by URL parsing, so it never reaches the route.
  expect(await get("/skills/../package.json")).toBeUndefined();
  expect((await get("/skills/nope"))?.status).toBe(404);
  expect((await get("/skills/chatroom", "POST"))?.status).toBe(405);
});

test("other routes fall through untouched", async () => {
  expect(await get("/rooms/r1/messages")).toBeUndefined();
});
