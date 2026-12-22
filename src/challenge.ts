import type { DB } from './db.ts';
import { now } from './db.ts';
import { detectAnomalies, upsertAnomalyCase, markAnomalyCharged, markAnomalyResolved, positionsForViewer, type DivergentPosition, type AnomalyResult, type EvidenceViewer } from './anomaly.ts';
import { hidesConfidential } from './visibility.ts';
import { revokeCanon, markEvidenceRefuted, parseAuthorityLevel } from './org.ts';
import { parseCanonType, parseVolatility, parseStakes, requiredQuorumFor, openBurdenFor, type Stakes } from './canon-tier.ts';
import { warrantWeight, WARRANT_WEIGHT, DEFAULT_OBSERVATION_TYPE, verifiedWarrant, strongestWarrant } from './warrant.ts';
import { nearDupSourceCount, NEAR_DUP_THRESHOLD_DEFAULT } from './trust.ts';

// Measures against the challenged canon's own wording — detectAnomalies measures against the parent's oldest canon, so under a parent with two canons this canon's own wording would count as a divergent position.
// The re-measurement must follow the same rules as detectAnomalies (live beliefs with different content, independence by content_hash, grounded warrants) — change both together.
async function anomalyAgainst(
  sql: DB,
  opts: { canon_id: string; canon_hash: string; canon_holder?: string | null; parent_id: string; org_id?: string; near_dup?: boolean; near_dup_threshold?: number },
): Promise<AnomalyResult> {
  const base = await detectAnomalies(sql, {
    parent_id: opts.parent_id, ...(opts.org_id ? { org_id: opts.org_id } : {}),
    ...(opts.near_dup ? { near_dup: true, ...(opts.near_dup_threshold !== undefined ? { near_dup_threshold: opts.near_dup_threshold } : {}) } : {}),
  });
  if (base.canon_id === null || base.canon_id === opts.canon_id) return base;
  const rows = await sql<Array<{ holder: string | null; content_hash: string; topic_summary: string; warrant: string | null; grounded: boolean }>>`
    SELECT m.holder, m.content_hash, m.topic_summary, m.meta_json->>'warrant' AS warrant,
           EXISTS (SELECT 1 FROM events e
                    WHERE m.source_event_ids @> to_jsonb(e.id) AND e.kind = 'observation'
                      AND e.org_id = m.org_id) AS grounded
      FROM memories m
     WHERE m.parent_id = ${opts.parent_id}
       AND m.kind = 'belief' AND m.invalid_at IS NULL
       AND m.content_hash <> ${opts.canon_hash}
       ${opts.org_id ? sql`AND m.org_id = ${opts.org_id}` : sql``}`;
  const byHash = new Map<string, { holders: Set<string>; sample: string; warrants: Array<string | null> }>();
  for (const r of rows) {
    if (!byHash.has(r.content_hash)) byHash.set(r.content_hash, { holders: new Set(), sample: r.topic_summary, warrants: [] });
    const e = byHash.get(r.content_hash)!;
    e.holders.add(r.holder ?? '(null)');
    e.warrants.push(verifiedWarrant(r.warrant, r.grounded));
  }
  const divergent_positions: DivergentPosition[] = [...byHash.entries()].map(([content_hash, v]) => ({
    content_hash, holders: [...v.holders].sort(), sample_text: v.sample, warrant: strongestWarrant(v.warrants),
  })).sort((a, b) => b.holders.length - a.holders.length);
  const near_dup_divergence = opts.near_dup
    ? nearDupSourceCount(divergent_positions.map(p => p.sample_text), opts.near_dup_threshold ?? NEAR_DUP_THRESHOLD_DEFAULT)
    : null;
  return {
    parent_id: opts.parent_id, canon_id: opts.canon_id, canon_holder: opts.canon_holder ?? null,
    divergent_positions,
    independent_divergence: divergent_positions.length,
    independent_actor_divergence: new Set(rows.map(r => r.holder ?? '(null)')).size,
    warrant_weighted_divergence: divergent_positions.reduce((s, p) => s + warrantWeight(p.warrant), 0),
    anomaly_suspected: divergent_positions.length > 0,
    near_dup_divergence,
    near_dup_suspected: near_dup_divergence != null && near_dup_divergence < divergent_positions.length,
  };
}

