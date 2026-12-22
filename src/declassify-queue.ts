import type { DB } from './db.ts';
import { ulid, now, contentHash } from './db.ts';
import { audit } from './perms.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

/** Must be the same set as the route's anyCap(caps, 'admin:write', 'belief:declassify') — anyCap also passes admin:*. */
export const DECLASSIFY_CAPS = ['belief:declassify', 'admin:write', 'admin:*'] as const;

export interface DeclassifyRequest {
  id: string;
  org_id: string;
  belief_memory_id: string;
  to_resources: string[];
  requested_by: string;
  reason: string;
  state: 'pending' | 'approved' | 'rejected' | 'withdrawn';
  decided_by: string | null;
  decided_at: number | null;
  reject_reason: string | null;
  derived_belief_id: string | null;
  created_at: number;
  updated_at: number;
}

/** The same (belief, to_resources) is one request — differently ordered ones count as the same request. */
export function requestKey(belief_memory_id: string, to_resources: string[]): string {
  return contentHash(`${belief_memory_id}\0${[...to_resources].sort().join('\0')}`);
}

/** Authentication passes through every request, so an UPSERT each time would put a write on the read path — a token's capabilities do not change during its lifetime, so write once per process. */
const _seenCaps = new Set<string>();

/** An observation, not a gate — a failed write does not break the request. */
export async function recordCapSighting(
  sql: DB, opts: { org_id?: string; agent_id: string; caps: readonly string[]; t?: number },
): Promise<number> {
  if (!opts.org_id || opts.caps.length === 0) return 0;
  const key = `${opts.org_id}\0${opts.agent_id}\0${[...opts.caps].sort().join(',')}`;
  if (_seenCaps.has(key)) return 0;
  _seenCaps.add(key);
  const t = opts.t ?? now();
  try {
    await sql`
      INSERT INTO cap_sightings ${sql(
        [...new Set(opts.caps)].map((cap) => ({
          org_id: opts.org_id!, agent_id: opts.agent_id, cap, first_seen: t, last_seen: t,
        })),
        'org_id', 'agent_id', 'cap', 'first_seen', 'last_seen',
      )}
      ON CONFLICT (org_id, agent_id, cap) DO UPDATE SET last_seen = EXCLUDED.last_seen
    `;
    return opts.caps.length;
  } catch {
    // A failed write is retried by the next request — otherwise one outage hides the sighting until restart.
    _seenCaps.delete(key);
    return 0;
  }
}

export function resetCapSightingCache(): void { _seenCaps.clear(); }

export interface Serviceability {
  seen_agents: string[];
  capable_agents: string[];
  unserviceable: boolean;
}

