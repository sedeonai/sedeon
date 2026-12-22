import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { clusterObservationBeliefs, type ClusterOpts } from './cluster.ts';
import { enqueueJob } from './jobs.ts';
import { audit } from './perms.ts';
import { switchOn } from './switches.ts';

// A threshold set so that 3 direct_observation (3×1.0) pass it, while rumor (0.2) alone needs around ten.
export const SCOUT_MIN_HOLDERS = 3;
export const SCOUT_MIN_WARRANT = 2.0;
export const SCOUT_TICK_OBSERVATIONS = 50;
const DEDUP_JACCARD = 0.8;

export interface OffFrontierSignal {
  member_ids: string[];
  member_hashes: string[];
  holders: string[];
  parents: string[];
  warrant: string;
  warrant_weighted: number;
  size: number;
  first_observed_at: number | null;
  last_observed_at: number | null;
}

function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  let inter = 0;
  for (const x of new Set(a)) if (sb.has(x)) inter++;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : inter / union;
}

/** Clusters attached to an active canon are left out — the anomaly loop handles those, so the same signal is not filtered twice. */
export async function detectOffFrontierClusters(
  sql: DB, opts: ClusterOpts = {},
): Promise<OffFrontierSignal[]> {
  const clusters = await clusterObservationBeliefs(sql, opts);
  if (!clusters.length) return [];

  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const canonRows = await sql<Array<{ parent_id: string }>>`
    SELECT DISTINCT parent_id FROM memories
     WHERE kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon' = 'true' AND parent_id IS NOT NULL
       ${orgFilter}
  `;
  const canonParents = new Set(canonRows.map(r => r.parent_id));

  const allIds = clusters.flatMap(c => c.member_ids);
  const meta = allIds.length
    ? await sql<Array<{ id: string; content_hash: string; valid_at: string | number }>>`
        SELECT id, content_hash, valid_at FROM memories WHERE id = ANY(${allIds})`
    : [];
  const hashById = new Map(meta.map(m => [m.id, m.content_hash]));
  const validById = new Map(meta.map(m => [m.id, Number(m.valid_at)]));

  const signals: OffFrontierSignal[] = [];
  for (const c of clusters) {
    const attached = c.parents.filter(p => canonParents.has(p)).length;
    if (attached > 0) continue;
    const hashes = [...new Set(c.member_ids.map(id => hashById.get(id)).filter((h): h is string => !!h))];
    const vts = c.member_ids.map(id => validById.get(id)).filter((v): v is number => v != null);
    signals.push({
      member_ids: c.member_ids,
      member_hashes: hashes,
      holders: c.holders,
      parents: c.parents,
      warrant: c.warrant,
      warrant_weighted: c.warrant_weighted,
      size: c.size,
      first_observed_at: vts.length ? Math.min(...vts) : null,
      last_observed_at: vts.length ? Math.max(...vts) : null,
    });
  }
  return signals;
}

export interface RealityScoutResult {
  signals: number;
  proposed: number;
  skipped_dup: number;
}