export interface OpenChallengeResult {
  ok: boolean;
  reason?: string;
  canon_id: string;
  independent_divergence?: number;
  independent_actor_divergence?: number;
  warrant_weighted_corroboration?: number; // The value the gate compared with required — the two counts above are unweighted.
  required?: number;
}

/** Permissions are not checked here — the calling REST layer checks canon:promote. Even when the challenge opens, the canon is not revoked, only marked challenged. */
export async function openChallenge(
  sql: DB,
  opts: { canon_id: string; actor: string; org_id?: string; minIndependent?: number; ts?: number },
): Promise<OpenChallengeResult> {
  const ts = opts.ts ?? now();

  const rows = await sql<Array<{ parent_id: string | null; content_hash: string; holder: string | null; canon: string | null; challenged: string | null; review_required: string | null; canon_type: string | null; volatility: string | null; stakes: string | null; authority_level: string | null; adjudicated_hashes: string[] | null }>>`
    SELECT parent_id, content_hash, holder, meta_json->>'canon' AS canon, meta_json->>'challenged' AS challenged,
           meta_json->>'review_required' AS review_required,
           meta_json->>'canon_type' AS canon_type, meta_json->>'volatility' AS volatility,
           meta_json->>'stakes' AS stakes, meta_json->>'authority_level' AS authority_level,
           meta_json->'adjudicated_hashes' AS adjudicated_hashes
      FROM memories WHERE id = ${opts.canon_id} AND kind = 'belief' AND invalid_at IS NULL
  `;
  const row = rows[0];
  if (!row) return { ok: false, reason: 'not_found_or_invalid', canon_id: opts.canon_id };
  if (row.canon !== 'true') return { ok: false, reason: 'not_active_canon', canon_id: opts.canon_id };
  if (row.challenged === 'true') return { ok: false, reason: 'already_challenged', canon_id: opts.canon_id };
  // A canon held for human review (review_required) must have that settled first — so reopening it with the same evidence cannot skip the review.
  if (row.review_required === 'true') return { ok: false, reason: 'review_pending', canon_id: opts.canon_id };
  if (!row.parent_id) return { ok: false, reason: 'canon_has_no_parent', canon_id: opts.canon_id };

  // A normative canon (a value) is not refuted with data — changing it goes through a decision.
  if (parseCanonType(row.canon_type) === 'normative') {
    return { ok: false, reason: 'normative_decision_only', canon_id: opts.canon_id };
  }
  const minIndependent = opts.minIndependent ?? openBurdenFor(row.authority_level, row.volatility, row.stakes);

  // The smaller of content independence and actor independence must meet the burden — so neither one holder posting many positions nor many holders pasting the same content can shake a canon.
  // Evidence already adjudicated with an upheld outcome is left out — so the same evidence cannot charge the canon again right away.
  const anomaly = await anomalyAgainst(sql, { canon_id: opts.canon_id, canon_hash: row.content_hash, canon_holder: row.holder, parent_id: row.parent_id, ...(opts.org_id ? { org_id: opts.org_id } : {}) });
  const adjudicated = new Set<string>(row.adjudicated_hashes ?? []);
  const fresh = anomaly.divergent_positions.filter(p => !adjudicated.has(p.content_hash));
  const freshContent = fresh.length;
  const freshActors = new Set(fresh.flatMap(p => p.holders)).size;

  // Weights are scaled so the default warrant (external_claim) counts as 1 — evidence without a warrant counts one per item, while rumor needs more items to pass and direct_observation fewer.
  const baseW = WARRANT_WEIGHT[DEFAULT_OBSERVATION_TYPE];
  const wContent = fresh.reduce((s, p) => s + warrantWeight(p.warrant) / baseW, 0);
  const actorW = new Map<string, number>();
  for (const p of fresh) for (const h of p.holders) actorW.set(h, Math.max(actorW.get(h) ?? 0, warrantWeight(p.warrant)));
  const wActor = [...actorW.values()].reduce((s, w) => s + w / baseW, 0);
  const corroboration = Math.min(wContent, wActor);

  if (corroboration < minIndependent) {
    const reason = adjudicated.size > 0 && freshContent === 0 ? 'no_new_evidence' : 'insufficient_independent_evidence';
    return {
      ok: false, reason, canon_id: opts.canon_id,
      independent_divergence: freshContent,
      independent_actor_divergence: freshActors,
      warrant_weighted_corroboration: corroboration,
      required: minIndependent,
    };
  }

  const patch = {
    challenged: true, challenge_opened_at: ts, challenge_by: opts.actor,
    challenge_independent_divergence: freshContent,
    challenge_independent_actor_divergence: freshActors,
    challenge_warrant_weighted: corroboration,
  };
  await sql`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(patch as never)}
     WHERE id = ${opts.canon_id}
  `;
  // The case may not exist yet (a challenge opened directly, without going through observation adoption) — record it first, then mark it charged.
  // The case is this canon's, measured against its own wording — recordAnomaly would pick the parent's oldest canon.
  await upsertAnomalyCase(sql, { ...anomaly, canon_id: opts.canon_id }, { ...(opts.org_id ? { org_id: opts.org_id } : {}), parent_id: row.parent_id, ts });
  await markAnomalyCharged(sql, opts.canon_id, ts);
  const { recordCanonExposure } = await import('./canon-exposure.ts');
  await recordCanonExposure(sql, { ...(opts.org_id ? { org_id: opts.org_id } : {}), canon_id: opts.canon_id, event: 'CHALLENGE_OPENED', source: opts.actor, ts });
  return {
    ok: true, canon_id: opts.canon_id,
    independent_divergence: freshContent,
    independent_actor_divergence: freshActors,
    warrant_weighted_corroboration: corroboration,
    required: minIndependent,
  };
}

