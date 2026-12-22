import type { DB } from './db.ts';
import { now } from './db.ts';
import { countedWindow, type ListWindow } from './list-window.ts';

export interface RoutingKind {
  kind: string;
  surface: string;
  open_count: number;
  oldest_open_age_ms: number | null;
  last_resolution_at: number | null;   // time of the verdict event that resolved the wait (lookups and views do not count) — a kind that is not measured is left null, not invented
  unassigned_count: number;
  by_state?: Record<string, number>;
  note?: string;
}
export interface RoutingHealth {
  at: number;
  kinds: RoutingKind[];
  unassigned: Array<{ id: string; type: string; ref_kind: string; ref_id: string; first_seen: number; age_ms: number; score: number }>;
  /** Total for the same condition — the list is only one page, so the screen header and metrics use this value, not unassigned.length. */
  unassigned_total: number;
  unassigned_window: ListWindow;
  unassigned_next_cursor: string | null;
}

/** The condition shared by the count and the unassigned list — filtering by "not those" would let a new state value pass as open without a decision, so it is an explicit list. */
const OPEN_ATTENTION = ['open', 'triaged'] as const;
/** Same value as LIVE in platform-gaps.ts — that one is not exported, so change both together. */
const GAP_LIVE = ['open', 'reopened'] as const;
export const UNASSIGNED_DEFAULT_LIMIT = 50;
export const UNASSIGNED_MAX_LIMIT = 200;

const n = (v: unknown): number | null => v == null ? null : Number(v);

function parseCursor(c: string | undefined): { first_seen: number; id: string } | null {
  if (!c) return null;
  const i = c.indexOf(':');
  if (i <= 0) return null;
  const fs = Number(c.slice(0, i));
  const id = c.slice(i + 1);
  return Number.isFinite(fs) && id ? { first_seen: fs, id } : null;
}

