import type { DB } from './db.ts';
import { ulid, now, inTx } from './db.ts';
import { getKRsWithProgress, OFF_TRACK_PROGRESS, getPrimaryOwner, computeProgress, getMetricValuesAt, parseEndDate, type KRDirection } from './okr.ts';
import { countedWindow, type ListWindow } from './list-window.ts';
import { getObjectiveCost, type CostVector } from './budget.ts';
import { resolveResponsibleAuthority, getOrgNode, getAgentNodes } from './org-node.ts';

export type ObjectiveOutcome = 'achieved' | 'partial' | 'missed' | 'unmeasured';
export type ReviewValidation = 'pending' | 'validated' | 'needs_replan';

export interface OutcomeDetail {
  avg_progress: number | null;
  kr_total: number;
  measurable: number;
  achieved: number; partial: number; missed: number; unmeasured: number;
  /** The counts above count only active KRs — if a losing KR is retired before the deadline, an active-only count can become 'achieved', so the result recounted with retired KRs included is kept separately. */
  in_force?: InForceOutcome;
}

export type InForceOutcome = Omit<OutcomeDetail, 'in_force'> & {
  outcome: ObjectiveOutcome;
  retired_counted: number;
  retired_replaced_by_active: number;
};

export function computeObjectiveOutcome(progresses: Array<number | null>): { outcome: ObjectiveOutcome; detail: OutcomeDetail } {
  let achieved = 0, partial = 0, missed = 0, unmeasured = 0;
  const measured: number[] = [];
  for (const p of progresses) {
    if (p == null) { unmeasured++; continue; }
    measured.push(p);
    if (p >= 1) achieved++;
    else if (p < OFF_TRACK_PROGRESS) missed++;
    else partial++;
  }
  const measurable = measured.length;
  const detail: OutcomeDetail = {
    avg_progress: measurable ? measured.reduce((a, b) => a + b, 0) / measurable : null,
    kr_total: progresses.length, measurable, achieved, partial, missed, unmeasured,
  };
  let outcome: ObjectiveOutcome;
  if (measurable === 0) outcome = 'unmeasured';
  else if (achieved === measurable) outcome = 'achieved';
  else if (missed === measurable) outcome = 'missed';
  else outcome = 'partial';
  return { outcome, detail };
}

// judged_outcome is the Authority's verdict and outcome is the system's measurement — the grounds differ, so 'unmeasured' and 'satisfied' can appear together; they are not merged into one value.
export type JudgedOutcome = 'satisfied' | 'not_satisfied' | 'mixed' | 'unjudged';
export interface JudgedDetail {
  satisfied: number; not_satisfied: number; unknown: number; by_basis: Record<string, number>;
  retired_included?: number; retired_unjudged?: number;
}
/** If even one active KR is not yet judged, it is unjudged — a retired KR is counted only when it has a verdict (requiring a verdict of finished KRs too would never reach a conclusion). */
export function computeJudgedOutcome(krs: Array<{ outcome_state: string; outcome_basis: string | null; review_status?: string }>): { judged_outcome: JudgedOutcome; judged: JudgedDetail } {
  const d: JudgedDetail = { satisfied: 0, not_satisfied: 0, unknown: 0, by_basis: {} };
  let considered = 0, retiredIncluded = 0, retiredUnjudged = 0;
  for (const k of krs) {
    const retired = k.review_status === 'retired';
    if (k.outcome_state !== 'satisfied' && k.outcome_state !== 'not_satisfied') {
      if (retired) { retiredUnjudged++; continue; }
      d.unknown++; considered++; continue;
    }
    if (k.outcome_state === 'satisfied') d.satisfied++; else d.not_satisfied++;
    considered++;
    if (retired) retiredIncluded++;
    const b = k.outcome_basis ?? 'unspecified';
    d.by_basis[b] = (d.by_basis[b] ?? 0) + 1;
  }
  if (retiredIncluded) d.retired_included = retiredIncluded;
  if (retiredUnjudged) d.retired_unjudged = retiredUnjudged;
  const judged_outcome: JudgedOutcome = considered === 0 || d.unknown > 0 ? 'unjudged'
    : d.not_satisfied === 0 ? 'satisfied' : d.satisfied === 0 ? 'not_satisfied' : 'mixed';
  return { judged_outcome, judged: d };
}

/** A retired KR with no retired_at cannot be known to have been in force or until when, so it is not counted as a KR that was in force. */
const inForceKR = (sql: DB) => sql`(review_status = 'active' OR (review_status = 'retired' AND retired_at IS NOT NULL))`;

async function judgedFor(sql: DB, org_id: string, objective_id: string) {
  // Must be the same set as the KRs computeObjectiveBrief carries (active + retired KRs with retired_at) — if different, the verdict and the measurement count different KRs.
  const rows = await sql<Array<{ outcome_state: string; outcome_basis: string | null; review_status: string }>>`
    SELECT outcome_state, outcome_basis, review_status FROM key_results
     WHERE org_id = ${org_id} AND objective_id = ${objective_id} AND ${inForceKR(sql)}`;
  return computeJudgedOutcome(rows);
}

