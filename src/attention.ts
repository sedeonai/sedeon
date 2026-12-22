import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { getKRsWithProgress, OFF_TRACK_PROGRESS } from './okr.ts';
import { scanUnresolvedFailures } from './watchdog.ts';
import { scanStaleActions } from './actions.ts';
import { audit, queryAudit, listOrgMembers } from './perms.ts';
import { createMeeting, hasOpenMeetingFor, meetingAttemptsFor, MEETING_AUTOCONVENE_CAP } from './meetings.ts';
import { pendingResolutionIntents } from './resolutions.ts';
import { realityEntityRef, evaluateCriterion, criterionTarget, type SuccessCriterion } from './transactions.ts';
import { currentRealityBelief } from './reality-belief.ts';
import type { ExecutionPurpose } from './execution.ts';
import { findObjectivesNeedingReview } from './objective-review.ts';
import { refKindToTarget } from './friction.ts';

export const MEETING_TIMEBOX_MS = 4 * 60 * 60 * 1000;

export interface PriorityPolicy {
  mission_weight: number;
  severity_weight: number;
  age_weight: number;
  confidence_weight: number;
  age_ref_ms: number;
  meeting_threshold: number;
  briefing_threshold: number;
}

export const DEFAULT_PRIORITY_POLICY: PriorityPolicy = {
  mission_weight: 0.4,
  severity_weight: 0.3,
  age_weight: 0.2,
  confidence_weight: 0.1,
  age_ref_ms: 7 * 24 * 3600_000,
  // age 0 has a maximum score of 0.8 (mission + severity + confidence) — the meeting threshold sits below it so a very severe item convenes at once.
  meeting_threshold: 0.75,
  briefing_threshold: 0.45,
};

export async function loadPriorityPolicy(sql: DB, org_id: string): Promise<PriorityPolicy> {
  const rows = await sql<Array<{ compiled_truth: string }>>`
    SELECT compiled_truth FROM memories
     WHERE org_id = ${org_id} AND agent_id IS NULL AND type = 'core'
       AND invalid_at IS NULL AND meta_json->>'kind' = 'priority_policy'
     ORDER BY valid_at DESC LIMIT 1
  `;
  let policy = DEFAULT_PRIORITY_POLICY;
  if (rows.length > 0) {
    try { policy = { ...DEFAULT_PRIORITY_POLICY, ...JSON.parse(rows[0]!.compiled_truth) }; }
    catch { policy = DEFAULT_PRIORITY_POLICY; }   // a broken policy must not stop the cycle — continue with the default
  }
  return policy;
}

export interface ResolutionPolicy {
  reality_txn: { failed: number; unknown: number };
  /** Not read anywhere yet — declared only. */
  confidence_floor: number;
  candidates_failed: string[];
}

export const DEFAULT_RESOLUTION_POLICY: ResolutionPolicy = {
  reality_txn: { failed: 0.9, unknown: 0.6 },
  confidence_floor: 0.5,
  candidates_failed: ['reconcile', 'abandon', 'meeting'],
};

export async function loadResolutionPolicy(sql: DB, org_id: string): Promise<ResolutionPolicy> {
  const rows = await sql<Array<{ compiled_truth: string }>>`
    SELECT compiled_truth FROM memories
     WHERE org_id = ${org_id} AND agent_id IS NULL AND type = 'core'
       AND invalid_at IS NULL AND meta_json->>'kind' = 'resolution_policy'
     ORDER BY valid_at DESC LIMIT 1
  `;
  if (rows.length > 0) {
    try { return { ...DEFAULT_RESOLUTION_POLICY, ...JSON.parse(rows[0]!.compiled_truth) }; }
    catch { return DEFAULT_RESOLUTION_POLICY; }   // a broken policy must not stop the cycle — continue with the default
  }
  return DEFAULT_RESOLUTION_POLICY;
}

export type ApprovalStrategy = 'auto' | 'manual';
export type ApprovalKind = 'operation' | 'recovery' | 'epistemic' | 'governance';

export interface ApprovalPolicy {
  /** Only recovery is read today (createResolutionDecision) — the other kinds are declared only. */
  strategy: Record<ApprovalKind, ApprovalStrategy>;
  approval_timeout_ms: number;
}

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = {
  strategy: { operation: 'auto', recovery: 'manual', epistemic: 'manual', governance: 'manual' },
  approval_timeout_ms: 48 * 3600_000,
};

