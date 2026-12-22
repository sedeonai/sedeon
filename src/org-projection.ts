import { createHash } from 'node:crypto';
import type { DB } from './db.ts';
import { now } from './db.ts';

export const PROJECTION_KIND = 'decision_pattern';

/** Bump when the prompt or the validation rules change — it is mixed into source_hash and invalidates the cache of the old Builder. */
const BUILDER_VERSION = 'v2';

export type PatternKind =
  | 'decision_tendency'
  | 'repeated_failure'
  | 'preferred_evidence'
  | 'escalation_path'
  | 'planning_habit';

export interface OrgPattern {
  id?: string;
  kind: PatternKind;
  statement: string;
  support: string[];
  counter: string[];
}

/** Identity is the kind plus the set of grounds, not a sentence — it is derived on read, not stored, so with the same grounds the advice's pattern_ref still matches after a rebuild, and when the grounds change it is a different pattern. */
export function patternId(p: { kind: string; support: string[] }): string {
  const material = `${p.kind}\n${[...p.support].sort().join('|')}`;
  return `P-${createHash('sha256').update(material, 'utf8').digest('base64url').slice(0, 8)}`;
}

export interface OrgProjection {
  kind: string;
  patterns: OrgPattern[];
  case_count: number;
  window_days: number;
  window_from: number | null;
  window_to: number | null;
  model: string | null;
  built_at: number;
  source_hash: string;
}

/** Only this summary is sent to the external LLM — the raw text of precedents is not included. */
export interface ProjectionCase {
  ref: string;
  title: string;
  outcome: string;
  rationale: string | null;
  lessons: string[];
  failure_repetition: number;
  updated_at: number;
}

export interface CollectOpts {
  window_days?: number;
  max_cases?: number;
  now?: number;
}

// 365 days by default — precedents older than that are easily mixed with the current tendency because the leader or mission has changed.
const DEFAULT_WINDOW_DAYS = (() => {
  const v = Number(process.env['SEDEON_ORG_PROJECTION_WINDOW_DAYS']);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 365;
})();
const DEFAULT_MAX_CASES = (() => {
  const v = Number(process.env['SEDEON_ORG_PROJECTION_MAX_CASES']);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 40;
})();

/** Saying 'this organization always …' from fewer precedents than this is fabrication — an empty result is better. */
export const MIN_CASES = 3;
/** A single case is an anecdote, not a tendency. */
export const MIN_SUPPORT = 2;

