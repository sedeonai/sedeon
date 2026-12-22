export interface RrfItem {
  id: string;
}

/** The default k of 60 is the value from the original RRF paper — ranks count from 1. */
export function rrfMerge<T extends RrfItem>(
  lists: T[][],
  opts: { k?: number; limit?: number } = {},
): Array<{ id: string; score: number; item: T }> {
  const k = opts.k ?? 60;
  const limit = opts.limit;

  const scores = new Map<string, number>();
  const items = new Map<string, T>();
  for (const list of lists) {
    list.forEach((item, rank) => {
      const cur = scores.get(item.id) ?? 0;
      scores.set(item.id, cur + 1 / (k + rank + 1));
      if (!items.has(item.id)) items.set(item.id, item);
    });
  }

  const ranked = [...scores.entries()]
    .map(([id, score]) => ({ id, score, item: items.get(id)! }))
    .sort((a, b) => b.score - a.score);
  return limit ? ranked.slice(0, limit) : ranked;
}