/** Prefill vetoed_member_hashes when proposing — so even if a veto only changes the status, a re-proposal with the same content is blocked. */
export async function runRealityScout(
  sql: DB, opts: ClusterOpts & { ts?: number } = {},
): Promise<RealityScoutResult> {
  const ts = opts.ts ?? now();
  const signals = await detectOffFrontierClusters(sql, opts);

  // The weights are fractions, so their sum can fall a hair short — ten rumors (10 × 0.2) have to reach 2.0.
  const candidates = signals.filter(
    s => s.holders.length >= SCOUT_MIN_HOLDERS && s.warrant_weighted >= SCOUT_MIN_WARRANT - 1e-9,
  );
  if (!candidates.length) return { signals: signals.length, proposed: 0, skipped_dup: 0 };

  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql`AND org_id IS NULL`;
  const existing = await sql<Array<{ status: string; member_ids: unknown; vetoed_member_hashes: unknown }>>`
    SELECT status, member_ids, vetoed_member_hashes FROM candidate_dimensions
     WHERE status <> 'emergent' ${orgFilter}
  `;
  // A dimension whose suppression awaits ratification is still in force — a copy of it is not proposed. A suppressed one
  // may come back as a new candidate for a person to accept or veto; a veto is what keeps content from coming back.
  const tracked = existing
    .filter(r => r.status === 'proposed' || r.status === 'awaiting_veto' || r.status === 'active' || r.status === 'suppress_pending')
    .map(r => (r.member_ids as string[]) ?? []);
  const vetoedHashes = existing
    .filter(r => r.status === 'vetoed')
    .map(r => (r.vetoed_member_hashes as string[]) ?? []);

  let proposed = 0, skipped = 0;
  for (const s of candidates) {
    const dupTracked = tracked.some(m => jaccard(s.member_ids, m) >= DEDUP_JACCARD);
    const dupVetoed = vetoedHashes.some(h => jaccard(s.member_hashes, h) >= DEDUP_JACCARD);
    if (dupTracked || dupVetoed) { skipped++; continue; }
    const id = ulid(ts);
    await sql`
      INSERT INTO candidate_dimensions
        (id, org_id, source, status, label, member_ids, independent_actors, warrant,
         warrant_weighted, parents, size, vetoed_member_hashes, internal_relevance,
         first_observed_at, last_observed_at, created_at, updated_at)
      VALUES
        (${id}, ${opts.org_id ?? null}, 'emergent', 'awaiting_veto', NULL,
         ${sql.json(s.member_ids as never)}, ${s.holders.length}, ${s.warrant},
         ${s.warrant_weighted}, ${sql.json(s.parents as never)}, ${s.size},
         ${sql.json(s.member_hashes as never)}, 0,
         ${s.first_observed_at}, ${s.last_observed_at}, ${ts}, ${ts})
    `;
    proposed++;
  }
  return { signals: signals.length, proposed, skipped_dup: skipped };
}

/** awaiting_veto becomes active only by a human accept — it is not promoted automatically even with no response. */
export async function acceptDimension(sql: DB, id: string, ts: number = now()): Promise<boolean> {
  const rows = await sql<Array<{ id: string; org_id: string | null }>>`
    UPDATE candidate_dimensions SET status = 'active', updated_at = ${ts}
     WHERE id = ${id} AND status = 'awaiting_veto'
    RETURNING id, org_id
  `;
  if (rows.length === 0) return false;
  await enqueueJob(sql, 'allocate_exploration', { org_id: rows[0]!.org_id ?? undefined }, 'manual');
  return true;
}

/** Safe to call on every observation — if the same job is pending or running, enqueueJob does not create a new one. */
export async function maybeTriggerClusterSweep(
  sql: DB, org_id?: string, threshold: number = SCOUT_TICK_OBSERVATIONS,
): Promise<boolean> {
  const sweepOrgMatch = org_id ? sql`payload->>'org_id' = ${org_id}` : sql`payload->>'org_id' IS NULL`;
  const lastRows = await sql<Array<{ t: string | number | null }>>`
    SELECT MAX(created_at) AS t FROM jobs WHERE kind = 'cluster_sweep' AND ${sweepOrgMatch}
  `;
  const since = Number(lastRows[0]?.t ?? 0);
  const orgFilter = org_id ? sql`AND org_id = ${org_id}` : sql`AND org_id IS NULL`;
  const cntRows = await sql<Array<{ n: string | number }>>`
    SELECT COUNT(*) AS n FROM events
     WHERE kind = 'observation' AND (meta_json->>'noise') IS NULL AND recorded_at > ${since} ${orgFilter}
  `;
  if (Number(cntRows[0]?.n ?? 0) < threshold) return false;
  const r = await enqueueJob(sql, 'cluster_sweep', { org_id }, 'observe_adopt');
  return r.created;
}

export async function vetoDimension(sql: DB, id: string, ts: number = now()): Promise<boolean> {
  const rows = await sql<Array<{ id: string }>>`
    UPDATE candidate_dimensions SET status = 'vetoed', updated_at = ${ts}
     WHERE id = ${id} AND status = 'awaiting_veto'
    RETURNING id
  `;
  return rows.length > 0;
}

export function frontierGateOn(): boolean {
  return switchOn('SEDEON_FRONTIER_GATE');
}

