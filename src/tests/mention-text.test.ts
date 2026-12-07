import { expect, test } from "bun:test";

import { plainMentions } from "../protocol/mention-text.ts";

test("a forwarded message carries plain @names, never raw mention tags", () => {
  expect(plainMentions("hi <at>@Alex</at> and <at>@All Hands</at>")).toBe("hi @Alex and @All Hands");
  expect(plainMentions("no mention")).toBe("no mention");
  expect(plainMentions("<at>@Alex</at>")).toBe("@Alex");
});

test("an unclosed or escaped tag is left as written", () => {
  expect(plainMentions("<at>@Alex")).toBe("<at>@Alex");
  expect(plainMentions("&lt;at&gt;@Alex&lt;/at&gt;")).toBe("&lt;at&gt;@Alex&lt;/at&gt;");
});
