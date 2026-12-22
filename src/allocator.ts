import type { DB } from './db.ts';
import { now } from './db.ts';
import { boundaryScan } from './boundary.ts';
import { listCandidateDimensions } from './cluster.ts';
import { enqueueJob } from './jobs.ts';

export const EPSILON_MIN = 0.05;
export const EPSILON_MAX = 0.25;
export const EPSILON_DEFAULT = 0.10;

/** Prevents the organization from setting ε to 0 — if a crisis pulls everything into exploit and exploration drops to 0, blind spots grow into a bigger crisis. */
export function effectiveEpsilon(requested: number = EPSILON_DEFAULT): number {
  return Math.min(EPSILON_MAX, Math.max(EPSILON_MIN, requested));
}

// external_probe cost is high but finite — it is made less preferred, not eliminated.
export type ExploreMode = 'boundary_rescan' | 'internal_recall' | 'recluster' | 'external_probe';
const MODE_COST: Record<ExploreMode, number> = {
  boundary_rescan: 1, internal_recall: 1, recluster: 2, external_probe: 10,
};
function costClass(mode: ExploreMode): 'auto' | 'escalate' {
  return mode === 'external_probe' ? 'escalate' : 'auto';
}

export const EXTERNAL_PROBE_AFTER_TRIES = 1;
export const PROBE_MAX_ATTEMPTS = 3;
// The boost that prevents starvation of long-unseen gaps applies only per deduplicated coverage_gap — applied to raw candidates, a flood attacker would be guaranteed that everything is eventually served.
const AGING_REFERENCE_DAYS = 30;
const AGING_CAP = 3;
const DAY_MS = 86_400_000;
function agingBoost(waitMs: number): number {
  if (waitMs <= 0) return 1;
  return 1 + Math.min(AGING_CAP, (waitMs / DAY_MS) / AGING_REFERENCE_DAYS);
}

function stakesWeight(stakes: string | null): number {
  return stakes === 'critical' ? 3 : stakes === 'high' ? 2 : 1;
}

// A cap is needed so that one long-neglected canon item does not consume the whole budget.
const OVERDUE_RATIO_CAP = 3;
function overdueBoost(overdue_days: number, review_interval_days: number | null): number {
  if (!review_interval_days || review_interval_days <= 0) return 1;
  return 1 + Math.min(OVERDUE_RATIO_CAP, overdue_days / review_interval_days);
}

interface FrontierItem {
  kind: 'canon_parent' | 'seed_dimension' | 'active_dimension';
  ref: string;
  label: string;
  deficit: number;             // 0 to 1, larger means a less-examined area
  observation_count: number;
  stakes: string | null;
  internal_relevance: number;
  overdue_days: number;
  review_interval_days: number | null;
  aging_boost: number;
  mode: ExploreMode;
}

export interface AllocationItem {
  kind: FrontierItem['kind'];
  ref: string;
  label: string;
  lane: 'exploit' | 'explore';
  mode: ExploreMode;
  cost_class: 'auto' | 'escalate';
  priority: number;            // score in the exploit lane (deficit in explore)
}

export interface AllocationPlan {
  epsilon: number;
  budget: number;
  exploit_slots: number;
  explore_slots: number;
  items_considered: number;
  exploit: AllocationItem[];
  explore: AllocationItem[];
}

