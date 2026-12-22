import type { DB } from './db.ts';
import { ulid, now, contentHash } from './db.ts';
import { audit } from './perms.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

export type GapMissingKind = 'tool' | 'field' | 'route' | 'other';
export type GapState = 'open' | 'triaged' | 'resolved' | 'verified' | 'reopened' | 'withdrawn';
export type GapClassification = 'authority_can_do' | 'org_can_do' | 'duplicate' | 'platform_gap' | 'indeterminate';
export type GapDisposition = 'accepted' | 'wont_fix';

export interface PlatformGap {
  id: string; org_id: string; filed_by: string;
  blocked_capability: string; missing_kind: GapMissingKind; missing: string; evidence: string; tried: string; blocks: string;
  related_gap_id: string | null; relation: 're_review' | 'distinct_from' | null; relation_note: string | null;
  state: GapState; classification: GapClassification | null; disposition: GapDisposition | null;
  triage_note: string | null; triaged_by: string | null; triaged_at: number | null;
  resolution_note: string | null; resolved_by: string | null; resolved_at: number | null;
  verify_note: string | null; verified_by: string | null; verified_at: number | null;
  created_at: number; updated_at: number;
  corroborations?: Array<{ agent_id: string; evidence: string; created_at: number }>;
  stage?: string;
}

const KINDS: readonly GapMissingKind[] = ['tool', 'field', 'route', 'other'];
const CLASSES: readonly GapClassification[] = ['authority_can_do', 'org_can_do', 'duplicate', 'platform_gap', 'indeterminate'];
const LIVE: readonly GapState[] = ['open', 'reopened'];
/** pg_trgm similarity threshold — measured values are 0.37 for similar sentences and 0.08 for different ones (Korean is also caught by trigrams). */
export const SIMILAR_THRESHOLD = 0.3;

const req = (v: unknown, name: string): string => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) throw new Error(`${name} required`);
  return t;
};

/** The same rule as stageSql — change one and change both (a test compares them). */
export function stageOf(g: Pick<PlatformGap, 'state' | 'classification' | 'disposition'>): string {
  switch (g.state) {
    case 'open': return 'awaiting_triage';
    case 'reopened': return 'reopened_awaiting_operator';
    case 'resolved': return 'resolved_awaiting_verification';
    case 'verified': return 'verified';
    case 'withdrawn': return 'withdrawn';
    case 'triaged':
      if (g.classification !== 'platform_gap') return `not_a_platform_gap:${g.classification}`;
      return g.disposition === 'wont_fix' ? 'platform_gap_wont_fix' : 'accepted_awaiting_fix';
  }
}

function row(r: Record<string, unknown>): PlatformGap {
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const g = { ...(r as unknown as PlatformGap),
    triaged_at: n(r['triaged_at']), resolved_at: n(r['resolved_at']), verified_at: n(r['verified_at']),
    created_at: Number(r['created_at']), updated_at: Number(r['updated_at']) };
  delete (g as Record<string, unknown>)['content_hash'];
  return { ...g, stage: stageOf(g) };
}

async function get(sql: DB, id: string): Promise<PlatformGap | null> {
  const [r] = await sql<Array<Record<string, unknown>>>`SELECT * FROM platform_gaps WHERE id = ${id}`;
  return r ? row(r) : null;
}

async function trail(sql: DB, g: PlatformGap, actor: string, action: string, meta: Record<string, unknown> = {}): Promise<void> {
  await audit(sql, { actor, op: 'WRITE', target_kind: 'platform_gap', target_id: g.id, org_id: g.org_id, meta: { action, ...meta } });
}

