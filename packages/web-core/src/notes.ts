/** Adds chat messages to a thread: each id once, oldest first (ids only grow). */
export function addNotes<T extends { id: number }>(current: T[], incoming: T[]): T[] {
  const byId = new Map([...current, ...incoming].map((note) => [note.id, note]));
  return [...byId.values()].sort((a, b) => a.id - b.id);
}
