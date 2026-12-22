import { createHash } from 'node:crypto';

/** Sorts keys so equal values give the same string — item_hash relies on this, so changing it breaks agreement with stored hashes and loses the link to earlier decisions. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(x => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
}

export function itemHash(v: unknown): string {
  return createHash('sha256').update(canonicalJson(v)).digest('hex');
}
