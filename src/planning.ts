import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import type { ObjectiveRevision } from './okr.ts';

export type PlanningReviewSeverity = 'info' | 'warn' | 'critical';
export type PlanningReviewTargetKind = 'objective' | 'kr';
// pattern_ref is a pattern id the model pointed to on its own — it is not evidence of causation, so surfaces present it as 'pointed to by the model as related grounds'.
export interface PlanningReviewSection { kind: string; note: string; pattern_ref?: string }
export const QUESTION_KIND = 'question';
export interface PlanningReview {
  id: string; org_id: string; target_kind: PlanningReviewTargetKind; target_id: string;
  author: string; severity: PlanningReviewSeverity; sections: PlanningReviewSection[]; created_at: number;
  reply_to: string | null;
  /** null means 'unknown' (not an objective, or no proposer record), not 'no'. A proposer's review of their own proposal is not blocked, only marked — so it is not read as independent advice. */
  self_review: boolean | null;
}

export interface SubmitReviewOpts {
  org_id: string; author: string;
  target_id?: string;
  target_kind?: PlanningReviewTargetKind; severity?: PlanningReviewSeverity;
  sections: PlanningReviewSection[]; ts?: number;
  reply_to?: string;
}

/** A review is non-binding advice — it does not change objectives.status (transitions come only from the Authority's endorse). Reviews only accumulate. */
export async function submitPlanningReview(sql: DB, opts: SubmitReviewOpts): Promise<string> {
  if (!opts.author?.trim()) throw new Error('submitPlanningReview: author required');
  if (!Array.isArray(opts.sections)) throw new Error('submitPlanningReview: sections[] required');
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  // a reply inherits the parent's target and the caller's target is ignored — so a reply cannot attach to a different proposal.
  // throws if the parent is missing — a reply to a nonexistent review would appear in no thread.
  if (opts.reply_to) {
    const [parent] = await sql<Array<{ target_kind: PlanningReviewTargetKind; target_id: string }>>`
      SELECT target_kind, target_id FROM planning_reviews WHERE id = ${opts.reply_to} AND org_id = ${opts.org_id}`;
    if (!parent) throw new Error(`submitPlanningReview: reply_to '${opts.reply_to}' not found in this org`);
    opts = { ...opts, target_kind: parent.target_kind, target_id: parent.target_id };
  }
  const targetId = opts.target_id?.trim();
  if (!targetId) throw new Error('submitPlanningReview: target_id or reply_to required');
  const targetKind = opts.target_kind ?? 'objective';
  // whether it is a self-review is decided and stored at write time — computing it later would retroactively change the nature of past reviews when the proposer changes (re-proposal, transfer).
  const selfReview = targetKind !== 'objective' ? null
    : await (async () => {
      const [o] = await sql<Array<{ proposed_by: string | null }>>`
        SELECT proposed_by FROM objectives WHERE org_id = ${opts.org_id} AND id = ${targetId}`;
      return o?.proposed_by ? o.proposed_by === opts.author : null;
    })();
  await sql`
    INSERT INTO planning_reviews (id, org_id, target_kind, target_id, author, severity, sections, self_review, reply_to, created_at)
    VALUES (${id}, ${opts.org_id}, ${targetKind}, ${targetId}, ${opts.author},
            ${opts.severity ?? 'info'}, ${sql.json(opts.sections as never)}, ${selfReview}, ${opts.reply_to ?? null}, ${ts})`;
  return id;
}

export interface ReviewThread {
  root: PlanningReview;
  replies: PlanningReview[];
  asks: boolean;
  raised: boolean;
  answered_by_proposer: boolean;
  answered_at: number | null;
}

export interface ReviewConversation {
  threads: ReviewThread[];
  asked: number;
  answered: number;
  /** A weak signal — it is only time order, so coincidence is not ruled out. */
  changed_after_review: boolean;
  // no order between reply and edit is required — fixing first and then replying 'fixed like this' is the natural order.
  // the reply's author and created_at and the proposal's updated_at are all server-written values, so they are a stronger signal than the organization's own account.
  answered_and_changed: boolean;
}