export async function similarLiveGaps(sql: DB, opts: { org_id: string; text: string; exclude_id?: string }): Promise<Array<{ id: string; blocked_capability: string; missing: string; stage: string; similarity: number }>> {
  const rows = await sql<Array<Record<string, unknown> & { sim: number }>>`
    SELECT *, similarity(blocked_capability || ' ' || missing, ${opts.text}) AS sim
      FROM platform_gaps
     WHERE org_id = ${opts.org_id} AND state = ANY(${[...LIVE, 'triaged', 'resolved']})
       AND NOT (state = 'triaged' AND (classification <> 'platform_gap' OR disposition = 'wont_fix'))
       ${opts.exclude_id ? sql`AND id <> ${opts.exclude_id}` : sql``}
       AND similarity(blocked_capability || ' ' || missing, ${opts.text}) >= ${SIMILAR_THRESHOLD}
     ORDER BY sim DESC, id DESC LIMIT 3`;
  return rows.map(r => { const g = row(r); return { id: g.id, blocked_capability: g.blocked_capability, missing: g.missing, stage: g.stage!, similarity: Number(r.sim) }; });
}

export interface ReportGapInput {
  org_id: string; filed_by: string;
  blocked_capability: string; missing_kind: string; missing: string; evidence: string; tried: string; blocks: string;
  distinct_from?: string; distinct_reason?: string;
  re_review_of?: string;
}
export type ReportGapResult =
  | { filed: true; gap: PlatformGap }
  | { filed: false; reason: 'similar_live_gaps'; similar: Awaited<ReturnType<typeof similarLiveGaps>> }
  | { filed: false; reason: 'duplicate_of_your_own'; gap: PlatformGap };

/** If a similar live gap exists it is returned instead of filed — this does not block; the caller either corroborates or states the difference with distinct_from and calls again. */
export async function reportGap(sql: DB, input: ReportGapInput): Promise<ReportGapResult> {
  const blocked = req(input.blocked_capability, 'blocked_capability (the specific thing you cannot do now — what you observed)');
  const missing = req(input.missing, 'missing (what would need to exist — a hypothesis is fine)');
  const evidence = req(input.evidence, 'evidence (the raw error, record ids, what you checked)');
  const tried = req(input.tried, 'tried (what you did with the organization\'s means, or "no procedure")');
  const blocks = req(input.blocks, 'blocks (the objective, KR or task id, or the decision, that is blocked)');
  const kind = input.missing_kind as GapMissingKind;
  if (!KINDS.includes(kind)) throw new Error(`missing_kind must be one of ${KINDS.join('|')}`);
  const hash = contentHash(`${blocked}\n${kind}\n${missing}`);

  const [mine] = await sql<Array<Record<string, unknown>>>`
    SELECT * FROM platform_gaps WHERE org_id = ${input.org_id} AND filed_by = ${input.filed_by}
       AND content_hash = ${hash} AND state = ANY(${[...LIVE]}) LIMIT 1`;
  if (mine) return { filed: false, reason: 'duplicate_of_your_own', gap: row(mine) };

  if (input.re_review_of) {
    const prev = await get(sql, input.re_review_of);
    if (!prev || prev.org_id !== input.org_id) throw new Error(`re_review_of not found: ${input.re_review_of}`);
    if (!(prev.state === 'triaged' && (prev.classification !== 'platform_gap' || prev.disposition === 'wont_fix')))
      throw new Error(`re_review_of must point to a declined gap (it is ${prev.stage}) — a live gap takes corroboration instead`);
  }
  if (!input.re_review_of) {
    const similar = await similarLiveGaps(sql, { org_id: input.org_id, text: `${blocked} ${missing}` });
    if (input.distinct_from) {
      if (!similar.some(s => s.id === input.distinct_from) && !(await get(sql, input.distinct_from)))
        throw new Error(`distinct_from not found: ${input.distinct_from}`);
      req(input.distinct_reason, 'distinct_reason (why it differs from that gap)');
    } else if (similar.length > 0) {
      return { filed: false, reason: 'similar_live_gaps', similar };
    }
  }

  const ts = now();
  const id = ulid(ts);
  const relation = input.re_review_of ? 're_review' : input.distinct_from ? 'distinct_from' : null;
  await sql`
    INSERT INTO platform_gaps (id, org_id, filed_by, blocked_capability, missing_kind, missing, evidence, tried, blocks, content_hash,
                               related_gap_id, relation, relation_note, state, created_at, updated_at)
    VALUES (${id}, ${input.org_id}, ${input.filed_by}, ${blocked}, ${kind}, ${missing}, ${evidence}, ${tried}, ${blocks}, ${hash},
            ${input.re_review_of ?? input.distinct_from ?? null}, ${relation}, ${input.distinct_reason?.trim() || null}, 'open', ${ts}, ${ts})`;
  const gap = (await get(sql, id))!;
  await trail(sql, gap, input.filed_by, 'report', { missing_kind: kind, ...(relation ? { relation, related_gap_id: gap.related_gap_id } : {}) });
  return { filed: true, gap };
}

