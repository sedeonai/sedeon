// Where the window (src/list-window.ts) the server attaches to capped lists is read — a truncated list is not shown as the whole.
// The sentence form matches windowNote in src/list-window.ts — the console is a separate package, so it is copied here.
import { Button, Typography } from 'antd';
import { uiTokens } from './theme';

export interface ListWindow {
  shown: number;
  total: number | null;
  omitted: number | null;
  more: boolean;
  limit: number;
  order: string;
}

export function windowLine(w: ListWindow, noun: string, hint?: string): string {
  if (!w.more) return `${w.total ?? w.shown} ${noun} (all shown · ${w.order})`;
  const head = w.total !== null
    ? `showing ${w.shown} of ${w.total} ${noun} (${w.order}) — ${w.omitted ?? Math.max(0, w.total - w.shown)} not shown`
    : `showing ${w.shown} ${noun} (${w.order}) — more exist`;
  return hint ? `${head}; ${hint}` : head;
}

/** Once read to the end, the count read is the total — do not mix a count that shrank after the first page into 'all shown'. */
export function loadedWindow(first: ListWindow | undefined, loaded: number, more: boolean): ListWindow | undefined {
  if (!first) return undefined;
  if (!more) return { shown: loaded, total: loaded, omitted: 0, more: false, limit: first.limit, order: first.order };
  const total = first.total !== null ? Math.max(first.total, loaded) : null;
  return { shown: loaded, total, omitted: total !== null ? total - loaded : null, more: true, limit: first.limit, order: first.order };
}

/** The last page's window says 'more exist' — so even a one-page list without a cursor does not lose it. With no window, go by the cursor. */
export function lastPageMore(pages: ReadonlyArray<{ window?: ListWindow | null }>, hasNextPage: boolean): boolean {
  return pages[pages.length - 1]?.window?.more ?? hasNextPage;
}

export function WindowNote({ window, noun, hint, style }: { window: ListWindow | undefined | null; noun: string; hint?: string; style?: React.CSSProperties }) {
  if (!window) return null;
  return (
    <Typography.Text style={{ fontSize: 12, color: window.more ? uiTokens.warning : uiTokens.inkSubtle, ...style }}>
      {windowLine(window, noun, hint)}
    </Typography.Text>
  );
}

export function LoadMoreButton({ onClick, loading, label, remaining }: { onClick: () => void; loading?: boolean; label: string; remaining?: number | null }) {
  return (
    <Button size="small" onClick={onClick} loading={loading}>
      {remaining != null && remaining > 0 ? `${label} (${remaining} not shown)` : label}
    </Button>
  );
}

/** If a new row slips in between pages, the same row lands on two pages — keep the one that came first. */
export function uniqueById<T extends { id: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}
