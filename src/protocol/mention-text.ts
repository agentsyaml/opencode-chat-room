// Room mentions are stored as `<at>@Name</at>` so every client can draw a chip.
// An external IM has no such markup, so a forwarded message carries the plain
// `@Name` text instead of the raw tag.

const MENTION = /<at>@([^<\n]{1,200})<\/at>/g;

export function plainMentions(text: string): string {
  return text.replace(MENTION, "@$1");
}