/** reconcile and inverse change outside reality, so they are recovery (subject to approval) — abandon changes internal state only. */
export function approvalKindOf(resolution: 'abandon' | 'reconcile' | 'inverse'): ApprovalKind {
  return resolution === 'abandon' ? 'operation' : 'recovery';
}

export async function loadApprovalPolicy(sql: DB, org_id: string): Promise<ApprovalPolicy> {
  const rows = await sql<Array<{ compiled_truth: string }>>`
    SELECT compiled_truth FROM memories
     WHERE org_id = ${org_id} AND agent_id IS NULL AND type = 'core'
       AND invalid_at IS NULL AND meta_json->>'kind' = 'approval_policy'
     ORDER BY valid_at DESC LIMIT 1
  `;
  let policy = DEFAULT_APPROVAL_POLICY;
  if (rows.length > 0) {
    try {
      const parsed = JSON.parse(rows[0]!.compiled_truth) as Partial<ApprovalPolicy>;
      policy = { ...DEFAULT_APPROVAL_POLICY, ...parsed, strategy: { ...DEFAULT_APPROVAL_POLICY.strategy, ...(parsed.strategy ?? {}) } };
    } catch { policy = DEFAULT_APPROVAL_POLICY; }   // a broken policy must not stop the cycle — continue with the default
  }
  // An override used by simulations and the harness — in operation, change it through approval_policy.
  const t = Number(process.env['SEDEON_APPROVAL_TIMEOUT_MS']);
  if (Number.isFinite(t) && t > 0) policy = { ...policy, approval_timeout_ms: t };
  return policy;
}

export interface EscalationPolicy {
  remind_after_ms: number;
  repeat_every_ms: number;
  max_level: number;
}

export const DEFAULT_ESCALATION_POLICY: EscalationPolicy = {
  remind_after_ms: 2 * 24 * 3600_000,
  repeat_every_ms: 2 * 24 * 3600_000,
  max_level: 5,
};

export async function loadEscalationPolicy(sql: DB, org_id: string): Promise<EscalationPolicy> {
  const rows = await sql<Array<{ compiled_truth: string }>>`
    SELECT compiled_truth FROM memories
     WHERE org_id = ${org_id} AND agent_id IS NULL AND type = 'core'
       AND invalid_at IS NULL AND meta_json->>'kind' = 'escalation_policy'
     ORDER BY valid_at DESC LIMIT 1
  `;
  let policy = DEFAULT_ESCALATION_POLICY;
  if (rows.length > 0) {
    try { policy = { ...DEFAULT_ESCALATION_POLICY, ...JSON.parse(rows[0]!.compiled_truth) }; }
    catch { policy = DEFAULT_ESCALATION_POLICY; }   // a broken policy must not stop the cycle — continue with the default
  }
  // An override of the same kind as approval_timeout above.
  const s = Number(process.env['SEDEON_APPROVAL_ESCALATION_MS']);
  if (Number.isFinite(s) && s > 0) policy = { ...policy, remind_after_ms: s, repeat_every_ms: s };
  return policy;
}

function resolutionSelectionOn(): boolean {
  return /\b(on|all)\b/.test(process.env['SEDEON_RESOLUTION_SELECTION'] ?? 'off');
}

/** An outcome candidate is only a proposal — reconcile and inverse are not called automatically; the meeting chooses. */
function selectResolution(it: AttentionItemRow, rp: ResolutionPolicy): { candidates: string[] } | null {
  if (!resolutionSelectionOn()) return null;
  if (it.type !== 'REALITY_TXN') return null;
  if (it.meta_json['status'] !== 'failed') return null;   // unknown must first be observed to learn what happened — it is not a reconcile target
  return { candidates: rp.candidates_failed };
}

// Change this together with attention_items_type_check in the schema — a value added only here hits the CHECK on INSERT.
// A value present only in the CHECK (DECLASSIFY_REQUEST) is a reserved slot.
export type AttentionType = 'OFF_TRACK' | 'SOURCE_STALE' | 'WATCHDOG' | 'NEW_PROPOSAL' | 'BELIEF_CHALLENGE' | 'STALE_ACTION' | 'REALITY_TXN' | 'REVIEW_REQUIRED' | 'CAPABILITY_GAP';