export interface ResolveResult {
  ok: boolean;
  executed: boolean;
  resolution?: 'upheld' | 'revoked';
  approvals: number;
  required: number;
  reason?: string;
  endorsement_retained?: boolean;
}

interface Approval { actor: string; resolution: 'upheld' | 'revoked'; at: number }

/** Permissions are not checked here — the calling REST layer checks the capability that the canon's stakes require. */
export async function resolveChallenge(
  sql: DB,
  opts: { canon_id: string; resolution: 'upheld' | 'revoked'; actor: string; org_id?: string; ts?: number },
): Promise<ResolveResult> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ parent_id: string | null; content_hash: string; holder: string | null; challenged: string | null; stakes: string | null; authority_level: string | null; approvals: Approval[] | null; adjudicated_hashes: string[] | null }>>`
    SELECT parent_id, content_hash, holder, meta_json->>'challenged' AS challenged, meta_json->>'stakes' AS stakes,
           meta_json->>'authority_level' AS authority_level,
           meta_json->'challenge_approvals' AS approvals, meta_json->'adjudicated_hashes' AS adjudicated_hashes
      FROM memories WHERE id = ${opts.canon_id} AND kind = 'belief' AND invalid_at IS NULL
  `;
  const row = rows[0];
  if (row?.challenged !== 'true') return { ok: false, executed: false, approvals: 0, required: 0, reason: 'not_challenged' };

  const quorum = requiredQuorumFor(row.authority_level, parseStakes(row.stakes));
  // One actor, one vote — voting again replaces the earlier vote (so one actor cannot fill the quorum alone).
  const prior = (row.approvals ?? []).filter(a => a.actor !== opts.actor);
  const approvals: Approval[] = [...prior, { actor: opts.actor, resolution: opts.resolution, at: ts }];
  const forThis = approvals.filter(a => a.resolution === opts.resolution);
  const distinct = new Set(forThis.map(a => a.actor)).size;

  if (distinct >= quorum) {
    let patch: Record<string, unknown>;
    let endorsementRetained = false;
    if (opts.resolution === 'revoked') {
      // An operational canon is not revoked even when a refuting vote passes — evidence state and endorsement state are separate, so only the evidence is marked refuted and a human review is opened. A candidate is revoked at once.
      const level = parseAuthorityLevel({ authority_level: row.authority_level ?? undefined });
      if (level === 'operational') {
        await markEvidenceRefuted(sql, opts.canon_id, opts.actor, { ts, ...(opts.org_id ? { org_id: opts.org_id } : {}) });
        endorsementRetained = true;
      } else {
        await revokeCanon(sql, opts.canon_id, ts);
      }
      patch = { challenged: false, challenge_approvals: null, challenge_resolved: 'revoked', challenge_resolved_at: ts, challenge_resolved_by: forThis.map(a => a.actor) };
    } else {
      let adjudicated = [...(row.adjudicated_hashes ?? [])];
      if (row.parent_id) {
        const anomaly = await anomalyAgainst(sql, { canon_id: opts.canon_id, canon_hash: row.content_hash, canon_holder: row.holder, parent_id: row.parent_id, ...(opts.org_id ? { org_id: opts.org_id } : {}) });
        adjudicated = [...new Set([...adjudicated, ...anomaly.divergent_positions.map(p => p.content_hash)])];
      }
      patch = { challenged: false, challenge_approvals: null, challenge_resolved: 'upheld', challenge_resolved_at: ts, challenge_resolved_by: forThis.map(a => a.actor), reaffirmed_at: ts, adjudicated_hashes: adjudicated };
    }
    await sql`UPDATE memories SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(patch as never)} WHERE id = ${opts.canon_id}`;
    await markAnomalyResolved(sql, opts.canon_id, opts.resolution, ts);
    if (opts.resolution === 'upheld') {
      const { recordCanonExposure } = await import('./canon-exposure.ts');
      await recordCanonExposure(sql, { ...(opts.org_id ? { org_id: opts.org_id } : {}), canon_id: opts.canon_id, event: 'CHALLENGE_UPHELD', source: opts.actor, ts });
    }
    return { ok: true, executed: true, resolution: opts.resolution, approvals: distinct, required: quorum, ...(endorsementRetained ? { endorsement_retained: true } : {}) };
  }
  await sql`UPDATE memories SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json({ challenge_approvals: approvals } as never)} WHERE id = ${opts.canon_id}`;
  return { ok: true, executed: false, resolution: opts.resolution, approvals: distinct, required: quorum };
}