// Given a belief, narrow to the residents who can see it — capabilities are organization-wide and approval also depends on the approver's clearance, so counting by capability alone shows 'can be handled' falsely.
// A lower bound counting only residents seen so far — 0 means 'never seen', not 'none'.
export async function serviceability(
  sql: DB, opts: { org_id: string; belief_memory_id?: string },
): Promise<Serviceability> {
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT DISTINCT agent_id FROM cap_sightings
     WHERE org_id = ${opts.org_id} AND cap = ANY(${[...DECLASSIFY_CAPS]})
     ORDER BY agent_id`;
  const seen = rows.map((r) => r.agent_id);
  if (!opts.belief_memory_id || seen.length === 0) {
    return { seen_agents: seen, capable_agents: seen, unserviceable: seen.length === 0 };
  }
  // The confidential grade is a capability too — a resident seen presenting one of them counts as cleared for a confidential original.
  const { CONFIDENTIAL_READ_CAPS } = await import('./visibility.ts');
  const graded = new Set((await sql<Array<{ agent_id: string }>>`
    SELECT DISTINCT agent_id FROM cap_sightings
     WHERE org_id = ${opts.org_id} AND agent_id = ANY(${seen}) AND cap = ANY(${[...CONFIDENTIAL_READ_CAPS, 'admin:*']})`).map(r => r.agent_id));
  const capable: string[] = [];
  for (const a of seen) {
    if (await canSeeBelief(sql, opts.belief_memory_id, a, { user_id: opts.org_id, sees_confidential: graded.has(a) })) capable.push(a);
  }
  return { seen_agents: seen, capable_agents: capable, unserviceable: capable.length === 0 };
}

/** The verdict path's own check (canSeeToDeclassify) — implemented separately it drifts, and a request nobody can see is counted as 'can be handled'. */
async function canSeeBelief(
  sql: DB, belief_memory_id: string, agent_id: string, viewer: { user_id?: string | undefined; sees_confidential?: boolean | undefined }, channel = 'declassify_queue',
): Promise<boolean> {
  const { canSeeToDeclassify } = await import('./disclosure.ts');
  return canSeeToDeclassify(sql, { belief_memory_id, agent_id, ...viewer, channel }).catch(() => false);
}

export interface RequestOpts {
  /** The requester's organization — also whose members read the original as a team (a belief that is not private). */
  org_id: string;
  belief_memory_id: string;
  to_resources: string[];
  requested_by: string;
  reason: string;
  /** Whether the requester's token holds the confidential grade — without it a confidential original cannot be seen, so it cannot be asked for. */
  requester_sees_confidential?: boolean;
  t?: number;
}

export interface RequestResult {
  request: DeclassifyRequest;
  deduped: boolean;
  serviceability: Serviceability;
}

export async function requestDeclassify(sql: DB, opts: RequestOpts): Promise<RequestResult> {
  const t = opts.t ?? now();
  if (!opts.reason.trim()) throw new Error('declassify request: reason required (it is what the approver decides on)');

  const rows = await sql<Array<{ user_id: string; sr: string[] | null }>>`
    SELECT m.user_id, p.source_resources_json AS sr
      FROM memories m LEFT JOIN memory_perms p ON p.memory_id = m.id
     WHERE m.id = ${opts.belief_memory_id} AND m.kind = 'belief' AND m.invalid_at IS NULL`;
  const orig = rows[0];
  if (!orig) throw new Error('declassify request: belief not found (or not an alive belief)');
  // Whether the requester can see the original is settled before to_resources is compared with it — the comparison would tell which resources it holds.
  if (!(await canSeeBelief(sql, opts.belief_memory_id, opts.requested_by,
    { user_id: opts.org_id, sees_confidential: opts.requester_sees_confidential === true }, 'declassify_request'))) {
    throw new Error(`declassify request: '${opts.requested_by}' cannot see the original (you cannot request relaxing what you cannot see)`);
  }
  const origSr = orig.sr ?? [];
  const added = opts.to_resources.filter((r) => !origSr.includes(r));
  if (added.length > 0) {
    throw new Error(`declassify request: to_resources must be ⊆ original ℛ(m) — this is a request to relax, not widen (adding ${added.join(',')})`);
  }

  const req_key = requestKey(opts.belief_memory_id, opts.to_resources);
  const existing = await sql<DbRow[]>`
    SELECT * FROM declassify_requests
     WHERE org_id = ${opts.org_id} AND req_key = ${req_key} AND state = 'pending' LIMIT 1`;
  const svc = await serviceability(sql, { org_id: opts.org_id, belief_memory_id: opts.belief_memory_id });
  if (existing.length > 0) {
    return { request: hydrate(existing[0]!), deduped: true, serviceability: svc };
  }

  const id = ulid(t);
  await sql`
    INSERT INTO declassify_requests
      (id, org_id, belief_memory_id, to_resources, req_key, requested_by, reason, state, created_at, updated_at)
    VALUES (${id}, ${opts.org_id}, ${opts.belief_memory_id}, ${sql.json(opts.to_resources)}, ${req_key},
            ${opts.requested_by}, ${opts.reason}, 'pending', ${t}, ${t})`;
  await audit(sql, {
    actor: opts.requested_by, op: 'DECLASSIFY_REQUESTED', target_kind: 'declassify_request',
    target_id: id, ts: t, org_id: opts.org_id, reason: opts.reason,
    meta: { belief_memory_id: opts.belief_memory_id, to_resources: opts.to_resources },
  });

  // Do not put reason in meta and keep the title neutral — attention flows to the whole organization through the briefing, and the reason contains the restricted content as is.
  await sql`
    INSERT INTO attention_items
      (id, org_id, type, ref_kind, ref_id, score, state, first_seen, last_seen, meta_json, created_at, updated_at)
    VALUES (${ulid(t)}, ${opts.org_id}, 'DECLASSIFY_REQUEST', 'belief', ${id}, 0, 'open', ${t}, ${t},
            ${sql.json({ title: 'request to relax a source restriction — only authorized residents see the content, in the queue', request_id: id })},
            ${t}, ${t})`;

  if (svc.unserviceable) {
    await audit(sql, {
      actor: 'system', op: 'DECLASSIFY_UNSERVICEABLE', target_kind: 'declassify_request',
      target_id: id, ts: t, org_id: opts.org_id,
      reason: `no resident in this org has been seen presenting any of ${DECLASSIFY_CAPS.join('/')}`,
      meta: { caps: [...DECLASSIFY_CAPS] },
    });
  }
  const [row] = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE id = ${id}`;
  return { request: hydrate(row!), deduped: false, serviceability: svc };
}