export function attentionMeetingPurpose(type: AttentionType): ExecutionPurpose | undefined {
  switch (type) {
    case 'REALITY_TXN':
    case 'STALE_ACTION':
    case 'WATCHDOG':
      return 'INCIDENT';
    case 'OFF_TRACK':
      return 'OBJECTIVE';
    case 'SOURCE_STALE':
      return 'MAINTENANCE';
    default:
      return undefined;
  }
}
export type AttentionState = 'open' | 'triaged' | 'consumed' | 'ignored' | 'closed';
export type AttentionConsumer = 'meeting' | 'meeting_pending' | 'meeting_capped' | 'processing' | 'briefing' | 'ask_agent' | 'active_source' | 'ignore'
  // 'briefing' is no longer used — it remains only in old rows.
  | 'planning' | 'acceptance' | 'operator' | 'unassigned';

/** For consumer, write where the item is actually visible — if no owner is decided, expose it as unassigned. */
export function surfaceFor(type: AttentionType, ref_kind: string): AttentionConsumer {
  if (type === 'NEW_PROPOSAL') return 'planning';
  if (type === 'REVIEW_REQUIRED') return ref_kind === 'execution_task' ? 'acceptance' : 'planning';
  if (type === 'WATCHDOG') return 'operator';
  return 'unassigned';
}

export interface AttentionInput {
  type: AttentionType;
  ref_kind: string;
  ref_id: string;
  severity: number;
  confidence: number;
  meta?: Record<string, unknown>;
}

export interface AttentionItemRow {
  id: string; org_id: string; type: AttentionType; ref_kind: string | null; ref_id: string;
  score: number; state: AttentionState; consumer: AttentionConsumer | null;
  first_seen: number; last_seen: number; meta_json: Record<string, unknown>;
}

/** The same (org_id, type, ref_id) is one item until it closes — if detected again, reopen it and keep first_seen unchanged (age accumulates). */
export async function upsertAttentionItem(sql: DB, org_id: string, input: AttentionInput, ts: number): Promise<{ id: string; created: boolean }> {
  const id = ulid(ts);
  const meta = { severity: input.severity, confidence: input.confidence, ...(input.meta ?? {}) };
  const inserted = await sql<Array<{ id: string }>>`
    INSERT INTO attention_items
      (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, meta_json, created_at, updated_at)
    VALUES
      (${id}, ${org_id}, ${input.type}, ${input.ref_kind}, ${input.ref_id}, 0, 'open', NULL,
       ${ts}, ${ts}, ${sql.json(meta as never)}, ${ts}, ${ts})
    ON CONFLICT (org_id, type, ref_id) WHERE state <> 'closed'
    DO UPDATE SET last_seen = ${ts}, updated_at = ${ts}, meta_json = ${sql.json(meta as never)},
                  state = 'open'
    RETURNING id, (xmax = 0) AS created
  `;
  // (xmax = 0) means a newly inserted row, otherwise an updated row.
  const row = inserted[0] as unknown as { id: string; created: boolean };
  return { id: row.id, created: row.created };
}

/** Closes open items that are not in activeRefIds — call it only after collecting every live condition of that type. */
async function closeResolvedIssues(sql: DB, org_id: string, type: string, activeRefIds: string[], ts: number): Promise<number> {
  const rows = await sql<Array<{ id: string }>>`
    UPDATE attention_items SET state = 'closed', updated_at = ${ts}
     WHERE org_id = ${org_id} AND type = ${type} AND state <> 'closed'
       AND ${activeRefIds.length > 0 ? sql`ref_id <> ALL(${activeRefIds})` : sql`TRUE`}
    RETURNING id
  `;
  return rows.length;
}

