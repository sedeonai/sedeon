import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { countedWindow, probeWindow, windowNote, type ListWindow } from './list-window.ts';

export type WriteKind = 'create' | 'append' | 'update';

export interface ResourceWriteEntry { resource_id: string; kind: WriteKind }

export interface RecordWritesOpts {
  agent_id: string;
  org_id?: string;
  entries: ResourceWriteEntry[];
  site?: string;
  t?: number;
  /** Install row id of the code that made the write, or 'builtin' for a built-in adapter — empty if unknown. */
  extension_install_id?: string;
  /** Material the send gate uses — from the tool declaration at the time of the write: true is a write with outgoing text, false is one without, empty is unknown. */
  outbound?: boolean;
  /** The send gate decision (gate_decisions.id) that let this write through — the text that was sent is in that decision record. */
  gate_decision_id?: string;
}

export function writeLogEnabled(): boolean {
  return process.env['SEDEON_WRITE_LOG'] !== 'off';
}

/** Called by the core (invokeAdapterTool), not by the adapter — so the fact is not lost even if the adapter omits its own write. */
export async function recordResourceWrites(sql: DB, opts: RecordWritesOpts): Promise<number> {
  if (!writeLogEnabled()) return 0;
  const rows = opts.entries.filter((e) => e.resource_id?.trim());
  if (rows.length === 0) return 0;
  const t = opts.t ?? now();
  for (const e of rows) {
    await sql`
      INSERT INTO resource_writes (id, org_id, agent_id, resource_id, kind, site, written_at, extension_install_id, outbound, gate_decision_id)
      VALUES (${ulid()}, ${opts.org_id ?? null}, ${opts.agent_id}, ${e.resource_id}, ${e.kind},
              ${opts.site ?? null}, ${t}, ${opts.extension_install_id ?? null}, ${opts.outbound ?? null}, ${opts.gate_decision_id ?? null})`;
  }
  return rows.length;
}

export interface WriteLogRow { agent_id: string; resource_id: string; kind: WriteKind; written_at: number; site: string | null }

export async function resourcesWrittenBy(
  sql: DB, opts: { agent_id: string; org_id?: string; sinceMs?: number },
): Promise<WriteLogRow[]> {
  const rows = await sql<Array<{ agent_id: string; resource_id: string; kind: string; written_at: string | number; site: string | null }>>`
    SELECT agent_id, resource_id, kind, written_at, site FROM resource_writes
     WHERE agent_id = ${opts.agent_id}
       AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
       AND (${opts.sinceMs ?? null}::bigint IS NULL OR written_at >= ${opts.sinceMs ?? null})
     ORDER BY written_at DESC`;
  return rows.map((r) => ({ ...r, kind: r.kind as WriteKind, written_at: Number(r.written_at) }));
}

/** none means there is no record (unknown); unparsed means it could not be read as a resource reference and so could not be checked — neither means the outside made it. */
export type ResourceRefMatch = 'exact' | 'key' | 'none' | 'unparsed';
export interface ProducedByOrg {
  produced: boolean;
  by: string[];
  match: ResourceRefMatch;
  matched: string[];
}

/** Length at which a URL path segment can be taken as an id — short words (edit, view, d) are not matched. */
const URL_TOKEN_MIN = 6;
/** Looks only at the shape, without knowing the vendor — null means it cannot be read as a resource reference. */
function refKeys(ref: string): string[] | null {
  if (!ref || /\s/.test(ref)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) {
    let u: URL;
    try { u = new URL(ref); } catch { return null; }
    const segs = u.pathname.split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
    const vals = [...u.searchParams.values()];
    const keys = [...new Set([...segs, ...vals].filter((s) => s.length >= URL_TOKEN_MIN && !/[\s/]/.test(s)))];
    return keys.length ? keys : null;
  }
  const parts = ref.split(':');
  if (parts.length >= 3) return [...new Set([parts.slice(1).join(':'), parts.slice(2).join(':')])];   // key without namespace, bare id
  if (parts.length === 2) return [...new Set([ref, parts[1]!])].filter(Boolean);
  return [ref];
}
/** Yields the key without the namespace and the bare id — the same resource has a different namespace in each package.
 *  It must have the same shape as the keys refKeys yields to match. */
function recordKeys(resource_id: string): string[] {
  const parts = resource_id.split(':');
  const nsFree = parts.length >= 2 ? parts.slice(1).join(':') : resource_id;
  const bare = parts.length >= 3 ? parts.slice(2).join(':') : nsFree;
  return [nsFree, bare];
}

/** false does not mean the outside made it but that it is unknown — nothing is inferred from absence.
 *  Matching references broadly (key without namespace, bare id, URL segment) only increases demotions, so it errs on the safe side. */