export type Coverage = 'direct' | 'indirect' | 'none';
export interface CoverageEntry {
  dimension: 'kr' | 'cost' | 'execution' | 'meetings' | 'incidents' | 'external';
  coverage: Coverage;
  note: string;
}
/** brief.krs also includes retired KRs (active if review_status is absent). The progress of a retired KR is its value at retirement, not now. */
export interface BriefKR {
  description: string; progress: number | null; status: string;
  kr_id?: string; review_status?: 'active' | 'retired';
  retired_at?: number; retire_reason?: string | null; superseded_by?: string | null;
}
export interface ObjectiveBrief {
  observed: {
    krs: BriefKR[];
    retired_untracked?: number;
    actions: { total: number; verified: number; failed: number };
    action_items: { total: number; done: number; abandoned: number };
    tasks: { total: number; done: number; submitted: number };
    meetings: { total: number; closed: number };
    cost: CostVector;
    steward_reviews: number;
    kr_mix: { committed: number; aspirational: number; learning: number; no_committed: boolean };
  };
  coverage: CoverageEntry[];
}

export interface Raci {
  owner_node_id: string; owner_label: string | null;
  responsible_node_id: string; responsible_label: string | null;
  separated: boolean;
}

export interface ObjectiveReview {
  id: string; org_id: string; objective_id: string;
  outcome: ObjectiveOutcome; outcome_detail: OutcomeDetail;
  brief: ObjectiveBrief | null;
  raci: Raci | null;
  explanation: string | null; lessons: string[]; authored_by: string | null;
  validation: ReviewValidation; validated_by: string | null; validated_at: number | null;
  validation_note: string | null;
  round: number;
  prior_review_id: string | null;
  /** Even if overturned, validation stays 'validated' — whether it is a valid confirmation also depends on reversal being null. */
  reversal: { at: number; by: string | null; reason: string } | null;
  judged_outcome: JudgedOutcome | null;
  created_at: number; updated_at: number;
}

export async function resolveObjectiveRaci(sql: DB, objective_id: string): Promise<Raci | null> {
  const owner = await getPrimaryOwner(sql, objective_id);
  if (!owner) return null;
  const { node_id: responsible, is_self } = await resolveResponsibleAuthority(sql, owner);
  const ownerNode = await getOrgNode(sql, owner);
  const respNode = is_self ? ownerNode : await getOrgNode(sql, responsible);
  return {
    owner_node_id: owner, owner_label: ownerNode?.label ?? null,
    responsible_node_id: responsible, responsible_label: respNode?.label ?? null,
    separated: !is_self,
  };
}

function mapReview(r: {
  id: string; org_id: string; objective_id: string; outcome: string; outcome_detail: unknown; brief: unknown;
  explanation: string | null; lessons: unknown; authored_by: string | null;
  validation: string; validated_by: string | null; validated_at: string | number | null;
  validation_note?: string | null; round?: number | null; prior_review_id?: string | null;
  reversed_at?: string | number | null; reversed_by?: string | null; reversal_reason?: string | null;
  judged_outcome?: string | null;
  created_at: string | number; updated_at: string | number;
}): ObjectiveReview {
  const brief = r.brief && typeof r.brief === 'object' && 'coverage' in (r.brief as object)
    ? r.brief as ObjectiveBrief : null;
  return {
    id: r.id, org_id: r.org_id, objective_id: r.objective_id,
    outcome: r.outcome as ObjectiveOutcome, outcome_detail: (r.outcome_detail ?? {}) as OutcomeDetail, brief,
    raci: null,
    explanation: r.explanation, lessons: Array.isArray(r.lessons) ? r.lessons as string[] : [],
    authored_by: r.authored_by, validation: r.validation as ReviewValidation,
    validated_by: r.validated_by, validated_at: r.validated_at == null ? null : Number(r.validated_at),
    validation_note: r.validation_note ?? null, round: Number(r.round ?? 1), prior_review_id: r.prior_review_id ?? null,
    reversal: r.reversed_at == null ? null : { at: Number(r.reversed_at), by: r.reversed_by ?? null, reason: r.reversal_reason ?? '' },
    judged_outcome: (r.judged_outcome ?? null) as JudgedOutcome | null,
    created_at: Number(r.created_at), updated_at: Number(r.updated_at),
  };
}