async function closeResolvedWatchdog(sql: DB, org_id: string, activeRefIds: string[], ts: number): Promise<number> {
  const rows = await sql<Array<{ id: string }>>`
    WITH gone AS (
      SELECT a.id,
             CASE WHEN j.id IS NULL THEN 'job_missing'
                  WHEN j.state = 'failed' AND s.id IS NOT NULL THEN 'superseded_by_success'
                  WHEN j.state = 'failed' THEN 'not_in_scan'
                  ELSE 'job_' || j.state END AS reason,
             s.id AS superseded_by
        FROM attention_items a
        LEFT JOIN jobs j ON j.id = a.ref_id
        LEFT JOIN LATERAL (
          SELECT d.id FROM jobs d
           WHERE j.id IS NOT NULL AND d.kind = j.kind AND d.payload = j.payload AND d.state = 'done'
             AND (d.created_at > j.created_at OR (d.created_at = j.created_at AND d.id > j.id))
           ORDER BY d.created_at ASC, d.id ASC LIMIT 1) s ON TRUE
       WHERE a.org_id = ${org_id} AND a.type = 'WATCHDOG' AND a.state <> 'closed'
         AND ${activeRefIds.length > 0 ? sql`a.ref_id <> ALL(${activeRefIds})` : sql`TRUE`})
    UPDATE attention_items a
       SET state = 'closed', updated_at = ${ts},
           meta_json = a.meta_json || jsonb_strip_nulls(jsonb_build_object(
             'close_reason', g.reason, 'closed_at', ${ts}::bigint, 'closed_by', 'system:attention', 'superseded_by', g.superseded_by))
      FROM gone g
     WHERE a.id = g.id
    RETURNING a.id`;
  return rows.length;
}