export async function producedByOrg(
  sql: DB, resource_id: string, opts: { org_id?: string } = {},
): Promise<ProducedByOrg> {
  const ref = resource_id.trim();
  const org = opts.org_id ?? null;
  const exact = await sql<Array<{ agent_id: string }>>`
    SELECT DISTINCT agent_id FROM resource_writes
     WHERE resource_id = ${ref}
       AND (${org}::text IS NULL OR org_id = ${org})`;
  if (exact.length > 0) return { produced: true, by: exact.map((r) => r.agent_id), match: 'exact', matched: [ref] };
  const keys = refKeys(ref);
  if (!keys) return { produced: false, by: [], match: 'unparsed', matched: [] };
  // The pre-filter is SQL (contains ':'+key) — the final decision below is whether the whole key is equal (no substring matching).
  const cand = await sql<Array<{ agent_id: string; resource_id: string }>>`
    SELECT DISTINCT agent_id, resource_id FROM resource_writes
     WHERE (${org}::text IS NULL OR org_id = ${org})
       AND EXISTS (SELECT 1 FROM unnest(${keys}::text[]) k WHERE strpos(resource_id, ':' || k) > 0)`;
  const hit = cand.filter((c) => recordKeys(c.resource_id).some((rk) => keys.includes(rk)));
  if (!hit.length) return { produced: false, by: [], match: 'none', matched: [] };
  return { produced: true, by: [...new Set(hit.map((h) => h.agent_id))], match: 'key', matched: [...new Set(hit.map((h) => h.resource_id))] };
}

export interface ListOrgResourceWritesOpts {
  org_id: string; resource_id?: string; agent_id?: string;
  limit?: number;
  before?: string;
}
export const RESOURCE_WRITES_DEFAULT_LIMIT = 50;
export const RESOURCE_WRITES_MAX_LIMIT = 500;
const rwLimit = (limit: number | undefined): number =>
  Number.isFinite(limit) ? Math.min(RESOURCE_WRITES_MAX_LIMIT, Math.max(1, Math.floor(limit!))) : RESOURCE_WRITES_DEFAULT_LIMIT;

/** Rows and count both use this one fragment — counting with a condition different from the list would make "more exist" and the total disagree. */
function rwWhere(sql: DB, opts: ListOrgResourceWritesOpts) {
  let cursor = sql``;
  if (opts.before) {
    const i = opts.before.indexOf(':');
    const at = i > 0 ? Number(opts.before.slice(0, i)) : NaN;
    const id = i > 0 ? opts.before.slice(i + 1) : '';
    if (!Number.isFinite(at) || !id) throw new Error(`resource writes: before must be the next_before of a previous page ("<written_at>:<id>") — got '${opts.before}'`);
    cursor = sql`AND (written_at, id) < (${at}::bigint, ${id}::text)`;
  }
  return sql`
     WHERE org_id = ${opts.org_id}
       AND (${opts.resource_id ?? null}::text IS NULL OR resource_id = ${opts.resource_id ?? null})
       AND (${opts.agent_id ?? null}::text IS NULL OR agent_id = ${opts.agent_id ?? null})
       ${cursor}`;
}

export async function listOrgResourceWrites(
  sql: DB, opts: ListOrgResourceWritesOpts,
): Promise<WriteLogRow[]> {
  return (await listOrgResourceWritesWindow(sql, { ...opts, count: false })).writes;
}

/** One adapter call leaves several rows with the same written_at, so the id is used together in the ordering and the cursor.
 *  With count=false the total is not counted; "more exist" is known only via limit+1. */
export async function listOrgResourceWritesWindow(
  sql: DB, opts: ListOrgResourceWritesOpts & { count?: boolean },
): Promise<{ writes: WriteLogRow[]; window: ListWindow; next_before: string | null }> {
  const limit = rwLimit(opts.limit);
  const plus = await sql<Array<{ id: string; agent_id: string; resource_id: string; kind: string; written_at: string | number; site: string | null }>>`
    SELECT id, agent_id, resource_id, kind, written_at, site FROM resource_writes
     ${rwWhere(sql, opts)}
     ORDER BY written_at DESC, id DESC LIMIT ${limit + 1}`;
  const all = plus.map((r) => ({ id: r.id, row: { agent_id: r.agent_id, resource_id: r.resource_id, kind: r.kind as WriteKind, written_at: Number(r.written_at), site: r.site } }));
  let window: ListWindow;
  let page: typeof all;
  if (opts.count === false) {
    ({ rows: page, window } = probeWindow(all, limit, 'newest first'));
  } else {
    page = all.slice(0, limit);
    const [c] = await sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM resource_writes ${rwWhere(sql, opts)}`;
    window = countedWindow(page.length, Number(c?.n ?? page.length), limit, 'newest first');
  }
  const last = page.at(-1);
  return { writes: page.map((p) => p.row), window, next_before: window.more && last ? `${last.row.written_at}:${last.id}` : null };
}

/** If truncated, says that "not here" is not "never written" — because the tool description would otherwise let no record be read as never written. */
export function resourceWritesNote(w: { window: ListWindow; next_before: string | null }, opts: { resource_id?: string } = {}): string {
  if (!w.window.more) return windowNote(w.window, 'writes');
  const ways = [
    ...(opts.resource_id ? [] : ['pass resource_id to check one resource']),
    ...(w.next_before ? [`pass before "${w.next_before}" for older writes`] : []),
  ];
  return windowNote(w.window, 'writes', `a resource missing from this page may still have been written — ${ways.join(' or ')}`);
}
export function resourceWritesResponse(
  w: { writes: WriteLogRow[]; window: ListWindow; next_before: string | null }, opts: { resource_id?: string } = {},
): { note: string; window: ListWindow; next_before: string | null; writes: WriteLogRow[] } {
  return { note: resourceWritesNote(w, opts), window: w.window, next_before: w.next_before, writes: w.writes };
}