export function reviewConversation(
  reviews: PlanningReview[],
  opts: { proposer?: string | null; targetUpdatedAt?: number | null } = {},
): ReviewConversation {
  const byId = new Map(reviews.map(r => [r.id, r]));
  // a reply to a reply is also folded into the root thread — the walk stops at 16 levels so a cycle in the parent chain still terminates.
  const rootOf = (r: PlanningReview): PlanningReview => {
    let cur = r, hops = 0;
    while (cur.reply_to && hops++ < 16) {
      const parent = byId.get(cur.reply_to);
      if (!parent) break;            // a reply whose parent is gone — treated as its own root
      cur = parent;
    }
    return cur;
  };
  const asc = [...reviews].sort((a, b) => a.created_at - b.created_at);
  const threads = new Map<string, ReviewThread>();
  for (const r of asc) {
    if (r.reply_to && byId.has(r.reply_to)) continue;
    threads.set(r.id, {
      root: r, replies: [],
      asks: r.sections.some(s => s.kind === QUESTION_KIND),
      raised: r.severity !== 'info',
      answered_by_proposer: false, answered_at: null,
    });
  }
  for (const r of asc) {
    if (!r.reply_to) continue;
    const t = threads.get(rootOf(r).id);
    if (!t || t.root.id === r.id) continue;
    t.replies.push(r);
    if (opts.proposer && r.author === opts.proposer) {
      t.answered_by_proposer = true;
      t.answered_at = r.created_at;                            // ascending iteration, so the last reply remains
    }
  }
  const list = [...threads.values()];
  const updated = opts.targetUpdatedAt ?? null;
  const engaged = list.filter(t => t.asks || t.raised);
  return {
    threads: list,
    asked: engaged.length,
    answered: list.filter(t => t.answered_by_proposer).length,
    changed_after_review: updated != null && engaged.some(t => updated > t.root.created_at),
    answered_and_changed: updated != null
      && engaged.some(t => t.answered_by_proposer && updated > t.root.created_at),
  };
}

export async function getReviewConversation(
  sql: DB, opts: { org_id: string; target_id: string; target_kind?: PlanningReviewTargetKind },
): Promise<ReviewConversation> {
  const reviews = await getPlanningReviews(sql, { org_id: opts.org_id, target_id: opts.target_id });
  const kind = opts.target_kind ?? reviews[0]?.target_kind ?? 'objective';
  const [t] = kind === 'kr'
    ? await sql<Array<{ proposed_by: string | null; updated_at: string | number }>>`
        SELECT proposed_by, updated_at FROM key_results WHERE org_id = ${opts.org_id} AND id = ${opts.target_id}`
    : await sql<Array<{ proposed_by: string | null; updated_at: string | number }>>`
        SELECT proposed_by, updated_at FROM objectives WHERE org_id = ${opts.org_id} AND id = ${opts.target_id}`;
  return reviewConversation(reviews, {
    proposer: t?.proposed_by ?? null,
    targetUpdatedAt: t ? Number(t.updated_at) : null,
  });
}

/** Row mapping is done only here, in one place — when adding a column, also update the column lists of the two SELECTs that use this function. */
function mapReview(r: { id: string; org_id: string; target_kind: string; target_id: string; author: string; severity: string; sections: unknown; self_review: boolean | null; reply_to: string | null; created_at: string | number }): PlanningReview {
  return {
    id: r.id, org_id: r.org_id, target_kind: r.target_kind as PlanningReviewTargetKind, target_id: r.target_id,
    author: r.author, severity: r.severity as PlanningReviewSeverity,
    sections: (Array.isArray(r.sections) ? r.sections : []) as PlanningReviewSection[],
    self_review: r.self_review, reply_to: r.reply_to, created_at: Number(r.created_at),
  };
}

export async function getPlanningReviews(sql: DB, opts: { org_id: string; target_id: string }): Promise<PlanningReview[]> {
  const rows = await sql<Array<{ id: string; org_id: string; target_kind: string; target_id: string; author: string; severity: string; sections: unknown; self_review: boolean | null; reply_to: string | null; created_at: string | number }>>`
    SELECT id, org_id, target_kind, target_id, author, severity, sections, self_review, reply_to, created_at
      FROM planning_reviews WHERE org_id = ${opts.org_id} AND target_id = ${opts.target_id}
      ORDER BY created_at DESC`;
  return rows.map(mapReview);
}

export interface ObjectiveProposal {
  id: string; objective_ref: string; title: string; description: string | null; quarter: string | null;
  supersedes_objective_id: string | null; status: string; proposed_by: string | null;
  created_at: number; updated_at: number;
  revision: number;
  reject_reason: string | null;
  mission_rationale: string | null;
  /** null means never declared · [] means withdrawn — an empty value is not 'no origin'. */
  derived_from: Array<{ source_objective_id: string; source_ref: string | null; source_title: string | null; derivation_note: string; declared_by: string | null }> | null;
  /** A withdrawn round (0 rows) is not here — whether it is currently withdrawn is seen from derived_from. */
  derivation_history: Array<{ revision: number; derived_from: Array<{ source_objective_id: string; source_ref: string | null; source_title: string | null; derivation_note: string; declared_by: string | null }> }>;
  revisions: ObjectiveRevision[];
  /** A resident learns it has already reviewed only from this list — without it, reviews pile up repeatedly on the same proposal. */
  reviews: PlanningReview[];
}

