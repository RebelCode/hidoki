// Ranking for the command palette: every word of the query has to appear in the item's label or
// keywords, in order within a word, and matches at the start of a word or run together rank higher.

function wordScore(word: string, text: string): number {
  const at = text.indexOf(word);
  if (at >= 0) {
    const start = at === 0 || /[\s#@/_.-]/.test(text[at - 1]!);
    return 100 + (start ? 60 : 0) - Math.min(at, 40) + (word.length === text.length ? 40 : 0);
  }
  let score = 0;
  let from = 0;
  let prev = -2;
  for (const ch of word) {
    const i = text.indexOf(ch, from);
    if (i < 0) return -1;
    score += i === prev + 1 ? 6 : 1;
    if (i === 0 || /[\s#@/_.-]/.test(text[i - 1]!)) score += 8;
    prev = i;
    from = i + 1;
  }
  return score;
}

export function fuzzyScore(query: string, text: string): number {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const hay = text.toLowerCase();
  let total = 0;
  for (const w of words) {
    const s = wordScore(w, hay);
    if (s < 0) return -1;
    total += s;
  }
  return total;
}

export interface Rankable {
  label: string;
  keywords?: string;
  // Breaks ties, and orders an empty query: higher first.
  weight?: number;
}

export function rank<T extends Rankable>(items: T[], query: string, limit = 50): T[] {
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const label = fuzzyScore(query, item.label);
    const extra = item.keywords ? fuzzyScore(query, item.keywords) - 30 : -1;
    const score = Math.max(label, extra);
    if (score >= 0) scored.push({ item, score: score + (item.weight ?? 0) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
}
