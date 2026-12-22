import type { DB } from './db.ts';
import { now } from './db.ts';
import { audit, type AuditTargetKind } from './perms.ts';
import { MEETING_AUTOCONVENE_CAP } from './meetings.ts';
import { claimableTaskIds, CLAIM_CAPS } from './execqueue.ts';

export type FrictionRule = 'meeting_loop' | 'task_starved' | 'review_churn' | 'decision_starved';

export interface DerivedFriction {
  rule: FrictionRule;
  subject_kind: AuditTargetKind;
  subject_id: string;
  /** The unit differs per rule (meeting count · stall ms · review count) — do not compare across rules. */
  magnitude: number;
  since: number;
  detail: Record<string, unknown>;
}

/** Same number as the auto-convene cap — both mean 'the point where more meetings do not resolve it', so if the cap changes, this threshold follows. */
export const MEETING_LOOP_THRESHOLD = MEETING_AUTOCONVENE_CAP;

/** An unknown ref_kind is not mapped and is counted as unmapped. The attention capability signal uses this table too — a separate mapping would drift, so add entries only here. */
const REF_KIND_TO_TARGET: Record<string, AuditTargetKind> = {
  action: 'action', kr: 'kr', objective: 'objective', intent: 'intent',
  execution_task: 'execution_task', job: 'job',
  objective_review: 'objective_review', review_request: 'review_request',
};

export function refKindToTarget(ref_kind: string | null | undefined): AuditTargetKind | null {
  return ref_kind ? (REF_KIND_TO_TARGET[ref_kind] ?? null) : null;
}

export interface MeetingLoopOpts { threshold?: number }

export async function findMeetingLoops(
  sql: DB, org_id: string, opts: MeetingLoopOpts = {},
): Promise<{ found: DerivedFriction[]; unmapped: number }> {
  const threshold = opts.threshold ?? MEETING_LOOP_THRESHOLD;
  // Also look at the count of closed meetings (threshold - 1 or more) — counting alone mistakes N meetings open at the same time for a repeating loop.
  // Attach ref_kind as a single row via LATERAL after aggregation — joining before aggregation multiplies the meeting count by the number of attention rows for the same ref.
  const rows = await sql<Array<{
    subject_id: string; ref_kind: string | null; attempts: number; decided: number;
    closed: number; open: number; since: string | number; last_at: string | number;
  }>>`
    WITH looped AS (
      SELECT m.spawned_from                                     AS subject_id,
             count(*)::int                                      AS attempts,
             count(*) FILTER (WHERE m.outcome = 'decided')::int  AS decided,
             count(*) FILTER (WHERE m.state = 'closed')::int     AS closed,
             count(*) FILTER (WHERE m.state <> 'closed')::int    AS open,
             min(m.created_at)                                   AS since,
             max(m.created_at)                                   AS last_at
        FROM meetings m
       WHERE m.org_id = ${org_id} AND m.spawned_from IS NOT NULL
       GROUP BY 1
      HAVING count(*) >= ${threshold}
         AND count(*) FILTER (WHERE m.state = 'closed') >= ${threshold - 1}
    )
    SELECT l.*, ai.ref_kind AS ref_kind
      FROM looped l
      LEFT JOIN LATERAL (
        SELECT a.ref_kind FROM attention_items a
         WHERE a.org_id = ${org_id} AND a.ref_id = l.subject_id
         ORDER BY a.updated_at DESC LIMIT 1
      ) ai ON TRUE
     ORDER BY l.attempts DESC`;
  const found: DerivedFriction[] = [];
  let unmapped = 0;
  for (const r of rows) {
    const kind = r.ref_kind ? REF_KIND_TO_TARGET[r.ref_kind] : undefined;
    if (!kind) { unmapped++; continue; }
    found.push({
      rule: 'meeting_loop', subject_kind: kind, subject_id: r.subject_id,
      magnitude: r.attempts, since: Number(r.since),
      detail: { attempts: r.attempts, decided: r.decided, closed: r.closed, still_open: r.open,
                ref_kind: r.ref_kind, last_at: Number(r.last_at), threshold },
    });
  }
  return { found, unmapped };
}