export async function collectProjectionCases(
  sql: DB, org_id: string, opts: CollectOpts = {},
): Promise<{ cases: ProjectionCase[]; case_total_in_window: number; source_hash: string; window_days: number; window_from: number | null; window_to: number | null }> {
  const window_days = opts.window_days ?? DEFAULT_WINDOW_DAYS;
  const max_cases = opts.max_cases ?? DEFAULT_MAX_CASES;
  const since = (opts.now ?? now()) - window_days * 86_400_000;
  const rows = await sql<Array<{
    id: string; objective_ref: string | null; title: string; outcome: string; rationale: string | null;
    lessons: unknown; failure_repetition: number; updated_at: number;
  }>>`
    SELECT id, objective_ref, title, outcome, rationale, lessons, failure_repetition, updated_at
      FROM planning_cases
     WHERE org_id = ${org_id} AND updated_at >= ${since}
     ORDER BY updated_at DESC, id DESC
     LIMIT ${max_cases}`;
  const [{ n: inWindow } = { n: rows.length }] = rows.length < max_cases
    ? [{ n: rows.length }]   // under the cap, what was read is everything (saves a query)
    : await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM planning_cases WHERE org_id = ${org_id} AND updated_at >= ${since}`;
  const cases: ProjectionCase[] = rows.map(r => ({
    ref: r.objective_ref ?? `case:${r.id}`,
    title: r.title,
    outcome: r.outcome,
    rationale: r.rationale,
    lessons: Array.isArray(r.lessons) ? r.lessons as string[] : [],
    failure_repetition: Number(r.failure_repetition),
    updated_at: Number(r.updated_at),
  }));
  // Hash (id, updated_at) instead of content — relies on upsert raising updated_at when a precedent's content changes.
  const material = [
    `builder=${BUILDER_VERSION}`, `window=${window_days}`, `max=${max_cases}`,
    ...rows.map(r => `${r.id}:${r.updated_at}`).sort(),
  ].join('\n');
  const source_hash = createHash('sha256').update(material, 'utf8').digest('base64url').slice(0, 32);
  const stamps = cases.map(c => c.updated_at);
  return {
    cases, case_total_in_window: Number(inWindow), source_hash, window_days,
    window_from: stamps.length ? Math.min(...stamps) : null,
    window_to: stamps.length ? Math.max(...stamps) : null,
  };
}

// The code owns the output contract (parseProjection relies on this shape) — change the kind list together with PatternKind and KINDS.
const PROJECTION_PROTOCOL = [
  'OUTPUT CONTRACT (fixed):',
  'Output STRICT JSON only: {"patterns":[{"kind":"...","statement":"...","support":["REF",...],"counter":["REF",...]}]}.',
  `kind is one of: decision_tendency, repeated_failure, preferred_evidence, escalation_path, planning_habit.`,
  'statement: ONE sentence describing a RECURRING tendency of the organization.',
  `support: refs of the cases that back the statement. Cite at least ${MIN_SUPPORT} — a single case is an anecdote, not a tendency.`,
  // Counting a case that differs only in outcome as a counter-example skews the counter-example count (the consumer's confidence signal) — so judge by behaviour.
  'counter: refs of cases where the organization did the OPPOSITE of the statement.',
  'A case is NOT a counterexample just because its outcome differs — judge the BEHAVIOUR the statement describes, not the outcome.',
  'If no case shows the opposite behaviour, return an empty counter list.',
  // If an opposing case is emitted as a separate pattern with 1 ground instead of a counter-example, MIN_SUPPORT drops it and the counter-example is lost — so gather them as counter-examples.
  'Before you finish: for EVERY statement, scan all the other cases and put each one showing the opposite behaviour into that statement\'s counter list.',
  'Use ONLY the refs listed in the cases below, verbatim. Never invent a ref, a case, or a fact not present.',
  'Omit any tendency you cannot back with the given cases. Returning {"patterns":[]} is a valid, honest answer.',
  'You are describing observed decision behaviour, NOT judging it and NOT giving advice.',
].join('\n');

const PROJECTION_VIEW = [
  'You read an organization\'s decision case library (past objectives, their outcomes and lessons)',
  'and report how this organization tends to decide: what decisions it repeats, what failures it repeats,',
  'what evidence it trusts, where it escalates, and what planning habits it shows.',
  'These are inductive readings over a limited, recent sample — not truths about the organization.',
].join('\n');

export function buildProjectionPrompt(cases: ProjectionCase[], window_days: number, total?: number): { system: string; user: string } {
  const lines = cases.map(c => {
    const fr = c.failure_repetition > 1 ? ` (failed ${c.failure_repetition} times)` : '';
    const rat = c.rationale ? ` · rationale: ${c.rationale}` : '';
    const les = c.lessons.length ? ` · lessons: ${c.lessons.join('; ')}` : '';
    return `- [ref: ${c.ref}] [${c.outcome}${fr}] ${c.title}${rat}${les}`;
  });
  // The instruction 'in the same language as the precedents' alone is not followed by the model — detect Korean and instruct explicitly.
  const korean = /[가-힣]/.test(cases.map(c => `${c.title}${c.lessons.join('')}`).join(''));
  const user = [
    `Decision cases (most recent first, sampled from the last ${window_days} days, n=${cases.length}${total != null && total > cases.length ? ` of ${total} in that window — older ones were not read` : ''}):`,
    ...lines,
    korean ? '\nWrite every "statement" in Korean (the cases are Korean).' : '',
  ].filter(Boolean).join('\n');
  return { system: `${PROJECTION_VIEW}\n\n${PROJECTION_PROTOCOL}`, user };
}

const KINDS = new Set<string>([
  'decision_tendency', 'repeated_failure', 'preferred_evidence', 'escalation_path', 'planning_habit',
]);

/** Drops refs not in the input, and drops the whole pattern if the remaining grounds are under MIN_SUPPORT — a tendency only counts if the precedents it cites exist. */
export function parseProjection(content: string, allowedRefs: Iterable<string>): OrgPattern[] {
  const allowed = new Set(allowedRefs);
  const s = content.indexOf('{');
  const e = content.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error(`projection parse: no JSON object in output: ${content.slice(0, 200)}`);
  let obj: unknown;
  try { obj = JSON.parse(content.slice(s, e + 1)); }
  catch (err) { throw new Error(`projection parse: invalid JSON: ${(err as Error).message}`); }
  const raw = (obj as { patterns?: unknown })?.patterns;
  if (!Array.isArray(raw)) throw new Error('projection parse: patterns[] missing');
  const out: OrgPattern[] = [];
  for (const p of raw) {
    const r = p as { kind?: unknown; statement?: unknown; support?: unknown; counter?: unknown };
    if (typeof r?.statement !== 'string' || !r.statement.trim()) continue;
    const kind = typeof r.kind === 'string' && KINDS.has(r.kind) ? r.kind as PatternKind : 'decision_tendency';
    const refs = (v: unknown): string[] => Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === 'string').filter(x => allowed.has(x)))]
      : [];
    const support = refs(r.support);
    if (support.length < MIN_SUPPORT) continue;
    out.push({ kind, statement: r.statement.trim(), support, counter: refs(r.counter).filter(c => !support.includes(c)) });
  }
  // Keep only one reading for the same set of grounds — the one citing more counter-examples (the more honest one) wins.
  const byEvidence = new Map<string, OrgPattern>();
  for (const p of out) {
    const key = [...p.support].sort().join('|');
    const prev = byEvidence.get(key);
    if (!prev || p.counter.length > prev.counter.length) byEvidence.set(key, p);
  }
  return [...byEvidence.values()];
}

/** It is a cache, so overwriting is the update — no history is kept, and if deleted it can be rebuilt. */
export async function saveProjection(
  sql: DB, org_id: string,
  v: { patterns: OrgPattern[]; source_hash: string; case_count: number; window_days: number; window_from: number | null; window_to: number | null; model: string | null },
  ts: number = now(),
): Promise<void> {
  await sql`
    INSERT INTO org_projections (org_id, kind, source_hash, patterns, case_count, window_days, window_from, window_to, model, built_at)
    VALUES (${org_id}, ${PROJECTION_KIND}, ${v.source_hash}, ${sql.json(v.patterns as never)}, ${v.case_count},
            ${v.window_days}, ${v.window_from}, ${v.window_to}, ${v.model}, ${ts})
    ON CONFLICT (org_id, kind) DO UPDATE SET
      source_hash = EXCLUDED.source_hash, patterns = EXCLUDED.patterns, case_count = EXCLUDED.case_count,
      window_days = EXCLUDED.window_days, window_from = EXCLUDED.window_from, window_to = EXCLUDED.window_to,
      model = EXCLUDED.model, built_at = EXCLUDED.built_at`;
}

export interface ProjectionRead {
  projection: OrgProjection | null;
  stale: boolean;
  source_hash: string;
  case_count: number;
  /** If larger than case_count, the sample is the latest case_count precedents within the window. */
  case_total_in_window: number;
  reason?: 'insufficient_cases' | 'not_built';
  withheld?: { built_at: number; case_count: number; window_days: number };
}

/** Called on the request path, so it does not call the LLM — when the source hash changes it only reports stale. */
export async function getProjection(sql: DB, org_id: string, opts: CollectOpts = {}): Promise<ProjectionRead> {
  const snap = await collectProjectionCases(sql, org_id, opts);
  const [row] = await sql<Array<{
    source_hash: string; patterns: unknown; case_count: number; window_days: number;
    window_from: number | null; window_to: number | null; model: string | null; built_at: number;
  }>>`SELECT source_hash, patterns, case_count, window_days, window_from, window_to, model, built_at
        FROM org_projections WHERE org_id = ${org_id} AND kind = ${PROJECTION_KIND}`;
  const enough = snap.cases.length >= MIN_CASES;
  const counts = { source_hash: snap.source_hash, case_count: snap.cases.length, case_total_in_window: snap.case_total_in_window };
  if (!row) {
    return { projection: null, stale: enough, ...counts, reason: enough ? 'not_built' : 'insufficient_cases' };
  }
  // If precedents are below the lower bound, do not hand out the old cache as if it were a current read.
  // Do not mark it stale either — the server queues a rebuild when stale, but with too few precedents it cannot be built.
  if (!enough) {
    return { projection: null, stale: false, ...counts, reason: 'insufficient_cases',
      withheld: { built_at: Number(row.built_at), case_count: Number(row.case_count), window_days: Number(row.window_days) } };
  }
  const projection: OrgProjection = {
    kind: PROJECTION_KIND,
    patterns: (Array.isArray(row.patterns) ? row.patterns as OrgPattern[] : []).map(p => ({ ...p, id: patternId(p) })),
    case_count: Number(row.case_count), window_days: Number(row.window_days),
    window_from: row.window_from == null ? null : Number(row.window_from),
    window_to: row.window_to == null ? null : Number(row.window_to),
    model: row.model, built_at: Number(row.built_at), source_hash: row.source_hash,
  };
  return { projection, stale: row.source_hash !== snap.source_hash, ...counts };
}

export async function buildProjection(
  sql: DB, org_id: string,
  ask: (p: { system: string; user: string }) => Promise<{ content: string; model?: string }>,
  opts: CollectOpts = {},
): Promise<{ built: boolean; patterns: OrgPattern[]; case_count: number; reason?: 'insufficient_cases' }> {
  const snap = await collectProjectionCases(sql, org_id, opts);
  if (snap.cases.length < MIN_CASES) {
    return { built: false, patterns: [], case_count: snap.cases.length, reason: 'insufficient_cases' };
  }
  const prompt = buildProjectionPrompt(snap.cases, snap.window_days, snap.case_total_in_window);
  const res = await ask(prompt);
  const patterns = parseProjection(res.content, snap.cases.map(c => c.ref));
  await saveProjection(sql, org_id, {
    patterns, source_hash: snap.source_hash, case_count: snap.cases.length,
    window_days: snap.window_days, window_from: snap.window_from, window_to: snap.window_to,
    model: res.model ?? null,
  }, opts.now ?? now());
  return { built: true, patterns, case_count: snap.cases.length };
}