/**
 * actor is the approver — so declassify's clearance check applies to the approver, who then cannot release what they cannot see.
 * approver is the approver's organization and confidential grade (from their token); without it the request's organization and no grade.
 */
export async function approveDeclassify(
  sql: DB, opts: { request_id: string; decided_by: string; approver?: { user_id?: string | undefined; sees_confidential?: boolean | undefined }; t?: number },
): Promise<{ request: DeclassifyRequest; derived_belief_id: string }> {
  const t = opts.t ?? now();
  const [row] = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE id = ${opts.request_id}`;
  if (!row) throw new Error('declassify request not found');
  if (row.state !== 'pending') throw new Error(`declassify request: already ${row.state}`);
  const req = hydrate(row);
  // If one could approve their own request, the creator releasing it themselves (producer = releaser) would come back one step removed.
  if (req.requested_by === opts.decided_by) {
    throw new Error('declassify: you cannot approve your own request (producer ≠ releaser)');
  }
  const { declassify } = await import('./disclosure.ts');
  const derivedId = await declassify(sql, {
    belief_memory_id: req.belief_memory_id, to_resources: req.to_resources,
    actor: opts.decided_by, reason: `approved request ${req.id}`, ts: t,
    viewer: { user_id: opts.approver?.user_id ?? req.org_id, sees_confidential: opts.approver?.sees_confidential === true },
  });
  await sql`
    UPDATE declassify_requests
       SET state = 'approved', decided_by = ${opts.decided_by}, decided_at = ${t},
           derived_belief_id = ${derivedId}, updated_at = ${t}
     WHERE id = ${req.id}`;
  await audit(sql, {
    actor: opts.decided_by, op: 'DECLASSIFY_APPROVED', target_kind: 'declassify_request',
    target_id: req.id, ts: t, org_id: req.org_id,
    meta: { belief_memory_id: req.belief_memory_id, derived_belief_id: derivedId, requested_by: req.requested_by },
  });
  await closeAttention(sql, req.org_id, req.id, t);
  const [after] = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE id = ${req.id}`;
  return { request: hydrate(after!), derived_belief_id: derivedId };
}

export async function rejectDeclassify(
  sql: DB, opts: { request_id: string; decided_by: string; reason: string; t?: number },
): Promise<DeclassifyRequest> {
  const t = opts.t ?? now();
  if (!opts.reason.trim()) throw new Error('declassify reject: reason required (the requester needs to know what to fix)');
  const [row] = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE id = ${opts.request_id}`;
  if (!row) throw new Error('declassify request not found');
  if (row.state !== 'pending') throw new Error(`declassify request: already ${row.state}`);
  await sql`
    UPDATE declassify_requests
       SET state = 'rejected', decided_by = ${opts.decided_by}, decided_at = ${t},
           reject_reason = ${opts.reason}, updated_at = ${t}
     WHERE id = ${opts.request_id}`;
  await audit(sql, {
    actor: opts.decided_by, op: 'DECLASSIFY_REJECTED', target_kind: 'declassify_request',
    target_id: opts.request_id, ts: t, org_id: row.org_id, reason: opts.reason,
    meta: { belief_memory_id: row.belief_memory_id, requested_by: row.requested_by },
  });
  await closeAttention(sql, row.org_id, opts.request_id, t);
  const [after] = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE id = ${opts.request_id}`;
  return hydrate(after!);
}

