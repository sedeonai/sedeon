import type { DB } from './db.ts';

export interface PageRankOpts {
  userId: string;
  seedNodeIds: string[];
  /** damping factor (HippoRAG 0.5, standard PageRank 0.85) */
  damping?: number;
  maxIter?: number;
  epsilon?: number;
  useIdf?: boolean;
}

export interface PageRankResult {
  scores: Map<string, number>;
  iterations: number;
  finalDelta: number;
  nodeCount: number;
  edgeCount: number;
}

interface EdgeRow {
  src_node: string;
  dst_node: string;
  weight: number;
}

interface NodeRow {
  id: string;
  doc_freq: number;
}

export async function personalizedPageRank(
  sql: DB,
  opts: PageRankOpts,
): Promise<PageRankResult> {
  const damping = opts.damping ?? 0.5;
  const maxIter = opts.maxIter ?? 20;
  const epsilon = opts.epsilon ?? 1e-4;
  const useIdf = opts.useIdf ?? false;

  const nodeRows = await sql<NodeRow[]>`
    SELECT id, doc_freq FROM kg_nodes WHERE user_id = ${opts.userId}
  `;
  const N = nodeRows.length;
  if (N === 0) {
    return { scores: new Map(), iterations: 0, finalDelta: 0, nodeCount: 0, edgeCount: 0 };
  }

  const nodeIdx = new Map<string, number>();
  for (let i = 0; i < N; i++) nodeIdx.set(nodeRows[i]!.id, i);

  // Edges are followed in their direction — synonymy edges are inserted in both directions at index time.
  const edgeRows = await sql<EdgeRow[]>`
    SELECT src_node, dst_node, weight FROM kg_edges
    WHERE user_id = ${opts.userId}
  `;

  const outSum = new Float64Array(N);
  for (const e of edgeRows) {
    const i = nodeIdx.get(e.src_node);
    if (i === undefined) continue;
    outSum[i] = (outSum[i] ?? 0) + Number(e.weight);
  }

  const inbound: Array<Array<{ srcIdx: number; w: number }>> = Array.from({ length: N }, () => []);
  for (const e of edgeRows) {
    const i = nodeIdx.get(e.src_node);
    const j = nodeIdx.get(e.dst_node);
    if (i === undefined || j === undefined) continue;
    const out = outSum[i]!;
    if (out <= 0) continue;
    const w = Number(e.weight) / out;
    inbound[j]!.push({ srcIdx: i, w });
  }

  const p = new Float64Array(N);
  let seedWeightSum = 0;
  const seenSeeds = new Set<string>();
  for (const sid of opts.seedNodeIds) {
    if (seenSeeds.has(sid)) continue;
    const i = nodeIdx.get(sid);
    if (i === undefined) continue;
    seenSeeds.add(sid);
    let w = 1.0;
    if (useIdf) {
      const df = nodeRows[i]!.doc_freq || 1;
      w = Math.log(1 + N / df);
    }
    p[i] = w;
    seedWeightSum += w;
  }
  if (seedWeightSum > 0) {
    for (let i = 0; i < N; i++) p[i]! /= seedWeightSum;
  } else {
    const u = 1 / N;
    for (let i = 0; i < N; i++) p[i] = u;
  }

  const dangling: number[] = [];
  for (let i = 0; i < N; i++) {
    if (outSum[i]! === 0) dangling.push(i);
  }

  let s = new Float64Array(p);
  let sNew = new Float64Array(N);

  let iter = 0;
  let delta = Infinity;
  const oneMinusD = 1 - damping;

  for (; iter < maxIter; iter++) {
    let danglingMass = 0;
    for (let k = 0; k < dangling.length; k++) danglingMass += s[dangling[k]!]!;

    // The score of a node with no outgoing edges is redistributed by the seed distribution — otherwise the score sum leaks away on every iteration.
    for (let j = 0; j < N; j++) {
      let acc = 0;
      const ins = inbound[j]!;
      for (let k = 0; k < ins.length; k++) {
        const ed = ins[k]!;
        acc += s[ed.srcIdx]! * ed.w;
      }
      sNew[j] = oneMinusD * p[j]! + damping * (acc + danglingMass * p[j]!);
    }

    delta = 0;
    for (let i = 0; i < N; i++) delta += Math.abs(sNew[i]! - s[i]!);

    const tmp = s; s = sNew; sNew = tmp;

    if (delta < epsilon) {
      iter++;
      break;
    }
  }

  const scores = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    scores.set(nodeRows[i]!.id, s[i]!);
  }

  return {
    scores,
    iterations: iter,
    finalDelta: delta,
    nodeCount: N,
    edgeCount: edgeRows.length,
  };
}

export async function memoryScoresFromPageRank(
  sql: DB,
  opts: { userId: string; nodeScores: Map<string, number>; topN?: number },
): Promise<Array<{ memory_id: string; score: number }>> {
  const topN = opts.topN ?? 100;
  if (opts.nodeScores.size === 0) return [];

  // The score map is hard to pass to SQL, so read the user's whole kg_memory_nodes and sum here.
  const rows = await sql<Array<{ memory_id: string; node_id: string; weight: number }>>`
    SELECT mn.memory_id, mn.node_id, mn.weight
    FROM kg_memory_nodes mn
    JOIN memories m ON m.id = mn.memory_id
    WHERE m.user_id = ${opts.userId} AND m.invalid_at IS NULL
  `;

  const memScores = new Map<string, number>();
  for (const r of rows) {
    const ns = opts.nodeScores.get(r.node_id);
    if (ns === undefined || ns === 0) continue;
    const prev = memScores.get(r.memory_id) ?? 0;
    memScores.set(r.memory_id, prev + ns * Number(r.weight));
  }

  const result = Array.from(memScores.entries())
    .map(([memory_id, score]) => ({ memory_id, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);
  return result;
}