/** internal_relevance is 1 for a canon parent or seed (canon, human-vouched), and for an emergent dimension it is the stored value — a just-accepted emergent has 0, so it gets only the explore share. */
async function buildFrontier(sql: DB, opts: { org_id?: string; limit?: number }): Promise<FrontierItem[]> {
  const gaps = await boundaryScan(sql, opts);

  const ts = now();
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql`AND org_id IS NULL`;
  const svc = await sql<Array<{ kind: string; ref: string; times_serviced: string | number; last_serviced_at: string | number | null; first_detected_at: string | number }>>`
    SELECT kind, ref, times_serviced, last_serviced_at, first_detected_at FROM coverage_gaps WHERE TRUE ${orgFilter}`;
  const gapMeta = new Map(svc.map(s => [`${s.kind}:${s.ref}`, {
    tries: Number(s.times_serviced),
    waitSince: s.last_serviced_at != null ? Number(s.last_serviced_at) : Number(s.first_detected_at),
  }]));
  // Attempts count only slot 0 (the round marker) — so fan-out copies are not counted as multiple attempts.
  // submitted counts too — this is the number of attempts, not of acceptances; leaving it out would raise another external exploration for the same ref while waiting for acceptance.
  const probeDone = await sql<Array<{ ref: string; n: string | number }>>`
    SELECT ref, COUNT(*) AS n FROM execution_tasks WHERE status IN ('submitted','done') AND mode = 'external_probe' AND slot = 0 ${orgFilter} GROUP BY ref`;
  const doneByRef = new Map(probeDone.map(r => [r.ref, Number(r.n)]));
  const tableKind = (k: FrontierItem['kind']) => (k === 'canon_parent' ? 'canon_parent' : 'dimension');
  // Cheap first — escalate to external exploration only when internal exploration still yields 0 observations, and past the attempt cap stay in internal mode (effectively idle).
  const chooseMode = (k: FrontierItem['kind'], ref: string, obs: number, internalMode: ExploreMode): ExploreMode => {
    const tries = gapMeta.get(`${tableKind(k)}:${ref}`)?.tries ?? 0;
    const attempts = doneByRef.get(ref) ?? 0;
    return (obs === 0 && tries >= EXTERNAL_PROBE_AFTER_TRIES && attempts < PROBE_MAX_ATTEMPTS)
      ? 'external_probe' : internalMode;
  };
  const aging = (k: FrontierItem['kind'], ref: string): number => {
    const m = gapMeta.get(`${tableKind(k)}:${ref}`);
    return m ? agingBoost(ts - m.waitSince) : 1;
  };

  const items: FrontierItem[] = gaps.map(g => g.kind === 'canon_parent'
    ? { kind: 'canon_parent' as const, ref: g.ref, label: g.label, deficit: g.deficit,
        observation_count: g.observation_count, stakes: g.stakes, internal_relevance: 1,
        overdue_days: g.overdue_days, review_interval_days: g.review_interval_days,
        aging_boost: aging('canon_parent', g.ref),
        mode: chooseMode('canon_parent', g.ref, g.observation_count, 'boundary_rescan') }
    : { kind: 'seed_dimension' as const, ref: g.ref, label: g.label, deficit: g.deficit,
        observation_count: g.observation_count, stakes: g.stakes, internal_relevance: 1,
        overdue_days: g.overdue_days, review_interval_days: g.review_interval_days,
        aging_boost: aging('seed_dimension', g.ref),
        mode: chooseMode('seed_dimension', g.ref, g.observation_count, 'internal_recall') });

  // suppress_pending is included too — a suppression proposal has no effect before ratification. Only an effective suppressed is excluded.
  const activeBase = await listCandidateDimensions(sql, { org_id: opts.org_id ?? null, source: 'emergent', status: 'active' });
  const pending = await listCandidateDimensions(sql, { org_id: opts.org_id ?? null, source: 'emergent', status: 'suppress_pending' });
  for (const d of [...activeBase, ...pending]) {
    items.push({
      kind: 'active_dimension', ref: d.id, label: d.label ?? '(emergent)',
      deficit: 1 / (1 + d.size), observation_count: d.size, stakes: null,
      internal_relevance: d.internal_relevance, overdue_days: 0, review_interval_days: null,
      aging_boost: aging('active_dimension', d.id),
      mode: chooseMode('active_dimension', d.id, d.size, 'recluster'),
    });
  }
  return items;
}

/** Only produces a plan (no persistence, no enqueue) — enqueueExplorationPlan puts it into jobs. */
export async function allocateExploration(
  sql: DB, opts: { org_id?: string; budget?: number; epsilon?: number; limit?: number } = {},
): Promise<AllocationPlan> {
  const budget = Math.max(1, opts.budget ?? 10);
  const epsilon = effectiveEpsilon(opts.epsilon);
  // Even with a small budget explore gets at least one slot — rounding ε × budget could give 0.
  const explore_slots = Math.max(1, Math.round(epsilon * budget));
  const exploit_slots = Math.max(0, budget - explore_slots);

  const frontier = await buildFrontier(sql, { ...(opts.org_id ? { org_id: opts.org_id } : {}), ...(opts.limit ? { limit: opts.limit } : {}) });

  // Multiply by internal_relevance — an item with 0 internal relevance gets no value allocation even if its deficit is high (an empty decoy).
  const exploitScored = frontier
    .map(f => ({ f, priority: stakesWeight(f.stakes) * f.deficit * f.internal_relevance * overdueBoost(f.overdue_days, f.review_interval_days) * f.aging_boost / MODE_COST[f.mode] }))
    .filter(x => x.priority > 0)
    .sort((a, b) => b.priority - a.priority || b.f.deficit - a.f.deficit);
  const exploit: AllocationItem[] = exploitScored.slice(0, exploit_slots).map(x => ({
    kind: x.f.kind, ref: x.f.ref, label: x.f.label, lane: 'exploit',
    mode: x.f.mode, cost_class: costClass(x.f.mode), priority: x.priority,
  }));

  // explore is a share independent of exploit, so refs exploit picked are not excluded — the two lanes must not be coupled for the ε floor to hold.
  const explore: AllocationItem[] = frontier
    .slice()
    .sort((a, b) => b.deficit - a.deficit || b.observation_count - a.observation_count)
    .slice(0, explore_slots)
    .map(f => ({
      kind: f.kind, ref: f.ref, label: f.label, lane: 'explore',
      mode: f.mode, cost_class: costClass(f.mode), priority: f.deficit,
    }));

  return { epsilon, budget, exploit_slots, explore_slots, items_considered: frontier.length, exploit, explore };
}