export async function withdrawDeclassify(
  sql: DB, opts: { request_id: string; actor: string; t?: number },
): Promise<DeclassifyRequest> {
  const t = opts.t ?? now();
  const [row] = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE id = ${opts.request_id}`;
  if (!row) throw new Error('declassify request not found');
  if (row.requested_by !== opts.actor) throw new Error('declassify withdraw: only the requester can withdraw it');
  if (row.state !== 'pending') throw new Error(`declassify request: already ${row.state}`);
  await sql`UPDATE declassify_requests SET state = 'withdrawn', updated_at = ${t} WHERE id = ${opts.request_id}`;
  await closeAttention(sql, row.org_id, opts.request_id, t);
  const [after] = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE id = ${opts.request_id}`;
  return hydrate(after!);
}

export interface ListOpts {
  org_id?: string;
  requested_by?: string;
  state?: DeclassifyRequest['state'];
  belief_memory_id?: string;
  limit?: number;
  // If not given, no filtering (internal calls · CLI operators) — user surfaces must pass it.
  // Capabilities are organization-wide, so without filtering the reason (restricted content) and to_resources of another department's belief would leak.
  viewer?: string;
  /** The viewer's confidential grade — a request about a confidential original is shown only with it (the viewer's organization is org_id). */
  viewer_sees_confidential?: boolean;
}

export async function listDeclassifyRequests(sql: DB, opts: ListOpts = {}): Promise<DeclassifyRequest[]> {
  return (await listDeclassifyRequestsPage(sql, opts)).rows;
}

export const DECLASSIFY_STATES = ['pending', 'approved', 'rejected', 'withdrawn'] as const;
export const DECLASSIFY_LIST_DEFAULT_LIMIT = 100;
export const DECLASSIFY_LIST_MAX_LIMIT = 500;
export const DECLASSIFY_SCAN_CAP = 2_000;

export type DeclassifyOrder = 'newest_first' | 'oldest_first';

export interface ListPageOpts extends ListOpts {
  order?: DeclassifyOrder;
  cursor?: string | null;
}

export interface DeclassifyListPage {
  rows: DeclassifyRequest[];
  window: ListWindow;
  /** Count before filtering by clearance (also independent of cursor) — not the visible count. */
  total_matching: number;
  /** Count hidden because the viewer cannot read the original, in the range this page scanned — only the count is reported, no content. */
  hidden_by_clearance: number;
  next_cursor: string | null;
  scan_capped: boolean;
}

interface CursorKey { c: number; i: string }
export function encodeDeclassifyCursor(r: { created_at: number; id: string }): string { return `${r.created_at}.${r.id}`; }
export function parseDeclassifyCursor(s: string): CursorKey | null {
  const m = /^(\d{1,16})\.(.+)$/.exec(String(s ?? '').trim());
  return m ? { c: Number(m[1]), i: m[2]! } : null;
}