export async function getObjectiveProposals(sql: DB, org_id: string): Promise<ObjectiveProposal[]> {
  const rows = await sql<Array<{ id: string; objective_ref: string; title: string; description: string | null; quarter: string | null; supersedes_objective_id: string | null; status: string; proposed_by: string | null; revision: number; reject_reason: string | null; mission_rationale: string | null; derivation_revision: number | null; created_at: string | number; updated_at: string | number }>>`
    SELECT id, objective_ref, title, description, quarter, supersedes_objective_id, status, proposed_by, revision, reject_reason, mission_rationale, derivation_revision, created_at, updated_at
      FROM objectives WHERE org_id = ${org_id} AND status IN ('proposed', 'rejected')
      ORDER BY created_at`;
  // rejected proposals are included too — otherwise a proposal vanishes from the proposer's list the moment it is rejected and they cannot see why it came back.
  const ids = rows.map(r => r.id);
  const revRows = ids.length === 0 ? [] : await sql<Array<{ id: string; org_id: string; target_kind: string; target_id: string; author: string; severity: string; sections: unknown; self_review: boolean | null; reply_to: string | null; created_at: string | number }>>`
    SELECT id, org_id, target_kind, target_id, author, severity, sections, self_review, reply_to, created_at
      FROM planning_reviews WHERE org_id = ${org_id} AND target_id = ANY(${ids}) AND target_kind = 'objective'
      ORDER BY created_at DESC`;
  const byTarget = new Map<string, PlanningReview[]>();
  for (const r of revRows) {
    const list = byTarget.get(r.target_id) ?? [];
    list.push(mapReview(r));
    byTarget.set(r.target_id, list);
  }
  const { getObjectiveRevisions } = await import('./okr.ts');
  const revisions = await getObjectiveRevisions(sql, { org_id, objective_ids: ids });
  const dRows = ids.length === 0 ? [] : await sql<Array<{ child_objective_id: string; source_objective_id: string; revision: number; derivation_note: string; declared_by: string | null; source_ref: string | null; source_title: string | null }>>`
    SELECT d.child_objective_id, d.source_objective_id, d.revision, d.derivation_note, d.declared_by,
           s.objective_ref AS source_ref, s.title AS source_title
      FROM objective_derivations d LEFT JOIN objectives s ON s.id = d.source_objective_id AND s.org_id = d.org_id
     WHERE d.org_id = ${org_id} AND d.child_objective_id = ANY(${ids})
     ORDER BY d.revision, d.source_objective_id`;
  const declOf = (r: (typeof dRows)[number]) => ({ source_objective_id: r.source_objective_id, source_ref: r.source_ref, source_title: r.source_title, derivation_note: r.derivation_note, declared_by: r.declared_by });
  return rows.map(r => ({
    id: r.id, objective_ref: r.objective_ref, title: r.title, description: r.description, quarter: r.quarter,
    supersedes_objective_id: r.supersedes_objective_id ?? null, status: r.status, proposed_by: r.proposed_by ?? null,
    revision: Number(r.revision ?? 0),
    reject_reason: r.reject_reason ?? null,
    revisions: revisions.get(r.id) ?? [],
    mission_rationale: r.mission_rationale ?? null,
    derived_from: r.derivation_revision == null ? null
      : dRows.filter(d => d.child_objective_id === r.id && d.revision === Number(r.derivation_revision)).map(declOf),
    derivation_history: [...new Set(dRows.filter(d => d.child_objective_id === r.id).map(d => d.revision))]
      .map(rev => ({ revision: rev, derived_from: dRows.filter(d => d.child_objective_id === r.id && d.revision === rev).map(declOf) })),
    created_at: Number(r.created_at), updated_at: Number(r.updated_at),
    reviews: byTarget.get(r.id) ?? [],
  }));
}

export interface PlanningGovDecision {
  needsReview: boolean;
  endorse: boolean;
}

export function decidePlanningGov(args: {
  latestSeverity: PlanningReviewSeverity | null;
  latestReviewedAt: number | null;
  objectiveUpdatedAt: number;
}): PlanningGovDecision {
  const needsReview = args.latestReviewedAt === null || args.objectiveUpdatedAt > args.latestReviewedAt;
  // if a re-review is needed, do not endorse on a stale severity — decide in the next pass after the new review is attached.
  const endorse = !needsReview && args.latestSeverity === 'info';
  return { needsReview, endorse };
}