export async function scanAttention(sql: DB, org_id: string, opts: { ts?: number } = {}): Promise<{ created: number; total: number; resolved: number }> {
  const ts = opts.ts ?? now();
  const rp = await loadResolutionPolicy(sql, org_id);
  let created = 0, total = 0;

  const offTrackRefs: string[] = [];
  const krs = await getKRsWithProgress(sql, org_id);
  for (const kr of krs) {
    if (kr.status !== 'metric_backed' || kr.progress == null) continue;
    if (kr.progress >= OFF_TRACK_PROGRESS) continue;
    total++;
    offTrackRefs.push(kr.id);
    const severity = Math.min(1, Math.max(0, 1 - kr.progress));
    const confidence = kr.metric_status === 'active' ? 1 : 0.5;
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'OFF_TRACK', ref_kind: 'kr', ref_id: kr.id, severity, confidence,
      meta: { objective_ref: kr.objective_ref, description: kr.description, progress: kr.progress, metric_name: kr.metric_name, kr_type: kr.kr_type },
    }, ts);
    if (r.created) created++;
  }

  // Look at failures not yet resolved, without a window — with the alert's 1-hour window the item would close an hour later, never aging or rising to a meeting.
  const watchdogRefs: string[] = [];
  const f = await scanUnresolvedFailures(sql, org_id, { ts });
  for (const j of f.failed) {
    total++;
    watchdogRefs.push(j.id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'WATCHDOG', ref_kind: 'job', ref_id: j.id, severity: 0.8, confidence: 1,
      meta: { kind: j.kind, error: j.error, failure: 'failed' },
    }, ts);
    if (r.created) created++;
  }
  for (const j of f.stuck) {
    total++;
    watchdogRefs.push(j.id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'WATCHDOG', ref_kind: 'job', ref_id: j.id, severity: 0.6, confidence: 1,
      meta: { kind: j.kind, failure: 'stuck' },
    }, ts);
    if (r.created) created++;
  }

  const staleRefs: string[] = [];
  const stale = await scanStaleActions(sql, org_id, { ts });
  for (const a of stale) {
    total++;
    staleRefs.push(a.id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'STALE_ACTION', ref_kind: 'action', ref_id: a.id, severity: 0.7, confidence: 1,
      meta: { description: a.description, owner: a.owner, status: a.status, source_id: a.source_id },
    }, ts);
    if (r.created) created++;
  }

  const txnRefs: string[] = [];
  const intents = await sql<Array<{
    intent_id: string; has_failed: boolean; open_attempts: number; err: string | null;
    adapter: string; action_kind: string;
    params: Record<string, unknown>; receipt: Record<string, unknown> | null; expected: SuccessCriterion;
  }>>`
    SELECT intent_id,
           bool_or(status = 'failed') AS has_failed,
           count(*) FILTER (WHERE status IN ('failed','unknown'))::int AS open_attempts,
           (array_agg(last_error ORDER BY created_at DESC) FILTER (WHERE status IN ('failed','unknown')))[1] AS err,
           (array_agg(adapter ORDER BY created_at DESC))[1] AS adapter,
           (array_agg(action_kind ORDER BY created_at DESC))[1] AS action_kind,
           (array_agg(params ORDER BY created_at DESC))[1] AS params,
           (array_agg(receipt ORDER BY created_at DESC))[1] AS receipt,
           (array_agg(expected ORDER BY created_at DESC))[1] AS expected
      FROM actions
     WHERE org_id = ${org_id} AND intent_id IS NOT NULL
     GROUP BY intent_id
    HAVING NOT bool_or(status = 'verified') AND count(*) FILTER (WHERE status IN ('failed','unknown')) > 0
  `;
  for (const it of intents) {
    const ref = realityEntityRef({ adapter: it.adapter, action_kind: it.action_kind, params: it.params, receipt: it.receipt });
    const belief = ref ? await currentRealityBelief(sql, org_id, ref.entity_ref) : null;

    if (ref && belief && evaluateCriterion(it.expected, belief.observed)) continue;

    const status: 'failed' | 'unknown' = ref
      ? (belief ? 'failed' : 'unknown')          // failed if observed and different · unknown if not observed
      : (it.has_failed ? 'failed' : 'unknown');

    total++;
    txnRefs.push(it.intent_id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'REALITY_TXN', ref_kind: 'intent', ref_id: it.intent_id,
      severity: status === 'failed' ? rp.reality_txn.failed : rp.reality_txn.unknown, confidence: 1,
      meta: {
        status, action_kind: it.action_kind, error: it.err, attempts: it.open_attempts,
        ...(ref ? { entity_ref: ref.entity_ref, expected: criterionTarget(it.expected), believed: belief?.observed ?? null } : {}),
      },
    }, ts);
    if (r.created) created++;
  }

  const reviewRefs: string[] = [];
  const needing = await findObjectivesNeedingReview(sql, org_id, ts);
  for (const o of needing) {
    total++;
    reviewRefs.push(o.objective_id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'REVIEW_REQUIRED', ref_kind: 'objective', ref_id: o.objective_id, severity: 0.5, confidence: 1,
      meta: { title: o.title, objective_ref: o.objective_ref, end_date: o.end_date, quarter: o.quarter, primary_owner_node_id: o.primary_owner_node_id },
    }, ts);
    if (r.created) created++;
  }

  // Raise an open retrospective regardless of end_date — the condition above misses an objective with no end_date.
  const openReviews = await sql<Array<{ id: string; objective_id: string; authored_by: string | null; round: number; created_at: string }>>`
    SELECT r.id, r.objective_id, r.authored_by, r.round, r.created_at
      FROM objective_reviews r
     WHERE r.org_id = ${org_id} AND r.validation = 'pending'`;
  for (const r of openReviews) {
    total++;
    reviewRefs.push(r.id);
    const a = await upsertAttentionItem(sql, org_id, {
      type: 'REVIEW_REQUIRED', ref_kind: 'objective_review', ref_id: r.id, severity: 0.5, confidence: 1,
      meta: { kind: 'review_open', objective_id: r.objective_id, round: r.round,
        authored_by: r.authored_by, waiting_on: r.authored_by ? 'validation' : 'authoring',
        opened_at: Number(r.created_at) },
    }, ts);
    if (a.created) created++;
  }

  const submittedTasks = await sql<Array<{ id: string; ref: string; label: string | null; submitted_by: string | null; submitted_at: string | null; objective_id: string | null }>>`
    SELECT id, ref, label, submitted_by, submitted_at, objective_id FROM execution_tasks
     WHERE org_id = ${org_id} AND status = 'submitted'`;
  for (const t of submittedTasks) {
    total++;
    reviewRefs.push(t.id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'REVIEW_REQUIRED', ref_kind: 'execution_task', ref_id: t.id, severity: 0.5, confidence: 1,
      meta: { kind: 'task_acceptance', task_ref: t.ref, title: t.label ?? t.ref, submitted_by: t.submitted_by,
        submitted_at: t.submitted_at == null ? null : Number(t.submitted_at), objective_id: t.objective_id },
    }, ts);
    if (r.created) created++;
  }

  const proposalRefs: string[] = [];
  const pendingObjectives = await sql<Array<{ id: string; objective_ref: string; title: string; created_at: string }>>`
    SELECT id, objective_ref, title, created_at FROM objectives
     WHERE org_id = ${org_id} AND status = 'proposed'`;
  for (const o of pendingObjectives) {
    total++;
    proposalRefs.push(o.id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'NEW_PROPOSAL', ref_kind: 'objective', ref_id: o.id, severity: 0.5, confidence: 1,
      meta: { kind: 'objective', objective_ref: o.objective_ref, title: o.title, proposed_at: Number(o.created_at) },
    }, ts);
    if (r.created) created++;
  }
  // Do not filter by objective status — a KR of a proposed objective can also be ratified by a human. Only dead objectives are excluded.
  const pendingKrs = await sql<Array<{ id: string; objective_ref: string; description: string; kr_type: string; created_at: string; obj_status: string }>>`
    SELECT k.id, k.objective_ref, k.description, k.kr_type, k.created_at, o.status AS obj_status
      FROM key_results k JOIN objectives o ON o.id = k.objective_id AND o.org_id = k.org_id
     WHERE k.org_id = ${org_id} AND k.review_status = 'proposed'
       AND o.status NOT IN ('rejected', 'archived', 'closed')`;
  for (const k of pendingKrs) {
    total++;
    proposalRefs.push(k.id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'NEW_PROPOSAL', ref_kind: 'kr', ref_id: k.id, severity: 0.5, confidence: 1,
      meta: { kind: 'kr', objective_ref: k.objective_ref, description: k.description, kr_type: k.kr_type,
        proposed_at: Number(k.created_at), objective_status: k.obj_status },
    }, ts);
    if (r.created) created++;
  }

  const pendingRequests = await sql<Array<{ id: string; objective_id: string; reason: string; requested_by: string; created_at: string }>>`
    SELECT q.id, q.objective_id, q.reason, q.requested_by, q.created_at
      FROM objective_review_requests q
     WHERE q.org_id = ${org_id} AND q.state = 'pending'`;
  for (const q of pendingRequests) {
    total++;
    proposalRefs.push(q.id);
    const r = await upsertAttentionItem(sql, org_id, {
      type: 'NEW_PROPOSAL', ref_kind: 'review_request', ref_id: q.id, severity: 0.5, confidence: 1,
      meta: { kind: 'review_request', description: `retrospective requested: ${q.reason}`, objective_id: q.objective_id,
        requested_by: q.requested_by, proposed_at: Number(q.created_at) },
    }, ts);
    if (r.created) created++;
  }

  let resolved = 0;
  resolved += await closeResolvedIssues(sql, org_id, 'OFF_TRACK', offTrackRefs, ts);
  resolved += await closeResolvedWatchdog(sql, org_id, watchdogRefs, ts);
  resolved += await closeResolvedIssues(sql, org_id, 'STALE_ACTION', staleRefs, ts);
  resolved += await closeResolvedIssues(sql, org_id, 'REALITY_TXN', txnRefs, ts);
  resolved += await closeResolvedIssues(sql, org_id, 'REVIEW_REQUIRED', reviewRefs, ts);
  resolved += await closeResolvedIssues(sql, org_id, 'NEW_PROPOSAL', proposalRefs, ts);
  const capGapActive = await sql<Array<{ ref_id: string }>>`
    SELECT a.ref_id FROM attention_items a JOIN execution_tasks t ON t.id = a.ref_id
     WHERE a.org_id = ${org_id} AND a.type = 'CAPABILITY_GAP' AND a.state <> 'closed' AND t.status IN ('pending','claimed')`;
  resolved += await closeResolvedIssues(sql, org_id, 'CAPABILITY_GAP', capGapActive.map(r => r.ref_id), ts);

  return { created, total, resolved };
}

