// A list with a cap returns the number shown, the total under the same conditions (or that more exist) and the order — without that, the reader takes what they saw to be everything.
// Build the sentence with one windowNote instead of writing one per surface.

export interface ListWindow {
  shown: number;
  /** total under the same conditions — null if not counted */
  total: number | null;
  omitted: number | null;
  /** whether more exist beyond the cap — known even when total is not (fetch limit+1 to see) */
  more: boolean;
  limit: number;
  /** order — in words a person reads (e.g. 'newest first') */
  order: string;
}

export function countedWindow(shown: number, total: number, limit: number, order: string): ListWindow {
  const omitted = Math.max(0, total - shown);
  return { shown, total, omitted, more: omitted > 0, limit, order };
}

export function probeWindow<T>(rowsPlusOne: readonly T[], limit: number, order: string): { rows: T[]; window: ListWindow } {
  const more = rowsPlusOne.length > limit;
  const rows = rowsPlusOne.slice(0, limit);
  return { rows, window: { shown: rows.length, total: null, omitted: null, more, limit, order } };
}

export function windowNote(w: ListWindow, noun: string, hint?: string): string {
  if (!w.more) return `${w.total ?? w.shown} ${noun} (all shown · ${w.order})`;
  const head = w.total !== null
    ? `showing ${w.shown} of ${w.total} ${noun} (${w.order}) — ${w.omitted} not shown`
    : `showing ${w.shown} ${noun} (${w.order}) — more exist`;
  return hint ? `${head}; ${hint}` : head;
}

export function clipWithMarker(text: string, max: number, how?: string): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [+${text.length - max} chars${how ? ` — ${how}` : ''}]`;
}