// The clearance filter (canSeeBelief) cannot move into SQL, so scan on by keyset (created_at, id) and fill limit with the visible rows.
// Filtering after SQL LIMIT would never surface visible requests beyond the first rows.
export async function listDeclassifyRequestsPage(sql: DB, opts: ListPageOpts = {}): Promise<DeclassifyListPage> {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? DECLASSIFY_LIST_DEFAULT_LIMIT), 1), DECLASSIFY_LIST_MAX_LIMIT);
  const order: DeclassifyOrder = opts.order ?? 'newest_first';
  let after: CursorKey | null = null;
  if (opts.cursor) {
    after = parseDeclassifyCursor(opts.cursor);
    if (!after) throw new Error(`declassify list: invalid cursor '${opts.cursor}' — pass next_cursor from the previous page as is`);
  }
  const base = sql`
       (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
       AND (${opts.requested_by ?? null}::text IS NULL OR requested_by = ${opts.requested_by ?? null})
       AND (${opts.state ?? null}::text IS NULL OR state = ${opts.state ?? null})
       AND (${opts.belief_memory_id ?? null}::text IS NULL OR belief_memory_id = ${opts.belief_memory_id ?? null})`;
  // Requests can share a timestamp — the order must be fixed all the way by id so no page skips or duplicates.
  const from = (k: CursorKey | null) => !k ? sql``
    : order === 'newest_first'
      ? sql`AND (created_at < ${k.c} OR (created_at = ${k.c} AND id < ${k.i}))`
      : sql`AND (created_at > ${k.c} OR (created_at = ${k.c} AND id > ${k.i}))`;
  const orderBy = order === 'newest_first' ? sql`ORDER BY created_at DESC, id DESC` : sql`ORDER BY created_at ASC, id ASC`;
  const [tm] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM declassify_requests WHERE ${base}`;

  const seen = new Map<string, boolean>();
  const visible = async (r: DeclassifyRequest): Promise<boolean> => {
    if (!opts.viewer || r.requested_by === opts.viewer) return true;
    let ok = seen.get(r.belief_memory_id);
    if (ok === undefined) {
      ok = await canSeeBelief(sql, r.belief_memory_id, opts.viewer, { user_id: opts.org_id, sees_confidential: opts.viewer_sees_confidential === true });
      seen.set(r.belief_memory_id, ok);
    }
    return ok;
  };
  const batch = Math.min(Math.max(limit + 1, 50), 500);
  const rows: DeclassifyRequest[] = [];
  let hidden = 0, trailingHidden = 0, scanned = 0;
  let more = false, exhausted = false;
  let lastScanned = after, lastShown: CursorKey | null = null;
  scan: for (;;) {
    const page = await sql<DbRow[]>`SELECT * FROM declassify_requests WHERE ${base} ${from(lastScanned)} ${orderBy} LIMIT ${batch}`;
    for (const raw of page) {
      const r = hydrate(raw);
      scanned++;
      if (!(await visible(r))) { trailingHidden++; lastScanned = { c: r.created_at, i: r.id }; continue; }
      // The (limit+1)th visible row is only proof that more exist — hidden rows before it belong to the next page's range and are not counted in this page's hidden.
      if (rows.length >= limit) { more = true; break scan; }
      rows.push(r);
      hidden += trailingHidden; trailingHidden = 0;
      lastShown = lastScanned = { c: r.created_at, i: r.id };
    }
    if (page.length < batch) { exhausted = true; break; }
    if (scanned >= DECLASSIFY_SCAN_CAP) break;
  }
  const scan_capped = !more && !exhausted;
  if (!more) { hidden += trailingHidden; trailingHidden = 0; }   // reached the end or stopped at the cap — the scanned range belongs to this page
  const orderText = order === 'newest_first' ? 'newest first' : 'oldest first';
  let window: ListWindow;
  if (exhausted) {
    window = countedWindow(rows.length, rows.length, limit, orderText);
  } else if (!opts.viewer) {
    const [rem] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM declassify_requests WHERE ${base} ${from(after)}`;
    window = countedWindow(rows.length, rem?.n ?? rows.length, limit, orderText);
  } else {
    window = { shown: rows.length, total: null, omitted: null, more: true, limit, order: orderText };
  }
  const nextKey = more ? lastShown : scan_capped ? lastScanned : null;
  return {
    rows, window, total_matching: tm?.n ?? 0, hidden_by_clearance: hidden,
    next_cursor: nextKey ? encodeDeclassifyCursor({ created_at: nextKey.c, id: nextKey.i }) : null,
    scan_capped,
  };
}