export const TASK_STARVED_MS = 24 * 60 * 60 * 1000;

export interface TaskStarvedOpts { nowTs?: number; thresholdMs?: number }

export interface TaskStarvedResult {
  found: DerivedFriction[];
  /** Number of tasks whose judgement was deferred because they require tools or an ACL — counted separately so 'nobody can claim it' is not mixed with 'we do not know'. */
  undecidable: number;
}

/** Eligibility uses claimableTaskIds as is (what a resident sees = what it can claim) — a separate version would let the two definitions diverge. An empty required_caps is contained in any capability set, so first filter resident candidates to CLAIM_CAPS holders. */
export async function findStarvedTasks(
  sql: DB, org_id: string, opts: TaskStarvedOpts = {},
): Promise<TaskStarvedResult> {
  const t = opts.nowTs ?? now();
  const thresholdMs = opts.thresholdMs ?? TASK_STARVED_MS;
  const cutoff = t - thresholdMs;

  const aged = await sql<Array<{ id: string; created_at: string | number; label: string | null;
    producer: string | null; required_caps: string[]; needs_more: boolean }>>`
    SELECT id, created_at, label, producer, required_caps,
           (cardinality(required_tools) > 0 OR cardinality(required_acl) > 0) AS needs_more
      FROM execution_tasks
     WHERE org_id = ${org_id} AND status = 'pending' AND created_at <= ${cutoff}
     ORDER BY created_at ASC, id ASC`;
  if (aged.length === 0) return { found: [], undecidable: 0 };

  // If even one row has caps that is not an array, jsonb_array_elements_text throws and the whole watchdog dies — hence the CASE wrapper.
  // Membership uses the same definition as perms.belongsToOrg (org_members ∪ agents.org_id).
  const residents = await sql<Array<{ agent_id: string; caps: string[] }>>`
    SELECT a.agent_id,
           ARRAY(SELECT jsonb_array_elements_text(
             CASE WHEN jsonb_typeof(a.execution_profile->'caps') = 'array'
                  THEN a.execution_profile->'caps' ELSE '[]'::jsonb END)) AS caps
      FROM agents a
     WHERE a.status = 'active'
       AND (a.org_id = ${org_id}
            OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${org_id} AND m.agent_id = a.agent_id))
     ORDER BY a.agent_id`;
  const claimers = residents.filter((s) => s.caps.some((c) => (CLAIM_CAPS as readonly string[]).includes(c)));

  // Pass the target ids as they are — without ids, the claimableTaskIds cap (500) truncates and the overflow tasks silently drop out as 'no resident can claim it'.
  const agedIds = aged.map((a) => a.id);
  const eligible = new Map<string, string[]>();
  for (const s of claimers) {
    const ids = await claimableTaskIds(sql, { agent_id: s.agent_id, org_id, caps: s.caps },
      { ts: t, created_before: cutoff, ids: agedIds });
    for (const id of ids) eligible.set(id, [...(eligible.get(id) ?? []), s.agent_id]);
  }

  const found: DerivedFriction[] = [];
  let undecidable = 0;
  for (const task of aged) {
    const residentIds = eligible.get(task.id);
    if (!residentIds || residentIds.length === 0) {
      if (task.needs_more) undecidable++;
      continue;
    }
    const age = t - Number(task.created_at);
    found.push({
      rule: 'task_starved', subject_kind: 'execution_task', subject_id: task.id,
      magnitude: age, since: Number(task.created_at),
      detail: { age_ms: age, eligible_residents: residentIds, required_caps: task.required_caps,
                caps_declared: task.required_caps.length > 0, label: task.label,
                producer: task.producer, threshold_ms: thresholdMs },
    });
  }
  return { found, undecidable };
}

export const REVIEW_CHURN_THRESHOLD = 8;

export const OBJECTIVE_UNDECIDED = ['draft', 'proposed'] as const;

