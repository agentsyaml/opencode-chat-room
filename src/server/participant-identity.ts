// Participants from older versions were stored under a slug id (`qwen-omni`)
// while the name stayed human (`Qwen Omni`). Removal matched the name only, so
// those rows survived every "remove member" and kept showing up in the roster.
export function participantIDFor(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function matchesParticipant(id: string, name: string): boolean {
  return id === name || (participantIDFor(name) !== "" && id === participantIDFor(name));
}
