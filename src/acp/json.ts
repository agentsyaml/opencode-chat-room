// Narrowing helper shared by the client, the protocol reader and the watcher.
// It used to exist once per module; keep the single definition here.
export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
