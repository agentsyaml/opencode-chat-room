// Message IDs ride inside the text prefix so the 300-char line budget never
// truncates the ID an agent needs for recall.
export function withMessageIds<T extends { id?: string; text: string }>(items: readonly T[]): T[] {
  return items.map((item) => item.id && !item.text.startsWith(`(chat_message_id=${item.id}) `)
    ? { ...item, text: `(chat_message_id=${item.id}) ${item.text}` }
    : item);
}