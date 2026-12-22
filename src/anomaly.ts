import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { warrantWeight, strongestWarrant, verifiedWarrant } from './warrant.ts';
import { nearDupSourceCount, NEAR_DUP_THRESHOLD_DEFAULT } from './trust.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

export interface DivergentPosition {
  content_hash: string;
  holders: string[];
  /** Read only to weigh near-duplicates — it is never stored and never returned: positionsForViewer reads a position's text for each viewer. */
  sample_text: string;
  warrant: string;
}

/** What anomalies.divergent_snapshot keeps — no belief text, so a read gate decided later still applies to it. */
export type StoredPosition = Omit<DivergentPosition, 'sample_text'>;

/** Who is looking — the same fields as a memory read. With no viewing principal (an internal caller) nothing is held back. */
export interface EvidenceViewer { viewer_agent_id?: string | undefined; user_id?: string | undefined; sees_confidential?: boolean | undefined }

export interface ShownPosition { text: string; holders: string[]; hidden_holders: number; warrant?: string }

export const HIDDEN_POSITION_TEXT = '(a position you cannot read)';

export interface AnomalyResult {
  parent_id: string;
  canon_id: string | null;
  canon_holder: string | null;
  divergent_positions: DivergentPosition[];
  /** Number of distinct content_hash values — the same content pasted by many holders counts once. */
  independent_divergence: number;
  /** Number of distinct holders who diverge — one holder with several positions counts once. */
  independent_actor_divergence: number;
  /** Nothing in the product reads this — openChallenge weighs evidence against the burden of proof itself, with the same warrant weights. */
  warrant_weighted_divergence: number;
  anomaly_suspected: boolean;
  /** Advisory — it leaves independent_divergence and anomaly_suspected unchanged, so a false positive in paraphrase detection cannot suppress legitimate dissent. */
  near_dup_divergence: number | null;
  near_dup_suspected: boolean;
}

/** Signals only — an anomaly changes a canon only through a challenge that a reviewer resolves. */
export async function detectAnomalies(
  sql: DB, opts: { parent_id: string; org_id?: string; near_dup?: boolean; near_dup_threshold?: number },
): Promise<AnomalyResult> {
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;

  const canonRows = await sql<Array<{ id: string; holder: string | null; content_hash: string }>>`
    SELECT id, holder, content_hash FROM memories
     WHERE parent_id = ${opts.parent_id}
       AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon' = 'true'
       ${orgFilter}
     ORDER BY valid_at, id
     LIMIT 1
  `;
  const canon = canonRows[0];
  if (!canon) {
    return {
      parent_id: opts.parent_id, canon_id: null, canon_holder: null,
      divergent_positions: [], independent_divergence: 0, independent_actor_divergence: 0,
      warrant_weighted_divergence: 0, anomaly_suspected: false,
      near_dup_divergence: null, near_dup_suspected: false,
    };
  }

  // A direct_observation warrant counts only when source_event_ids point to an observation event in the same organization — an ungrounded one is lowered to external_claim, so a self-applied label cannot raise the weight.
  // anomalyAgainst in challenge.ts re-measures with the same rules — change both together.
  const rows = await sql<Array<{ holder: string | null; content_hash: string; topic_summary: string; warrant: string | null; grounded: boolean }>>`
    SELECT m.holder, m.content_hash, m.topic_summary, m.meta_json->>'warrant' AS warrant,
           EXISTS (SELECT 1 FROM events e
                    WHERE m.source_event_ids @> to_jsonb(e.id) AND e.kind = 'observation'
                      AND e.org_id = m.org_id) AS grounded
      FROM memories m
     WHERE m.parent_id = ${opts.parent_id}
       AND m.kind = 'belief' AND m.invalid_at IS NULL
       AND m.content_hash <> ${canon.content_hash}
       ${opts.org_id ? sql`AND m.org_id = ${opts.org_id}` : sql``}
  `;

  const byHash = new Map<string, { holders: Set<string>; sample: string; warrants: Array<string | null> }>();
  for (const r of rows) {
    const h = r.holder ?? '(null)';
    if (!byHash.has(r.content_hash)) byHash.set(r.content_hash, { holders: new Set(), sample: r.topic_summary, warrants: [] });
    const e = byHash.get(r.content_hash)!;
    e.holders.add(h);
    e.warrants.push(verifiedWarrant(r.warrant, r.grounded));
  }

  const divergent_positions: DivergentPosition[] = [...byHash.entries()].map(([content_hash, v]) => ({
    content_hash, holders: [...v.holders].sort(), sample_text: v.sample,
    warrant: strongestWarrant(v.warrants),
  })).sort((a, b) => b.holders.length - a.holders.length);

  const independent_actor_divergence = new Set(rows.map(r => r.holder ?? '(null)')).size;

  const warrant_weighted_divergence = divergent_positions.reduce((s, p) => s + warrantWeight(p.warrant), 0);

  let near_dup_divergence: number | null = null;
  if (opts.near_dup) {
    near_dup_divergence = nearDupSourceCount(
      divergent_positions.map(p => p.sample_text), opts.near_dup_threshold ?? NEAR_DUP_THRESHOLD_DEFAULT,
    );
  }

  return {
    parent_id: opts.parent_id,
    canon_id: canon.id,
    canon_holder: canon.holder,
    divergent_positions,
    independent_divergence: divergent_positions.length,
    independent_actor_divergence,
    warrant_weighted_divergence,
    anomaly_suspected: divergent_positions.length > 0,
    near_dup_divergence,
    near_dup_suspected: near_dup_divergence != null && near_dup_divergence < divergent_positions.length,
  };
}

