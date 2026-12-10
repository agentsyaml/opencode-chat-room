// JSON columns hold data our own code wrote, but a half-finished migration or a
// hand edit must not take down a listing request: one corrupt row would
// otherwise fail every read that touches it.
export function parseStringList(text: string | null | undefined): string[] | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return undefined;
    const list = parsed.filter((item): item is string => typeof item === "string");
    return list.length === parsed.length ? list : undefined;
  } catch {
    // Unreadable is treated as absent, which every caller already handles.
    return undefined;
  }
}

export function parseStringMap(text: string | null | undefined): Record<string, string[]> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const map: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) return undefined;
      const list = value.filter((item): item is string => typeof item === "string");
      if (list.length !== value.length) return undefined;
      map[key] = list;
    }
    return map;
  } catch {
    // Unreadable is treated as absent, which every caller already handles.
    return undefined;
  }
}