export async function computeObjectiveBrief(
  sql: DB, org_id: string, objective_id: string,
): Promise<ObjectiveBrief> {
  const krs = (await getKRsWithProgress(sql, org_id)).filter(k => k.objective_id === objective_id);
  // getKRsWithProgress gives only active KRs (preamble · attention rely on that definition) — retired KRs are read separately and carried with their value at retirement.
  const retiredRows = await sql<Array<{ id: string; description: string; status: string; metric_id: string | null;
    target: number | null; direction: KRDirection | null; baseline: number | null;
    retired_at: string | number | null; retire_reason: string | null; superseded_by: string | null }>>`
    SELECT id, description, status, metric_id, target, direction, baseline, retired_at, retire_reason, superseded_by
      FROM key_results
     WHERE org_id = ${org_id} AND objective_id = ${objective_id} AND review_status = 'retired'
     ORDER BY created_at, id`;
  const retiredKRs: BriefKR[] = [];
  for (const r of retiredRows.filter(x => x.retired_at != null)) {
    const at = Number(r.retired_at);
    const obs = r.metric_id ? await getMetricValuesAt(sql, r.metric_id, [at]) : [];
    const value = obs.length ? obs[obs.length - 1]!.value : null;
    retiredKRs.push({
      description: r.description, status: r.status, kr_id: r.id, review_status: 'retired',
      progress: computeProgress((r.direction ?? 'increase') as KRDirection, value,
        r.target == null ? null : Number(r.target), r.baseline == null ? null : Number(r.baseline)),
      retired_at: at, retire_reason: r.retire_reason, superseded_by: r.superseded_by,
    });
  }
  const retiredUntracked = retiredRows.length - retiredKRs.length;

  const [aRow] = await sql<Array<{ total: string; verified: string; failed: string }>>`
    SELECT count(*) AS total,
           count(*) FILTER (WHERE status = 'verified') AS verified,
           count(*) FILTER (WHERE status = 'failed')   AS failed
      FROM actions WHERE org_id = ${org_id} AND objective_id = ${objective_id}`;
  const [aiRow] = await sql<Array<{ total: string; done: string; abandoned: string }>>`
    SELECT count(*) AS total,
           count(*) FILTER (WHERE status = 'done')      AS done,
           count(*) FILTER (WHERE status = 'abandoned') AS abandoned
      FROM action_items WHERE objective_id = ${objective_id}`;
  // submitted is not put in done — if output awaiting an acceptance verdict were counted as finished work, the retrospective would read a result nobody reviewed as an achievement.
  const [tRow] = await sql<Array<{ total: string; done: string; submitted: string }>>`
    SELECT count(*) AS total, count(*) FILTER (WHERE status = 'done') AS done,
           count(*) FILTER (WHERE status = 'submitted') AS submitted
      FROM execution_tasks WHERE objective_id = ${objective_id}`;
  // Meetings linked through spawned_from are counted too — a derived meeting that did not inherit the objective FK is invisible to the FK, so if there is such a meeting coverage is lowered to indirect.
  const [mRow] = await sql<Array<{ total: string; closed: string; reachable: string; fk_missing: string }>>`
    WITH RECURSIVE rooted AS (
      SELECT id, state, primary_objective_id FROM meetings WHERE primary_objective_id = ${objective_id}
      UNION
      SELECT m.id, m.state, m.primary_objective_id
        FROM meetings m JOIN rooted r ON m.spawned_from = r.id
    )
    SELECT count(*) FILTER (WHERE primary_objective_id = ${objective_id}) AS total,
           count(*) FILTER (WHERE primary_objective_id = ${objective_id}
                              AND state IN ('adjourned','closed')) AS closed,
           count(*) AS reachable,
           count(*) FILTER (WHERE primary_objective_id IS DISTINCT FROM ${objective_id}) AS fk_missing
      FROM rooted`;
  const [srRow] = await sql<Array<{ total: string }>>`
    SELECT count(*) AS total FROM planning_reviews
     WHERE org_id = ${org_id} AND target_kind = 'objective' AND target_id = ${objective_id}`;
  const cost = await getObjectiveCost(sql, objective_id);

  const N = (v: string | undefined) => Number(v ?? 0);
  const actions = { total: N(aRow?.total), verified: N(aRow?.verified), failed: N(aRow?.failed) };
  const action_items = { total: N(aiRow?.total), done: N(aiRow?.done), abandoned: N(aiRow?.abandoned) };
  const tasks = { total: N(tRow?.total), done: N(tRow?.done), submitted: N(tRow?.submitted) };
  const meetings = {
    total: N(mRow?.total), closed: N(mRow?.closed),
    reachable: N(mRow?.reachable), fk_missing: N(mRow?.fk_missing),
  };
  const steward_reviews = N(srRow?.total);

  const measured = krs.filter(k => k.progress != null).length;
  const hasCost = Object.keys(cost).length > 0;
  // A dimension not seen is written as not seen, and only fractions that can be counted are carried — filling in an observation that does not exist as if it did gives the retrospective a false sense of completeness.
  const coverage: CoverageEntry[] = [
    { dimension: 'kr',        coverage: 'direct',
      note: `linked directly to metrics — ${measured}/${krs.length} KRs measurable${krs.length - measured > 0 ? ` (metric-blind ${krs.length - measured})` : ''}`
        + (retiredKRs.length ? ` · retired ${retiredKRs.length} (in force before retirement; progress at retirement — outcome over all in-force KRs: outcome_detail.in_force)` : '')
        + (retiredUntracked ? ` · ${retiredUntracked} retired by an objective migration with no retirement record — not counted (no record that they were ever in force)` : '') },
    { dimension: 'cost',      coverage: hasCost ? 'direct' : 'none',
      note: hasCost ? 'execution cost attributed directly through the objective_id FK' : 'no execution cost attributed' },
    { dimension: 'execution', coverage: 'direct',
      note: `linked directly by the objective_id FK — actions ${actions.total} · action_items ${action_items.total} · tasks ${tasks.total}`
        + (tasks.submitted > 0 ? ` (${tasks.submitted} awaiting acceptance — the deliverable exists but has not been judged)` : '') },
    { dimension: 'meetings',  coverage: meetings.fk_missing > 0 ? 'indirect' : 'direct',
      note: meetings.fk_missing > 0
        ? `${meetings.total} linked directly by primary_objective_id (${meetings.closed} closed)`
          + ` + ${meetings.fk_missing} meeting(s) reached only by derivation, without the FK — these ${meetings.fk_missing}`
          + ` are not visible through the direct link (rows from when the internal creation path did not pass the objective along)`
        : `linked directly by primary_objective_id — ${meetings.total} (${meetings.closed} closed)` },
    { dimension: 'incidents', coverage: 'indirect',
      note: `no direct FK — observable only through meetings (${meetings.total} meetings). Issues that did not go through a meeting are not visible` },
    { dimension: 'external',  coverage: 'none',
      note: 'no path to attribute external reality (0) — this retrospective reflects internal observations only' },
  ];

  const kr_mix = {
    committed: krs.filter(k => k.kr_type === 'committed').length,
    aspirational: krs.filter(k => k.kr_type === 'aspirational').length,
    learning: krs.filter(k => k.kr_type === 'learning').length,
    no_committed: krs.length > 0 && krs.every(k => k.kr_type !== 'committed'),
  };
  const krLines: BriefKR[] = [
    ...krs.map(k => ({ description: k.description, progress: k.progress, status: k.status, kr_id: k.id, review_status: 'active' as const })),
    ...retiredKRs,
  ];
  return { observed: { krs: krLines, ...(retiredUntracked ? { retired_untracked: retiredUntracked } : {}), actions, action_items, tasks, meetings, cost, steward_reviews, kr_mix }, coverage };
}

