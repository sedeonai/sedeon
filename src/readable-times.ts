const EPOCH_MS_MIN = 1e12;   // only 13-digit epoch ms values count as times — seconds or small numbers are not turned into dates
const EPOCH_MS_MAX = 1e13;

export function isTimeKey(key: string): boolean {
  return key === 'ts' || key === 'since' || key === 'until' || key === 'deadline'
    || key.endsWith('_at') || key.endsWith('_time') || key.endsWith('_ts');
}

export function isoOf(v: unknown): string | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{13}$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < EPOCH_MS_MIN || n >= EPOCH_MS_MAX) return null;
  return new Date(n).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Only appends — epoch values are compared for order and fed back as input (since etc.), so the original keys, values and order stay unchanged. */
export function addIsoTimes(value: unknown): { value: unknown; added: number } {
  let added = 0;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object') return v;
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(src)) {
      out[k] = walk(x);
      if (!isTimeKey(k) || `${k}_iso` in src) continue;
      const iso = isoOf(x);
      if (iso) { out[`${k}_iso`] = iso; added++; }
    }
    return out;
  };
  const out = walk(value);
  return { value: out, added };
}

type ToolResult = { content?: Array<{ type: string; text?: string } & Record<string, unknown>> } & Record<string, unknown>;

/** Applies to JSON text only — numbers inside a prose reply are text the resident wrote and are left alone. */
export function withIsoTimes<T>(result: T): T {
  const r = result as unknown as ToolResult;
  if (!r || !Array.isArray(r.content)) return result;
  let changed = false;
  const content = r.content.map(item => {
    if (item.type !== 'text' || typeof item.text !== 'string') return item;
    const t = item.text.trimStart();
    if (!(t.startsWith('{') || t.startsWith('['))) return item;
    let parsed: unknown;
    try { parsed = JSON.parse(item.text); } catch { return item; }
    const { value, added } = addIsoTimes(parsed);
    if (added === 0) return item;   // nothing appended: keep the original text (no re-serialization that would change its shape)
    changed = true;
    // Indentation: compact JSON has no raw newlines (newlines inside strings are escaped as \\n) — if there is a newline, the input was indented by 2 spaces.
    return { ...item, text: JSON.stringify(value, null, item.text.includes('\n') ? 2 : undefined) };
  });
  return changed ? ({ ...r, content } as unknown as T) : result;
}
