/**
 * Rank texts against a query for the comment bank. Every query word must
 * appear, as a substring or failing that as an in-order subsequence; whole
 * substrings score higher, then more uses. Case and TeX backslashes are ignored.
 */
export function fuzzyRank<T extends { body: string; uses: number }>(items: T[], query: string, limit = 5): T[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return items.slice(0, limit);
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const text = norm(item.body);
    let score = 0;
    let ok = true;
    for (const w of words) {
      if (text.includes(w)) score += 3;
      else if (isSubsequence(w, text)) score += 1;
      else {
        ok = false;
        break;
      }
    }
    if (ok) scored.push({ item, score });
  }
  return scored.sort((a, b) => b.score - a.score || b.item.uses - a.item.uses).slice(0, limit).map((s) => s.item);
}

const norm = (s: string) => s.toLowerCase().replace(/\\/g, ' ');

function isSubsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (const ch of hay) if (ch === needle[i] && ++i === needle.length) return true;
  return needle.length === 0;
}
