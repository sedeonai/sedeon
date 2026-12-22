import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { toVectorLiteral } from './embedder.ts';
import type { Embedder } from './embedder.ts';
import { rrfMerge } from './rrf.ts';
import { countedWindow, type ListWindow } from './list-window.ts';

export interface PlanningCase {
  id: string; org_id: string; objective_id: string; objective_ref: string | null;
  title: string; outcome: string;
  context_text: string | null; decision_text: string | null; rationale: string | null;
  lessons: string[]; failure_repetition: number;
  similarity?: number;
}

interface AssembledCase {
  objective_ref: string | null; title: string; outcome: string;
  context_text: string; decision_text: string; rationale: string | null;
  lessons: string[]; failure_repetition: number; embed_text: string; source_review_id: string;
}

export async function assemblePlanningCase(sql: DB, org_id: string, objective_id: string): Promise<AssembledCase | null> {
  const [obj] = await sql<Array<{ objective_ref: string; title: string; description: string | null }>>`
    SELECT objective_ref, title, description FROM objectives WHERE id = ${objective_id} AND org_id = ${org_id}`;
  if (!obj) return null;
  const [rev] = await sql<Array<{ id: string; outcome: string; brief: unknown; lessons: unknown }>>`
    SELECT id, outcome, brief, lessons FROM objective_reviews
     WHERE org_id = ${org_id} AND objective_id = ${objective_id} AND validation <> 'pending'
       AND reversed_at IS NULL
     ORDER BY created_at DESC, id DESC LIMIT 1`;
  if (!rev) return null;
  const lessons = Array.isArray(rev.lessons) ? rev.lessons as string[] : [];
  const [fr] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM objective_reviews
     WHERE org_id = ${org_id} AND objective_id = ${objective_id}
       AND validation <> 'pending' AND (outcome = 'missed' OR validation = 'needs_replan')`;
  const [ch] = await sql<Array<{ argument: string }>>`
    SELECT argument FROM objective_challenges
     WHERE org_id = ${org_id} AND objective_id = ${objective_id}
     ORDER BY created_at DESC, id DESC LIMIT 1`;
  const rationale = ch?.argument ?? null;
  const krs = await sql<Array<{ description: string; metric: string | null }>>`
    SELECT kr.description, m.name AS metric
      FROM key_results kr LEFT JOIN metrics m ON m.id = kr.metric_id
     WHERE kr.org_id = ${org_id} AND kr.objective_id = ${objective_id}`;
  const krLines = krs.map(k => `${k.description}${k.metric ? ` [metric: ${k.metric}]` : ''}`);
  const metricNames = krs.map(k => k.metric).filter(Boolean).join(' ');
  const context_text = [
    obj.description ? `Description: ${obj.description}` : '',
    krLines.length ? `KR: ${krLines.join(' · ')}` : '',
  ].filter(Boolean).join('\n');
  const decision_text = [obj.title, obj.description ?? '', rationale ? `Reconsideration rationale: ${rationale}` : ''].filter(Boolean).join('\n');
  // the metric name is the signal that separates domains, so it is added once more apart from the KR line to give it weight — a short title alone does not separate domains.
  const embed_text = [obj.title, obj.description ?? '', krLines.join(' · '), metricNames, rationale ?? '', lessons.join('; ')].filter(Boolean).join('\n');
  return {
    objective_ref: obj.objective_ref, title: obj.title, outcome: rev.outcome,
    context_text, decision_text, rationale, lessons, failure_repetition: fr?.n ?? 0,
    embed_text, source_review_id: rev.id,
  };
}

export async function upsertPlanningCase(sql: DB, org_id: string, objective_id: string, ts: number = now()): Promise<boolean> {
  const a = await assemblePlanningCase(sql, org_id, objective_id);
  if (!a) return false;
  await sql`
    INSERT INTO planning_cases
      (id, org_id, objective_id, objective_ref, title, outcome, context_text, decision_text, rationale,
       lessons, failure_repetition, embed_text, embedding, source_review_id, created_at, updated_at)
    VALUES
      (${ulid(ts)}, ${org_id}, ${objective_id}, ${a.objective_ref}, ${a.title}, ${a.outcome},
       ${a.context_text}, ${a.decision_text}, ${a.rationale}, ${sql.json(a.lessons as never)},
       ${a.failure_repetition}, ${a.embed_text}, NULL, ${a.source_review_id}, ${ts}, ${ts})
    ON CONFLICT (org_id, objective_id) DO UPDATE SET
      objective_ref = EXCLUDED.objective_ref, title = EXCLUDED.title, outcome = EXCLUDED.outcome,
      context_text = EXCLUDED.context_text, decision_text = EXCLUDED.decision_text, rationale = EXCLUDED.rationale,
      lessons = EXCLUDED.lessons, failure_repetition = EXCLUDED.failure_repetition,
      source_review_id = EXCLUDED.source_review_id, updated_at = ${ts},
      embed_text = EXCLUDED.embed_text,
      embedding = CASE WHEN planning_cases.embed_text IS DISTINCT FROM EXCLUDED.embed_text THEN NULL ELSE planning_cases.embedding END`;
  // always safe to run (the job fills only embeddings that are NULL) — failing to embed does not fail the save.
  try {
    const { enqueueJob } = await import('./jobs.ts');
    await enqueueJob(sql, 'embed_planning_case', { org_id }, 'event');
  } catch (e) { console.error('[planning-cases] embed job enqueue:', (e as Error).message); }
  return true;
}

/** A precedent is a copy assembled from a retrospective, so deleting it leaves the original — keeping a precedent whose grounds are gone would keep recalling a wrong conclusion. */
export async function removePlanningCaseIfUnsupported(sql: DB, org_id: string, objective_id: string): Promise<boolean> {
  if (await assemblePlanningCase(sql, org_id, objective_id)) return false;
  const r = await sql`DELETE FROM planning_cases WHERE org_id = ${org_id} AND objective_id = ${objective_id}`;
  return r.count > 0;
}

export async function embedPlanningCases(
  sql: DB, embedder: Embedder, opts: { org_id?: string; batch_size?: number } = {},
): Promise<{ scanned: number; embedded: number; errors: number }> {
  const batch = opts.batch_size ?? 50;
  const res = { scanned: 0, embedded: 0, errors: 0 };
  for (;;) {
    const rows = await sql<Array<{ id: string; embed_text: string | null }>>`
      SELECT id, embed_text FROM planning_cases
       WHERE embedding IS NULL AND ${opts.org_id ? sql`org_id = ${opts.org_id}` : sql`TRUE`}
       ORDER BY created_at ASC, id ASC LIMIT ${batch}`;
    if (rows.length === 0) break;
    res.scanned += rows.length;
    try {
      const vecs = await embedder.embed(rows.map(r => r.embed_text ?? ''));
      for (let i = 0; i < rows.length; i++) {
        await sql`UPDATE planning_cases SET embedding = ${toVectorLiteral(vecs[i]!)}::vector WHERE id = ${rows[i]!.id}`;
        res.embedded++;
      }
    } catch (e) {
      res.errors += rows.length;
      throw new Error(`embedPlanningCases: batch failed at scanned=${res.scanned}: ${(e as Error).message}`);
    }
  }
  return res;
}

export interface RetrieveOpts {
  k?: number;               // top-k per bucket (default 2)
  minSimilarity?: number;
  queryText?: string;
  baseFloor?: number;
  excludeObjectiveId?: string;
}

// measured with text-embedding-3-small (384 dimensions) — related 0.43~0.53, unrelated 0.25~0.42, nearly overlapping; an unrelated hit is worse than a miss, so it is set at 0.45 to keep only strong matches.
const DEFAULT_MIN_SIMILARITY = (() => {
  const v = Number(process.env['SEDEON_PLANNING_CASE_MIN_SIM']);
  return Number.isFinite(v) && v >= -1 && v <= 1 ? v : 0.45;
})();
// even when the keyword matches, anything with a vector below this is dropped — cuts chance common-word matches at the similarity floor of unrelated precedents (0.25~0.37).
const DEFAULT_BASE_FLOOR = (() => {
  const v = Number(process.env['SEDEON_PLANNING_CASE_BASE_FLOOR']);
  return Number.isFinite(v) && v >= -1 && v <= 1 ? v : 0.30;
})();
// ts_rank gives a tiny non-zero value (~1e-20) even with no match — this is the floor that separates it from a real match (~0.05 and above).
const FTS_MATCH_FLOOR = 0.01;

export interface PrecedentBuckets {
  positive: PlanningCase[];
  negative: PlanningCase[];
  unmeasured: PlanningCase[];      // precedents that are not achieved, missed or partial — the lesson is usable even when the outcome is unknown, so they are not discarded
  /** Count before cutting to k — includes pinned precedents. */
  matched: { positive: number; negative: number; unmeasured: number; total: number };
  /** Number of precedents left out of the search because they have no embedding yet — when non-zero, do not say 'no precedent'. */
  unindexed: number;
  windows: { positive: ListWindow; negative: ListWindow; unmeasured: ListWindow };
}

type Ranked = PlanningCase & { _sim: number; _fts: number };
const bucketOf = (outcome: string): 'positive' | 'negative' | 'unmeasured' =>
  outcome === 'achieved' ? 'positive' : outcome === 'missed' || outcome === 'partial' ? 'negative' : 'unmeasured';
const PRECEDENT_ORDER = 'most similar first';

/** A pinned precedent goes first in its bucket — if it was outside the top-k it is attached in addition to k, so a bucket can hold k+1. */
function bucketize(ordered: PlanningCase[], k: number, unindexed: number, pinned?: PlanningCase): PrecedentBuckets {
  const all = { positive: [] as PlanningCase[], negative: [] as PlanningCase[], unmeasured: [] as PlanningCase[] };
  for (const c of ordered) all[bucketOf(c.outcome)].push(c);
  const out = { positive: all.positive.slice(0, k), negative: all.negative.slice(0, k), unmeasured: all.unmeasured.slice(0, k) };
  const total = { positive: all.positive.length, negative: all.negative.length, unmeasured: all.unmeasured.length };
  if (pinned) {
    const b = bucketOf(pinned.outcome);
    if (!all[b].some(c => c.objective_id === pinned.objective_id)) total[b] += 1;   // precedents that came from outside the gate are counted too
    out[b] = [pinned, ...out[b].filter(c => c.objective_id !== pinned.objective_id)];
  }
  const win = (b: 'positive' | 'negative' | 'unmeasured') => countedWindow(out[b].length, total[b], k, PRECEDENT_ORDER);
  return {
    ...out,
    matched: { ...total, total: total.positive + total.negative + total.unmeasured },
    unindexed,
    windows: { positive: win('positive'), negative: win('negative'), unmeasured: win('unmeasured') },
  };
}

/** If no precedent clears the threshold the result is empty — the nearest one is not forced in. */
export async function retrievePlanningCases(
  sql: DB, org_id: string, queryVec: number[], opts: RetrieveOpts = {},
): Promise<PrecedentBuckets> {
  const { ordered, unindexed } = await rankPlanningCases(sql, org_id, queryVec, opts);
  return bucketize(ordered, opts.k ?? 2, unindexed);
}

async function rankPlanningCases(
  sql: DB, org_id: string, queryVec: number[], opts: RetrieveOpts,
): Promise<{ ordered: PlanningCase[]; unindexed: number }> {
  const minSim = opts.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const baseFloor = Math.min(opts.baseFloor ?? DEFAULT_BASE_FLOOR, minSim);
  const qText = opts.queryText?.trim();
  const qlit = toVectorLiteral(queryVec);
  const rows = await sql<Array<{
    id: string; org_id: string; objective_id: string; objective_ref: string | null; title: string; outcome: string;
    context_text: string | null; decision_text: string | null; rationale: string | null; lessons: unknown;
    failure_repetition: number; sim: number; fts_rank: number;
  }>>`
    SELECT id, org_id, objective_id, objective_ref, title, outcome, context_text, decision_text, rationale,
           lessons, failure_repetition,
           1 - (embedding <=> ${qlit}::vector) AS sim,
           ${qText ? sql`ts_rank(search_tsv, websearch_to_tsquery('simple', ${qText}))` : sql`0`} AS fts_rank
      FROM planning_cases
     WHERE org_id = ${org_id} AND embedding IS NOT NULL
       AND ${opts.excludeObjectiveId ? sql`objective_id <> ${opts.excludeObjectiveId}` : sql`TRUE`}
       AND 1 - (embedding <=> ${qlit}::vector) >= ${baseFloor}`;
  const map = (r: typeof rows[number]): Ranked => ({
    id: r.id, org_id: r.org_id, objective_id: r.objective_id, objective_ref: r.objective_ref,
    title: r.title, outcome: r.outcome, context_text: r.context_text, decision_text: r.decision_text,
    rationale: r.rationale, lessons: Array.isArray(r.lessons) ? r.lessons as string[] : [],
    failure_repetition: r.failure_repetition, similarity: Number(r.sim), _sim: Number(r.sim), _fts: Number(r.fts_rank),
  });
  const cands = rows.map(map);
  // at or above minSim passes on the vector alone; below it (down to baseFloor) it stays only when the keyword matches — the text is short, so the vector is ambiguous and the keyword rescues related precedents.
  const kept = cands.filter(c => c._sim >= minSim || (qText ? c._fts > FTS_MATCH_FLOOR : false));
  // ties are broken by id — the same input must give the same order.
  const tie = (a: Ranked, b: Ranked): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const vecList = [...kept].sort((a, b) => b._sim - a._sim || tie(a, b));
  const lists = qText ? [vecList, [...kept].filter(c => c._fts > FTS_MATCH_FLOOR).sort((a, b) => b._fts - a._fts || tie(a, b))] : [vecList];
  const rankedIds = rrfMerge(lists.map(l => l.map(c => ({ id: c.id }))), {}).map(r => r.id);
  const byId = new Map(kept.map(c => [c.id, c]));
  const strip = (c: Ranked): PlanningCase => {
    const { _sim, _fts, ...rest } = c; void _sim; void _fts; return rest;
  };
  const ordered = rankedIds.map(id => byId.get(id)!).filter(Boolean).map(strip);
  const [{ n: unindexed } = { n: 0 }] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM planning_cases
     WHERE org_id = ${org_id} AND embedding IS NULL
       AND ${opts.excludeObjectiveId ? sql`objective_id <> ${opts.excludeObjectiveId}` : sql`TRUE`}`;
  return { ordered, unindexed: Number(unindexed) };
}