export async function routingHealth(
  sql: DB, org_id: string, ts: number = now(),
  opts: { unassigned_limit?: number; unassigned_cursor?: string } = {},
): Promise<RoutingHealth> {
  const age = (t: number | null): number | null => t == null ? null : Math.max(0, ts - t);
  const kinds: RoutingKind[] = [];

  const [ta] = await sql<Array<{ c: number; oldest: string | null; last: string | null }>>`
    SELECT (SELECT count(*)::int FROM execution_tasks WHERE org_id = ${org_id} AND status = 'submitted') AS c,
           (SELECT min(submitted_at) FROM execution_tasks WHERE org_id = ${org_id} AND status = 'submitted') AS oldest,
           (SELECT max(created_at) FROM task_acceptances WHERE org_id = ${org_id}) AS last`;
  kinds.push({ kind: 'task_acceptance', surface: 'acceptance — task.list awaiting_your_decision · agent-web Acceptance',
    open_count: ta!.c, oldest_open_age_ms: age(n(ta!.oldest)), last_resolution_at: n(ta!.last), unassigned_count: 0 });

  const { listOpenKRClaims } = await import('./okr.ts');
  const claims = await listOpenKRClaims(sql, org_id);
  const [kd] = await sql<Array<{ last: string | null }>>`
    SELECT max(created_at) AS last FROM kr_outcome_events WHERE org_id = ${org_id} AND kind = 'decision'`;
  kinds.push({ kind: 'kr_outcome_claim', surface: 'planning — planning.list_proposals awaiting_your_decision · agent-web Planning',
    open_count: claims.length, oldest_open_age_ms: age(claims[0]?.created_at ?? null), last_resolution_at: n(kd!.last), unassigned_count: 0 });

  const [op] = await sql<Array<{ c: number; oldest: string | null }>>`
    SELECT count(*)::int AS c, min(created_at) AS oldest FROM objectives WHERE org_id = ${org_id} AND status = 'proposed'`;
  kinds.push({ kind: 'objective_proposal', surface: 'planning — planning.list_proposals · agent-web Planning',
    open_count: op!.c, oldest_open_age_ms: age(n(op!.oldest)), last_resolution_at: null, unassigned_count: 0,
    note: 'last_resolution_at is not measured — ratifications and rejections are not recorded as events' });

  const [kp] = await sql<Array<{ c: number; oldest: string | null }>>`
    SELECT count(*)::int AS c, min(created_at) AS oldest FROM key_results WHERE org_id = ${org_id} AND review_status = 'proposed'`;
  kinds.push({ kind: 'kr_proposal', surface: 'planning — planning.list_kr_proposals · agent-web Planning',
    open_count: kp!.c, oldest_open_age_ms: age(n(kp!.oldest)), last_resolution_at: null, unassigned_count: 0,
    note: 'last_resolution_at is not measured — ratifications and rejections are not recorded as events' });

  const [cp] = await sql<Array<{ c: number; oldest: string | null }>>`
    SELECT count(*)::int AS c, min(created_at) AS oldest FROM memories
     WHERE org_id = ${org_id} AND kind = 'belief' AND invalid_at IS NULL AND COALESCE(meta_json->>'canon_pending', '') = 'true'`;
  kinds.push({ kind: 'canon_pending', surface: 'canon.list_pending · agent-web pending canon',
    open_count: cp!.c, oldest_open_age_ms: age(n(cp!.oldest)), last_resolution_at: null, unassigned_count: 0,
    note: 'last_resolution_at is not measured' });

  const gapStates = await sql<Array<{ state: string; c: number; oldest: string | null }>>`
    SELECT state, count(*)::int AS c, min(created_at) AS oldest FROM platform_gaps
     WHERE org_id = ${org_id} AND state = ANY(${[...GAP_LIVE]}) GROUP BY state`;
  const [pg] = await sql<Array<{ last: string | null }>>`
    SELECT max(triaged_at) AS last FROM platform_gaps WHERE org_id = ${org_id}`;
  const gapOldest = gapStates.map(g => n(g.oldest)).filter((x): x is number => x != null);
  kinds.push({ kind: 'platform_gap_triage', surface: 'operator — platform gaps',
    open_count: gapStates.reduce((a, g) => a + g.c, 0), oldest_open_age_ms: age(gapOldest.length ? Math.min(...gapOldest) : null),
    last_resolution_at: n(pg!.last), unassigned_count: 0,
    ...(gapStates.length ? { by_state: Object.fromEntries(gapStates.map(g => [g.state, g.c])) } : {}) });

  // One row per surface — the reader picks a row with kinds.find(kind), so per-state counts go in by_state.
  const att = await sql<Array<{ consumer: string | null; state: string; c: number; oldest: string | null }>>`
    SELECT consumer, state, count(*)::int AS c, min(first_seen) AS oldest FROM attention_items
     WHERE org_id = ${org_id} AND state = ANY(${[...OPEN_ATTENTION]})
     GROUP BY consumer, state`;
  // The resolution time is measured per surface — resolving one surface did not consume another surface's wait.
  const closed = await sql<Array<{ consumer: string | null; last: string | null }>>`
    SELECT consumer, max(updated_at) AS last FROM attention_items WHERE org_id = ${org_id} AND state = 'closed' GROUP BY consumer`;
  const lastOf = new Map(closed.map(r => [r.consumer ?? 'not_routed', n(r.last)]));
  const bySurface = new Map<string, { c: number; oldest: number | null; by_state: Record<string, number> }>();
  for (const a of att) {
    const surface = a.consumer ?? 'not_routed';
    const cur = bySurface.get(surface) ?? { c: 0, oldest: null, by_state: {} };
    const o = n(a.oldest);
    cur.c += a.c;
    cur.oldest = cur.oldest == null ? o : o == null ? cur.oldest : Math.min(cur.oldest, o);
    cur.by_state[a.state] = (cur.by_state[a.state] ?? 0) + a.c;
    bySurface.set(surface, cur);
  }
  for (const [surface, s] of bySurface) {
    kinds.push({ kind: `attention:${surface}`, surface: surface === 'not_routed' ? 'not yet routed (below every threshold — held)' : surface,
      open_count: s.c, oldest_open_age_ms: age(s.oldest), last_resolution_at: lastOf.get(surface) ?? null,
      unassigned_count: surface === 'unassigned' ? s.c : 0, by_state: s.by_state });
  }

  const req = Number.isFinite(opts.unassigned_limit) && (opts.unassigned_limit ?? 0) > 0 ? Math.floor(opts.unassigned_limit!) : UNASSIGNED_DEFAULT_LIMIT;
  const limit = Math.min(req, UNASSIGNED_MAX_LIMIT);   // if it was cut, unassigned_window.limit says so
  const cursor = parseCursor(opts.unassigned_cursor);
  const unassignedWhere = () => sql`org_id = ${org_id} AND consumer = 'unassigned' AND state = ANY(${[...OPEN_ATTENTION]})`;
  const un = await sql<Array<{ id: string; type: string; ref_kind: string; ref_id: string; first_seen: string; score: number }>>`
    SELECT id, type, ref_kind, ref_id, first_seen, score FROM attention_items
     WHERE ${unassignedWhere()}
       ${cursor ? sql`AND (first_seen, id) > (${cursor.first_seen}, ${cursor.id})` : sql``}
     ORDER BY first_seen ASC, id ASC LIMIT ${limit + 1}`;
  const [{ c: unassignedTotal } = { c: 0 }] = await sql<Array<{ c: number }>>`
    SELECT count(*)::int AS c FROM attention_items WHERE ${unassignedWhere()}`;
  const page = un.slice(0, limit);
  const last = page[page.length - 1];
  return {
    at: ts, kinds,
    unassigned: page.map(u => ({ id: u.id, type: u.type, ref_kind: u.ref_kind, ref_id: u.ref_id, first_seen: Number(u.first_seen), age_ms: Math.max(0, ts - Number(u.first_seen)), score: Number(u.score) })),
    unassigned_total: Number(unassignedTotal),
    unassigned_window: countedWindow(page.length, Number(unassignedTotal), limit, cursor ? 'oldest first, continuing after the cursor' : 'oldest first'),
    unassigned_next_cursor: un.length > limit && last ? `${Number(last.first_seen)}:${last.id}` : null,
  };
}