export function computeScore(item: { meta_json: Record<string, unknown>; first_seen: number }, policy: PriorityPolicy, ts: number): number {
  const severity = num(item.meta_json['severity'], 0.5);
  const confidence = num(item.meta_json['confidence'], 0.5);
  const mission = num(item.meta_json['mission_impact'], 1);
  const ageTerm = Math.max(0, (ts - item.first_seen) / policy.age_ref_ms);   // no upper bound — a long-standing item eventually crosses the threshold
  return policy.mission_weight * mission
       + policy.severity_weight * severity
       + policy.confidence_weight * confidence
       + policy.age_weight * ageTerm;
}
function num(v: unknown, d: number): number { return typeof v === 'number' && isFinite(v) ? v : d; }

// OFF_TRACK is a meeting target only for a committed KR — so one challenge or learning objective does not open a decision meeting.
export function isMeetingEligible(item: { type: AttentionType; meta_json: Record<string, unknown> }): boolean {
  if (item.type === 'OFF_TRACK') return item.meta_json['kr_type'] === 'committed';
  // Something waiting for a human verdict cannot be resolved by a meeting.
  if (item.type === 'REVIEW_REQUIRED' || item.type === 'NEW_PROPOSAL') return false;
  // A post-hoc observation of one resident — do not open a meeting for a single case; Authority looks at them in aggregate.
  if (item.type === 'CAPABILITY_GAP') return false;
  return true;
}

