import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { getObjectiveDescendants } from './okr.ts';
import { getObjectiveCost, type CostVector } from './budget.ts';
import { audit } from './perms.ts';

export interface ImpactCounts {
  krs: number;
  open_tasks: number;
  total_tasks: number;
  meetings: number;
  cost: CostVector;
}

export interface ObjectiveImpact {
  objective_id: string;
  descendant_objectives: string[];
  direct: ImpactCounts;
  rollup: ImpactCounts;
}

async function countLinked(sql: DB, ids: string[]): Promise<Omit<ImpactCounts, 'cost'>> {
  if (ids.length === 0) return { krs: 0, open_tasks: 0, total_tasks: 0, meetings: 0 };
  const [kr] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM key_results WHERE objective_id = ANY(${ids})`;
  const [mt] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM meetings WHERE primary_objective_id = ANY(${ids})`;
  const [tasks] = await sql<Array<{ total: number; open: number }>>`
    SELECT
      (SELECT count(*)::int FROM action_items    WHERE objective_id = ANY(${ids})) +
      (SELECT count(*)::int FROM actions         WHERE objective_id = ANY(${ids})) +
      (SELECT count(*)::int FROM execution_tasks WHERE objective_id = ANY(${ids})) AS total,
      (SELECT count(*)::int FROM action_items    WHERE objective_id = ANY(${ids}) AND status NOT IN ('done','abandoned')) +
      (SELECT count(*)::int FROM actions         WHERE objective_id = ANY(${ids}) AND status NOT IN ('verified','compensated','abandoned')) +
      (SELECT count(*)::int FROM execution_tasks WHERE objective_id = ANY(${ids}) AND status NOT IN ('done','expired')) AS open`;
  return { krs: kr?.n ?? 0, meetings: mt?.n ?? 0, total_tasks: tasks?.total ?? 0, open_tasks: tasks?.open ?? 0 };
}

/** Only the impact is counted mechanically — the benefit stays as a human argument and is not turned into a score (once it is a score, people aim at the number). */
export async function computeObjectiveImpact(sql: DB, objective_id: string): Promise<ObjectiveImpact> {
  const descendants = await getObjectiveDescendants(sql, objective_id);
  const allIds = [objective_id, ...descendants];
  const [directC, rollupC, directCost, rollupCost] = await Promise.all([
    countLinked(sql, [objective_id]),
    countLinked(sql, allIds),
    getObjectiveCost(sql, objective_id),
    getObjectiveCost(sql, objective_id, { rollup: true }),
  ]);
  return {
    objective_id, descendant_objectives: descendants,
    direct: { ...directC, cost: directCost },
    rollup: { ...rollupC, cost: rollupCost },
  };
}

export type ChallengeDecision = 'pending' | 'keep' | 'supersede';

export interface ObjectiveChallenge {
  id: string; org_id: string; objective_id: string;
  impact: ObjectiveImpact | null;
  argument: string; opened_by: string;
  decision: ChallengeDecision; decided_by: string | null; decided_at: number | null; decision_note: string | null;
  created_at: number; updated_at: number;
}

function mapChallenge(r: {
  id: string; org_id: string; objective_id: string; impact: unknown; argument: string; opened_by: string;
  decision: string; decided_by: string | null; decided_at: string | number | null; decision_note: string | null;
  created_at: string | number; updated_at: string | number;
}): ObjectiveChallenge {
  const impact = r.impact && typeof r.impact === 'object' && 'objective_id' in (r.impact as object)
    ? r.impact as ObjectiveImpact : null;
  return {
    id: r.id, org_id: r.org_id, objective_id: r.objective_id, impact,
    argument: r.argument, opened_by: r.opened_by,
    decision: r.decision as ChallengeDecision, decided_by: r.decided_by,
    decided_at: r.decided_at == null ? null : Number(r.decided_at), decision_note: r.decision_note,
    created_at: Number(r.created_at), updated_at: Number(r.updated_at),
  };
}