export interface ReviewChurnOpts { threshold?: number }

export async function findReviewChurn(
  sql: DB, org_id: string, opts: ReviewChurnOpts = {},
): Promise<DerivedFriction[]> {
  const threshold = opts.threshold ?? REVIEW_CHURN_THRESHOLD;
  // pr.created_at > o.updated_at counts only reviews on this version — once the proposal changes, earlier reviews were deliberation on something else.
  const rows = await sql<Array<{ subject_id: string; reviews: number; authors: number;
    since: string | number; last_at: string | number; status: string; revision: number }>>`
    SELECT o.id                           AS subject_id,
           count(pr.id)::int              AS reviews,
           count(DISTINCT pr.author)::int AS authors,
           min(pr.created_at)             AS since,
           max(pr.created_at)             AS last_at,
           o.status                       AS status,
           o.revision                     AS revision
      FROM objectives o
      JOIN planning_reviews pr
        ON pr.org_id = o.org_id AND pr.target_kind = 'objective' AND pr.target_id = o.id
       AND pr.created_at > o.updated_at
     WHERE o.org_id = ${org_id} AND o.status = ANY(${[...OBJECTIVE_UNDECIDED]})
     GROUP BY o.id, o.status, o.revision
    HAVING count(pr.id) >= ${threshold}
     ORDER BY count(pr.id) DESC`;
  return rows.map((r) => ({
    rule: 'review_churn' as const, subject_kind: 'objective' as AuditTargetKind, subject_id: r.subject_id,
    magnitude: r.reviews, since: Number(r.since),
    detail: { reviews: r.reviews, distinct_reviewers: r.authors, status: r.status,
              revision: Number(r.revision), last_at: Number(r.last_at), threshold,
              counted_since: 'objective.updated_at' },
  }));
}

export const DECISION_STARVED_MS = 2 * 24 * 60 * 60 * 1000;

export interface DecisionStarvedOpts { nowTs?: number; decisionMs?: number }

/** State only the required capability, not the holders — capabilities live in the signed token, not the DB, so holders cannot be known. */
export const DECISION_CAPS = ['okr:write', 'okr:ratify'] as const;