/** Counts without retired KRs that were superseded (superseded_by) by an active KR — so the original and its replacement version are not counted twice. */
export function computeInForceOutcome(krs: BriefKR[]): InForceOutcome | null {
  const retired = krs.filter(k => k.review_status === 'retired');
  if (retired.length === 0) return null;
  const activeIds = new Set(krs.filter(k => k.review_status !== 'retired').map(k => k.kr_id).filter((x): x is string => !!x));
  const replaced = (k: BriefKR): boolean => k.review_status === 'retired' && !!k.superseded_by && activeIds.has(k.superseded_by);
  const { outcome, detail } = computeObjectiveOutcome(krs.filter(k => !replaced(k)).map(k => k.progress));
  const nReplaced = retired.filter(replaced).length;
  return { outcome, ...detail, retired_counted: retired.length - nReplaced, retired_replaced_by_active: nReplaced };
}

export async function openObjectiveReview(
  sql: DB, opts: { org_id: string; objective_id: string; ts?: number; round?: number; prior_review_id?: string },
): Promise<ObjectiveReview> {
  if (!opts.objective_id?.trim()) throw new Error('openObjectiveReview: objective_id required');
  const ts = opts.ts ?? now();
  const brief = await computeObjectiveBrief(sql, opts.org_id, opts.objective_id);
  const { outcome, detail } = computeObjectiveOutcome(brief.observed.krs.filter(k => k.review_status !== 'retired').map(k => k.progress));
  const inForce = computeInForceOutcome(brief.observed.krs);
  const { judged_outcome, judged } = await judgedFor(sql, opts.org_id, opts.objective_id);
  const id = ulid(ts);
  const round = opts.round ?? 1;
  await sql`
    INSERT INTO objective_reviews (id, org_id, objective_id, outcome, outcome_detail, judged_outcome, brief, round, prior_review_id, created_at, updated_at)
    VALUES (${id}, ${opts.org_id}, ${opts.objective_id}, ${outcome}, ${sql.json({ ...detail, ...(inForce ? { in_force: inForce } : {}), judged } as never)}, ${judged_outcome}, ${sql.json(brief as never)}, ${round}, ${opts.prior_review_id ?? null}, ${ts}, ${ts})`;
  return (await getObjectiveReviewById(sql, id))!;
}

/** Used only when pending — a judged round is not rewritten, and if it must be rewritten a new round is opened. */
export async function authorObjectiveReview(
  sql: DB, opts: { review_id: string; explanation: string; lessons?: string[]; authored_by: string; ts?: number },
): Promise<boolean> {
  if (!opts.explanation?.trim()) throw new Error('authorObjectiveReview: explanation required');
  const ts = opts.ts ?? now();
  const res = await sql`
    UPDATE objective_reviews
       SET explanation = ${opts.explanation}, lessons = ${sql.json((opts.lessons ?? []) as never)},
           authored_by = ${opts.authored_by}, updated_at = ${ts}
     WHERE id = ${opts.review_id} AND validation = 'pending'`;
  return res.count > 0;
}