export async function openObjectiveChallenge(
  sql: DB, opts: { org_id: string; objective_id: string; argument: string; opened_by: string; ts?: number },
): Promise<ObjectiveChallenge> {
  if (!opts.objective_id?.trim()) throw new Error('openObjectiveChallenge: objective_id required');
  if (!opts.argument?.trim()) throw new Error('openObjectiveChallenge: argument required');
  const ts = opts.ts ?? now();
  const impact = await computeObjectiveImpact(sql, opts.objective_id);
  const id = ulid(ts);
  await sql`
    INSERT INTO objective_challenges (id, org_id, objective_id, impact, argument, opened_by, created_at, updated_at)
    VALUES (${id}, ${opts.org_id}, ${opts.objective_id}, ${sql.json(impact as never)}, ${opts.argument}, ${opts.opened_by}, ${ts}, ${ts})`;
  return (await getObjectiveChallengeById(sql, id))!;
}

/** Does not change objectives.status — supersede only lets a migration plan be opened, and the actual change is made by executeMigrationPlan. */
export async function decideObjectiveChallenge(
  sql: DB, opts: { challenge_id: string; decision: Exclude<ChallengeDecision, 'pending'>; decided_by: string; note?: string; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const res = await sql`
    UPDATE objective_challenges
       SET decision = ${opts.decision}, decided_by = ${opts.decided_by}, decided_at = ${ts},
           decision_note = ${opts.note ?? null}, updated_at = ${ts}
     WHERE id = ${opts.challenge_id} AND decision = 'pending'`;
  return res.count > 0;
}

export async function getObjectiveChallengeById(sql: DB, id: string): Promise<ObjectiveChallenge | null> {
  const rows = await sql<Array<Parameters<typeof mapChallenge>[0]>>`
    SELECT id, org_id, objective_id, impact, argument, opened_by, decision, decided_by, decided_at, decision_note, created_at, updated_at
      FROM objective_challenges WHERE id = ${id} LIMIT 1`;
  return rows[0] ? mapChallenge(rows[0]) : null;
}

export async function getObjectiveChallenges(
  sql: DB, opts: { org_id: string; objective_id?: string },
): Promise<ObjectiveChallenge[]> {
  const rows = await sql<Array<Parameters<typeof mapChallenge>[0]>>`
    SELECT id, org_id, objective_id, impact, argument, opened_by, decision, decided_by, decided_at, decision_note, created_at, updated_at
      FROM objective_challenges
     WHERE org_id = ${opts.org_id} ${opts.objective_id ? sql`AND objective_id = ${opts.objective_id}` : sql``}
     ORDER BY created_at DESC`;
  return rows.map(mapChallenge);
}

export type TaskDisposition = 'continue' | 'cancel';
export type MigrationStatus = 'draft' | 'approved' | 'rejected' | 'executed';

export interface MigrationTask { kind: 'action_item' | 'action' | 'execution_task'; id: string; description: string; disposition: TaskDisposition; }
export interface MigrationPlanBody {
  close_objective: boolean;
  krs: Array<{ id: string; description: string }>;
  budget: { sunk: CostVector; release: CostVector; note: string };
  meetings: Array<{ id: string; topic: string }>;
  tasks: MigrationTask[];
  descendant_objectives: string[];                           // child objectives are not closed — they are separately made commitments, so it only tells you they become orphans
}

export interface MigrationPlan {
  id: string; org_id: string; objective_id: string; challenge_id: string;
  plan: MigrationPlanBody; status: MigrationStatus;
  decided_by: string | null; decided_at: number | null;
  created_at: number; updated_at: number;
}

function mapPlan(r: {
  id: string; org_id: string; objective_id: string; challenge_id: string; plan: unknown; status: string;
  decided_by: string | null; decided_at: string | number | null; created_at: string | number; updated_at: string | number;
}): MigrationPlan {
  return {
    id: r.id, org_id: r.org_id, objective_id: r.objective_id, challenge_id: r.challenge_id,
    plan: (r.plan ?? {}) as MigrationPlanBody, status: r.status as MigrationStatus,
    decided_by: r.decided_by, decided_at: r.decided_at == null ? null : Number(r.decided_at),
    created_at: Number(r.created_at), updated_at: Number(r.updated_at),
  };
}

/** The list of finished states is the same for each table as in countLinked · executeMigrationPlan — fixing only one place makes the impact count · plan · execution drift apart. */
async function openTasksOf(sql: DB, objective_id: string): Promise<MigrationTask[]> {
  const ai = await sql<Array<{ id: string; description: string | null }>>`
    SELECT id, description FROM action_items WHERE objective_id = ${objective_id} AND status NOT IN ('done','abandoned')`;
  const ac = await sql<Array<{ id: string; action_kind: string }>>`
    SELECT id, action_kind FROM actions WHERE objective_id = ${objective_id} AND status NOT IN ('verified','compensated','abandoned')`;
  const et = await sql<Array<{ id: string; kind: string; ref: string }>>`
    SELECT id, kind, ref FROM execution_tasks WHERE objective_id = ${objective_id} AND status NOT IN ('done','expired')`;
  return [
    ...ai.map(r => ({ kind: 'action_item' as const, id: r.id, description: r.description ?? r.id, disposition: 'continue' as const })),
    ...ac.map(r => ({ kind: 'action' as const, id: r.id, description: r.action_kind, disposition: 'continue' as const })),
    ...et.map(r => ({ kind: 'execution_task' as const, id: r.id, description: `${r.kind}:${r.ref}`, disposition: 'continue' as const })),
  ];
}

export async function generateMigrationPlan(
  sql: DB, opts: { org_id: string; challenge_id: string; ts?: number },
): Promise<MigrationPlan> {
  const ts = opts.ts ?? now();
  const ch = await getObjectiveChallengeById(sql, opts.challenge_id);
  if (!ch) throw new Error('generateMigrationPlan: challenge_not_found');
  if (ch.decision !== 'supersede') throw new Error('generateMigrationPlan: challenge must be decided supersede');
  const existing = await sql<Array<{ id: string }>>`SELECT id FROM migration_plans WHERE challenge_id = ${opts.challenge_id} LIMIT 1`;
  if (existing[0]) return (await getMigrationPlanById(sql, existing[0].id))!;

  const objective_id = ch.objective_id;
  const [krs, meetings, tasks, sunk, impact] = await Promise.all([
    sql<Array<{ id: string; description: string | null }>>`SELECT id, description FROM key_results WHERE objective_id = ${objective_id}`,
    sql<Array<{ id: string; topic: string | null }>>`SELECT id, topic FROM meetings WHERE primary_objective_id = ${objective_id}`,
    openTasksOf(sql, objective_id),
    getObjectiveCost(sql, objective_id),
    computeObjectiveImpact(sql, objective_id),
  ]);

  const body: MigrationPlanBody = {
    close_objective: true,
    krs: krs.map(k => ({ id: k.id, description: k.description ?? k.id })),
    budget: {
      sunk,
      release: {},
      note: 'no objective-level allocation (budgets are node-level) → nothing to release. Sunk spend is kept as history.',
    },
    meetings: meetings.map(m => ({ id: m.id, topic: m.topic ?? m.id })),
    tasks,                     // default is continue — cancellation happens only when the Authority picks it in the plan
    descendant_objectives: impact.descendant_objectives,
  };

  const id = ulid(ts);
  await sql`
    INSERT INTO migration_plans (id, org_id, objective_id, challenge_id, plan, status, created_at, updated_at)
    VALUES (${id}, ${opts.org_id}, ${objective_id}, ${opts.challenge_id}, ${sql.json(body as never)}, 'draft', ${ts}, ${ts})`;
  return (await getMigrationPlanById(sql, id))!;
}

export async function setMigrationTaskDisposition(
  sql: DB, opts: { plan_id: string; task_id: string; disposition: TaskDisposition; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const plan = await getMigrationPlanById(sql, opts.plan_id);
  if (!plan || plan.status !== 'draft') return false;
  const tasks = plan.plan.tasks.map(t => t.id === opts.task_id ? { ...t, disposition: opts.disposition } : t);
  if (!tasks.some(t => t.id === opts.task_id)) return false;
  const body = { ...plan.plan, tasks };
  await sql`UPDATE migration_plans SET plan = ${sql.json(body as never)}, updated_at = ${ts} WHERE id = ${opts.plan_id} AND status = 'draft'`;
  return true;
}

export async function decideMigrationPlan(
  sql: DB, opts: { plan_id: string; decision: 'approved' | 'rejected'; decided_by: string; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const res = await sql`
    UPDATE migration_plans SET status = ${opts.decision}, decided_by = ${opts.decided_by}, decided_at = ${ts}, updated_at = ${ts}
     WHERE id = ${opts.plan_id} AND status = 'draft'`;
  return res.count > 0;
}

export async function getMigrationPlanById(sql: DB, id: string): Promise<MigrationPlan | null> {
  const rows = await sql<Array<Parameters<typeof mapPlan>[0]>>`
    SELECT id, org_id, objective_id, challenge_id, plan, status, decided_by, decided_at, created_at, updated_at
      FROM migration_plans WHERE id = ${id} LIMIT 1`;
  return rows[0] ? mapPlan(rows[0]) : null;
}

export async function getMigrationPlanByChallenge(sql: DB, challenge_id: string): Promise<MigrationPlan | null> {
  const rows = await sql<Array<Parameters<typeof mapPlan>[0]>>`
    SELECT id, org_id, objective_id, challenge_id, plan, status, decided_by, decided_at, created_at, updated_at
      FROM migration_plans WHERE challenge_id = ${challenge_id} LIMIT 1`;
  return rows[0] ? mapPlan(rows[0]) : null;
}

export interface MigrationResult {
  objective_id: string;
  objective_closed: boolean;
  krs_retired: number;
  tasks_cancelled: number;
  tasks_continued: number;
  meetings_notified: number;
  budget_released: CostVector;
}

export async function executeMigrationPlan(
  sql: DB, opts: { plan_id: string; executed_by: string; ts?: number },
): Promise<MigrationResult> {
  const ts = opts.ts ?? now();
  const plan = await getMigrationPlanById(sql, opts.plan_id);
  if (!plan) throw new Error('executeMigrationPlan: plan_not_found');
  if (plan.status !== 'approved') throw new Error('executeMigrationPlan: plan must be approved');
  const b = plan.plan;
  const result: MigrationResult = {
    objective_id: plan.objective_id, objective_closed: false,
    krs_retired: 0, tasks_cancelled: 0, tasks_continued: 0, meetings_notified: 0, budget_released: {},
  };

  await sql.begin(async (tx) => {
    // Re-run lock (claim): take approved→executed first to prevent double-execute (it is a transaction, so a failure rolls back).
    const claim = await tx`UPDATE migration_plans SET status = 'executed', decided_by = ${opts.executed_by}, decided_at = ${ts}, updated_at = ${ts}
                            WHERE id = ${opts.plan_id} AND status = 'approved'`;
    if (claim.count === 0) throw new Error('executeMigrationPlan: plan not approved or already executed');

    if (b.close_objective) {
      await tx`UPDATE objectives SET status = 'closed', updated_at = ${ts} WHERE id = ${plan.objective_id} AND status <> 'closed'`;
      result.objective_closed = true;
    }
    // Retire only active · proposed — withdrawn · rejected are records of other principals so they are not overwritten, and for proposed there is nothing to deliberate once the objective is gone.
    // Written as an allow-list, not a negative condition, so a newly added state is not overwritten.
    const krIds = b.krs.map(k => k.id);
    if (krIds.length > 0) {
      const inForce = await tx`UPDATE key_results SET review_status = 'retired', retired_at = COALESCE(retired_at, ${ts})   -- the retirement time must exist so the retrospective can measure the period in force
                                 WHERE id = ANY(${krIds}) AND review_status = 'active'`;
      // A proposed KR was never in force — it is retired without retired_at, which the retrospective does not count as in force.
      const proposed = await tx`UPDATE key_results SET review_status = 'retired'
                                  WHERE id = ANY(${krIds}) AND review_status = 'proposed'`;
      result.krs_retired = inForce.count + proposed.count;
    }
    for (const t of b.tasks) {
      if (t.disposition === 'continue') { result.tasks_continued++; continue; }
      if (t.kind === 'action_item') await tx`UPDATE action_items SET status = 'abandoned' WHERE id = ${t.id} AND status NOT IN ('done','abandoned')`;
      else if (t.kind === 'action') await tx`UPDATE actions SET status = 'abandoned' WHERE id = ${t.id} AND status NOT IN ('verified','compensated','abandoned')`;
      else {
        // RETURNING gives the value after the update, so the previous state · holder is taken first by a CTE — carried on one audit line per expiry.
        const ex = await tx<Array<{ id: string; prev_status: string; prev_claimed_by: string | null }>>`
          WITH cur AS (SELECT id, status, claimed_by FROM execution_tasks WHERE id = ${t.id} AND status NOT IN ('done','expired') FOR UPDATE)
          UPDATE execution_tasks e SET status = 'expired', updated_at = ${ts} FROM cur c
           WHERE e.id = c.id AND e.status NOT IN ('done','expired')
          RETURNING e.id, c.status AS prev_status, c.claimed_by AS prev_claimed_by`;
        for (const r of ex) {
          await audit(tx as unknown as DB, { actor: opts.executed_by, op: 'TASK_EXPIRED', target_kind: 'execution_task', target_id: r.id, ts,
            ...(plan.org_id ? { org_id: plan.org_id } : {}),
            meta: { migration_plan: plan.id, objective_id: plan.objective_id, prev_status: r.prev_status, prev_claimed_by: r.prev_claimed_by } });
        }
      }
      result.tasks_cancelled++;
    }
  });
  // Meetings are not closed here — a meeting of a closed objective is blocked by assertMeetingObjectiveLive, and closing is left to the chair by notifying them.
  const { sendMessage } = await import('./messages.ts');
  for (const m of b.meetings) {
    const [mrow] = await sql<Array<{ chair: string | null; topic: string | null }>>`SELECT chair, topic FROM meetings WHERE id = ${m.id}`;
    if (mrow?.chair) {
      try {
        await sendMessage(sql, {
          from_agent: opts.executed_by, to_agent: mrow.chair, speech_act: 'INFORM',
          scope: 'meeting-supersede', org_id: plan.org_id, ts,
          subject: `the objective of meeting '${mrow.topic ?? m.topic}' was superseded — consider closing the meeting (cancel)`,
          payload: { kind: 'meeting_objective_superseded', meeting_id: m.id, objective_id: plan.objective_id, migration_plan: plan.id },
        });
      } catch { /* notify best-effort — a chair who is not an org member etc. does not block the execution either */ }
    }
    await audit(sql, { actor: opts.executed_by, op: 'WRITE', target_kind: 'meeting', target_id: m.id, org_id: plan.org_id, ts,
      reason: 'objective superseded — meeting notified (migration)', meta: { objective_id: plan.objective_id, migration_plan: plan.id, chair: mrow?.chair ?? null } });
    result.meetings_notified++;
  }
  return result;
}
