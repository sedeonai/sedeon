export function clampListLimit(v: number | undefined, def: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), 1), max) : def;
}

/** The cursor carries the last row's sort keys, not an offset — rows changing state in between do not move the page boundary. */
export function encodeListCursor(keys: ReadonlyArray<string | number>): string {
  return Buffer.from(JSON.stringify(keys)).toString('base64url');
}

export function decodeListCursor(raw: string, shape: ReadonlyArray<'number' | 'string'>): Array<string | number> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== shape.length) return null;
    return v.every((x, i) => typeof x === shape[i] && (typeof x !== 'number' || Number.isFinite(x))) ? (v as Array<string | number>) : null;
  } catch { return null; }
}
