import type { DB } from './db.ts';

export interface DuplicateCluster {
  content_hash: string;
  holders: string[];
}

export interface CorroborationResult {
  parent_id: string;
  holder_count: number;
  source_count: number;        // The same content counts as one source — this value, not the number of holders, is the authority value of the support
  independence_ratio: number;
  duplicate_clusters: DuplicateCluster[];
  sockpuppet_suspected: boolean;
  near_dup_source_count: number | null;
  near_dup_suspected: boolean;
  controller_count: number;
  controller_collusion_suspected: boolean;
}

// Words are runs of letters, marks and digits in any script — a fixed character range turned text in other scripts into an empty set.
function tokenize(text: string): Set<string> {
  return new Set(text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean));
}

// Two texts with no word in common are not near-duplicates — that includes two texts with no words at all (they hash differently).
function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Number of connected components made by chaining near-identical texts — if A≈B and B≈C, A and C become one source even if they differ. */
export function nearDupSourceCount(texts: string[], threshold: number): number {
  const n = texts.length;
  if (n === 0) return 0;
  const toks = texts.map(tokenize);
  const root = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => { let r = x; while (root[r] !== r) { root[r] = root[root[r]!]!; r = root[r]!; } return r; };
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (jaccard(toks[i]!, toks[j]!) >= threshold) { const ri = find(i), rj = find(j); if (ri !== rj) root[ri] = rj; }
  }
  return new Set(Array.from({ length: n }, (_, i) => find(i))).size;
}

export const NEAR_DUP_THRESHOLD_DEFAULT = 0.8;

/** Without org_id it counts beliefs of all organizations — callers on a request path must pass the organization. */
export async function corroboration(
  sql: DB, opts: { parent_id: string; org_id?: string; near_dup?: boolean; near_dup_threshold?: number },
): Promise<CorroborationResult> {
  const rows = await sql<Array<{ holder: string | null; content_hash: string; topic_summary: string; minted_by: string | null; id: string }>>`
    SELECT id, holder, content_hash, topic_summary,
           meta_json -> 'provenance' ->> 'minted_by' AS minted_by
      FROM memories
     WHERE parent_id = ${opts.parent_id}
       AND kind = 'belief' AND invalid_at IS NULL
       AND ${opts.org_id ? sql`org_id = ${opts.org_id}` : sql`TRUE`}
  `;

  const holders = new Set<string>();
  const byHash = new Map<string, Set<string>>();
  const textByHash = new Map<string, string>();
  // Beliefs without provenance each count as a different controller — absence of a record must not look like collusion.
  const controllers = new Set<string>();
  for (const r of rows) {
    const h = r.holder ?? '(null)';
    holders.add(h);
    if (!byHash.has(r.content_hash)) { byHash.set(r.content_hash, new Set()); textByHash.set(r.content_hash, r.topic_summary); }
    byHash.get(r.content_hash)!.add(h);
    controllers.add(r.minted_by ? `jti:${r.minted_by}` : `self:${r.id}`);
  }

  const duplicate_clusters: DuplicateCluster[] = [];
  for (const [content_hash, hs] of byHash) {
    if (hs.size > 1) duplicate_clusters.push({ content_hash, holders: [...hs].sort() });
  }
  duplicate_clusters.sort((a, b) => b.holders.length - a.holders.length);

  const holder_count = holders.size;
  const source_count = byHash.size;
  const controller_count = controllers.size;

  // near-dup is carried separately and does not override source_count — a wrong grouping would cut a legitimate independent source, so a human judges the two together.
  let near_dup_source_count: number | null = null;
  if (opts.near_dup) {
    near_dup_source_count = nearDupSourceCount(
      [...textByHash.values()], opts.near_dup_threshold ?? NEAR_DUP_THRESHOLD_DEFAULT,
    );
  }

  return {
    parent_id: opts.parent_id,
    holder_count,
    source_count,
    independence_ratio: holder_count === 0 ? 1 : source_count / holder_count,
    duplicate_clusters,
    sockpuppet_suspected: duplicate_clusters.length > 0,
    near_dup_source_count,
    near_dup_suspected: near_dup_source_count != null && near_dup_source_count < source_count,
    controller_count,
    controller_collusion_suspected: controller_count < holder_count,
  };
}