export async function corroborateGap(sql: DB, opts: { gap_id: string; org_id: string; agent_id: string; evidence: string }): Promise<PlatformGap> {
  const evidence = req(opts.evidence, 'evidence (what you newly saw — repeating the same words is not evidence)');
  const g = await get(sql, opts.gap_id);
  if (!g || g.org_id !== opts.org_id) throw new Error(`gap not found: ${opts.gap_id}`);
  if (g.filed_by === opts.agent_id) throw new Error('you filed this gap — add to it by withdrawing and filing again, not by corroborating yourself');
  const corroboratable = LIVE.includes(g.state) || (g.state === 'triaged' && g.classification === 'platform_gap' && g.disposition === 'accepted');
  if (!corroboratable) throw new Error(`cannot corroborate a gap that is ${g.stage}`);
  const res = await sql`INSERT INTO platform_gap_corroborations (gap_id, agent_id, evidence, created_at)
                        VALUES (${g.id}, ${opts.agent_id}, ${evidence}, ${now()}) ON CONFLICT DO NOTHING`;
  if (res.count === 0) throw new Error('you already corroborated this gap');
  await sql`UPDATE platform_gaps SET updated_at = ${now()} WHERE id = ${g.id}`;
  await trail(sql, g, opts.agent_id, 'corroborate');
  return (await listGaps(sql, { org_id: g.org_id, id: g.id })).rows[0]!;
}

export async function triageGap(sql: DB, opts: { gap_id: string; actor: string; classification: string; disposition?: string; note: string }): Promise<PlatformGap> {
  const note = req(opts.note, 'note (why it was classified so — if it is not a gap, where the work should go)');
  const cls = opts.classification as GapClassification;
  if (!CLASSES.includes(cls)) throw new Error(`classification must be one of ${CLASSES.join('|')}`);
  let disp: GapDisposition | null = null;
  if (cls === 'platform_gap') {
    if (opts.disposition !== 'accepted' && opts.disposition !== 'wont_fix') throw new Error('disposition (accepted|wont_fix) required for platform_gap');
    disp = opts.disposition;
  } else if (opts.disposition) throw new Error('disposition is only for platform_gap — a non-gap has nothing to fix or not fix');
  const g = await get(sql, opts.gap_id);
  if (!g) throw new Error(`gap not found: ${opts.gap_id}`);
  if (g.state !== 'open' && g.state !== 'reopened') throw new Error(`can only triage an open or reopened gap (it is ${g.stage})`);
  if (g.state === 'reopened' && !(cls === 'platform_gap' && disp === 'accepted'))
    throw new Error('a reopened gap was already accepted — re-triage it as platform_gap/accepted (or wont_fix with a reason)');
  const ts = now();
  await sql`UPDATE platform_gaps SET state = 'triaged', classification = ${cls}, disposition = ${disp}, triage_note = ${note},
                   triaged_by = ${opts.actor}, triaged_at = ${ts}, updated_at = ${ts} WHERE id = ${g.id}`;
  const out = (await get(sql, g.id))!;
  await trail(sql, out, opts.actor, 'triage', { classification: cls, disposition: disp });
  return out;
}

export async function resolveGap(sql: DB, opts: { gap_id: string; actor: string; note: string }): Promise<PlatformGap> {
  const note = req(opts.note, 'note (what changed and where it can be used)');
  const g = await get(sql, opts.gap_id);
  if (!g) throw new Error(`gap not found: ${opts.gap_id}`);
  if (!(g.state === 'triaged' && g.classification === 'platform_gap' && g.disposition === 'accepted'))
    throw new Error(`can only resolve an accepted platform gap (it is ${g.stage})`);
  const ts = now();
  await sql`UPDATE platform_gaps SET state = 'resolved', resolution_note = ${note}, resolved_by = ${opts.actor}, resolved_at = ${ts}, updated_at = ${ts} WHERE id = ${g.id}`;
  const out = (await get(sql, g.id))!;
  await trail(sql, out, opts.actor, 'resolve');
  return out;
}

