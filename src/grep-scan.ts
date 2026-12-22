export type ScanRow = { id: string; context: string | null; kind: string; body: string | null };

function scanRow(m: ScanRow, re: RegExp, ctx: number, seen: Set<string>): string[] {
  const mine: string[] = [];
  const raw = m.body ?? '';
  if (!raw) return mine;
  const tag = m.kind === 'belief' ? '[belief] ' : '';
  for (const hit of raw.matchAll(re)) {
    const i = hit.index ?? 0;
    const s0 = Math.max(0, i - ctx), e0 = Math.min(raw.length, i + hit[0].length + ctx);
    const snip = raw.slice(s0, e0).replace(/\s+/g, ' ').trim();
    const key = `${m.id}:${snip}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Put the memory id and the session in separately, each with a name — both look like a ULID, so if one appears unnamed, the session value gets quoted as a memory id.
    mine.push(`- ${tag}[memory=${m.id}${m.context ? ` session=${m.context}` : ''}] …${snip}…`);
  }
  return mine;
}

/** Yield to the event loop every 20 ms — Worker.terminate() cannot interrupt a running regex and takes effect only when the Worker returns to the event loop, so without yielding it keeps scanning the remaining rows and holding the CPU even after being terminated. */
export async function scanSnippetsYielding(rows: readonly ScanRow[], source: string, flags: string, ctx: number): Promise<string[][]> {
  const re = new RegExp(source, flags);
  const seen = new Set<string>();
  const snipsByRow: string[][] = [];
  let last = performance.now();
  for (const m of rows) {
    const mine = scanRow(m, re, ctx, seen);
    if (mine.length) snipsByRow.push(mine);
    if (performance.now() - last > 20) { await new Promise(r => setTimeout(r, 0)); last = performance.now(); }
  }
  return snipsByRow;
}

/** A normal scan takes a few ms (2000 rows · simple pattern), so exceeding this cap is the pattern's fault. */
export const GREP_SCAN_TIMEOUT_MS = 3000;

export type BoundedScan = { snips: string[][] } | { timedOut: true } | { error: string };

/** A regex cannot be interrupted mid-run, so it runs in a Worker and the whole Worker is ended at the time cap — so the server event loop does not stall even if a resident-supplied regex falls into backtracking. A timeout does not mean 'none found'. */
export async function scanSnippetsBounded(
  rows: readonly ScanRow[], source: string, flags: string, ctx: number, timeoutMs: number = GREP_SCAN_TIMEOUT_MS,
): Promise<BoundedScan> {
  if (rows.length === 0) return { snips: [] };
  const worker = new Worker(new URL('./grep-scan-worker.ts', import.meta.url).href);
  return await new Promise<BoundedScan>((resolve) => {
    let done = false;
    const finish = (v: BoundedScan): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate();
      resolve(v);
    };
    const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs);
    worker.onmessage = (ev: MessageEvent<{ ok: boolean; snips?: string[][]; error?: string }>) =>
      finish(ev.data.ok ? { snips: ev.data.snips ?? [] } : { error: ev.data.error ?? 'scan failed' });
    worker.onerror = (ev: ErrorEvent) => finish({ error: ev.message || 'scan worker failed' });
    worker.postMessage({ rows: rows.map(r => ({ id: r.id, context: r.context, kind: r.kind, body: r.body })), source, flags, ctx });
  });
}