export async function findStarvedDecisions(
  sql: DB, org_id: string, opts: DecisionStarvedOpts = {},
): Promise<DerivedFriction[]> {
  const t = opts.nowTs ?? now();
  const thresholdMs = opts.decisionMs ?? DECISION_STARVED_MS;
  const cutoff = t - thresholdMs;

  // The clock is updated_at — when a proposal is edited, deliberation restarts, so the waiting clock restarts too.
  const krs = await sql<Array<{ id: string; objective_ref: string | null; kr_type: string | null;
    updated_at: string | number; description: string | null; proposed_by: string | null }>>`
    SELECT id, objective_ref, kr_type, updated_at, left(description, 160) AS description, proposed_by
      FROM key_results
     WHERE org_id = ${org_id} AND review_status = 'proposed' AND updated_at <= ${cutoff}
     ORDER BY updated_at ASC`;

  const objs = await sql<Array<{ id: string; objective_ref: string; status: string;
    updated_at: string | number; revision: number; title: string }>>`
    SELECT id, objective_ref, status, updated_at, revision, title
      FROM objectives
     WHERE org_id = ${org_id} AND status = ANY(${[...OBJECTIVE_UNDECIDED]}) AND updated_at <= ${cutoff}
     ORDER BY updated_at ASC`;

  // A metric is counted from created_at — updated_at changes on every observation, so a metric that keeps receiving values would never be caught.
  const mets = await sql<Array<{ id: string; name: string; unit: string | null;
    created_at: string | number; source_kind: string | null }>>`
    SELECT id, name, unit, created_at, source_kind
      FROM metrics
     WHERE org_id = ${org_id} AND status = 'proposed' AND created_at <= ${cutoff}
     ORDER BY created_at ASC`;

  // Each request queue is decided by a different capability — change the capabilities in REQUEST_SHAPE together with the guard of each decide route.
  // The clock is created_at — a request's content does not change until decided, and updated_at changes at decision time.
  const reqs = await sql<Array<{ q: string; id: string; created_at: string | number; requested_by: string | null; reason: string | null; ref: string | null }>>`
    SELECT 'review_request' AS q, id, created_at, requested_by, left(reason, 160) AS reason, objective_id AS ref
      FROM objective_review_requests WHERE org_id = ${org_id} AND state = 'pending' AND created_at <= ${cutoff}
    UNION ALL
    SELECT 'objective_challenge', id, created_at, opened_by, left(argument, 160), objective_id
      FROM objective_challenges WHERE org_id = ${org_id} AND decision = 'pending' AND created_at <= ${cutoff}
    UNION ALL
    SELECT 'declassify_request', id, created_at, requested_by, left(reason, 160), belief_memory_id
      FROM declassify_requests WHERE org_id = ${org_id} AND state = 'pending' AND created_at <= ${cutoff}
    UNION ALL
    SELECT 'suspension_request', id, created_at, requested_by, left(reason, 160), agent_id
      FROM agent_suspension_requests WHERE org_id = ${org_id} AND state = 'pending' AND created_at <= ${cutoff}
    ORDER BY created_at ASC`;
  const REQUEST_SHAPE: Record<string, { kind: AuditTargetKind; caps: readonly string[]; ref: string }> = {
    review_request:      { kind: 'review_request',     caps: ['okr:write'],          ref: 'objective_id' },
    objective_challenge: { kind: 'objective_challenge', caps: ['okr:write'],         ref: 'objective_id' },
    declassify_request:  { kind: 'declassify_request', caps: ['belief:declassify'],  ref: 'belief_memory_id' },
    suspension_request:  { kind: 'suspension_request', caps: ['agent:suspend'],      ref: 'agent_id' },
  };

  const mk = (kind: AuditTargetKind, id: string, since: number, detail: Record<string, unknown>, caps: readonly string[] = DECISION_CAPS): DerivedFriction => ({
    rule: 'decision_starved', subject_kind: kind, subject_id: id,
    magnitude: t - since, since,
    detail: { waiting_ms: t - since, requires_cap: [...caps], threshold_ms: thresholdMs, ...detail },
  });

  return [
    ...krs.map((r) => mk('kr', r.id, Number(r.updated_at), {
      proposal_kind: 'key_result', objective_ref: r.objective_ref, kr_type: r.kr_type,
      proposed_by: r.proposed_by, description: r.description,
    })),
    ...objs.map((r) => mk('objective', r.id, Number(r.updated_at), {
      proposal_kind: 'objective', objective_ref: r.objective_ref, status: r.status,
      revision: Number(r.revision), title: r.title,
    })),
    ...mets.map((r) => mk('metric', r.id, Number(r.created_at), {
      proposal_kind: 'metric', name: r.name, unit: r.unit,
      source_kind: r.source_kind, has_source: r.source_kind != null,
    })),
    ...reqs.map((r) => {
      const shape = REQUEST_SHAPE[r.q]!;
      // subject is the request or challenge row itself — using the target objective would make the (rule, subject) key collide with the same objective's pending proposal, and the sweep would skip one of them.
      return mk(shape.kind, r.id, Number(r.created_at), {
        proposal_kind: r.q, requested_by: r.requested_by, reason: r.reason, [shape.ref]: r.ref,
      }, shape.caps);
    }),
  ];
}

export interface FrictionScan {
  found: DerivedFriction[];
  blind: { meeting_unmapped_ref: number; task_undecidable: number };
}

/** The meeting and review thresholds are taken under separate names — both are called threshold, so merging them as an intersection type lets { threshold: 5 } pass the type check and be silently ignored. */
export type FrictionOpts = TaskStarvedOpts & DecisionStarvedOpts & {
  meeting_threshold?: number;
  review_threshold?: number;
};

