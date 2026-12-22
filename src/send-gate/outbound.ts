/** RFC 6901, but the empty pointer ('' = the whole input) is not accepted — it must point to a single text field. */
export const OUTBOUND_POINTER_RE = /^(\/([^~/]|~[01])*)+$/;
/** '<namespace>:<kind>:{<pointer>}' — the manifest check verifies that the namespace belongs to that adapter. */
export const OUTBOUND_RESOURCE_RE = /^([a-z][a-z0-9_]*):([A-Za-z0-9_.-]+):\{((\/([^~/{}]|~[01])*)+)\}$/;

/** Not a yes/no but the location of the field holding the text — judging the whole input JSON would mix ids and options into the text and break sentence splitting and target linking. */
export type OutboundDecl = false | { text: string[]; target?: string; target_resource?: string };

export function resolvePointer(obj: unknown, ptr: string): unknown {
  if (!OUTBOUND_POINTER_RE.test(ptr)) return undefined;
  let cur: unknown = obj;
  for (const raw of ptr.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
      cur = cur[Number(key)];
    } else if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, key)) {
      cur = (cur as Record<string, unknown>)[key];
    } else return undefined;
  }
  return cur;
}

export interface OutboundRead {
  text: string;
  target: string | null;
  target_resource: string | null;
}

const scalar = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;

/** If the text field is empty or not a string, it is an error — the caller does not let it pass and refuses it as rejected input (fail-closed). */
export function readOutbound(decl: Exclude<OutboundDecl, false>, input: Record<string, unknown>): OutboundRead | { error: string } {
  const parts: string[] = [];
  for (const p of decl.text) {
    const v = resolvePointer(input, p);
    if (typeof v !== 'string' || !v.trim()) return { error: `the declared outbound text field ${p} is empty or not a string` };
    parts.push(v);
  }
  const target = decl.target ? scalar(resolvePointer(input, decl.target)) : null;
  let target_resource: string | null = null;
  if (decl.target_resource) {
    const m = OUTBOUND_RESOURCE_RE.exec(decl.target_resource);
    const v = m ? scalar(resolvePointer(input, m[3]!)) : null;
    if (m && v) target_resource = `${m[1]}:${m[2]}:${v}`;
  }
  return { text: parts.join('\n'), target, target_resource };
}