export async function validateObjectiveReview(
  sql: DB, opts: { review_id: string; validation: Exclude<ReviewValidation, 'pending'>; validated_by: string; note?: string; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const note = opts.note?.trim() || null;
  // If there is an independent higher authority, a member of the owner node cannot judge their own retrospective — allowed if alone or at the root (outcome is computed by the system, so the party cannot change it).
  const [ref] = await sql<Array<{ objective_id: string; org_id: string; round: number }>>`
    SELECT objective_id, org_id, round FROM objective_reviews WHERE id = ${opts.review_id}`;
  if (ref) {
    const raci = await resolveObjectiveRaci(sql, ref.objective_id);
    if (raci && raci.separated) {
      const validatorNodes = await getAgentNodes(sql, opts.validated_by);
      if (validatorNodes.includes(raci.owner_node_id)) {
        throw new Error(`review_raci_collusion: a member of the owner (${raci.owner_label ?? raci.owner_node_id}) cannot validate on their own a retrospective that has an independent Accountable (${raci.responsible_label ?? raci.responsible_node_id})`);
      }
    }
  }
  // A KR verdict is sometimes made after the retrospective is opened — only the verdict (judged_outcome · outcome_detail.judged) is rewritten with the value at the moment of confirmation,
  // and the measured outcome · brief stay as of the time it was opened.
  const jd = ref ? await judgedFor(sql, ref.org_id, ref.objective_id) : null;
  const res = await sql`
    UPDATE objective_reviews
       SET validation = ${opts.validation}, validated_by = ${opts.validated_by}, validated_at = ${ts},
           validation_note = ${note}, updated_at = ${ts}
           ${jd ? sql`, judged_outcome = ${jd.judged_outcome}, outcome_detail = outcome_detail || ${sql.json({ judged: jd.judged } as never)}` : sql``}
     WHERE id = ${opts.review_id} AND validation = 'pending' AND explanation IS NOT NULL`;
  if (res.count === 0) return false;
  if (opts.validation === 'needs_replan' && ref) {
    await openObjectiveReview(sql, {
      org_id: ref.org_id, objective_id: ref.objective_id, ts: ts + 1,
      round: (ref.round ?? 1) + 1, prior_review_id: opts.review_id,
    });
  }
  // Updating the precedent is a side task — the confirmation is already recorded, so on failure only a log is written.
  if (ref) {
    try {
      const { upsertPlanningCase } = await import('./planning-cases.ts');
      await upsertPlanningCase(sql, ref.org_id, ref.objective_id, ts);
    } catch (e) { console.error('[objective-review] planning_case upsert:', (e as Error).message); }
  }
  return true;
}

/** A confirmation is not rewritten (so a record remains that it was confirmed then); the reversal is added once and then a new round is opened. Reversing is also a verdict, so it goes through the same RACI gate as validate. */
export async function reverseValidatedReview(
  sql: DB, opts: { review_id: string; reversed_by: string; reason: string; ts?: number },
): Promise<{ reversed: boolean; new_review_id?: string }> {
  const reason = opts.reason?.trim();
  if (!reason) throw new Error('reverseValidatedReview: reason required — say what the validated conclusion got wrong');
  const ts = opts.ts ?? now();
  const [ref] = await sql<Array<{ objective_id: string; org_id: string; round: number }>>`
    SELECT objective_id, org_id, round FROM objective_reviews WHERE id = ${opts.review_id}`;
  if (!ref) return { reversed: false };
  const raci = await resolveObjectiveRaci(sql, ref.objective_id);
  if (raci && raci.separated) {
    const nodes = await getAgentNodes(sql, opts.reversed_by);
    if (nodes.includes(raci.owner_node_id)) {
      throw new Error(`review_raci_collusion: a member of the owner (${raci.owner_label ?? raci.owner_node_id}) cannot overturn on their own a retrospective that has an independent Accountable (${raci.responsible_label ?? raci.responsible_node_id})`);
    }
  }
  const res = await sql`
    UPDATE objective_reviews SET reversed_at = ${ts}, reversed_by = ${opts.reversed_by}, reversal_reason = ${reason}, updated_at = ${ts}
     WHERE id = ${opts.review_id} AND validation = 'validated' AND reversed_at IS NULL`;
  if (res.count === 0) return { reversed: false };
  const fresh = await openObjectiveReview(sql, {
    org_id: ref.org_id, objective_id: ref.objective_id, ts: ts + 1,
    round: (ref.round ?? 1) + 1, prior_review_id: opts.review_id,
  });
  try {
    const { upsertPlanningCase, removePlanningCaseIfUnsupported } = await import('./planning-cases.ts');
    if (!(await upsertPlanningCase(sql, ref.org_id, ref.objective_id, ts))) await removePlanningCaseIfUnsupported(sql, ref.org_id, ref.objective_id);
  } catch (e) { console.error('[objective-review] planning_case after reversal:', (e as Error).message); }
  return { reversed: true, new_review_id: fresh.id };
}

export async function getObjectiveReviewById(sql: DB, id: string): Promise<ObjectiveReview | null> {
  const rows = await sql<Array<Parameters<typeof mapReview>[0]>>`
    SELECT id, org_id, objective_id, outcome, outcome_detail, brief, explanation, lessons, authored_by,
           validation, validated_by, validated_at, validation_note, round, prior_review_id, reversed_at, reversed_by, reversal_reason, judged_outcome, created_at, updated_at
      FROM objective_reviews WHERE id = ${id} LIMIT 1`;
  if (!rows[0]) return null;
  const rev = mapReview(rows[0]);
  rev.raci = await resolveObjectiveRaci(sql, rev.objective_id);
  return rev;
}

export async function getObjectiveReviews(
  sql: DB, opts: { org_id: string; objective_id?: string },
): Promise<ObjectiveReview[]> {
  const rows = await sql<Array<Parameters<typeof mapReview>[0]>>`
    SELECT id, org_id, objective_id, outcome, outcome_detail, brief, explanation, lessons, authored_by,
           validation, validated_by, validated_at, validation_note, round, prior_review_id, reversed_at, reversed_by, reversal_reason, judged_outcome, created_at, updated_at
      FROM objective_reviews
     WHERE org_id = ${opts.org_id} ${opts.objective_id ? sql`AND objective_id = ${opts.objective_id}` : sql``}
     ORDER BY created_at DESC, id DESC`;
  const reviews = rows.map(mapReview);
  const raciCache = new Map<string, Raci | null>();
  for (const r of reviews) {
    if (!raciCache.has(r.objective_id)) raciCache.set(r.objective_id, await resolveObjectiveRaci(sql, r.objective_id));
    r.raci = raciCache.get(r.objective_id) ?? null;
  }
  return reviews;
}

/** Today is counted as the UTC date. An end_date that does not read as a date (a quarter label etc.) is treated as no deadline, and such objectives are surfaced separately by findObjectivesWithUnreadableEndDate. */
export function isReviewOverdue(end_date: string | null, ts: number): boolean {
  const d = parseEndDate(end_date);
  if (!d) return false;
  const today = new Date(ts).toISOString().slice(0, 10);
  return today > d;                                        // both are ISO, so lexicographic comparison = date comparison
}

export interface ReviewRequirement {
  objective_id: string; objective_ref: string; title: string;
  end_date: string; quarter: string | null; primary_owner_node_id: string | null;
}

/** Only a validated retrospective that was not overturned pays off the debt — a pending draft or needs_replan does not remove it from the queue. */
export async function findObjectivesNeedingReview(
  sql: DB, org_id: string, ts: number,
): Promise<ReviewRequirement[]> {
  const rows = await sql<Array<{
    id: string; objective_ref: string; title: string; end_date: string;
    quarter: string | null; primary_owner_node_id: string | null;
  }>>`
    SELECT o.id, o.objective_ref, o.title, o.end_date, o.quarter, o.primary_owner_node_id
      FROM objectives o
     WHERE o.org_id = ${org_id} AND o.status = 'active' AND o.end_date IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM objective_reviews r
          WHERE r.objective_id = o.id AND r.validation = 'validated' AND r.reversed_at IS NULL
       )`;
  return rows
    .filter(r => isReviewOverdue(r.end_date, ts))
    .map(r => ({
      objective_id: r.id, objective_ref: r.objective_ref, title: r.title,
      end_date: r.end_date, quarter: r.quarter, primary_owner_node_id: r.primary_owner_node_id,
    }));
}

export function overdueDays(end_date: string | null, ts: number): number {
  const d = parseEndDate(end_date);
  if (!d) return 0;
  const today = new Date(ts).toISOString().slice(0, 10);
  const diff = Math.floor((Date.parse(today) - Date.parse(d)) / 86_400_000);
  return diff > 0 ? diff : 0;
}

export async function findObjectivesWithUnreadableEndDate(
  sql: DB, org_id: string,
): Promise<Array<{ objective_id: string; objective_ref: string; title: string; end_date: string }>> {
  const rows = await sql<Array<{ id: string; objective_ref: string; title: string; end_date: string }>>`
    SELECT id, objective_ref, title, end_date FROM objectives
     WHERE org_id = ${org_id} AND status = 'active' AND end_date IS NOT NULL AND btrim(end_date) <> ''
     ORDER BY objective_ref, id`;
  return rows.filter(r => parseEndDate(r.end_date) === null)
    .map(r => ({ objective_id: r.id, objective_ref: r.objective_ref, title: r.title, end_date: r.end_date }));
}

export interface ReviewQueueItem {
  objective_id: string; title: string; objective_ref: string;
  end_date: string | null; quarter: string | null; primary_owner_node_id: string | null;
  overdue_days: number; first_seen: number; score: number;
}

/** Narrows ref_kind to 'objective' — REVIEW_REQUIRED is also used for open retrospectives · tasks awaiting acceptance, and their meta has no title · deadline, so they would show up as fake objectives. */
export async function getReviewQueue(
  sql: DB, org_id: string, ts: number,
): Promise<ReviewQueueItem[]> {
  const rows = await sql<Array<{
    objective_id: string; first_seen: string | number; score: string | number; meta_json: Record<string, unknown>;
  }>>`
    SELECT ref_id AS objective_id, first_seen, score, meta_json
      FROM attention_items
     WHERE org_id = ${org_id} AND type = 'REVIEW_REQUIRED' AND ref_kind = 'objective' AND state <> 'closed'
     ORDER BY first_seen ASC, id ASC`;
  return rows.map(r => {
    const m = r.meta_json ?? {};
    const end_date = (m['end_date'] as string | null) ?? null;
    return {
      objective_id: r.objective_id,
      title: (m['title'] as string | undefined) ?? r.objective_id,
      objective_ref: (m['objective_ref'] as string | undefined) ?? '',
      end_date, quarter: (m['quarter'] as string | null) ?? null,
      primary_owner_node_id: (m['primary_owner_node_id'] as string | null) ?? null,
      overdue_days: overdueDays(end_date, ts),
      first_seen: Number(r.first_seen), score: Number(r.score),
    };
  });
}

export interface PlanningMemoryEntry {
  title: string; outcome: ObjectiveOutcome; judged_outcome: JudgedOutcome | null; lessons: string[];
  /** One item is not an objective but one round of a retrospective — the same objective can appear several times. */
  objective_id: string; review_id: string; round: number; validation: Exclude<ReviewValidation, 'pending'>; created_at: number;
}

/** The list (getPlanningMemoryItems) and the total (getPlanningMemoryWindow) share this one condition — kept separately, the count would drift from the list. */
const memoryWhere = (sql: DB, org_id: string) => sql`r.org_id = ${org_id} AND r.validation <> 'pending' AND jsonb_array_length(r.lessons) > 0
       AND r.reversed_at IS NULL`;

/** Gives neither a limit nor the total — surfaces (REST · MCP · screen) use getPlanningMemoryWindow. */
export async function getPlanningMemoryItems(
  sql: DB, opts: { org_id: string; limit?: number; offset?: number },
): Promise<PlanningMemoryEntry[]> {
  const rows = await sql<Array<{ title: string | null; id: string; objective_id: string; outcome: string; judged_outcome: string | null; lessons: unknown; round: number | null; validation: string; created_at: string | number }>>`
    SELECT o.title, r.id, r.objective_id, r.outcome, r.judged_outcome, r.lessons, r.round, r.validation, r.created_at
      FROM objective_reviews r LEFT JOIN objectives o ON o.id = r.objective_id
     WHERE ${memoryWhere(sql, opts.org_id)}
     ORDER BY r.created_at DESC, r.id DESC
     ${opts.limit ? sql`LIMIT ${opts.limit}` : sql``}
     ${opts.offset ? sql`OFFSET ${opts.offset}` : sql``}`;
  return rows.map(r => ({
    title: r.title ?? r.objective_id,
    outcome: r.outcome as ObjectiveOutcome,
    judged_outcome: (r.judged_outcome ?? null) as JudgedOutcome | null,
    lessons: Array.isArray(r.lessons) ? r.lessons as string[] : [],
    objective_id: r.objective_id, review_id: r.id, round: Number(r.round ?? 1),
    validation: r.validation as Exclude<ReviewValidation, 'pending'>, created_at: Number(r.created_at),
  }));
}

export const PLANNING_MEMORY_MAX_LIMIT = 100;
export async function getPlanningMemoryWindow(
  sql: DB, opts: { org_id: string; limit?: number; offset?: number },
): Promise<{ rows: PlanningMemoryEntry[]; window: ListWindow; offset: number; next_offset: number | null }> {
  const req = Number.isFinite(opts.limit) && (opts.limit ?? 0) > 0 ? Math.floor(opts.limit!) : 20;
  const limit = Math.min(req, PLANNING_MEMORY_MAX_LIMIT);
  const offset = Number.isFinite(opts.offset) && (opts.offset ?? 0) > 0 ? Math.floor(opts.offset!) : 0;
  const rows = await getPlanningMemoryItems(sql, { org_id: opts.org_id, limit, offset });
  const [{ n: total } = { n: 0 }] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM objective_reviews r WHERE ${memoryWhere(sql, opts.org_id)}`;
  const order = offset > 0 ? `newest first, from #${offset + 1}` : 'newest first';
  const next = offset + rows.length;
  return { rows, window: countedWindow(rows.length, Number(total), limit, order), offset, next_offset: next < Number(total) ? next : null };
}

export interface ReviewRequestEvidence { kind: string; ref?: string; note?: string }
export interface ObjectiveReviewRequest {
  id: string; org_id: string; objective_id: string; requested_by: string;
  reason: string; evidence: ReviewRequestEvidence[];
  state: 'pending' | 'accepted' | 'rejected';
  decided_by: string | null; decided_at: number | null; reject_reason: string | null;
  review_id: string | null; created_at: number;
}

const mapRequest = (r: Record<string, unknown>): ObjectiveReviewRequest => ({
  id: r['id'] as string, org_id: r['org_id'] as string, objective_id: r['objective_id'] as string,
  requested_by: r['requested_by'] as string, reason: r['reason'] as string,
  evidence: (r['evidence'] ?? []) as ReviewRequestEvidence[],
  state: r['state'] as ObjectiveReviewRequest['state'],
  decided_by: (r['decided_by'] ?? null) as string | null,
  decided_at: r['decided_at'] == null ? null : Number(r['decided_at']),
  reject_reason: (r['reject_reason'] ?? null) as string | null,
  review_id: (r['review_id'] ?? null) as string | null,
  created_at: Number(r['created_at']),
});

export async function requestObjectiveReview(
  sql: DB, opts: { org_id: string; objective_id: string; requested_by: string; reason: string;
                   evidence?: ReviewRequestEvidence[]; ts?: number },
): Promise<ObjectiveReviewRequest> {
  if (!opts.reason?.trim()) throw new Error('requestObjectiveReview: reason required — why a retrospective is needed now is what the request says');
  const ts = opts.ts ?? now();
  const [obj] = await sql<Array<{ status: string }>>`
    SELECT status FROM objectives WHERE id = ${opts.objective_id} AND org_id = ${opts.org_id}`;
  if (!obj) throw new Error(`requestObjectiveReview: objective ${opts.objective_id} not found in ${opts.org_id}`);
  const [openRev] = await sql<Array<{ id: string }>>`
    SELECT id FROM objective_reviews
     WHERE org_id = ${opts.org_id} AND objective_id = ${opts.objective_id} AND validation = 'pending'
     ORDER BY created_at DESC, id DESC LIMIT 1`;
  if (openRev) throw new Error(`requestObjectiveReview: retrospective ${openRev.id} is already open and not yet validated — write and validate it instead of opening a new one`);
  const id = ulid(ts);
  // A pending request decided between the conflicting insert and the read is gone — try the insert again rather than return nothing.
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await sql<Array<Record<string, unknown>>>`
      INSERT INTO objective_review_requests (id, org_id, objective_id, requested_by, reason, evidence, created_at, updated_at)
      VALUES (${id}, ${opts.org_id}, ${opts.objective_id}, ${opts.requested_by}, ${opts.reason.trim()},
              ${sql.json((opts.evidence ?? []) as never)}, ${ts}, ${ts})
      ON CONFLICT (org_id, objective_id) WHERE state = 'pending' DO NOTHING
      RETURNING *`;
    if (rows[0]) return mapRequest(rows[0]);
    const [existing] = await sql<Array<Record<string, unknown>>>`
      SELECT * FROM objective_review_requests
       WHERE org_id = ${opts.org_id} AND objective_id = ${opts.objective_id} AND state = 'pending'`;
    if (existing) return mapRequest(existing);
  }
  throw new Error('requestObjectiveReview: the pending request for this objective kept changing — try again');
}