export interface ChallengedCanon {
  id: string;
  text: string;
  holder: string | null;
  opened_at: number | null;
  opened_by: string | null;
  independent_divergence: number | null;
  priority: number;
  warrant_weighted: number | null;
}

const STAKES_WEIGHT: Record<Stakes, number> = { critical: 3, high: 2, normal: 1 };
function stakesWeightOf(stakes: string | null | undefined): number {
  return STAKES_WEIGHT[parseStakes(stakes)];
}

/** Not FIFO — so a flood of fake challenges cannot bury the ones with higher stakes or stronger evidence (ties go to the one opened first). */
function byReviewPriority<T extends { priority: number; warrant_weighted: number | null; opened_at: number | null }>(a: T, b: T): number {
  return b.priority - a.priority
    || (b.warrant_weighted ?? 0) - (a.warrant_weighted ?? 0)
    || (a.opened_at ?? 0) - (b.opened_at ?? 0);
}

export async function listChallenges(sql: DB, opts: { org_id?: string }): Promise<ChallengedCanon[]> {
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const rows = await sql<Array<{ id: string; topic_summary: string; holder: string | null; meta_json: { challenge_opened_at?: number; challenge_by?: string; challenge_independent_divergence?: number; stakes?: string; challenge_warrant_weighted?: number } | null }>>`
    SELECT id, topic_summary, holder, meta_json FROM memories
     WHERE kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'challenged' = 'true'
       ${orgFilter}
  `;
  return rows.map(r => ({
    id: r.id, text: r.topic_summary, holder: r.holder,
    opened_at: r.meta_json?.challenge_opened_at ?? null,
    opened_by: r.meta_json?.challenge_by ?? null,
    independent_divergence: r.meta_json?.challenge_independent_divergence ?? null,
    priority: stakesWeightOf(r.meta_json?.stakes),
    warrant_weighted: r.meta_json?.challenge_warrant_weighted ?? null,
  })).sort(byReviewPriority);
}

export interface ChallengeEvidence extends ChallengedCanon {
  canon_type: 'empirical' | 'normative';
  volatility: 'stable' | 'steady' | 'volatile';
  stakes: 'normal' | 'high' | 'critical';
  quorum_required: number;
  approvals_upheld: string[];
  approvals_revoked: string[];
  /** Shown for the viewer — a position whose beliefs the viewer cannot read has placeholder text and its holders only counted (hidden_holders). */
  positions: Array<{ text: string; holders: string[]; hidden_holders: number }>;
  near_dup_divergence: number | null;
  near_dup_suspected: boolean;
  /** Fewer controllers (the tokens that minted the beliefs) than divergent holders suggests a sockpuppet farm — advisory only, never used for ordering or gating (it says nothing about whether the content is true). */
  divergent_holder_count: number;
  divergent_controller_count: number;
  divergent_controller_collusion_suspected: boolean;
}