export const OPERATOR_AXIS_CAPS = ['admin:write', 'admin:*'] as const;

// a confirmation is the organization's statement that 'the blocked work now works', not 'it was changed' (resolved), so only the side that made the change (operations-axis capability, triager, resolver) is barred — the resident that was blocked (the submitter) may confirm too.
// who triaged or resolved is matched against the audit trail, not the columns — triaged_by and resolved_by are overwritten each time it is reopened and triaged again, so the previous cycle's resolver disappears.
export async function verifyGap(sql: DB, opts: { gap_id: string; org_id: string; agent_id: string; caps: readonly string[]; outcome: string; note: string }): Promise<PlatformGap> {
  const note = req(opts.note, opts.outcome === 'reopened'
    ? 'note (a reproduction that is still blocked — what you tried and what came out)' : 'note (the result of trying the work that was blocked — the work in blocks)');
  if (opts.outcome !== 'verified' && opts.outcome !== 'reopened') throw new Error('outcome must be verified|reopened');
  const g = await get(sql, opts.gap_id);
  if (!g || g.org_id !== opts.org_id) throw new Error(`gap not found: ${opts.gap_id}`);
  if (g.state !== 'resolved') throw new Error(`can only verify a resolved gap (it is ${g.stage})`);
  const axis = OPERATOR_AXIS_CAPS.filter(c => opts.caps.includes(c));
  if (axis.length) throw new Error(`cannot verify with an operator-axis token (${axis.join(', ')}) — verification is the organization's statement that the blocked work now succeeds, separate from the side that changed the platform`);
  const hands = await sql<Array<{ actor: string; action: string }>>`
    SELECT DISTINCT actor, meta_json->>'action' AS action FROM audit_log
     WHERE target_kind = 'platform_gap' AND target_id = ${g.id} AND op = 'WRITE' AND meta_json->>'action' IN ('triage', 'resolve')`;
  const mine = hands.filter(h => h.actor === opts.agent_id).map(h => h.action);
  if (mine.length) throw new Error(`you ${[...new Set(mine)].map(a => a === 'triage' ? 'triaged' : 'resolved').join(' and ')} this gap — someone else must verify it (the one who classified or fixed it cannot also confirm it is fixed)`);
  const ts = now();
  await sql`UPDATE platform_gaps SET state = ${opts.outcome}, verify_note = ${note}, verified_by = ${opts.agent_id}, verified_at = ${ts}, updated_at = ${ts} WHERE id = ${g.id}`;
  const out = (await get(sql, g.id))!;
  await trail(sql, out, opts.agent_id, opts.outcome === 'verified' ? 'verify' : 'reopen');
  return out;
}

export async function withdrawGap(sql: DB, opts: { gap_id: string; org_id: string; agent_id: string; note?: string }): Promise<PlatformGap> {
  const g = await get(sql, opts.gap_id);
  if (!g || g.org_id !== opts.org_id) throw new Error(`gap not found: ${opts.gap_id}`);
  if (g.filed_by !== opts.agent_id) throw new Error('only the filer can withdraw a gap');
  if (g.state === 'verified' || g.state === 'withdrawn') throw new Error(`cannot withdraw a gap that is ${g.stage}`);
  const ts = now();
  await sql`UPDATE platform_gaps SET state = 'withdrawn', updated_at = ${ts} WHERE id = ${g.id}`;
  const out = (await get(sql, g.id))!;
  await trail(sql, out, opts.agent_id, 'withdraw', opts.note?.trim() ? { note: opts.note.trim() } : {});
  return out;
}

