import type { LoreEntry } from "./character-card";

export function selectLoreEntries(
  entries: readonly LoreEntry[],
  texts: readonly string[],
  { maxEntries = 3, maxChars = 450 }: { maxEntries?: number; maxChars?: number } = {},
): LoreEntry[] {
  const queries = texts.map(text => text.trim().toLowerCase()).filter(Boolean);
  if (!queries.length) return [];
  const matches = entries.filter(entry => entry.keywords.some(keyword => {
    const key = keyword.trim().toLowerCase();
    return key.length > 0 && queries.some(text => text.includes(key));
  }));
  matches.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  const selected: LoreEntry[] = [];
  const seen = new Set<string>();
  let remaining = maxChars;
  for (const entry of matches) {
    if (selected.length >= maxEntries) break;
    if (seen.has(entry.id) || !entry.content.trim() || entry.content.length > remaining) continue;
    seen.add(entry.id);
    selected.push(entry);
    remaining -= entry.content.length;
  }
  return selected;
}
