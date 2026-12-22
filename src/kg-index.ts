import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import type { KgExtractor, Triple } from './kg-extractor.ts';
import type { Embedder } from './embedder.ts';
import { toVectorLiteral } from './embedder.ts';

export interface IndexResult {
  memory_id: string;
  phrases: number;
  triples: number;
  new_nodes: number;
  synonymy_edges: number;
  relation_edges: number;
  errors: string[];
}

export interface IndexOpts {
  extractor: KgExtractor;
  embedder: Embedder;
  /** synonymy threshold (cosine ≥ this value gives an edge). HippoRAG 0.8 */
  synonymyThreshold?: number;
  synonymyTopK?: number;
}

export interface IndexAllOpts extends IndexOpts {
  userId: string;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  /** The progress marker is a kg_memory_nodes row — a memory that yielded no phrases cannot be skipped and is extracted again every time. */
  skipIndexed?: boolean;
}

export async function indexMemory(
  sql: DB,
  opts: IndexOpts & { memoryId: string },
): Promise<IndexResult> {
  const threshold = opts.synonymyThreshold ?? 0.8;
  const synonymyTopK = opts.synonymyTopK ?? 20;
  const errors: string[] = [];

  const rows = await sql<Array<{
    user_id: string; org_id: string | null;
    topic_summary: string; compiled_truth: string | null;
  }>>`
    SELECT user_id, org_id, topic_summary, compiled_truth
    FROM memories WHERE id = ${opts.memoryId}
  `;
  if (rows.length === 0) throw new Error(`indexMemory: memory ${opts.memoryId} not found`);
  const mem = rows[0]!;
  const text = [mem.topic_summary, mem.compiled_truth ?? ''].filter(Boolean).join(' — ');
  if (!text.trim()) {
    return { memory_id: opts.memoryId, phrases: 0, triples: 0,
             new_nodes: 0, synonymy_edges: 0, relation_edges: 0, errors };
  }

  // Keep synonymy edges (memory_id NULL) — they are created only when a node first appears, so deleting them means they never come back.
  await sql`DELETE FROM kg_edges WHERE memory_id = ${opts.memoryId}`;
  // Each node loses this memory with its link and gets it back below if the phrase is still there — doc_freq counts linked memories.
  await sql`
    WITH gone AS (DELETE FROM kg_memory_nodes WHERE memory_id = ${opts.memoryId} RETURNING node_id)
    UPDATE kg_nodes n SET doc_freq = GREATEST(n.doc_freq - 1, 0) FROM gone WHERE n.id = gone.node_id`;

  let extracted;
  try {
    extracted = await opts.extractor.extract(text);
  } catch (e) {
    errors.push(`extract: ${(e as Error).message}`);
    return { memory_id: opts.memoryId, phrases: 0, triples: 0,
             new_nodes: 0, synonymy_edges: 0, relation_edges: 0, errors };
  }
  const { phrases, triples } = extracted;
  if (phrases.length === 0) {
    return { memory_id: opts.memoryId, phrases: 0, triples: 0,
             new_nodes: 0, synonymy_edges: 0, relation_edges: 0, errors };
  }

  let embeddings: number[][];
  try {
    embeddings = await opts.embedder.embed(phrases);
  } catch (e) {
    errors.push(`embed: ${(e as Error).message}`);
    return { memory_id: opts.memoryId, phrases: phrases.length, triples: 0,
             new_nodes: 0, synonymy_edges: 0, relation_edges: 0, errors };
  }
  if (embeddings.length !== phrases.length) {
    errors.push(`embed: length mismatch ${embeddings.length} vs ${phrases.length}`);
    return { memory_id: opts.memoryId, phrases: phrases.length, triples: 0,
             new_nodes: 0, synonymy_edges: 0, relation_edges: 0, errors };
  }

  const phraseNodeIds = new Map<string, string>();
  let newNodes = 0;
  let synonymyEdges = 0;

  for (let i = 0; i < phrases.length; i++) {
    const phrase = phrases[i]!;
    const vec = embeddings[i]!;
    const vecLit = toVectorLiteral(vec);
    const newId = ulid();
    const t = now();

    const upserted = await sql<Array<{ id: string; inserted: boolean }>>`
      INSERT INTO kg_nodes
        (id, user_id, org_id, normalized_text, raw_text, embedding, doc_freq, created_at)
      VALUES
        (${newId}, ${mem.user_id}, ${mem.org_id},
         ${phrase}, ${phrase}, ${vecLit}::vector, 1, ${t})
      ON CONFLICT (user_id, normalized_text) DO UPDATE
        SET doc_freq = kg_nodes.doc_freq
      RETURNING id, (xmax = 0) AS inserted
    `;
    const row = upserted[0]!;
    phraseNodeIds.set(phrase, row.id);

    if (row.inserted) {
      newNodes++;
      // Only new nodes are compared with their neighbours — a pair of existing nodes was already compared when the later of the two was created.
      const neighbors = await sql<Array<{ id: string; sim: number }>>`
        SELECT id, 1 - (embedding <=> ${vecLit}::vector) AS sim
        FROM kg_nodes
        WHERE user_id = ${mem.user_id}
          AND id <> ${row.id}
          AND embedding IS NOT NULL
        ORDER BY embedding <=> ${vecLit}::vector
        LIMIT ${synonymyTopK}
      `;
      for (const nb of neighbors) {
        if (Number(nb.sim) < threshold) break;  // sorted by ORDER BY, stop below the threshold
        // Insert both directions — PageRank follows edges only in their direction.
        await sql`
          INSERT INTO kg_edges (id, user_id, org_id, src_node, dst_node, kind, weight, memory_id, created_at)
          VALUES (${ulid()}, ${mem.user_id}, ${mem.org_id},
                  ${row.id}, ${nb.id}, 'synonymy', ${Number(nb.sim)}, NULL, ${t})
        `;
        await sql`
          INSERT INTO kg_edges (id, user_id, org_id, src_node, dst_node, kind, weight, memory_id, created_at)
          VALUES (${ulid()}, ${mem.user_id}, ${mem.org_id},
                  ${nb.id}, ${row.id}, 'synonymy', ${Number(nb.sim)}, NULL, ${t})
        `;
        synonymyEdges += 2;
      }
    }

    // A new node starts at 1 for this memory; an existing one counts it when the link is made.
    const linked = await sql`
      INSERT INTO kg_memory_nodes (memory_id, node_id, weight)
      VALUES (${opts.memoryId}, ${row.id}, 1.0)
      ON CONFLICT (memory_id, node_id) DO NOTHING
      RETURNING node_id
    `;
    if (linked.length > 0 && !row.inserted) await sql`UPDATE kg_nodes SET doc_freq = doc_freq + 1 WHERE id = ${row.id}`;
  }

  let relationEdges = 0;
  for (const triple of triples) {
    await insertRelationEdge(sql, {
      userId: mem.user_id, orgId: mem.org_id,
      memoryId: opts.memoryId, triple, phraseNodeIds,
    }).then((ok) => { if (ok) relationEdges++; });
  }

  return {
    memory_id: opts.memoryId,
    phrases: phrases.length,
    triples: triples.length,
    new_nodes: newNodes,
    synonymy_edges: synonymyEdges,
    relation_edges: relationEdges,
    errors,
  };
}