export interface TriageResult { scored: number; to_meeting: number; to_briefing: number; held: number; processing: number;
  deferred: number; }

/** Total cap on open auto-convened meetings — the per-ref cap (MEETING_AUTOCONVENE_CAP) cannot stop different refs from exceeding it all at once. */
export const MEETING_OPEN_AUTO_CAP = 3;

export async function triageAttention(sql: DB, org_id: string, opts: { ts?: number; policy?: PriorityPolicy; open_meeting_cap?: number } = {}): Promise<TriageResult> {
  const ts = opts.ts ?? now();
  const policy = opts.policy ?? await loadPriorityPolicy(sql, org_id);
  const rp = await loadResolutionPolicy(sql, org_id);
  const pendingResolutions = await pendingResolutionIntents(sql, org_id);

  const items = await sql<AttentionItemRow[]>`
    SELECT id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, meta_json
      FROM attention_items WHERE org_id = ${org_id} AND state = 'open'
  `;
  const result: TriageResult = { scored: 0, to_meeting: 0, to_briefing: 0, held: 0, processing: 0, deferred: 0 };
  if (items.length === 0) return result;

  const members = await listOrgMembers(sql, org_id);
  const convener = members[0]?.agent_id ?? null;
  const participantIds = members.slice(1).map(m => m.agent_id);
  const maxTurns = Math.max(4, members.length * 2);
  const openCap = opts.open_meeting_cap ?? MEETING_OPEN_AUTO_CAP;
  // A decision meeting split off by hand also has spawned_from — it names its source meeting, and attention refs are never meetings.
  const [{ n: openAuto0 } = { n: 0 }] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM meetings m
     WHERE m.org_id = ${org_id} AND m.spawned_from IS NOT NULL AND m.state <> 'closed'
       AND NOT EXISTS (SELECT 1 FROM meetings src WHERE src.id = m.spawned_from)`;
  let openAuto = openAuto0;
  // With a cap, go in descending score order — the order decides who gets a meeting first.
  const ordered = items.map(it => ({ it, score: computeScore(it, policy, ts) })).sort((a, b) => b.score - a.score);

  for (const { it, score } of ordered) {
    result.scored++;

    // An intent with a decision awaiting execution is not sent to a meeting again — otherwise the same decision piles up every beat.
    if (it.type === 'REALITY_TXN' && pendingResolutions.has(it.ref_id)) {
      await sql`UPDATE attention_items SET score = ${score}, state = 'consumed', consumer = 'processing',
                  updated_at = ${ts} WHERE id = ${it.id}`;
      result.processing++;
      continue;
    }

    const sel = selectResolution(it, rp);
    const eligible = isMeetingEligible(it);

    if (eligible && (sel || score >= policy.meeting_threshold)) {
      let meetingId: string | null = null;
      let consumer: AttentionConsumer = 'meeting';
      let cappedAttempts = 0;   // filled inside the condition of the cap branch below (counted once)
      if (!convener) {
        await audit(sql, {
          actor: 'system:attention', op: 'ATTENTION_IGNORED', target_kind: 'org', target_id: org_id, ts, org_id,
          reason: 'meeting consumer chosen but no org member to convene',
          meta: { attention_id: it.id, type: it.type, ref_id: it.ref_id, score },
        });
      } else if (await hasOpenMeetingFor(sql, org_id, it.ref_id)) {
        consumer = 'meeting_pending';
      } else if ((cappedAttempts = await meetingAttemptsFor(sql, org_id, it.ref_id)) >= MEETING_AUTOCONVENE_CAP) {
        // If opening the same ref up to the cap did not resolve it, a meeting is not the way to resolve it — do not reopen; leave a record.
        consumer = 'meeting_capped';
        // Leave it once per ref — the item reopens every beat (upsertAttentionItem), so otherwise audit rows pile up every beat.
        const capTarget = refKindToTarget(it.ref_kind) ?? 'org';
        const priorCap = await queryAudit(sql, {
          op: 'MEETING_LOOP_CAPPED', target_kind: capTarget, target_id: it.ref_id, limit: 1,
        });
        if (priorCap.length === 0) {
          await audit(sql, {
            actor: 'system:attention', op: 'MEETING_LOOP_CAPPED', target_kind: capTarget, target_id: it.ref_id, ts, org_id,
            reason: 'same ref convened repeatedly without resolving — meetings are not the path for this',
            meta: { attention_id: it.id, type: it.type, ref_id: it.ref_id, ref_kind: it.ref_kind,
                    attempts: cappedAttempts, cap: MEETING_AUTOCONVENE_CAP, score },
          });
        }
      } else if (openAuto >= openCap) {
        // Concurrent cap — defer without consuming (it comes back in score order on the next beat).
        await sql`UPDATE attention_items SET score = ${score}, updated_at = ${ts} WHERE id = ${it.id}`;
        result.deferred++;
        continue;
      } else {
        const purpose = attentionMeetingPurpose(it.type);
        // A retrospective counts meetings only by primary_objective_id — a KR item passes down its objective; leave ambiguous ones empty.
        let objectiveId: string | undefined;
        if (it.ref_kind === 'kr') {
          const [kr] = await sql<Array<{ objective_id: string }>>`
            SELECT objective_id FROM key_results WHERE id = ${it.ref_id} LIMIT 1`;
          if (kr) objectiveId = kr.objective_id;
        }
        meetingId = await createMeeting(sql, {
          org_id, kind: 'decision', convener,
          topic: meetingTopic(it),
          ...(objectiveId ? { primary_objective_id: objectiveId } : {}),
          deadline: ts + MEETING_TIMEBOX_MS,
          spawned_from: it.ref_id,
          participants: participantIds.map(agent_id => ({ agent_id, criticality: 'optional' as const })),
          max_turns: maxTurns,
          ...(purpose ? { execution_purpose: purpose } : {}),
          ts,
        });
        openAuto++;
      }
      const metaPatch = sel ? { meeting_id: meetingId, resolution_candidates: sel.candidates } : { meeting_id: meetingId };
      await sql`UPDATE attention_items SET score = ${score}, state = 'consumed', consumer = ${consumer},
                  updated_at = ${ts}, meta_json = meta_json || ${sql.json(metaPatch as never)}
                WHERE id = ${it.id}`;
      result.to_meeting++;
    } else if (score >= policy.briefing_threshold) {
      await sql`UPDATE attention_items SET score = ${score}, state = 'triaged', consumer = ${surfaceFor(it.type as AttentionType, it.ref_kind ?? '')}, updated_at = ${ts} WHERE id = ${it.id}`;
      result.to_briefing++;
    } else {
      await sql`UPDATE attention_items SET score = ${score}, updated_at = ${ts} WHERE id = ${it.id}`;
      result.held++;
    }
  }
  return result;
}

function meetingTopic(it: AttentionItemRow): string {
  if (it.type === 'OFF_TRACK') {
    const desc = (it.meta_json['description'] as string | undefined) ?? it.ref_id;
    return `Off-track: ${desc}`;
  }
  if (it.type === 'WATCHDOG') return `Failure: ${(it.meta_json['kind'] as string | undefined) ?? it.ref_id}`;
  if (it.type === 'STALE_ACTION') return `Stalled action: ${(it.meta_json['description'] as string | undefined) ?? it.ref_id}`;
  if (it.type === 'REALITY_TXN') {
    const kind = (it.meta_json['action_kind'] as string | undefined) ?? 'action';
    const status = (it.meta_json['status'] as string | undefined) ?? 'failed';
    return status === 'failed'
      ? `Reality unresolved (failed): ${kind} — choose reconcile / abandon`
      : `Reality unresolved (unknown): ${kind} — observe what happened first (an unknown cannot be reconciled)`;
  }
  return `Attention: ${it.type} ${it.ref_id}`;
}