/** Every surface (MCP · REST · CLI) shares this default — the default for a resident that can adjudicate should be pending · oldest first so old pending requests are not buried under decided ones. */
export function declassifyListView(opts: { can_decide: boolean; state?: string | null }):
  { state: DeclassifyRequest['state'] | null; order: DeclassifyOrder } | { error: string } {
  const raw = (opts.state ?? '').trim();
  let state: DeclassifyRequest['state'] | null;
  if (raw === '') state = opts.can_decide ? 'pending' : null;
  else if (raw === 'all') state = null;
  else if ((DECLASSIFY_STATES as readonly string[]).includes(raw)) state = raw as DeclassifyRequest['state'];
  else return { error: `unknown state '${raw}' — use one of ${DECLASSIFY_STATES.join(', ')} or all` };
  return { state, order: state === 'pending' ? 'oldest_first' : 'newest_first' };
}

export function declassifyListNote(
  page: Pick<DeclassifyListPage, 'window' | 'hidden_by_clearance' | 'next_cursor'> & { scan_capped?: boolean },
  state?: DeclassifyRequest['state'] | null,
): string {
  const noun = state ? `${state} declassify requests` : 'declassify requests (all states)';
  let line = windowNote(page.window, noun, page.next_cursor ? `next page: cursor "${page.next_cursor}"` : undefined);
  if (page.hidden_by_clearance > 0) {
    line += ` · ${page.hidden_by_clearance} more in this range are not shown because you cannot read their original (its source, its privacy or its confidential grade)`;
  }
  if (page.scan_capped) line += ` · scanning stopped after ${DECLASSIFY_SCAN_CAP} requests — more may exist`;
  return line;
}

export interface QueueHealth {
  pending: number;
  oldest_age_ms: number | null;
  serviceability: Serviceability;
  unserviceable_pending: number;
  unserviceable_ids: string[];
}

export async function queueHealth(sql: DB, opts: { org_id: string; t?: number }): Promise<QueueHealth> {
  const t = opts.t ?? now();
  const pend = await sql<Array<{ id: string; belief_memory_id: string; created_at: string }>>`
    SELECT id, belief_memory_id, created_at FROM declassify_requests
     WHERE org_id = ${opts.org_id} AND state = 'pending' ORDER BY created_at, id`;
  const stuck: string[] = [];
  const byBelief = new Map<string, boolean>();
  for (const r of pend) {
    let ok = byBelief.get(r.belief_memory_id);
    if (ok === undefined) {
      ok = !(await serviceability(sql, { org_id: opts.org_id, belief_memory_id: r.belief_memory_id })).unserviceable;
      byBelief.set(r.belief_memory_id, ok);
    }
    if (!ok) stuck.push(r.id);
  }
  return {
    pending: pend.length,
    oldest_age_ms: pend[0] ? t - Number(pend[0].created_at) : null,
    serviceability: await serviceability(sql, { org_id: opts.org_id }),
    unserviceable_pending: stuck.length,
    unserviceable_ids: stuck.slice(0, 5),
  };
}

interface DbRow {
  id: string; org_id: string; belief_memory_id: string; to_resources: string[]; req_key: string;
  requested_by: string; reason: string; state: string; decided_by: string | null;
  decided_at: string | number | null; reject_reason: string | null; derived_belief_id: string | null;
  created_at: string | number; updated_at: string | number;
}

function hydrate(r: DbRow): DeclassifyRequest {
  return {
    id: r.id, org_id: r.org_id, belief_memory_id: r.belief_memory_id,
    to_resources: r.to_resources ?? [], requested_by: r.requested_by, reason: r.reason,
    state: r.state as DeclassifyRequest['state'],
    decided_by: r.decided_by, decided_at: r.decided_at == null ? null : Number(r.decided_at),
    reject_reason: r.reject_reason, derived_belief_id: r.derived_belief_id,
    created_at: Number(r.created_at), updated_at: Number(r.updated_at),
  };
}

async function closeAttention(sql: DB, org_id: string, request_id: string, t: number): Promise<void> {
  await sql`
    UPDATE attention_items SET state = 'closed', updated_at = ${t}
     WHERE org_id = ${org_id} AND type = 'DECLASSIFY_REQUEST' AND ref_id = ${request_id} AND state <> 'closed'`;
}
