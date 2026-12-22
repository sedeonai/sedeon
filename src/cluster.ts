import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { strongestWarrant, warrantWeight } from './warrant.ts';
import { countedWindow, type ListWindow } from './list-window.ts';

export interface ObsCluster {
  member_ids: string[];
  holders: string[];
  parents: string[];
  warrant: string;
  warrant_weighted: number;
  size: number;
}

export interface ClusterOpts {
  org_id?: string;
  threshold?: number;
  min_cluster_size?: number;
  limit?: number;
}

interface Node { id: string; holder: string | null; parent_id: string | null; warrant: string | null }

export async function clusterObservationBeliefs(
  sql: DB, opts: ClusterOpts = {},
): Promise<ObsCluster[]> {
  return (await clusterObservationBeliefsWindow(sql, opts)).clusters;
}

export async function clusterObservationBeliefsWindow(
  sql: DB, opts: ClusterOpts = {},
): Promise<{ clusters: ObsCluster[]; window: ListWindow }> {
  const threshold = opts.threshold ?? 0.85;
  const minSize = opts.min_cluster_size ?? 2;
  const limit = opts.limit ?? 500;
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const candidateWhere = sql`
     WHERE kind = 'belief' AND invalid_at IS NULL
       AND embedding IS NOT NULL
       AND meta_json->>'warrant' IS NOT NULL
       ${orgFilter}`;

  // the same valid_at is split by id — so the cutoff boundary is the same every time
  const nodes = await sql<Node[]>`
    SELECT id, holder, parent_id, meta_json->>'warrant' AS warrant
      FROM memories
     ${candidateWhere}
     ORDER BY valid_at DESC, id DESC
     LIMIT ${limit}
  `;
  const total = nodes.length < limit ? nodes.length
    : Number((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM memories ${candidateWhere}`)[0]?.n ?? nodes.length);
  const window = countedWindow(nodes.length, Math.max(total, nodes.length), limit, 'newest first');
  if (nodes.length < minSize) return { clusters: [], window };
  const ids = nodes.map(n => n.id);

  const pairs = await sql<Array<{ a: string; b: string }>>`
    SELECT a.id AS a, b.id AS b
      FROM memories a
      JOIN memories b
        ON a.id < b.id
       AND a.id = ANY(${ids}) AND b.id = ANY(${ids})
     WHERE 1 - (a.embedding <=> b.embedding) >= ${threshold}
  `;

  const root = new Map<string, string>();
  for (const id of ids) root.set(id, id);
  const find = (x: string): string => {
    let r = x;
    while (root.get(r) !== r) { root.set(r, root.get(root.get(r)!)!); r = root.get(r)!; }
    return r;
  };
  const union = (a: string, b: string) => { const ra = find(a), rb = find(b); if (ra !== rb) root.set(ra, rb); };
  for (const p of pairs) union(p.a, p.b);

  const nodeById = new Map(nodes.map(n => [n.id, n]));
  const byRoot = new Map<string, Node[]>();
  for (const id of ids) {
    const r = find(id);
    if (!byRoot.has(r)) byRoot.set(r, []);
    byRoot.get(r)!.push(nodeById.get(id)!);
  }

  const clusters: ObsCluster[] = [];
  for (const members of byRoot.values()) {
    if (members.length < minSize) continue;
    const holders = [...new Set(members.map(m => m.holder ?? '(null)'))].sort();
    const parents = [...new Set(members.map(m => m.parent_id).filter((p): p is string => !!p))].sort();
    const warrant = strongestWarrant(members.map(m => m.warrant));
    // add only the strongest warrant per holder — so one holder cannot inflate a cluster's weight by putting in many beliefs
    const byHolder = new Map<string, Array<string | null>>();
    for (const m of members) {
      const h = m.holder ?? '(null)';
      if (!byHolder.has(h)) byHolder.set(h, []);
      byHolder.get(h)!.push(m.warrant);
    }
    let warrant_weighted = 0;
    for (const ws of byHolder.values()) warrant_weighted += warrantWeight(strongestWarrant(ws));

    clusters.push({
      member_ids: members.map(m => m.id).sort(),
      holders, parents, warrant, warrant_weighted, size: members.length,
    });
  }
  return { clusters: clusters.sort((a, b) => b.size - a.size || b.warrant_weighted - a.warrant_weighted), window };
}

export const DIMENSION_STATUSES = ['emergent', 'proposed', 'awaiting_veto', 'active', 'vetoed', 'suppress_pending', 'suppressed'] as const;
export type DimensionStatus = typeof DIMENSION_STATUSES[number];

export interface CandidateDimension {
  id: string;
  source: 'seed' | 'emergent';
  status: DimensionStatus;
  label: string | null;
  member_ids: string[];
  independent_actors: number;
  warrant: string | null;
  warrant_weighted: number;
  parents: string[];
  size: number;
  internal_relevance: number;
}

export async function seedCandidateDimension(
  sql: DB, opts: { org_id?: string; label: string; ts?: number },
): Promise<string | null> {
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  // A seed is a dimension a human already proposed, so it is active at once with no veto stage.
  const rows = await sql<Array<{ id: string }>>`
    INSERT INTO candidate_dimensions
      (id, org_id, source, status, label, member_ids, independent_actors, warrant, warrant_weighted, parents, size, created_at, updated_at)
    VALUES
      (${id}, ${opts.org_id ?? null}, 'seed', 'active', ${opts.label}, ${sql.json([])}, 0, NULL, 0, ${sql.json([])}, 0, ${ts}, ${ts})
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  return rows[0]?.id ?? null;
}

export async function recordCandidateDimensions(
  sql: DB, opts: ClusterOpts & { ts?: number } = {},
): Promise<number> {
  return (await recordCandidateDimensionsDetailed(sql, opts)).recorded;
}

export async function recordCandidateDimensionsDetailed(
  sql: DB, opts: ClusterOpts & { ts?: number } = {},
): Promise<{ recorded: number; window: ListWindow }> {
  const ts = opts.ts ?? now();
  const { clusters, window } = await clusterObservationBeliefsWindow(sql, opts);
  if (window.more) {
    console.warn(`[cluster] org=${opts.org_id ?? '-'}: clustered only the newest ${window.shown} of ${window.total} observed belief candidates`
      + ` — clusters made only of the ${window.omitted} older ones are left out of this sweep's emergent dimensions (raise limit or split the candidates)`);
  }
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql`AND org_id IS NULL`;

  await sql.begin(async (tx) => {
    // Replace only those with status='emergent' — proposed and above are rows under a proposal or a human veto, so they are preserved.
    await tx`DELETE FROM candidate_dimensions WHERE source = 'emergent' AND status = 'emergent' ${orgFilter}`;
    for (const c of clusters) {
      const id = ulid(ts);
      await tx`
        INSERT INTO candidate_dimensions
          (id, org_id, source, label, member_ids, independent_actors, warrant, warrant_weighted, parents, size, created_at, updated_at)
        VALUES
          (${id}, ${opts.org_id ?? null}, 'emergent', NULL, ${tx.json(c.member_ids as never)},
           ${c.holders.length}, ${c.warrant}, ${c.warrant_weighted}, ${tx.json(c.parents as never)}, ${c.size}, ${ts}, ${ts})
      `;
    }
  });
  return { recorded: clusters.length, window };
}

export async function listCandidateDimensions(
  sql: DB, opts: { org_id?: string | null; source?: 'seed' | 'emergent'; status?: DimensionStatus } = {},
): Promise<CandidateDimension[]> {
  // null = the rows of no organization; left out = every organization's rows.
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : opts.org_id === null ? sql`AND org_id IS NULL` : sql``;
  const sourceFilter = opts.source ? sql`AND source = ${opts.source}` : sql``;
  const statusFilter = opts.status ? sql`AND status = ${opts.status}` : sql``;
  const rows = await sql<Array<CandidateDimension & { warrant_weighted: string | number; independent_actors: string | number; size: string | number; internal_relevance: string | number }>>`
    SELECT id, source, status, label, member_ids, independent_actors, warrant, warrant_weighted, parents, size, internal_relevance
      FROM candidate_dimensions WHERE TRUE ${orgFilter} ${sourceFilter} ${statusFilter}
     ORDER BY size DESC, warrant_weighted DESC, id
  `;
  return rows.map(r => ({
    ...r,
    member_ids: (r.member_ids as unknown as string[]) ?? [],
    parents: (r.parents as unknown as string[]) ?? [],
    independent_actors: Number(r.independent_actors),
    warrant_weighted: Number(r.warrant_weighted),
    size: Number(r.size),
    internal_relevance: Number(r.internal_relevance),
  }));
}