export async function listDerivedFriction(
  sql: DB, org_id: string, opts: FrictionOpts = {},
): Promise<FrictionScan> {
  const mOpts = opts.meeting_threshold !== undefined ? { threshold: opts.meeting_threshold } : {};
  const rOpts = opts.review_threshold !== undefined ? { threshold: opts.review_threshold } : {};
  const tOpts = {
    ...(opts.nowTs !== undefined ? { nowTs: opts.nowTs } : {}),
    ...(opts.thresholdMs !== undefined ? { thresholdMs: opts.thresholdMs } : {}),
  };
  const dOpts = {
    ...(opts.nowTs !== undefined ? { nowTs: opts.nowTs } : {}),
    ...(opts.decisionMs !== undefined ? { decisionMs: opts.decisionMs } : {}),
  };
  const loops = await findMeetingLoops(sql, org_id, mOpts);
  const starved = await findStarvedTasks(sql, org_id, tOpts);
  const churn = await findReviewChurn(sql, org_id, rOpts);
  const decisions = await findStarvedDecisions(sql, org_id, dOpts);
  return {
    found: [...loops.found, ...starved.found, ...churn, ...decisions],
    blind: { meeting_unmapped_ref: loops.unmapped, task_undecidable: starved.undecidable },
  };
}

/** Record once per (rule, subject) — friction is a persistent state, so recording on every beat would pile up the same line. So friction that was resolved and then reappears is not recorded again (listDerivedFriction answers the current state). */
export async function sweepDerivedFriction(
  sql: DB, org_id: string, opts: FrictionOpts = {},
): Promise<{ found: number; emitted: number; blind: FrictionScan['blind'] }> {
  const ts = opts.nowTs ?? now();
  const scan = await listDerivedFriction(sql, org_id, opts);
  if (scan.found.length === 0) return { found: 0, emitted: 0, blind: scan.blind };

  // Narrow by target_kind · target_id to use idx_audit_target — filtering by op alone has no index.
  const kinds = [...new Set(scan.found.map((f) => f.subject_kind))];
  const ids = scan.found.map((f) => f.subject_id);
  const prior = await sql<Array<{ target_id: string; rule: string | null }>>`
    SELECT target_id, meta_json->>'rule' AS rule
      FROM audit_log
     WHERE op = 'FRICTION_DERIVED' AND org_id = ${org_id}
       AND target_kind = ANY(${kinds}) AND target_id = ANY(${ids})`;
  const seen = new Set(prior.map((p) => `${p.rule} ${p.target_id}`));

  let emitted = 0;
  for (const f of scan.found) {
    if (seen.has(`${f.rule} ${f.subject_id}`)) continue;
    await audit(sql, {
      actor: 'system:friction', op: 'FRICTION_DERIVED',
      target_kind: f.subject_kind, target_id: f.subject_id, ts, org_id,
      reason: frictionReason(f),
      meta: { rule: f.rule, magnitude: f.magnitude, since: f.since, ...f.detail },
    });
    emitted++;
  }
  return { found: scan.found.length, emitted, blind: scan.blind };
}

/** State facts only and do not say what to do — friction is input to an investigation, not a verdict on the organization. */
function frictionReason(f: DerivedFriction): string {
  switch (f.rule) {
    case 'meeting_loop':
      return `${f.magnitude} meetings convened for the same ref, ${f.detail['decided'] ?? 0} of them decided, and it was convened again`;
    case 'task_starved':
      return `pending ${Math.round(f.magnitude / 3600000)}h while ${(f.detail['eligible_residents'] as string[] | undefined)?.length ?? 0} resident(s) could claim it`;
    case 'review_churn':
      return `${f.magnitude} reviews accumulated while the objective is still '${f.detail['status']}'`;
    case 'decision_starved':
      // Proposals (KR·objective·metric) use "proposed", requests and challenges use "opened" — match the verb to the fact.
      return `${f.detail['proposal_kind']} ${f.detail['requested_by'] !== undefined ? 'opened' : 'proposed'} ${Math.round(f.magnitude / 86400000)}d ago and still awaiting a decision that requires ${(f.detail['requires_cap'] as string[]).join(' or ')}`;
  }
}