export interface AllocatorTelemetry {
  explore_exploit_ratio: number;
  exploit_gini: number;
  shannon_entropy: number;
  new_dimension_ratio: number;
  suppressed_count: number;
}

function gini(xs: number[]): number {
  const v = xs.filter(x => x > 0).sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return 0;
  const total = v.reduce((s, x) => s + x, 0);
  if (total === 0) return 0;
  let cum = 0;
  for (let i = 0; i < n; i++) cum += (i + 1) * v[i]!;
  return (2 * cum) / (n * total) - (n + 1) / n;
}

function shannon(shares: number[]): number {
  const total = shares.reduce((s, x) => s + x, 0);
  if (total === 0) return 0;
  let h = 0;
  for (const x of shares) { if (x > 0) { const p = x / total; h -= p * Math.log2(p); } }
  return h;
}

export async function computeAllocatorTelemetry(
  sql: DB, plan: AllocationPlan, opts: { org_id?: string } = {},
): Promise<AllocatorTelemetry> {
  const total = plan.exploit.length + plan.explore.length;
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql`AND org_id IS NULL`;   // the plan's scope
  const counts = await sql<Array<{ status: string; n: string | number }>>`
    SELECT status, COUNT(*) AS n FROM candidate_dimensions WHERE TRUE ${orgFilter} GROUP BY status
  `;
  const byStatus = new Map(counts.map(r => [r.status, Number(r.n)]));
  const awaiting = byStatus.get('awaiting_veto') ?? 0;
  const active = byStatus.get('active') ?? 0;

  return {
    explore_exploit_ratio: total === 0 ? 0 : plan.explore.length / total,
    exploit_gini: gini(plan.exploit.map(e => e.priority)),
    shannon_entropy: shannon([...plan.exploit, ...plan.explore].map(i => i.priority)),
    new_dimension_ratio: awaiting / Math.max(1, active),
    suppressed_count: byStatus.get('suppressed') ?? 0,
  };
}

async function buildProbeBrief(sql: DB, sel: { org_id?: string; kind: string; ref: string; label?: string }): Promise<string> {
  const label = sel.label ?? sel.ref;
  const mappedKind = sel.kind === 'canon_parent' ? 'canon_parent' : 'dimension';
  const orgFilter = sel.org_id ? sql`AND org_id = ${sel.org_id}` : sql`AND org_id IS NULL`;
  const g = (await sql<Array<{ observation_count: number; overdue_days: number; review_interval_days: number | null }>>`
    SELECT observation_count, overdue_days, review_interval_days FROM coverage_gaps
     WHERE kind = ${mappedKind} AND ref = ${sel.ref} ${orgFilter} LIMIT 1`)[0];
  return mappedKind === 'canon_parent'
    ? `Canon "${label}" needs external corroboration.`
      + (g ? ` Under-reviewed (${g.overdue_days}d past its ${g.review_interval_days ?? '?'}d cycle), only ${g.observation_count} internal observation(s).` : '')
      + ` Gather external evidence to confirm or challenge it.`
    : `Dimension "${label}" has little/no internal data. Gather external observations to populate or validate this axis.`;
}

const PROBE_FANOUT_DEFAULT = 1;

export async function enqueueExplorationPlan(
  sql: DB, plan: AllocationPlan, opts: { org_id?: string } = {},
): Promise<{ tasks: number; proposals: number }> {
  let tasks = 0, proposals = 0;
  const fanout = Math.max(1, Number(process.env['SEDEON_PROBE_FANOUT'] ?? PROBE_FANOUT_DEFAULT) || PROBE_FANOUT_DEFAULT);
  // Both lanes can pick the same ref — one job per ref, keeping the exploit one.
  const seen = new Set<string>();
  const merged = [...plan.exploit, ...plan.explore].filter(i => {
    if (seen.has(i.ref)) return false;
    seen.add(i.ref); return true;
  });
  const org = opts.org_id ? { org_id: opts.org_id } : {};
  const { recordExplorationTask } = await import('./exploration.ts');
  for (const item of merged) {
    if (item.mode === 'external_probe') {
      const context = await buildProbeBrief(sql, { ...org, kind: item.kind, ref: item.ref, ...(item.label ? { label: item.label } : {}) });
      for (let slot = 0; slot < fanout; slot++) {
        await recordExplorationTask(sql, { ...org, kind: item.kind, ref: item.ref, label: item.label, lane: item.lane, mode: item.mode, context, slot });
      }
      proposals++;
    } else {
      await recordExplorationTask(sql, { ...org, kind: item.kind, ref: item.ref, label: item.label, lane: item.lane, mode: item.mode });
      const payload = { ...org, ref: item.ref, kind: item.kind, lane: item.lane, mode: item.mode };
      await enqueueJob(sql, 'exploration_task', payload, 'cron');
      tasks++;
    }
  }
  return { tasks, proposals };
}