/** A belief without provenance counts as its own controller — a missing record alone does not lower independence (the same rule as corroboration in trust.ts). */
async function divergenceCredibility(
  sql: DB, opts: { parent_id: string; canon_hash: string; org_id?: string },
): Promise<{ holder_count: number; controller_count: number; collusion_suspected: boolean }> {
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const canonHash = opts.canon_hash;
  const rows = await sql<Array<{ holder: string | null; minted_by: string | null }>>`
    SELECT holder, meta_json->'provenance'->>'minted_by' AS minted_by FROM memories
     WHERE parent_id = ${opts.parent_id} AND kind = 'belief' AND invalid_at IS NULL
       AND content_hash <> ${canonHash} ${orgFilter}`;
  const holders = new Set<string>();
  const controllers = new Set<string>();
  let nullControllers = 0;
  for (const r of rows) {
    holders.add(r.holder ?? '(null)');
    if (r.minted_by) controllers.add(r.minted_by); else nullControllers++;
  }
  const controller_count = controllers.size + nullControllers;
  return { holder_count: holders.size, controller_count, collusion_suspected: controller_count < holders.size };
}

/**
 * The evidence weight (independence, warrant, credibility, near-duplicates) is counted over every belief; the viewer only changes what is shown.
 * A confidential challenged canon is left out for a viewer without the confidential grade, as in the canon index. viewer is required: an internal
 * caller passes {} (no viewing principal).
 */
export async function listChallengesWithEvidence(sql: DB, opts: { org_id?: string; viewer: EvidenceViewer; near_dup?: boolean; near_dup_threshold?: number }): Promise<ChallengeEvidence[]> {
  const orgFilter = sql`${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``} ${hidesConfidential(opts.viewer) ? sql`AND COALESCE(meta_json->>'confidential', '') <> 'true'` : sql``}`;
  const rows = await sql<Array<{ id: string; topic_summary: string; holder: string | null; parent_id: string | null; content_hash: string; meta_json: { challenge_opened_at?: number; challenge_by?: string; challenge_independent_divergence?: number; canon_type?: string; volatility?: string; stakes?: string; authority_level?: string; challenge_warrant_weighted?: number; challenge_approvals?: Array<{ actor: string; resolution: 'upheld' | 'revoked' }> } | null }>>`
    SELECT id, topic_summary, holder, parent_id, content_hash, meta_json FROM memories
     WHERE kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'challenged' = 'true'
       ${orgFilter}
  `;
  const out: ChallengeEvidence[] = [];
  for (const r of rows) {
    let positions: ChallengeEvidence['positions'] = [];
    let near_dup_divergence: number | null = null;
    let near_dup_suspected = false;
    let cred = { holder_count: 0, controller_count: 0, collusion_suspected: false };
    if (r.parent_id) {
      const anomaly = await anomalyAgainst(sql, {
        canon_id: r.id, canon_hash: r.content_hash, canon_holder: r.holder,
        parent_id: r.parent_id, ...(opts.org_id ? { org_id: opts.org_id } : {}),
        ...(opts.near_dup ? { near_dup: true, ...(opts.near_dup_threshold !== undefined ? { near_dup_threshold: opts.near_dup_threshold } : {}) } : {}),
      });
      positions = (await positionsForViewer(sql, {
        parent_id: r.parent_id, ...(opts.org_id ? { org_id: opts.org_id } : {}),
        positions: anomaly.divergent_positions, viewer: opts.viewer, site: 'challenges',
      })).map(p => ({ text: p.text, holders: p.holders, hidden_holders: p.hidden_holders }));
      near_dup_divergence = anomaly.near_dup_divergence;
      near_dup_suspected = anomaly.near_dup_suspected;
      cred = await divergenceCredibility(sql, { parent_id: r.parent_id, canon_hash: r.content_hash, ...(opts.org_id ? { org_id: opts.org_id } : {}) });
    }
    out.push({
      id: r.id, text: r.topic_summary, holder: r.holder,
      opened_at: r.meta_json?.challenge_opened_at ?? null,
      opened_by: r.meta_json?.challenge_by ?? null,
      independent_divergence: r.meta_json?.challenge_independent_divergence ?? null,
      priority: stakesWeightOf(r.meta_json?.stakes),
      warrant_weighted: r.meta_json?.challenge_warrant_weighted ?? null,
      canon_type: parseCanonType(r.meta_json?.canon_type),
      volatility: parseVolatility(r.meta_json?.volatility),
      stakes: parseStakes(r.meta_json?.stakes),
      quorum_required: requiredQuorumFor(r.meta_json?.authority_level, parseStakes(r.meta_json?.stakes)),
      approvals_upheld: [...new Set((r.meta_json?.challenge_approvals ?? []).filter(a => a.resolution === 'upheld').map(a => a.actor))],
      approvals_revoked: [...new Set((r.meta_json?.challenge_approvals ?? []).filter(a => a.resolution === 'revoked').map(a => a.actor))],
      positions,
      near_dup_divergence,
      near_dup_suspected,
      divergent_holder_count: cred.holder_count,
      divergent_controller_count: cred.controller_count,
      divergent_controller_collusion_suspected: cred.collusion_suspected,
    });
  }
  return out.sort(byReviewPriority);
}