/** The row is not deleted — state, who, when and why are kept and written to the audit log, so quietly dropping an inconvenient dimension becomes visible. */
export async function suppressDimension(
  sql: DB, id: string, actor: string, opts: { reason?: string; ts?: number } = {},
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const gated = frontierGateOn();
  const target = gated ? 'suppress_pending' : 'suppressed';
  const rows = await sql<Array<{ id: string; org_id: string | null }>>`
    UPDATE candidate_dimensions
       SET status = ${target}, suppressed_by = ${actor}, suppressed_at = ${ts},
           suppress_reason = ${opts.reason ?? null}, updated_at = ${ts}
     WHERE id = ${id} AND status = 'active'
    RETURNING id, org_id
  `;
  if (rows.length === 0) return false;
  await audit(sql, { actor, op: gated ? 'DIM_SUPPRESS_PROPOSED' : 'DIM_SUPPRESSED',
    target_kind: 'dimension', target_id: id, reason: opts.reason, org_id: rows[0]!.org_id ?? undefined, ts });
  // The proposal stage (gate on) is still on the frontier, so it does not wake reallocation.
  if (!gated) await enqueueJob(sql, 'allocate_exploration', { org_id: rows[0]!.org_id ?? undefined }, 'manual');
  return true;
}

/** Ratification is the second person: the proposer's own ratify matches no row, so one holder of dimension:veto cannot quietly suppress alone. */
export async function ratifySuppression(sql: DB, id: string, actor: string, ts: number = now()): Promise<boolean> {
  const rows = await sql<Array<{ id: string; org_id: string | null }>>`
    UPDATE candidate_dimensions SET status = 'suppressed', updated_at = ${ts}
     WHERE id = ${id} AND status = 'suppress_pending' AND suppressed_by IS DISTINCT FROM ${actor}
    RETURNING id, org_id
  `;
  if (rows.length === 0) return false;
  await audit(sql, { actor, op: 'DIM_SUPPRESSED', target_kind: 'dimension', target_id: id,
    reason: 'ratified', org_id: rows[0]!.org_id ?? undefined, ts });
  await enqueueJob(sql, 'allocate_exploration', { org_id: rows[0]!.org_id ?? undefined }, 'manual');
  return true;
}

export async function pendingSuppressionProposer(sql: DB, id: string): Promise<string | null> {
  const [row] = await sql<Array<{ suppressed_by: string | null }>>`
    SELECT suppressed_by FROM candidate_dimensions WHERE id = ${id} AND status = 'suppress_pending'`;
  return row?.suppressed_by ?? null;
}

export async function restoreDimension(sql: DB, id: string, actor: string, ts: number = now()): Promise<boolean> {
  const rows = await sql<Array<{ id: string; org_id: string | null }>>`
    UPDATE candidate_dimensions
       SET status = 'active', suppressed_by = NULL, suppressed_at = NULL, suppress_reason = NULL, updated_at = ${ts}
     WHERE id = ${id} AND status IN ('suppressed','suppress_pending')
    RETURNING id, org_id
  `;
  if (rows.length === 0) return false;
  await audit(sql, { actor, op: 'DIM_RESTORED', target_kind: 'dimension', target_id: id,
    org_id: rows[0]!.org_id ?? undefined, ts });
  await enqueueJob(sql, 'allocate_exploration', { org_id: rows[0]!.org_id ?? undefined }, 'manual');
  return true;
}

export interface SuppressedDimension {
  id: string; label: string | null; source: 'seed' | 'emergent';
  status: 'suppressed' | 'suppress_pending';
  suppressed_by: string | null; suppressed_at: number | null; suppress_reason: string | null;
}

export async function listSuppressedDimensions(sql: DB, org_id?: string): Promise<SuppressedDimension[]> {
  const orgFilter = org_id ? sql`AND org_id = ${org_id}` : sql`AND org_id IS NULL`;
  const rows = await sql<Array<{ id: string; label: string | null; source: 'seed' | 'emergent';
    status: 'suppressed' | 'suppress_pending'; suppressed_by: string | null; suppressed_at: string | null; suppress_reason: string | null }>>`
    SELECT id, label, source, status, suppressed_by, suppressed_at, suppress_reason
      FROM candidate_dimensions WHERE status IN ('suppressed','suppress_pending') ${orgFilter}
     ORDER BY suppressed_at DESC NULLS LAST
  `;
  return rows.map(r => ({
    id: r.id, label: r.label, source: r.source, status: r.status, suppressed_by: r.suppressed_by,
    suppressed_at: r.suppressed_at == null ? null : Number(r.suppressed_at), suppress_reason: r.suppress_reason,
  }));
}