/** One open (not resolved) case per canon — an existing one only has its snapshot updated; a resolved case is kept, not deleted, and a new case is opened. */
export async function recordAnomaly(
  sql: DB, opts: { org_id?: string; parent_id: string; ts?: number },
): Promise<string | null> {
  const a = await detectAnomalies(sql, { parent_id: opts.parent_id, ...(opts.org_id ? { org_id: opts.org_id } : {}) });
  if (!a.anomaly_suspected || !a.canon_id) return null;
  return upsertAnomalyCase(sql, { ...a, canon_id: a.canon_id }, { ...(opts.org_id ? { org_id: opts.org_id } : {}), parent_id: opts.parent_id, ts: opts.ts ?? now() });
}

/** Keeps only what is counted — a case written before the text was left out loses it here too, so it is never returned. */
function storedPositions(positions: ReadonlyArray<StoredPosition>): StoredPosition[] {
  return positions.map(p => ({ content_hash: p.content_hash, holders: p.holders, warrant: p.warrant }));
}

/** One statement against idx_anomalies_active_canon — two callers at once update the same open case instead of one failing on the unique index. */
export async function upsertAnomalyCase(
  sql: DB, a: AnomalyResult & { canon_id: string }, opts: { org_id?: string; parent_id: string; ts: number },
): Promise<string> {
  const [row] = await sql<Array<{ id: string }>>`
    INSERT INTO anomalies
      (id, org_id, parent_id, canon_id, detected_at, updated_at,
       independent_divergence, independent_actor_divergence, divergent_snapshot, state)
    VALUES
      (${ulid(opts.ts)}, ${opts.org_id ?? null}, ${opts.parent_id}, ${a.canon_id}, ${opts.ts}, ${opts.ts},
       ${a.independent_divergence}, ${a.independent_actor_divergence}, ${sql.json(storedPositions(a.divergent_positions) as never)}, 'suspected')
    ON CONFLICT (canon_id) WHERE state <> 'resolved' DO UPDATE
       SET independent_divergence = EXCLUDED.independent_divergence,
           independent_actor_divergence = EXCLUDED.independent_actor_divergence,
           divergent_snapshot = EXCLUDED.divergent_snapshot, updated_at = EXCLUDED.updated_at
    RETURNING id`;
  return row!.id;
}

export async function markAnomalyCharged(sql: DB, canon_id: string, ts: number = now()): Promise<void> {
  await sql`
    UPDATE anomalies SET state = 'charged', updated_at = ${ts}
     WHERE canon_id = ${canon_id} AND state = 'suspected'
  `;
}

export async function markAnomalyResolved(
  sql: DB, canon_id: string, resolution: 'upheld' | 'revoked', ts: number = now(),
): Promise<void> {
  await sql`
    UPDATE anomalies SET state = 'resolved', resolution = ${resolution}, updated_at = ${ts}
     WHERE canon_id = ${canon_id} AND state IN ('suspected', 'charged')
  `;
}

export interface AnomalyRecord {
  id: string; parent_id: string; canon_id: string | null;
  detected_at: number; updated_at: number;
  independent_divergence: number; independent_actor_divergence: number;
  state: 'suspected' | 'charged' | 'resolved'; resolution: string | null;
  divergent_snapshot: StoredPosition[] | null;
}