export interface ChallengeCluster {
  challenge_ids: string[];
  size: number;
  shared_actors: string[];
  shared_controllers: string[];
}

/**
 * Only groups challenges that share divergent holders or controllers, to cut review cost — it drops and blocks nothing, so it does not suppress legitimate dissent.
 * Grouping uses every divergent belief; the shared holders and controllers it names come only from beliefs the viewer can read. A confidential
 * challenged canon is left out for a viewer without the confidential grade. viewer is required: an internal caller passes {}.
 */
export async function clusterChallenges(sql: DB, opts: { org_id?: string; viewer: EvidenceViewer }): Promise<ChallengeCluster[]> {
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const chals = await sql<Array<{ id: string; parent_id: string | null; content_hash: string }>>`
    SELECT id, parent_id, content_hash FROM memories
     WHERE kind = 'belief' AND invalid_at IS NULL AND meta_json->>'challenged' = 'true'
       AND parent_id IS NOT NULL ${orgFilter}
       ${hidesConfidential(opts.viewer) ? sql`AND COALESCE(meta_json->>'confidential', '') <> 'true'` : sql``}
     ORDER BY id`;
  const n = chals.length;
  if (n === 0) return [];

  const { filterVisibleRows } = await import('./memory-get.ts');
  const actorSets: Array<Set<string>> = [];
  const shownSets: Array<Set<string>> = [];
  for (const c of chals) {
    const div = await sql<Array<{ id: string; user_id: string; kind: string; meta_json: Record<string, unknown> | null; holder: string | null; minted_by: string | null }>>`
      SELECT id, user_id, kind, meta_json, holder, meta_json->'provenance'->>'minted_by' AS minted_by FROM memories
       WHERE parent_id = ${c.parent_id!} AND kind = 'belief' AND invalid_at IS NULL
         AND content_hash <> ${c.content_hash} ${orgFilter}`;
    const signatures = (rows: ReadonlyArray<{ holder: string | null; minted_by: string | null }>): Set<string> => {
      const s = new Set<string>();
      for (const d of rows) {
        if (d.holder) s.add(`a:${d.holder}`);
        if (d.minted_by) s.add(`c:${d.minted_by}`);
      }
      return s;
    };
    actorSets.push(signatures(div));
    shownSets.push(signatures(await filterVisibleRows(sql, div, opts.viewer, 'challenge_clusters', { record: false })));   // names only, no text — not a read
  }

  const root = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => { let r = x; while (root[r] !== r) { root[r] = root[root[r]!]!; r = root[r]!; } return r; };
  const union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) root[ra] = rb; };
  const owner = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (const sig of actorSets[i]!) {
      if (owner.has(sig)) union(i, owner.get(sig)!); else owner.set(sig, i);
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) { const r = find(i); (groups.get(r) ?? groups.set(r, []).get(r)!).push(i); }
  return [...groups.values()].map(idxs => {
    const sharedA = new Set<string>(), sharedC = new Set<string>();
    for (const i of idxs) for (const sig of shownSets[i]!) {
      if (sig.startsWith('a:')) sharedA.add(sig.slice(2)); else sharedC.add(sig.slice(2));
    }
    return {
      challenge_ids: idxs.map(i => chals[i]!.id),
      size: idxs.length,
      shared_actors: [...sharedA].sort(),
      shared_controllers: [...sharedC].sort(),
    };
  }).sort((a, b) => b.size - a.size);
}