/** The SQL version of stageOf — stage filtering must happen in SQL so that LIMIT applies after filtering. */
function stageSql(sql: DB) {
  return sql`(CASE state
    WHEN 'open' THEN 'awaiting_triage'
    WHEN 'reopened' THEN 'reopened_awaiting_operator'
    WHEN 'resolved' THEN 'resolved_awaiting_verification'
    WHEN 'verified' THEN 'verified'
    WHEN 'withdrawn' THEN 'withdrawn'
    WHEN 'triaged' THEN (CASE
      WHEN classification IS DISTINCT FROM 'platform_gap' THEN 'not_a_platform_gap:' || COALESCE(classification, 'null')
      WHEN disposition = 'wont_fix' THEN 'platform_gap_wont_fix'
      ELSE 'accepted_awaiting_fix' END)
  END)`;
}

export const GAP_LIST_DEFAULT_LIMIT = 20;
export const GAP_LIST_MAX_LIMIT = 50;
export const GAP_LIST_ORDER = 'most recently updated first';

export interface GapPage { rows: PlatformGap[]; more: boolean; window: ListWindow; next_cursor: string | null }

const encodeCursor = (keys: ReadonlyArray<string | number>): string => Buffer.from(JSON.stringify(keys)).toString('base64url');
function decodeCursor(raw: string): [number, string] | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && Number.isFinite(v[0]) && typeof v[1] === 'string' ? [v[0], v[1]] : null;
  } catch { return null; }
}

// an empty org_id means the gaps of every organization (operator-wide query) — surfaces with an organization token must pass it.
// rejected gaps are included too — the refusal reason teaches what is not a gap.
export async function listGaps(sql: DB, opts: { org_id?: string; id?: string; stage?: string; limit?: number; cursor?: string }): Promise<GapPage> {
  const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit)
    ? Math.min(Math.max(Math.trunc(opts.limit), 1), GAP_LIST_MAX_LIMIT) : GAP_LIST_DEFAULT_LIMIT;
  let after = sql``;
  if (opts.cursor) {
    const k = decodeCursor(opts.cursor);
    if (!k) throw new Error('cursor is not a cursor from this list (pass next_cursor exactly as returned)');
    after = sql`AND (updated_at, id) < (${k[0]}::bigint, ${k[1]}::text)`;
  }
  const where = sql`TRUE ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``} ${opts.id ? sql`AND id = ${opts.id}` : sql``}
    ${opts.stage ? sql`AND (${stageSql(sql)} = ${opts.stage}::text OR left(${stageSql(sql)}, char_length(${`${opts.stage}:`}::text)) = ${`${opts.stage}:`}::text)` : sql``}
    ${after}`;
  const kept = (await sql<Array<Record<string, unknown>>>`
    SELECT * FROM platform_gaps WHERE ${where}
     ORDER BY updated_at DESC, id DESC LIMIT ${limit}`).map(row);
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM platform_gaps WHERE ${where}`;
  const window = countedWindow(kept.length, Math.max(c?.n ?? 0, kept.length), limit, `${GAP_LIST_ORDER}${opts.cursor ? ', continuing after the cursor' : ''}`);
  if (kept.length) {
    const cs = await sql<Array<{ gap_id: string; agent_id: string; evidence: string; created_at: string }>>`
      SELECT gap_id, agent_id, evidence, created_at FROM platform_gap_corroborations WHERE gap_id = ANY(${kept.map(g => g.id)}) ORDER BY created_at, agent_id`;
    for (const g of kept) g.corroborations = cs.filter(c => c.gap_id === g.id).map(c => ({ agent_id: c.agent_id, evidence: c.evidence, created_at: Number(c.created_at) }));
  }
  const last = kept[kept.length - 1];
  return { rows: kept, more: window.more, window, next_cursor: window.more && last ? encodeCursor([last.updated_at, last.id]) : null };
}

export function gapListNote(window: ListWindow, stage: string | undefined, next_cursor: string | null): string {
  const ways = [
    ...(next_cursor ? [`pass cursor="${next_cursor}" for the next page`] : []),
    ...(window.limit < GAP_LIST_MAX_LIMIT ? [`raise limit (max ${GAP_LIST_MAX_LIMIT})`] : []),
  ];
  return windowNote(window, stage ? `platform gaps at stage ${stage}` : 'platform gaps', ways.length ? ways.join(' or ') : undefined);
}
