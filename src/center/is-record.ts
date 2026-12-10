// Narrowing guard shared by the center's queue and its transport. Arrays are
// rejected: every caller here expects a JSON object body.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