async function insertRelationEdge(
  sql: DB,
  opts: {
    userId: string;
    orgId: string | null;
    memoryId: string;
    triple: Triple;
    phraseNodeIds: Map<string, string>;
  },
): Promise<boolean> {
  const srcId = opts.phraseNodeIds.get(opts.triple.s);
  const dstId = opts.phraseNodeIds.get(opts.triple.o);
  if (!srcId || !dstId) return false;  // the triple's s/o is not in phrases (LLM inconsistency)
  if (srcId === dstId) return false;
  await sql`
    INSERT INTO kg_edges (id, user_id, org_id, src_node, dst_node, kind, weight, predicate, memory_id, created_at)
    VALUES (${ulid()}, ${opts.userId}, ${opts.orgId},
            ${srcId}, ${dstId}, 'relation', 1.0, ${opts.triple.p}, ${opts.memoryId}, ${now()})
  `;
  return true;
}

export async function indexAll(sql: DB, opts: IndexAllOpts): Promise<{
  total: number;
  indexed: number;
  total_nodes: number;
  total_edges: number;
  failed: string[];
}> {
  const concurrency = Math.max(1, opts.concurrency ?? 4);

  const memRows = opts.skipIndexed
    ? await sql<Array<{ id: string }>>`
        SELECT m.id FROM memories m
        WHERE m.user_id = ${opts.userId} AND m.invalid_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM kg_memory_nodes k WHERE k.memory_id = m.id)
        ORDER BY m.created_at ASC
      `
    : await sql<Array<{ id: string }>>`
        SELECT id FROM memories
        WHERE user_id = ${opts.userId} AND invalid_at IS NULL
        ORDER BY created_at ASC
      `;
  const ids = memRows.map((r) => r.id);
  const total = ids.length;
  let done = 0;
  const failed: string[] = [];

  let idx = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const i = idx++;
      if (i >= ids.length) return;
      const memId = ids[i]!;
      try {
        const res = await indexMemory(sql, {
          memoryId: memId,
          extractor: opts.extractor,
          embedder: opts.embedder,
          synonymyThreshold: opts.synonymyThreshold,
          synonymyTopK: opts.synonymyTopK,
        });
        if (res.errors.length > 0) {
          failed.push(memId);
          for (const err of res.errors.slice(0, 2)) {
            console.error(`    [kg-index] fail ${memId}: ${err.slice(0, 160)}`);
          }
        }
      } catch (e) {
        failed.push(memId);
        console.error(`    [kg-index] throw ${memId}: ${(e as Error).message.slice(0, 160)}`);
      }
      done++;
      opts.onProgress?.(done, total);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const nodeCount = await sql<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM kg_nodes WHERE user_id = ${opts.userId}
  `;
  const edgeCount = await sql<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM kg_edges WHERE user_id = ${opts.userId}
  `;

  return {
    total,
    indexed: total - failed.length,
    total_nodes: nodeCount[0]!.n,
    total_edges: edgeCount[0]!.n,
    failed,
  };
}