/** Returns the first page only — a surface that needs the total or the next page uses listAnomaliesWindow. */
export async function listAnomalies(
  sql: DB, opts: { org_id?: string; state?: 'suspected' | 'charged' | 'resolved'; limit?: number } = {},
): Promise<AnomalyRecord[]> {
  return (await listAnomaliesWindow(sql, opts)).rows;
}

export const ANOMALY_LIST_DEFAULT_LIMIT = 100;
export const ANOMALY_LIST_MAX_LIMIT = 500;
export const ANOMALY_LIST_ORDER = 'most recently updated first';

export interface AnomalyPage { rows: AnomalyRecord[]; window: ListWindow; next_cursor: string | null }

/** A confidential canon's cases are left out for a viewer without the confidential grade — like the canon index, so even their count does not show. */
function hideConfidentialCanon(sql: DB) {
  return sql`AND NOT EXISTS (SELECT 1 FROM memories c WHERE c.id = anomalies.canon_id AND COALESCE(c.meta_json->>'confidential', '') = 'true')`;
}

/**
 * Counting uses every belief, so the weight of the evidence does not depend on who looks; what a viewer is shown passes the gate of a
 * memory read (filterVisibleRows): a position's text only when one of its beliefs is readable to the viewer, and only the holders whose
 * belief is readable — the others are counted, not named. The content hash is not returned: it would confirm a guess of a hidden text.
 */
export async function positionsForViewer(
  sql: DB,
  opts: { parent_id: string; org_id?: string; positions: ReadonlyArray<{ content_hash: string; holders: readonly string[]; warrant?: string }>; viewer: EvidenceViewer; site: string; withWarrant?: boolean },
): Promise<ShownPosition[]> {
  if (opts.positions.length === 0) return [];
  const hashes = [...new Set(opts.positions.map(p => p.content_hash))];
  const rows = await sql<Array<{ id: string; user_id: string; kind: string; meta_json: Record<string, unknown> | null; topic_summary: string; content_hash: string; holder: string | null }>>`
    SELECT id, user_id, kind, meta_json, topic_summary, content_hash, holder FROM memories
     WHERE parent_id = ${opts.parent_id} AND kind = 'belief' AND content_hash = ANY(${hashes})
       ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
     ORDER BY (invalid_at IS NULL) DESC, valid_at DESC, id DESC`;
  const { filterVisibleRows } = await import('./memory-get.ts');
  // Decided without a read record; the one row whose text is shown is then read (and recorded) as a memory read would be.
  const seen = new Set((await filterVisibleRows(sql, rows, opts.viewer, opts.site, { record: false })).map(r => r.id));
  const out: ShownPosition[] = [];
  for (const p of opts.positions) {
    const readable = rows.filter(r => r.content_hash === p.content_hash && seen.has(r.id));
    const holders = [...new Set(readable.map(r => r.holder ?? '(null)'))].filter(h => p.holders.includes(h)).sort();
    const warrant = opts.withWarrant && p.warrant !== undefined ? { warrant: p.warrant } : {};
    const shown = readable.length > 0 ? (await filterVisibleRows(sql, [readable[0]!], opts.viewer, opts.site))[0] : undefined;
    out.push(shown
      ? { text: shown.topic_summary, holders, hidden_holders: p.holders.length - holders.length, ...warrant }
      : { text: HIDDEN_POSITION_TEXT, holders: [], hidden_holders: p.holders.length, ...warrant });
  }
  return out;
}