/** All pending without limit, only decided requests as the latest decided_limit — so waiting requests are not pushed off the list even when decided ones pile up. */
export async function listObjectiveReviewRequests(
  sql: DB, opts: { org_id: string; state?: 'pending' | 'accepted' | 'rejected'; decided_limit?: number },
): Promise<Array<ObjectiveReviewRequest & { objective_ref: string | null; title: string | null }>> {
  return (await listObjectiveReviewRequestsWindow(sql, opts)).rows;
}

export const REVIEW_REQUEST_DECIDED_LIMIT = 100;
export async function listObjectiveReviewRequestsWindow(
  sql: DB, opts: { org_id: string; state?: 'pending' | 'accepted' | 'rejected'; decided_limit?: number },
): Promise<{ rows: Array<ObjectiveReviewRequest & { objective_ref: string | null; title: string | null }>; window: ListWindow;
             pending_total: number; decided_total: number; omitted_decided: number }> {
  const decidedLimit = Number.isFinite(opts.decided_limit) && (opts.decided_limit ?? 0) > 0 ? Math.floor(opts.decided_limit!) : REVIEW_REQUEST_DECIDED_LIMIT;
  const wantPending = !opts.state || opts.state === 'pending';
  const wantDecided = opts.state !== 'pending';
  const decidedFilter = () => opts.state && opts.state !== 'pending' ? sql`q.state = ${opts.state}` : sql`q.state <> 'pending'`;
  const pending = wantPending ? await sql<Array<Record<string, unknown>>>`
    SELECT q.*, o.objective_ref, o.title
      FROM objective_review_requests q
      LEFT JOIN objectives o ON o.id = q.objective_id AND o.org_id = q.org_id
     WHERE q.org_id = ${opts.org_id} AND q.state = 'pending'
     ORDER BY q.created_at DESC, q.id DESC` : [];
  const decided = wantDecided ? await sql<Array<Record<string, unknown>>>`
    SELECT q.*, o.objective_ref, o.title
      FROM objective_review_requests q
      LEFT JOIN objectives o ON o.id = q.objective_id AND o.org_id = q.org_id
     WHERE q.org_id = ${opts.org_id} AND ${decidedFilter()}
     ORDER BY q.created_at DESC, q.id DESC LIMIT ${decidedLimit}` : [];
  const [{ n: decidedTotal } = { n: 0 }] = wantDecided
    ? await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM objective_review_requests q WHERE q.org_id = ${opts.org_id} AND ${decidedFilter()}`
    : [{ n: 0 }];
  const rows = [...pending, ...decided].map(r => ({ ...mapRequest(r), objective_ref: (r['objective_ref'] ?? null) as string | null, title: (r['title'] ?? null) as string | null }));
  const total = pending.length + Number(decidedTotal);
  return {
    rows, window: countedWindow(rows.length, total, decidedLimit, 'pending first (all of them, newest first), then decided newest first'),
    pending_total: pending.length, decided_total: Number(decidedTotal), omitted_decided: Number(decidedTotal) - decided.length,
  };
}

export async function acceptObjectiveReviewRequest(
  sql: DB, opts: { org_id: string; request_id: string; actor: string; ts?: number },
): Promise<{ request: ObjectiveReviewRequest; review: ObjectiveReview }> {
  const ts = opts.ts ?? now();
  // One transaction holding the request row: a second accept or a reject waits, then finds it no longer pending — two accepts opened two rounds.
  return inTx(sql, async (tx) => {
    const [req] = await tx<Array<Record<string, unknown>>>`
      SELECT * FROM objective_review_requests WHERE id = ${opts.request_id} AND org_id = ${opts.org_id} FOR UPDATE`;
    if (!req) throw new Error(`acceptObjectiveReviewRequest: request ${opts.request_id} not found`);
    if (req['state'] !== 'pending') throw new Error(`acceptObjectiveReviewRequest: request is ${String(req['state'])}, not pending`);
    const objective_id = req['objective_id'] as string;
    const [openRev] = await tx<Array<{ id: string }>>`
      SELECT id FROM objective_reviews
       WHERE org_id = ${opts.org_id} AND objective_id = ${objective_id} AND validation = 'pending'
       ORDER BY created_at DESC, id DESC LIMIT 1`;
    if (openRev) throw new Error(`acceptObjectiveReviewRequest: retrospective ${openRev.id} is already open and not yet validated — write and validate it, or reject this request`);
    const review = await openObjectiveReview(tx, { org_id: opts.org_id, objective_id, ts });
    const rows = await tx<Array<Record<string, unknown>>>`
      UPDATE objective_review_requests
         SET state = 'accepted', decided_by = ${opts.actor}, decided_at = ${ts}, review_id = ${review.id}, updated_at = ${ts}
       WHERE id = ${opts.request_id} RETURNING *`;
    return { request: mapRequest(rows[0]!), review };
  });
}

export async function rejectObjectiveReviewRequest(
  sql: DB, opts: { org_id: string; request_id: string; actor: string; reason: string; ts?: number },
): Promise<ObjectiveReviewRequest> {
  if (!opts.reason?.trim()) throw new Error('rejectObjectiveReviewRequest: reason required — sent back without a reason, the requester does not know what to fix');
  const ts = opts.ts ?? now();
  const rows = await sql<Array<Record<string, unknown>>>`
    UPDATE objective_review_requests
       SET state = 'rejected', decided_by = ${opts.actor}, decided_at = ${ts},
           reject_reason = ${opts.reason.trim()}, updated_at = ${ts}
     WHERE id = ${opts.request_id} AND org_id = ${opts.org_id} AND state = 'pending' RETURNING *`;
  if (rows.length === 0) throw new Error(`rejectObjectiveReviewRequest: request ${opts.request_id} not found or not pending`);
  return mapRequest(rows[0]!);
}
