import type { DB } from './db.ts';
import type { KgExtractor } from './kg-extractor.ts';
import { personalizedPageRank, memoryScoresFromPageRank } from './kg-pagerank.ts';

export interface KgBoostOpts {
  userId: string;
  query: string;
  ranked: Array<{ id: string; score: number; item: { id: string } }>;
  extractor: KgExtractor;
  boostWeight?: number;
  damping?: number;
  useIdf?: boolean;
  limit: number;
}

export interface KgBoostResult<T extends { id: string }> {
  ranked: Array<{ id: string; score: number; item: T }>;
  applied: boolean;
  queryPhrases: number;
  seedNodes: number;
  scoredMemories: number;
}

export async function applyKgBoost<T extends { id: string }>(
  sql: DB,
  opts: Omit<KgBoostOpts, 'ranked'> & {
    ranked: Array<{ id: string; score: number; item: T }>;
  },
): Promise<KgBoostResult<T>> {
  const boostWeight = opts.boostWeight ?? 0.3;

  let extracted;
  try {
    extracted = await opts.extractor.extract(opts.query);
  } catch {
    // If extraction fails, return the original order without a boost — an optional feature must not break recall.
    return { ranked: opts.ranked.slice(0, opts.limit),
             applied: false, queryPhrases: 0, seedNodes: 0, scoredMemories: 0 };
  }
  const phrases = extracted.phrases;
  if (phrases.length === 0) {
    return { ranked: opts.ranked.slice(0, opts.limit),
             applied: false, queryPhrases: 0, seedNodes: 0, scoredMemories: 0 };
  }

  const seedRows = await sql<Array<{ id: string }>>`
    SELECT id FROM kg_nodes
    WHERE user_id = ${opts.userId}
      AND normalized_text = ANY(${phrases})
  `;
  const seedNodeIds = seedRows.map((r) => r.id);
  if (seedNodeIds.length === 0) {
    return { ranked: opts.ranked.slice(0, opts.limit),
             applied: false, queryPhrases: phrases.length, seedNodes: 0, scoredMemories: 0 };
  }

  const pr = await personalizedPageRank(sql, {
    userId: opts.userId,
    seedNodeIds,
    damping: opts.damping,
    useIdf: opts.useIdf,
  });

  const memScores = await memoryScoresFromPageRank(sql, {
    userId: opts.userId,
    nodeScores: pr.scores,
    topN: 1000,
  });
  if (memScores.length === 0) {
    return { ranked: opts.ranked.slice(0, opts.limit),
             applied: false, queryPhrases: phrases.length, seedNodes: seedNodeIds.length,
             scoredMemories: 0 };
  }
  const memScoreMap = new Map(memScores.map((m) => [m.memory_id, m.score]));

  const maxRrf = opts.ranked.reduce((m, r) => Math.max(m, r.score), 0) || 1;
  const maxPr = memScores[0]!.score || 1;  // memScores is sorted by score descending

  const reranked = opts.ranked.map((r) => {
    const rrfNorm = r.score / maxRrf;
    const prRaw = memScoreMap.get(r.item.id) ?? 0;
    const prNorm = prRaw / maxPr;
    const combined = (1 - boostWeight) * rrfNorm + boostWeight * prNorm;
    return { id: r.id, score: combined, item: r.item };
  });

  reranked.sort((a, b) => b.score - a.score);

  return {
    ranked: reranked.slice(0, opts.limit),
    applied: true,
    queryPhrases: phrases.length,
    seedNodes: seedNodeIds.length,
    scoredMemories: memScores.length,
  };
}