/** The count uses the same conditions as the list, cursor included — with a cursor, it is the number left after the cursor. */
export async function listAnomaliesWindow(
  sql: DB, opts: { org_id?: string; state?: 'suspected' | 'charged' | 'resolved'; limit?: number; cursor?: string; hide_confidential_canon?: boolean } = {},
): Promise<AnomalyPage> {
  const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit)
    ? Math.min(Math.max(Math.trunc(opts.limit), 1), ANOMALY_LIST_MAX_LIMIT) : ANOMALY_LIST_DEFAULT_LIMIT;
  let after = sql``;
  if (opts.cursor) {
    let k: unknown = null;
    try { k = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')); } catch { /* rejected below */ }
    if (!Array.isArray(k) || k.length !== 2 || typeof k[0] !== 'number' || !Number.isFinite(k[0]) || typeof k[1] !== 'string') {
      throw new Error('cursor is not a cursor from this list (pass next_cursor exactly as returned)');
    }
    after = sql`AND (updated_at, id) < (${k[0] as number}::bigint, ${k[1] as string}::text)`;
  }
  const where = sql`TRUE ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``} ${opts.state ? sql`AND state = ${opts.state}` : sql``} ${after} ${opts.hide_confidential_canon ? hideConfidentialCanon(sql) : sql``}`;
  const rows = (await sql<Array<AnomalyRecord & { detected_at: string | number; updated_at: string | number; independent_divergence: string | number; independent_actor_divergence: string | number }>>`
    SELECT id, parent_id, canon_id, detected_at, updated_at,
           independent_divergence, independent_actor_divergence,
           state, resolution, divergent_snapshot
      FROM anomalies WHERE ${where}
     ORDER BY updated_at DESC, id DESC
     LIMIT ${limit}
  `).map(r => ({
    ...r,
    divergent_snapshot: r.divergent_snapshot ? storedPositions(r.divergent_snapshot) : null,
    detected_at: Number(r.detected_at), updated_at: Number(r.updated_at),
    independent_divergence: Number(r.independent_divergence),
    independent_actor_divergence: Number(r.independent_actor_divergence),
  }));
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM anomalies WHERE ${where}`;
  const window = countedWindow(rows.length, Math.max(c?.n ?? 0, rows.length), limit, `${ANOMALY_LIST_ORDER}${opts.cursor ? ', continuing after the cursor' : ''}`);
  const last = rows[rows.length - 1];
  return { rows, window, next_cursor: window.more && last ? Buffer.from(JSON.stringify([last.updated_at, last.id])).toString('base64url') : null };
}

export function anomalyListNote(window: ListWindow, next_cursor: string | null): string {
  const ways = [
    ...(next_cursor ? [`pass cursor="${next_cursor}" for the next page`] : []),
    ...(window.limit < ANOMALY_LIST_MAX_LIMIT ? [`raise limit (max ${ANOMALY_LIST_MAX_LIMIT})`] : []),
  ];
  return windowNote(window, 'anomaly cases', ways.length ? ways.join(' or ') : undefined);
}

// Metrics for people to read alongside the total — promotion rate (attention) and overturn rate (outcome) answer different questions, so they are not combined into one score.

export interface AttentionMetrics {
  suspected: number;
  charged: number;
  resolved: number;
  total: number;
  promotion_rate: number;
  resolution: { upheld: number; revoked: number };
  overturn_rate: number;
  oldest_suspected_age_ms: number | null;
}

export async function computeAttentionMetrics(
  sql: DB, opts: { org_id?: string; ts?: number; hide_confidential_canon?: boolean } = {},
): Promise<AttentionMetrics> {
  const orgFilter = sql`${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``} ${opts.hide_confidential_canon ? hideConfidentialCanon(sql) : sql``}`;

  const stateRows = await sql<Array<{ state: string; n: string | number }>>`
    SELECT state, COUNT(*) AS n FROM anomalies WHERE TRUE ${orgFilter} GROUP BY state
  `;
  const byState = new Map(stateRows.map(r => [r.state, Number(r.n)]));
  const suspected = byState.get('suspected') ?? 0;
  const charged = byState.get('charged') ?? 0;
  const resolved = byState.get('resolved') ?? 0;
  const total = suspected + charged + resolved;

  const resRows = await sql<Array<{ resolution: string | null; n: string | number }>>`
    SELECT resolution, COUNT(*) AS n FROM anomalies
     WHERE state = 'resolved' ${orgFilter} GROUP BY resolution
  `;
  const byRes = new Map(resRows.map(r => [r.resolution, Number(r.n)]));
  const upheld = byRes.get('upheld') ?? 0;
  const revoked = byRes.get('revoked') ?? 0;

  const oldestRows = await sql<Array<{ oldest: string | number | null }>>`
    SELECT MIN(detected_at) AS oldest FROM anomalies WHERE state = 'suspected' ${orgFilter}
  `;
  const oldest = oldestRows[0]?.oldest;

  return {
    suspected, charged, resolved, total,
    promotion_rate: total === 0 ? 0 : (charged + resolved) / total,
    resolution: { upheld, revoked },
    overturn_rate: resolved === 0 ? 0 : revoked / resolved,
    oldest_suspected_age_ms: oldest != null ? (opts.ts ?? now()) - Number(oldest) : null,
  };
}