/** Called on the server side, so it takes a vector rather than embedding. searched is always true — an empty result is reported as 'looked, found none'. */
export async function retrievePrecedentsByVector(
  sql: DB, org_id: string, queryVec: number[],
  opts: RetrieveOpts & { objectiveRef?: string; supersedesObjectiveId?: string | null } = {},
): Promise<PrecedentBuckets & { searched: true }> {
  let exclude = opts.excludeObjectiveId;
  if (!exclude && opts.objectiveRef) {
    const [own] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${org_id} AND objective_ref = ${opts.objectiveRef} LIMIT 1`;
    exclude = own?.id;
  }
  const { ordered, unindexed } = await rankPlanningCases(sql, org_id, queryVec, {
    ...opts, ...(exclude ? { excludeObjectiveId: exclude } : {}),
  });
  // precedents of the objective being replaced are direct precedents, not merely similar ones, so they go first in their bucket regardless of the threshold.
  let pinned: PlanningCase | undefined;
  if (opts.supersedesObjectiveId) {
    const [pc] = await sql<Array<{
      id: string; org_id: string; objective_id: string; objective_ref: string | null; title: string; outcome: string;
      context_text: string | null; decision_text: string | null; rationale: string | null; lessons: unknown; failure_repetition: number;
    }>>`SELECT id, org_id, objective_id, objective_ref, title, outcome, context_text, decision_text, rationale, lessons, failure_repetition
          FROM planning_cases WHERE org_id = ${org_id} AND objective_id = ${opts.supersedesObjectiveId}`;
    if (pc) {
      pinned = {
        id: pc.id, org_id: pc.org_id, objective_id: pc.objective_id, objective_ref: pc.objective_ref,
        title: pc.title, outcome: pc.outcome, context_text: pc.context_text, decision_text: pc.decision_text,
        rationale: pc.rationale, lessons: Array.isArray(pc.lessons) ? pc.lessons as string[] : [],
        failure_repetition: pc.failure_repetition, similarity: 1,   // direct precedent = top priority
      };
    }
  }
  return { ...bucketize(ordered, opts.k ?? 2, unindexed, pinned), searched: true };
}

/** Called only on the worker side — the server process does no embedding (model call). */
export async function retrievePrecedentsForProposal(
  sql: DB, org_id: string, embedder: Embedder,
  proposal: { objective_ref?: string; title: string; description?: string | null; supersedes_objective_id?: string | null },
  opts: RetrieveOpts = {},
): Promise<PrecedentBuckets & { searched: true }> {
  const text = [proposal.title, proposal.description ?? ''].filter(Boolean).join('\n');
  const [vec] = await embedder.embed([text]);
  return retrievePrecedentsByVector(sql, org_id, vec!, {
    ...opts, queryText: text,
    ...(proposal.objective_ref ? { objectiveRef: proposal.objective_ref } : {}),
    ...(proposal.supersedes_objective_id ? { supersedesObjectiveId: proposal.supersedes_objective_id } : {}),
  });
}
