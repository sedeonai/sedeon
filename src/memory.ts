import type postgres from 'postgres';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DB } from './db.ts';
import { ulid, contentHash, now } from './db.ts';
import { evalTurnModulo, evalImportance } from './triggers.ts';
import { unconsumedEvent } from './event-cursor.ts';
import { evalObservationAdoption } from './observe.ts';
import { toVectorLiteral } from './embedder.ts';
import { rrfMerge } from './rrf.ts';
import { beliefPermsEnabled, factAclEnabled, hidesConfidential, confidentialIds } from './visibility.ts';
import { verifyToken } from './auth.ts';
import { countedWindow, probeWindow, windowNote, type ListWindow } from './list-window.ts';
import { CJK_CHAR, keywordSnippet } from './keywords.ts';
import type {
  RememberOpts,
  RecallOpts,
  RecalledMemory,
  CompressOpts,
  CompressResult,
  EventRow,
  EventKind,
  TmtLevel,
  BeliefOpts,
  MemoryType,
} from './types.ts';

// Reads the time the conversation actually happened (epoch ms or ISO 8601) — if it cannot be read, it throws instead of falling back to now() (a wrong date goes unnoticed).
// Rejecting anything before the year 2000 catches the mistake of passing an epoch in seconds as ms.
export function parseEventTs(v: unknown): number {
  const ms = typeof v === 'number' ? v
    : typeof v === 'string' ? (/^\d+$/.test(v.trim()) ? Number(v) : Date.parse(v))
    : NaN;
  if (!Number.isFinite(ms)) {
    throw new Error(`ts: must be epoch milliseconds (number) or an ISO 8601 string — got: ${JSON.stringify(v)}`);
  }
  const MIN = Date.parse('2000-01-01T00:00:00Z');
  const MAX = now() + 86_400_000;                  // tolerate up to a day of clock skew
  if (ms < MIN) {
    throw new Error(`ts is before 2000 (${new Date(ms).toISOString()}) — check that you did not pass epoch seconds. It must be milliseconds`);
  }
  if (ms > MAX) throw new Error(`ts is in the future (${new Date(ms).toISOString()})`);
  return Math.floor(ms);
}

export async function remember(sql: DB, content: string, opts: RememberOpts): Promise<string> {
  const id = ulid();
  const ts = opts.ts ?? now();
  const recorded_at = now();
  const kind: EventKind = opts.kind ?? 'utterance';
  const meta = opts.meta ?? null;
  const cHash = contentHash(content);

  await sql`
    INSERT INTO events
      (id, ts, recorded_at, agent_id, user_id, org_id, session_id, kind,
       content, content_hash, meta_json)
    VALUES
      (${id}, ${ts}, ${recorded_at}, ${opts.agent_id}, ${opts.user_id},
       ${opts.org_id ?? opts.user_id},
       ${opts.session_id ?? null}, ${kind}, ${content}, ${cHash},
       ${meta === null ? null : sql.json(meta as never)})
  `;

  const isTriggerable = kind === 'utterance' && opts.session_id;

  const tm = opts.trigger?.turn_modulo;
  if (isTriggerable && tm && tm > 0) {
    await evalTurnModulo(sql, {
      user_id: opts.user_id,
      agent_id: opts.agent_id,
      session_id: opts.session_id!,
      threshold: tm,
    });
  }

  const imp = opts.trigger?.importance;
  if (isTriggerable && imp && imp.threshold > 0) {
    await evalImportance(sql, {
      user_id: opts.user_id,
      agent_id: opts.agent_id,
      session_id: opts.session_id!,
      content,
      content_hash: cHash,
      event_id: id,
      threshold: imp.threshold,
      scorer: imp.scorer,
      llm_consolidate: imp.llm_consolidate,
    });
  }

  const obs = opts.trigger?.observe;
  const observeParent = typeof opts.meta?.['observe_parent'] === 'string' ? opts.meta['observe_parent'] as string : undefined;
  if (kind === 'observation' && observeParent && obs) {
    await evalObservationAdoption(sql, {
      user_id: opts.user_id,
      org_id: opts.org_id,
      agent_id: opts.agent_id,
      parent_id: observeParent,
      content,
      content_hash: cHash,
      event_id: id,
      classifier: obs.classifier,
    });
  }

  return id;
}

// Must match the generation expression of memories.search_tsv in the schema — if they differ, stems do not match and the result is zero hits with no error.
// To change the language, change the generation expression, the migration block and this constant together (Korean and Japanese cannot be handled by swapping this setting).
// A query with Hangul, kana or Han does not use this configuration — it searches the two-character pieces (search_bigrams) instead; see recallWindow.
export const FTS_CONFIG = 'english';
const MAX_QUERY_PIECES = 32;

// Punctuation is dropped so it does not form pieces of its own (a question mark after a word would add one).
function pieceText(query: string): string {
  return query.replace(/[^\p{L}\p{N}]+/gu, ' ');
}

/**
 * Every two-character piece of a query with Hangul, kana or Han — made by sedeon_bigrams itself, the function that built the stored ones (pieces made any other way could differ and silently match nothing).
 * null when the query has none of those characters, or only one-character words between spaces (no piece): the caller then uses the full-text search.
 */
export async function queryPieces(sql: DB, query: string): Promise<string[] | null> {
  if (!CJK_CHAR.test(query)) return null;
  const [row] = await sql<Array<{ pieces: string[] | null }>>`SELECT sedeon_bigrams(${pieceText(query)}) AS pieces`;
  return row?.pieces?.length ? row.pieces : null;
}

interface RecallRow {
  id: string;
  topic_summary: string;
  compiled_truth: string | null;
  raw_dialogue: string | null;
  type: string;
  tmt_level: string;
  valid_at: number | string;       // BIGINT may arrive as a string
  occurred_start: number | string | null;
  occurred_end: number | string | null;
  source_event_ids: string[];
  fts_rank: number;
  fts_snippet: string;
  kind: 'fact' | 'belief';
  holder: string | null;
  confidence: number | null;
  observed_at: number | string | null;
}

export const rerankStats = { attempted: 0, applied: 0, failed: 0, firstError: null as string | null };
export function resetRerankStats(): void {
  rerankStats.attempted = 0; rerankStats.applied = 0; rerankStats.failed = 0; rerankStats.firstError = null;
}

async function maybeRerank(
  query: string,
  ranked: Array<{ id: string; score: number; item: RecallRow }>,
  opts: RecallOpts,
): Promise<Array<{ id: string; score: number; item: RecallRow }>> {
  if (!opts.rerank || ranked.length < 2) return ranked;
  const cand = opts.rerank_candidates ?? Number(process.env['SEDEON_RERANK_CANDIDATES'] ?? '3');
  if (cand < ranked.length) {
    const head = ranked.slice(0, cand);
    const tail = ranked.slice(cand);
    const reordered = await maybeRerank(query, head, { ...opts, rerank_candidates: undefined });
    return [...reordered, ...tail];
  }
  const { rerank } = await import('./rerank.ts');
  // Send the raw text, cut around the query words (relevantSlice) — with deterministic compression compiled_truth is NULL and topic_summary is only the first utterance.
  // Cutting from the front misses grounds in the later part, and the shorter the cut the worse than not reranking at all (hence the default of 6000 characters).
  const docChars = Number(process.env['SEDEON_RERANK_DOC_CHARS'] ?? '6000');
  const { relevantSlice } = await import('./context.ts');
  const items = ranked.map((r) => {
    const body = r.item.raw_dialogue ? relevantSlice(r.item.raw_dialogue, query, docChars) : '';
    return {
      id: r.id,
      text: [r.item.topic_summary, r.item.compiled_truth ?? '', body].filter(Boolean).join('\n').slice(0, docChars + 200),
    };
  });
  const res = await rerank(query, items, typeof opts.rerank === 'object' ? opts.rerank : {});
  // If the reranker fails, keep the original order — a reranker outage must not stop recall, so failures are counted and warned about once, the first time.
  rerankStats.attempted++;
  if (res.applied) rerankStats.applied++;
  else {
    rerankStats.failed++;
    if (res.error && rerankStats.firstError == null) {
      rerankStats.firstError = res.error;
      console.warn(`[rerank] failed — continuing with the original order: ${res.error}`);
    }
  }
  if (!res.applied) return ranked;
  const byId = new Map(ranked.map((r) => [r.id, r]));
  return res.order
    .map((id) => {
      const r = byId.get(id);
      return r ? { ...r, score: res.scores.get(id) ?? r.score } : null;
    })
    .filter((r): r is { id: string; score: number; item: RecallRow } => r !== null);
}

/** Mixes in relative recency among the candidates — in general conversation recall it hurt, because the answer session was pushed down by recent chatter, so the default weight is 0. */
function applyRecency<T extends { valid_at: number | string }>(
  ranked: Array<{ id: string; score: number; item: T }>,
  weight: number,
): Array<{ id: string; score: number; item: T }> {
  if (weight <= 0 || ranked.length < 2) return ranked;
  const times = ranked.map((r) => Number(r.item.valid_at) || 0);
  const scores = ranked.map((r) => r.score);
  const tMin = Math.min(...times), tMax = Math.max(...times);
  const sMin = Math.min(...scores), sMax = Math.max(...scores);
  const tSpan = tMax - tMin, sSpan = sMax - sMin;
  // If span is 0 that axis cannot discriminate → set it to 0.5 so the other axes decide.
  return ranked
    .map((r, i) => {
      const sNorm = sSpan > 0 ? (scores[i]! - sMin) / sSpan : 0.5;
      const tNorm = tSpan > 0 ? (times[i]! - tMin) / tSpan : 0.5;
      return { ...r, score: (1 - weight) * sNorm + weight * tNorm };
    })
    .sort((a, b) => b.score - a.score);
}

/** total is not counted (this is a search, so a total outside the ranking is meaningless) — more is judged only from candidates that passed the gate (the number of unseen ones is not carried). */
export interface RecallWindowResult {
  rows: RecalledMemory[];
  window: ListWindow;
  mode: 'hybrid' | 'fts';
}

/** Sets a transaction-local setting inside a savepoint: a refused setting rolls back to it, where a bare failed SET LOCAL left the
 *  whole transaction aborted (25P02) for the query after it. */
export async function trySetLocal(tx: postgres.TransactionSql, name: string, value: string): Promise<boolean> {
  try {
    await tx.savepoint((sp) => sp`SELECT set_config(${name}, ${value}, true)`);
    return true;
  } catch {
    return false;
  }
}

export async function recall(sql: DB, opts: RecallOpts): Promise<RecalledMemory[]> {
  return (await recallWindow(sql, opts)).rows;
}

export function recallNote(w: ListWindow, maxLimit = 50): string {
  const hint = w.limit < maxLimit
    ? `raise limit (max ${maxLimit}) for lower-ranked matches, or narrow the query`
    : 'narrow the query — limit is already at its maximum';
  return windowNote(w, 'memories', hint);
}

// Apply before cutting at limit, to collect `need` visible items — ask only for what is still missing each time, so canAccess refusal audits do not grow needlessly.
// A memory without a memory_perms row is an unrestricted internal memory and passes — the read record is not left here but by the caller, only for the rows it returns (cleared).
async function gateRecallRows<T extends { id: string; kind: string; user_id?: string }>(
  sql: DB, rows: readonly T[], need: number,
  o: { viewer_agent_id?: string | undefined; sees_confidential?: boolean | undefined; viewer_user_id: (r: T) => string },
): Promise<{ visible: T[]; cleared: Map<string, string[]> }> {
  const viewer = o.viewer_agent_id;
  const hideConf = hidesConfidential(o);
  const beliefOn = !!viewer && beliefPermsEnabled();
  const aclOn = !!viewer && factAclEnabled();
  const cleared = new Map<string, string[]>();
  if (!hideConf && !beliefOn && !aclOn) return { visible: rows.slice(0, need), cleared };
  const visible: T[] = [];
  let i = 0;
  while (visible.length < need && i < rows.length) {
    const chunk = rows.slice(i, i + (need - visible.length));
    i += chunk.length;
    const ids = chunk.map(r => r.id);
    const conf = hideConf ? await confidentialIds(sql, ids) : new Set<string>();
    const guarded = aclOn
      ? new Set((await sql<Array<{ memory_id: string }>>`SELECT memory_id FROM memory_perms WHERE memory_id = ANY(${ids})`).map(g => g.memory_id))
      : new Set<string>();
    const perms = (beliefOn || guarded.size > 0) ? await import('./perms.ts') : null;
    const pass = await Promise.all(chunk.map(async (r) => {
      if (conf.has(r.id)) return false;
      if (beliefOn && r.kind === 'belief') {
        const acc = await perms!.canReadBelief(sql, { belief_memory_id: r.id, viewer_agent_id: viewer!, viewer_user_id: o.viewer_user_id(r) });
        if (!acc.allowed) return false;
      }
      if (guarded.has(r.id)) {
        // A belief must also pass the source restriction separately — checking only belief permission would leak a belief that came from a restricted source.
        const acc = await perms!.canAccess(sql, { memory_id: r.id, user_id: o.viewer_user_id(r), agent_id: viewer! });
        if (!acc.allowed) return false;
        if (acc.cleared?.length) cleared.set(r.id, acc.cleared);
      }
      return true;
    }));
    chunk.forEach((r, k) => { if (pass[k]) visible.push(r); });
  }
  return { visible, cleared };
}

async function recordReturnedReads(
  sql: DB, viewer: string | undefined, rows: ReadonlyArray<{ id: string }>, cleared: Map<string, string[]>, org_id: (id: string) => string, site: string,
): Promise<void> {
  if (!viewer || cleared.size === 0) return;
  const byOrg = new Map<string, Array<{ resource_id: string; via: 'memory'; memory_id: string }>>();
  for (const r of rows) {
    const rids = cleared.get(r.id);
    if (!rids) continue;
    const org = org_id(r.id);
    const list = byOrg.get(org) ?? byOrg.set(org, []).get(org)!;
    for (const rid of rids) list.push({ resource_id: rid, via: 'memory', memory_id: r.id });
  }
  if (byOrg.size === 0) return;
  const { recordResourceReads } = await import('./resource-reads.ts');
  for (const [org, entries] of byOrg) await recordResourceReads(sql, { agent_id: viewer, org_id: org, entries, site });
}

export async function recallWindow(sql: DB, opts: RecallOpts): Promise<RecallWindowResult> {
  // If hybrid is not specified it is decided by whether an embedder was given — so a call with an embedder does not silently fall back to keyword search, and a call without one does not break.
  const hybrid = opts.hybrid ?? (opts.embedder != null);
  // The KG boost re-ranks the hybrid pool with the extractor's phrases — asked for without either, it used to do nothing, silently.
  if (opts.fk_pagerank && (!hybrid || !opts.kg_extractor)) {
    throw new Error('recall: fk_pagerank needs hybrid search (an embedder) and kg_extractor');
  }
  const recencyWeight = opts.recency_weight ?? 0;
  const limit = opts.limit ?? 5;
  const asOf = opts.as_of;
  const query = opts.query;
  const mode: RecallWindowResult['mode'] = hybrid ? 'hybrid' : 'fts';
  const order = opts.order_by_confidence ? 'highest confidence first' : 'most relevant first';
  if (!query.trim()) return { rows: [], window: probeWindow([], limit, order).window, mode };

  // If nothing is specified, only facts — a safe default so that beliefs (opinions) do not mix into fact recall.
  const beliefWhere = (() => {
    if (opts.holder) return sql`AND m.kind = 'belief' AND m.holder = ${opts.holder}`;
    if (opts.kind === 'belief') return sql`AND m.kind = 'belief'`;
    if (opts.kind === 'fact') return sql`AND m.kind = 'fact'`;
    if (opts.include_beliefs) return sql`AND TRUE`;
    return sql`AND m.kind = 'fact'`;
  })();

  // The default is passage — atomic facts are opt-in; loosening the default would mix facts into every recall result.
  const unitWhere = (() => {
    if (opts.unit === 'fact') return sql`AND m.unit = 'fact'`;
    if (opts.unit === 'passage') return sql`AND m.unit = 'passage'`;
    if (opts.include_facts) return sql`AND TRUE`;
    return sql`AND m.unit = 'passage'`;
  })();

  const orgWhere = opts.org_id ? sql`AND m.org_id = ${opts.org_id}` : sql`AND TRUE`;
  // Confidential rows are removed in SQL — filtering afterwards would return fewer than limit when the top candidates are confidential.
  // Same judgement as confidentialIds in visibility.ts (->> gives 'true' for a boolean or a string alike) — change both together.
  const confWhere = hidesConfidential(opts) ? sql`AND COALESCE(m.meta_json->>'confidential', '') <> 'true'` : sql``;

  if (opts.order_by_confidence && hybrid) {
    throw new Error('recall: order_by_confidence is incompatible with hybrid=true (ToM queries are FTS only)');
  }

  // websearch_to_tsquery joins all words with AND, so a natural-language question gets almost zero hits — relaxed joins the remaining words with OR.
  // ts_rank has no IDF, so common words (document ratio above fts_max_df) are dropped — if all words are common, all are used.
  const ftsMode = opts.fts_mode ?? 'relaxed';
  const maxDf = opts.fts_max_df ?? 0.20;

  // A query with Hangul, kana or Han searches the two-character pieces (search_bigrams) instead of search_tsv — the english configuration keeps a Korean particle attached to its word,
  // so a word never matches the same word with a particle, and it does not split kana or Han into words at all. Rows are ranked by the share of the query's pieces they contain.
  // English queries stay on the stemmed search: pieces of Latin words match far too loosely ('me' occurs in most English text).
  // No usable piece (single characters between spaces, or pieces no row holds) — the query falls back to the full-text search below.
  let pieces: string[] | null = null;
  if (CJK_CHAR.test(query) && ftsMode !== 'relaxed') {
    pieces = await queryPieces(sql, query);
  } else if (CJK_CHAR.test(query)) {
    // The same rule as the words of relaxed: pieces in more than fts_max_df of the rows are dropped, and all are used if all are that common.
    // Pieces no row holds are dropped too, and at most MAX_QUERY_PIECES of the rarest are kept — each piece read through the index costs one pass over the rows that hold it.
    // Counted over all of the tenant's current rows, without the unit condition, so both conditions are answered by indexes (idx_mem_script, idx_mem_bigrams)
    // — with the unit condition every count had to read each row (420 ms against 147 ms for a 70-character question on 50,000 generated Korean rows), and capping the count with LIMIT made the planner scan the whole table (13 s).
    const [row] = await sql<Array<{ pieces: string[] | null }>>`
          WITH terms AS (
            SELECT g FROM unnest(sedeon_bigrams(${pieceText(query)})) AS g
          ), tot AS (
            SELECT greatest(count(*), 1)::float AS n FROM memories m
            WHERE m.user_id = ${opts.user_id} AND m.invalid_at IS NULL
          ), df AS (
            SELECT t.g, (
              SELECT count(*) FROM memories m
              WHERE m.user_id = ${opts.user_id} AND m.invalid_at IS NULL
                AND m.search_bigrams @> ARRAY[t.g]
            )::float AS n FROM terms t
          )
          SELECT coalesce(
            (SELECT (array_agg(g ORDER BY df.n, g))[1:${MAX_QUERY_PIECES}] FROM df, tot WHERE df.n > 0 AND df.n / tot.n <= ${maxDf}),
            (SELECT (array_agg(g ORDER BY df.n, g))[1:${MAX_QUERY_PIECES}] FROM df WHERE df.n > 0)
          ) AS pieces`;
    pieces = row?.pieces?.length ? row.pieces : null;
  }

  let orExpr: string | null = null;
  if (!pieces && ftsMode === 'relaxed') {
    // These words are already stemmed, so they are cast with ::tsquery instead of being run through to_tsquery again — stemming twice turns 'leas' into 'lea', which never matches.
    const [row] = await sql<Array<{ expr: string | null }>>`
      WITH terms AS (
        SELECT w FROM unnest(tsvector_to_array(to_tsvector(${FTS_CONFIG}::regconfig, ${query}))) AS w
      ), tot AS (
        SELECT greatest(count(*), 1)::float AS n FROM memories m
        WHERE m.user_id = ${opts.user_id} ${unitWhere} AND m.invalid_at IS NULL
      ), df AS (
        SELECT t.w, (
          SELECT count(*) FROM memories m
          WHERE m.user_id = ${opts.user_id} ${unitWhere} AND m.invalid_at IS NULL
            AND m.search_tsv @@ quote_literal(t.w)::tsquery
        )::float AS n FROM terms t
      )
      SELECT coalesce(
        (SELECT string_agg(quote_literal(w), ' | ') FROM df, tot WHERE df.n / tot.n <= ${maxDf}),
        (SELECT string_agg(quote_literal(w), ' | ') FROM terms)
      ) AS expr`;
    orExpr = row?.expr ?? null;
  }
  const tsq = orExpr
    ? sql`${orExpr}::tsquery`
    : sql`websearch_to_tsquery(${FTS_CONFIG}::regconfig, ${query})`;
  // Add id as a tie-breaker — ts_rank ties are common, and if the order at the LIMIT boundary changes when the query is widened and asked again, the same query returns a different set.
  const orderClause = opts.order_by_confidence
    ? sql`ORDER BY m.confidence DESC NULLS LAST, fts_rank DESC, m.id`
    : sql`ORDER BY fts_rank DESC, m.id`;
  const timeWhere = asOf !== undefined
    ? sql`m.valid_at <= ${asOf} AND (m.invalid_at IS NULL OR m.invalid_at > ${asOf})`
    : sql`m.invalid_at IS NULL`;
  // Both keyword query shapes take these row filters — a filter missing from one shape would show rows the other hides.
  const rowFilters = sql`
      AND ${opts.agent_id ? sql`(m.agent_id = ${opts.agent_id} OR m.agent_id IS NULL)` : sql`TRUE`}
      AND ${opts.type ? sql`m.type = ${opts.type}` : sql`TRUE`}
      AND ${opts.tmt_level ? sql`m.tmt_level = ${opts.tmt_level}` : sql`TRUE`}
      ${beliefWhere}
      ${unitWhere}
      ${confWhere}
      AND ${timeWhere}`;
  const columns = sql`m.id, m.topic_summary, m.compiled_truth, m.raw_dialogue,
           m.type, m.tmt_level, m.valid_at, m.occurred_start, m.occurred_end, m.source_event_ids,
           m.kind, m.holder, m.confidence, m.observed_at`;
  // Under relaxed a row needs any of the pieces and ranks by the share it holds; rows are counted piece by piece through the index.
  // Checking each candidate row's whole array against every piece was more than ten times slower for a long question (710 ms against 46-70 ms on 50,000 generated Korean rows).
  // OFFSET 0 keeps the planner from flattening the per-piece scan — flattened, it could not see the pieces and chose to check every row against every piece.
  // The order and LIMIT are applied before the join, so full rows are read only for the ones returned.
  const piecesRelaxedQuery = (p: string[], k: number) => sql<RecallRow[]>`
    WITH hits AS (
      SELECT x.id, x.confidence, count(*) AS n
      FROM unnest(${p}::text[]) AS q(g)
      CROSS JOIN LATERAL (
        SELECT m.id, m.confidence FROM memories m
        WHERE m.user_id = ${opts.user_id}
          ${orgWhere}
          AND m.search_bigrams @> ARRAY[q.g]
          ${rowFilters}
        OFFSET 0
      ) x
      GROUP BY x.id, x.confidence
      ORDER BY ${opts.order_by_confidence ? sql`x.confidence DESC NULLS LAST, n DESC, x.id` : sql`n DESC, x.id`}
      LIMIT ${k}
    )
    SELECT ${columns}, h.n::float / ${p.length} AS fts_rank, '' AS fts_snippet
    FROM hits h JOIN memories m ON m.id = h.id
    ${orderClause}`;
  // Under strict a row needs every piece (the index answers that directly), so the share is 1.
  const keywordWhere = pieces ? sql`m.search_bigrams @> ${pieces}::text[]` : sql`m.search_tsv @@ ${tsq}`;
  const keywordRank = pieces ? sql`1::float` : sql`ts_rank(m.search_tsv, ${tsq})`;
  // ts_headline marks only words of the english configuration, so the snippet of a piece search is cut in code after the query.
  const snippet = pieces
    ? sql`''`
    : sql`ts_headline(${FTS_CONFIG}::regconfig,
             coalesce(m.topic_summary, '') || ' ' || coalesce(m.compiled_truth, '') || ' ' || coalesce(m.raw_dialogue, ''),
             ${tsq},
             'MaxFragments=1, MaxWords=12, MinWords=4, StartSel=«, StopSel=»')`;
  const ftsQuery = async (k: number): Promise<RecallRow[]> => {
    const rows = pieces && ftsMode === 'relaxed' ? await piecesRelaxedQuery(pieces, k) : await sql<RecallRow[]>`
    SELECT ${columns},
           ${keywordRank} AS fts_rank,
           ${snippet} AS fts_snippet
    FROM memories m
    WHERE m.user_id = ${opts.user_id}
      ${orgWhere}
      AND ${keywordWhere}
      ${rowFilters}
    ${orderClause}
    LIMIT ${k}
  `;
    if (pieces) {
      for (const r of rows) r.fts_snippet = keywordSnippet([r.topic_summary, r.compiled_truth ?? '', r.raw_dialogue ?? ''].join(' '), query);
    }
    return rows;
  };

  let queryLiteral: string | null = null;
  const vecRowsFor = async (k: number): Promise<RecallRow[]> => {
    if (queryLiteral === null) {
      const [queryVec] = await opts.embedder!.embed([query]);
      queryLiteral = toVectorLiteral(queryVec!);
    }
    const lit = queryLiteral;
    // HNSW collects only ef_search candidates before the filter, so a small tenant gets fewer than LIMIT — iterative_scan is set with SET LOCAL inside a transaction (SET LOCAL outside a transaction is silently void, and a bare SET stays on the pooled connection).
    // No tie-breaker key (id) is added to ORDER BY — a second key would prevent the HNSW index scan.
    const vecQuery = (db: DB) => db<RecallRow[]>`
      SELECT m.id, m.topic_summary, m.compiled_truth, m.raw_dialogue,
             m.type, m.tmt_level, m.valid_at, m.occurred_start, m.occurred_end, m.source_event_ids,
             m.kind, m.holder, m.confidence, m.observed_at,
             1 - (m.embedding <=> ${lit}::vector) AS fts_rank,
             coalesce(m.topic_summary, '') AS fts_snippet
      FROM memories m
      WHERE m.user_id = ${opts.user_id}
        ${orgWhere}
        AND m.embedding IS NOT NULL
        AND ${opts.agent_id ? sql`(m.agent_id = ${opts.agent_id} OR m.agent_id IS NULL)` : sql`TRUE`}
        AND ${opts.type ? sql`m.type = ${opts.type}` : sql`TRUE`}
        AND ${opts.tmt_level ? sql`m.tmt_level = ${opts.tmt_level}` : sql`TRUE`}
        ${beliefWhere}
        ${unitWhere}
        ${confWhere}
        AND ${timeWhere}
      ORDER BY m.embedding <=> ${lit}::vector
      LIMIT ${k}
    `;
    const iterativeOff = process.env['SEDEON_HNSW_ITERATIVE'] === 'off';
    return iterativeOff ? vecQuery(sql) : sql.begin(async (tx) => {
      await trySetLocal(tx, 'hnsw.iterative_scan', 'strict_order');   // pgvector < 0.8 refuses it — the search still runs, without iterative scan
      return vecQuery(tx as unknown as DB);
    });
  };

  /** Reranking and recency apply only to the head (limit, full range) and the remaining candidates are appended as a tail — the tail is spare for when the gate hides part of the head, so if nothing is hidden the result is decided by the head alone. */
  const candidates = async (scale: number): Promise<{ ordered: RecallRow[]; capped: boolean }> => {
    // The hybrid branch must take max(20, limit) so the RRF input is not short even with a large limit, and FTS alone takes one more to know whether more exist.
    const ftsK = (opts.fts_k ?? (hybrid ? Math.max(20, limit) : limit + 1)) * scale;
    const ftsRows = await ftsQuery(ftsK);
    let capped = ftsRows.length >= ftsK;
    if (!hybrid) {
      // The recency weight is applied to the FTS-only branch too — with the hybrid branch only, recency_weight would be silently ignored.
      const ranked = ftsRows.map((r, i) => ({ id: r.id, score: 1 / (60 + i + 1), item: r }));
      const headN = (opts.fts_k ?? limit) * scale;
      return { ordered: [...applyRecency(ranked.slice(0, headN), recencyWeight), ...ranked.slice(headN)].map(r => r.item), capped };
    }
    if (!opts.embedder) {
      throw new Error('recall: hybrid=true requires opts.embedder (or use makeEmbedder())');
    }
    const vecK = (opts.vector_k ?? Math.max(20, limit)) * scale;
    const vecRows = await vecRowsFor(vecK);
    capped = capped || vecRows.length >= vecK;

    if (opts.fk_pagerank && opts.kg_extractor) {
      const expandLimit = (opts.fk_top_k_expand ?? Math.max(20, limit)) * scale;
      const ranked = rrfMerge<RecallRow>([ftsRows, vecRows], { limit: expandLimit });
      const { applyKgBoost } = await import('./kg-boost.ts');
      // Pass expandLimit instead of limit to applyKgBoost — it only cuts at the end, so the order is the same, and the leftover tail serves as spare for the gate.
      const boosted = await applyKgBoost(sql, {
        userId: opts.user_id,
        query,
        ranked,
        extractor: opts.kg_extractor,
        boostWeight: opts.fk_boost_weight,
        damping: opts.fk_damping,
        useIdf: opts.fk_use_idf,
        limit: expandLimit,
      });
      const head = boosted.ranked.slice(0, limit), tail = boosted.ranked.slice(limit);
      const afterRerank = await maybeRerank(query, head, opts);
      return { ordered: [...applyRecency(afterRerank, recencyWeight), ...tail].map(r => r.item), capped };
    }
    const widen = recencyWeight > 0 || opts.rerank != null;
    const poolLimit = opts.recall_pool ?? (widen ? Math.max(limit * 2, 20) : limit);
    const ranked = rrfMerge<RecallRow>([ftsRows, vecRows]);
    const head = ranked.slice(0, poolLimit), tail = ranked.slice(poolLimit);
    const afterRerank = await maybeRerank(query, head, opts);
    return { ordered: [...applyRecency(afterRerank, recencyWeight), ...tail].map(r => r.item), capped };
  };

  // If the gate hid top candidates so limit + 1 could not be filled while the branch reached its cap, widen the branch and ask again (at most twice) — the +1 tells whether more exist.
  const need = limit + 1;
  let attempt = 0, scale = 1;
  let gated: { visible: RecallRow[]; cleared: Map<string, string[]> } = { visible: [], cleared: new Map() };
  let capped = false;
  for (;;) {
    const c = await candidates(scale);
    capped = c.capped;
    gated = await gateRecallRows(sql, c.ordered, need, {
      viewer_agent_id: opts.viewer_agent_id, sees_confidential: opts.sees_confidential, viewer_user_id: () => opts.user_id,
    });
    if (gated.visible.length >= need || !capped || attempt >= 2) break;
    attempt++; scale *= 4;
  }
  const merged = gated.visible.slice(0, limit);
  // If it is still not filled after widening and the branch is still at its cap, there may be more below the hidden ones — report that more exist then too.
  const more = gated.visible.length > limit || (capped && attempt >= 2);
  await recordReturnedReads(sql, opts.viewer_agent_id, merged, gated.cleared, () => opts.user_id, 'recall');

  // Fix the lock order by id — WHERE id = ANY does not define a lock order, so recalls reading overlapping rows deadlock.
  // A failure only logs a warning and is swallowed — last_accessed is telemetry and no reason to fail recall.
  if (merged.length > 0) {
    const ids = merged.map((r) => r.id);
    try {
      await sql`
        UPDATE memories SET last_accessed = ${now()}
        WHERE id IN (SELECT id FROM memories WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE)`;
    } catch (e) {
      console.warn(`[recall] failed to update last_accessed (the recall result is fine): ${(e as Error).message.slice(0, 120)}`);
    }
  }

  const rows = merged.map((r) => ({
    id: r.id,
    topic_summary: r.topic_summary,
    compiled_truth: r.compiled_truth,
    raw_dialogue: r.raw_dialogue,
    type: r.type as RecalledMemory['type'],
    tmt_level: r.tmt_level as RecalledMemory['tmt_level'],
    valid_at: typeof r.valid_at === 'string' ? Number(r.valid_at) : r.valid_at,
    occurred_start: r.occurred_start == null ? null : Number(r.occurred_start),
    occurred_end: r.occurred_end == null ? null : Number(r.occurred_end),
    source_event_ids: r.source_event_ids,
    fts_rank: r.fts_rank,
    fts_snippet: r.fts_snippet,
    kind: r.kind,
    holder: r.holder,
    confidence: r.confidence === null ? null : Number(r.confidence),
    observed_at: r.observed_at == null ? null : Number(r.observed_at),
  }));
  return { rows, window: { shown: rows.length, total: null, omitted: null, more, limit, order }, mode };
}

export const LIST_MEMORIES_DEFAULT_LIMIT = 100;
export const LIST_MEMORIES_MAX_LIMIT = 200;

export interface ListMemoriesOpts {
  /** If empty, the scope is applied by org only (a request with no tenant: a token that names no organization). */
  user_id?: string;
  org_id?: string;
  /** If absent, the gate is skipped. */
  viewer_agent_id?: string;
  /** Confidential-read level (token capability) — if there is a viewing principal and this is not true, confidential rows are left out */
  sees_confidential?: boolean;
  kind?: 'fact' | 'belief';
  unit?: 'passage' | 'fact';
  /** A search substitute for requests that cannot use recall (no tenant) — the order is still newest first, not relevance. */
  query?: string;
  as_of?: number;
  limit?: number;
  before?: string;
  read_site?: string;
}
export interface MemoryListRow {
  id: string; user_id: string; agent_id: string | null; topic_summary: string;
  kind: 'fact' | 'belief'; unit: string; holder: string | null; confidence: number | null;
  valid_at: number; invalid_at: number | null;
}
export interface ListMemoriesResult {
  rows: MemoryListRow[];
  /** total is the count from this page to the end (after the cursor, same conditions) — null if the range contains rows the gate would split. */
  window: ListWindow;
  next_before: string | null;
}

// A page that shows nothing ends among memories hidden from the caller — its cursor must not name the last of them (id and valid_at),
// so that position is sealed (AES-256-GCM, a key held by this process, bound to the caller) and only this server can continue from it.
// A sealed cursor stops working when the server restarts: list again without before.
const CURSOR_KEY = randomBytes(32);
const SEALED_PREFIX = 'h.';

function sealMemoryCursor(pos: { valid_at: number; id: string }, viewer: string | undefined): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', CURSOR_KEY, iv);
  c.setAAD(Buffer.from(viewer ?? '', 'utf8'));
  const body = Buffer.concat([c.update(`${pos.valid_at}:${pos.id}`, 'utf8'), c.final()]);
  return SEALED_PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

function unsealMemoryCursor(s: string, viewer: string | undefined): string | null {
  try {
    const raw = Buffer.from(s.slice(SEALED_PREFIX.length), 'base64url');
    if (raw.length < 12 + 16 + 3) return null;
    const d = createDecipheriv('aes-256-gcm', CURSOR_KEY, raw.subarray(0, 12));
    d.setAAD(Buffer.from(viewer ?? '', 'utf8'));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}

export function parseMemoryCursor(s: string, viewer?: string): { valid_at: number; id: string } {
  if (s.startsWith(SEALED_PREFIX)) {
    const plain = unsealMemoryCursor(s, viewer);
    if (plain === null) throw new Error('before: this cursor is not valid here — pass next_before from the previous page as is; a cursor from before a server restart no longer works (list again without before)');
    s = plain;
  }
  const i = s.indexOf(':');
  const va = i > 0 ? Number(s.slice(0, i)) : NaN;
  const id = i > 0 ? s.slice(i + 1) : '';
  if (!Number.isFinite(va) || !id) throw new Error(`before: expected "<valid_at>:<id>" from next_before, got ${JSON.stringify(s)}`);
  return { valid_at: va, id };
}

export async function listMemories(sql: DB, opts: ListMemoriesOpts): Promise<ListMemoriesResult> {
  const reqLimit = Number(opts.limit ?? LIST_MEMORIES_DEFAULT_LIMIT);
  const limit = Number.isFinite(reqLimit) ? Math.min(LIST_MEMORIES_MAX_LIMIT, Math.max(1, Math.floor(reqLimit))) : LIST_MEMORIES_DEFAULT_LIMIT;
  const order = 'newest first';
  const viewer = opts.viewer_agent_id;
  const cursor = opts.before ? parseMemoryCursor(opts.before, viewer) : null;
  // A query with Hangul, kana or Han keeps the rows that hold every one of its two-character pieces, as recall's strict mode does — so a word matches the same word with a particle attached
  // and Japanese or Chinese text matches without spaces; other queries keep websearch's rule (every word, by its stem).
  const pieces = opts.query ? await queryPieces(sql, opts.query) : null;
  const queryWhere = !opts.query ? sql``
    : pieces ? sql`AND m.search_bigrams @> ${pieces}::text[]`
      : sql`AND m.search_tsv @@ websearch_to_tsquery(${FTS_CONFIG}::regconfig, ${opts.query})`;
  const base = sql`
    ${opts.user_id ? sql`AND m.user_id = ${opts.user_id}` : sql``}
    ${opts.org_id ? sql`AND m.org_id = ${opts.org_id}` : sql``}
    ${opts.kind ? sql`AND m.kind = ${opts.kind}` : sql``}
    ${opts.unit ? sql`AND m.unit = ${opts.unit}` : sql``}
    ${queryWhere}
    ${opts.as_of != null
      ? sql`AND m.valid_at <= ${opts.as_of} AND (m.invalid_at IS NULL OR m.invalid_at > ${opts.as_of})`
      : sql`AND m.invalid_at IS NULL`}
    ${hidesConfidential(opts) ? sql`AND COALESCE(m.meta_json->>'confidential', '') <> 'true'` : sql``}`;
  const after = (c: { valid_at: number; id: string } | null) =>
    c ? sql`AND (m.valid_at < ${c.valid_at} OR (m.valid_at = ${c.valid_at} AND m.id < ${c.id}))` : sql``;

  // If the range contains rows the gate would split, the total is not counted — the number of unseen rows would leak, and subtracting them would mean asking the gate per row, piling up refusal audits.
  const aclOn = !!viewer && factAclEnabled();
  const beliefOn = !!viewer && beliefPermsEnabled();
  const [cnt] = await sql<Array<{ n: number; guarded: number; private_beliefs: number }>>`
    SELECT count(*)::int AS n,
           count(*) FILTER (WHERE EXISTS (SELECT 1 FROM memory_perms p WHERE p.memory_id = m.id))::int AS guarded,
           count(*) FILTER (WHERE m.kind = 'belief' AND m.is_private_default
                              AND m.holder IS DISTINCT FROM ${viewer ?? null}::text)::int AS private_beliefs
      FROM memories m WHERE TRUE ${base} ${after(cursor)}`;
  const exact = !((aclOn && (cnt?.guarded ?? 0) > 0) || (beliefOn && (cnt?.private_beliefs ?? 0) > 0));

  type Row = Omit<MemoryListRow, 'valid_at' | 'invalid_at' | 'confidence'> & { valid_at: number | string; invalid_at: number | string | null; confidence: number | string | null };
  const need = limit + 1;
  const visible: Row[] = [];
  const cleared = new Map<string, string[]>();
  let last = cursor;
  let exhausted = false;
  for (let round = 0; round < 20 && visible.length < need && !exhausted; round++) {
    const want = need - visible.length;
    const batch = await sql<Row[]>`
      SELECT m.id, m.user_id, m.agent_id, m.topic_summary, m.kind, m.unit, m.holder, m.confidence, m.valid_at, m.invalid_at
        FROM memories m WHERE TRUE ${base} ${after(last)}
       ORDER BY m.valid_at DESC, m.id DESC
       LIMIT ${want}`;
    if (batch.length < want) exhausted = true;
    if (batch.length === 0) break;
    const tail = batch[batch.length - 1]!;
    last = { valid_at: Number(tail.valid_at), id: tail.id };
    const g = await gateRecallRows(sql, batch, want, {
      viewer_agent_id: viewer, sees_confidential: opts.sees_confidential,
      // With no tenant, the row's own tenant is used (the token's org scope is already applied) — so the only beliefs the gate splits are other members' private beliefs, and the private_beliefs aggregate above relies on this judgement.
      viewer_user_id: (r) => opts.user_id ?? r.user_id,
    });
    visible.push(...g.visible);
    for (const [k, v] of g.cleared) cleared.set(k, v);
  }
  const shownRows = visible.slice(0, limit);
  const more = visible.length > limit || !exhausted;
  const tenantOf = new Map(shownRows.map(r => [r.id, r.user_id]));
  await recordReturnedReads(sql, viewer, shownRows, cleared, (id) => tenantOf.get(id)!, opts.read_site ?? 'rest');
  const rows: MemoryListRow[] = shownRows.map(r => ({
    ...r,
    valid_at: Number(r.valid_at),
    invalid_at: r.invalid_at !== null ? Number(r.invalid_at) : null,
    confidence: r.confidence !== null ? Number(r.confidence) : null,
  }));
  // If nothing could be shown and the scan stopped at the cap, continue from after the last scanned row — so paging is not stuck in a stretch of hidden rows only.
  // That row may be hidden from the caller, so its position is sealed rather than named.
  const lastShown = rows[rows.length - 1];
  const next = !more ? null : lastShown ? `${lastShown.valid_at}:${lastShown.id}` : last ? sealMemoryCursor(last, viewer) : null;
  const window: ListWindow = exact
    ? countedWindow(rows.length, Math.max(cnt?.n ?? 0, rows.length), limit, order)
    : { shown: rows.length, total: null, omitted: null, more, limit, order };
  return { rows, window, next_before: next };
}

export interface CompressCandidate {
  user_id: string;
  agent_id: string;
  session_id: string;
}


export async function findCompressCandidates(
  sql: DB, opts: CompressOpts,
): Promise<CompressCandidate[]> {
  return sql<CompressCandidate[]>`
    SELECT DISTINCT e.user_id, e.agent_id, e.session_id
    FROM events e
    WHERE e.user_id = ${opts.user_id}
      AND e.session_id IS NOT NULL
      AND ${opts.agent_id ? sql`e.agent_id = ${opts.agent_id}` : sql`TRUE`}
      AND ${opts.session_id ? sql`e.session_id = ${opts.session_id}` : sql`TRUE`}
      AND ${unconsumedEvent(sql)}
  `;
}

export async function compress(sql: DB, opts: CompressOpts): Promise<CompressResult> {
  const target: TmtLevel = opts.tmt_target ?? 'session';
  if (target !== 'session') {
    throw new Error(`compress: tmt_target='${target}' is not supported — only 'session'`);
  }

  const sessions = await findCompressCandidates(sql, opts);

  if (opts.llm && !opts.compressor) {
    throw new Error('compress: llm=true requires opts.compressor');
  }

  const { factExtractEnabled, factExtractMode, factSpecFromEnv, FACT_ENV } = await import('./fact-extract.ts');
  // Turning it on with opts.extract_facts is also an explicit request — without a key it throws instead of skipping.
  const factMode = opts.extract_facts === true ? 'explicit_on'
    : opts.extract_facts === false ? 'off'
      : factExtractMode();
  let wantFacts = opts.extract_facts ?? factExtractEnabled();
  const factOverlapTurns = opts.fact_overlap_turns ?? (wantFacts ? factSpecFromEnv().overlapTurns : 0);
  let factCfg = opts.fact_extractor;
  if (wantFacts && !factCfg) {
    const spec = factSpecFromEnv();
    const { resolveFeatureKey, llmKeyAdvice } = await import('./llm-provider.ts');
    const apiKey = await resolveFeatureKey(spec);
    if (!apiKey) {
      const advice = llmKeyAdvice(spec.provider, FACT_ENV);
      // If turned on explicitly, throw; if on by default, warn and skip — a feature silently off for someone who asked for it is the worst case, and compression of an installation that did not ask for it must not break.
      if (factMode === 'explicit_on') {
        throw new Error(`compress: fact extraction is on but there are no credentials — ${advice}`);
      }
      console.error(`[compress] skipping fact extraction — no LLM credentials (${advice}). Session summaries are still made.`
        + ' To require it set SEDEON_FACT_EXTRACT=on (then a missing key is an error); to turn it off, =off');
      wantFacts = false;
    }
    if (apiKey) {
      // Fact extraction pins the routing — an answer can be asked again, but a wrongly extracted fact stays in the corpus.
      const { productRouting } = await import('./llm-provider.ts');
      const routing = productRouting(spec.model);
      factCfg = {
        provider: spec.provider, model: spec.model,
        config: { apiKey, ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}) },
        ...(routing ? { providerRouting: routing } : {}),
      };
    }
  }

  let memoriesCreated = 0;
  let eventsConsumed = 0;

  const processOne = async (sess: CompressCandidate): Promise<{ memCreated: number; evCount: number }> => {
    const evs = await sql<EventRow[]>`
      SELECT e.* FROM events e
      WHERE e.user_id = ${opts.user_id}
        AND e.session_id = ${sess.session_id}
        AND e.agent_id = ${sess.agent_id}
        AND ${unconsumedEvent(sql)}
      ORDER BY e.ts ASC, e.id ASC
    `;
    if (evs.length === 0) return { memCreated: 0, evCount: 0 };

    const raw = evs.map((e) => `[${e.kind}] ${e.content}`).join('\n');
    const eventIds = evs.map((e) => e.id);
    const earliest = Number(evs.reduce(
      (min, e) => (Number(e.ts) < min ? Number(e.ts) : min),
      Number.MAX_SAFE_INTEGER,
    ));
    const tNow = now();
    const memId = ulid(tNow);

    let topic: string;
    let memType: 'core' | 'episodic' | 'semantic' | 'procedural' | 'resource' | 'kv';
    let memLevel: TmtLevel;
    let compiledTruth: string | null;
    let metaObj: object | null;

    if (opts.llm && opts.compressor) {
      const out = await opts.compressor.compress({
        events: evs.map((e) => ({
          id: e.id, kind: e.kind, content: e.content, ts: Number(e.ts),
        })),
      });
      topic = out.topic_summary;
      memType = out.type;
      memLevel = out.tmt_level;
      compiledTruth = out.compiled_truth;
      metaObj = out.meta;
    } else {
      const firstUtterance = evs.find((e) => e.kind === 'utterance');
      topic = (firstUtterance?.content ?? evs[0]!.content).slice(0, 100);
      memType = 'episodic';
      memLevel = 'session';
      compiledTruth = null;
      metaObj = null;
    }

    // The source restriction is attached in the same transaction as the passage — so there is no moment when an unrestricted passage is visible (the facts below inherit it).
    const passageSources = [...new Set(opts.source_resources ?? [])];
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO memories
          (id, user_id, org_id, agent_id, type, tmt_level, parent_id,
           topic_summary, compiled_truth, raw_dialogue, content_hash,
           keywords_json, tags_json, context,
           feedback_weight, importance_weight,
           created_at, valid_at, invalid_at, expired_at, last_accessed,
           source_event_ids, storage_tier, meta_json)
        VALUES
          (${memId}, ${opts.user_id}, ${opts.org_id ?? opts.user_id}, ${sess.agent_id}, ${memType}, ${memLevel}, NULL,
           ${topic}, ${compiledTruth}, ${raw}, ${contentHash(raw)},
           NULL, NULL, ${sess.session_id},
           0.5, 0.5,
           ${tNow}, ${earliest}, NULL, NULL, ${tNow},
           ${tx.json(eventIds)}, 'db_only',
           ${metaObj === null ? null : tx.json(metaObj as never)})
      `;
      if (passageSources.length > 0) {
        await tx`
          INSERT INTO memory_perms (memory_id, contributor_agents_json, source_resources_json, isolation_scope)
          VALUES (${memId}, ${tx.json([])}, ${tx.json(passageSources)}, 'shared')`;
      }
    });
    // Compression continues even if fact extraction fails — facts are an extra layer, and throwing would stop compression of the remaining sessions (the failure goes to stderr instead).
    let factsCreated = 0;
    let lastServedBy: string | undefined;
    if (wantFacts) {
      try {
        const { extractFactsDetailed, FACT_EXTRACTOR_VERSION } = await import('./fact-extract.ts');
        // The overlap (the previous N turns) is added only to the extraction input and not to the passage — adding it would store the raw text twice.
        // If any line has no role, each line gets an author and role marker and is extracted as a "member's note", and the speaker is set to the author by the code (the passage is unchanged).
        const roleOf = (e: EventRow): string | null => {
          let m: unknown = e.meta_json;
          if (typeof m === 'string') { try { m = JSON.parse(m); } catch { m = null; } }   // JSONB arrives as an object but is typed as a string
          const r = (m as { role?: unknown } | null)?.role;
          return typeof r === 'string' && r ? r : null;
        };
        const allRoles = evs.every((e) => roleOf(e) !== null);
        const notes = allRoles ? undefined : { author: sess.agent_id, mixed: evs.some((e) => roleOf(e) !== null) };
        const lineOf = (e: EventRow): string => notes
          ? `[${e.kind}] ${roleOf(e) ? `[role: ${roleOf(e)}]` : `[note by ${sess.agent_id}]`} ${e.content}`
          : `[${e.kind}] ${e.content}`;
        let extractText = notes ? evs.map(lineOf).join('\n') : raw;
        if (factOverlapTurns > 0) {
          const prev = await sql<EventRow[]>`
            SELECT * FROM events
            WHERE user_id = ${opts.user_id}
              AND session_id = ${sess.session_id}
              AND agent_id = ${sess.agent_id}
              AND id <> ALL(${eventIds})
              AND ts < ${earliest}
            ORDER BY ts DESC, id DESC
            LIMIT ${factOverlapTurns}
          `;
          if (prev.length > 0) {
            const head = [...prev].reverse().map(lineOf).join('\n');
            // Tell the model which part is the overlap — so it has a chance not to repeat facts already extracted.
            extractText = `[earlier context, may already be recorded]\n${head}\n---\n${notes ? evs.map(lineOf).join('\n') : raw}`;
          }
        }
        const res = await extractFactsDetailed(extractText, {
          provider: factCfg!.provider, model: factCfg!.model, config: factCfg!.config,
          date: new Date(earliest).toISOString().slice(0, 10),
          ...(factCfg!.providerRouting ? { providerRouting: factCfg!.providerRouting } : {}),
          ...(notes ? { notes } : {}),
        });
        const facts = res.facts;
        const sid = sess.session_id;
        if (res.dropped_chars > 0) {
          console.error(`[compress] session=${sid}: the input is too long; ${res.dropped_chars.toLocaleString('en-US')} chars were not read`
            + ` (only ${res.parts} parts processed — raise SEDEON_FACT_MAX_TOTAL_CHARS to read more)`);
        }
        if ((res.capped_facts ?? 0) > 0) {
          console.error(`[compress] session=${sid}: facts exceeded the per-part cap; dropped ${res.capped_facts}`
            + ` (dense parts — smaller parts via SEDEON_FACT_MAX_CHARS keep each part under the cap)`);
        }
        if (res.truncated_parts > 0) {
          console.error(`[compress] session=${sid}: output was cut in ${res.truncated_parts}/${res.parts} parts, so their facts were lost`
            + ` (maxTokens too low or parts too large — make parts smaller with SEDEON_FACT_MAX_CHARS)`);
        }
        if (res.empty_parts > 0) {
          console.error(`[compress] session=${sid}: ${res.empty_parts}/${res.parts} parts got an empty response (3 retries used up)`
            + ` — an intermittent provider failure, unrelated to the limits`);
        }
        if (facts.length === 0 && extractText.trim().length > 0) {
          console.error(`[compress] session=${sid}: 0 facts from ${extractText.length.toLocaleString('en-US')} chars of source — extraction effectively failed`);
        }
        if (res.served_by && res.served_by !== lastServedBy) {
          lastServedBy = res.served_by;
          console.error(`[compress] fact extraction served_by=${res.served_by}`);
        }
        // Facts inherit the source restriction of the raw passage, and all facts of one passage are written in one transaction — so an unrestricted fact is never visible, even briefly, and none are half-inserted.
        // Only the resource id is copied — who can see it is computed at read time, so the copy stays correct even if the sharing of the raw text changes.
        const { inheritPerms } = await import('./perms.ts');
        await sql.begin(async (tx) => {
          for (const f of facts) {
            const fid = ulid(now());
            await tx`
              INSERT INTO memories
                (id, user_id, org_id, agent_id, type, tmt_level, unit, parent_id,
                 topic_summary, compiled_truth, raw_dialogue, content_hash,
                 keywords_json, tags_json, context,
                 feedback_weight, importance_weight,
                 created_at, valid_at, invalid_at, expired_at, last_accessed,
                 occurred_start, occurred_end,
                 source_event_ids, storage_tier, meta_json)
              VALUES
                (${fid}, ${opts.user_id}, ${opts.org_id ?? opts.user_id}, ${sess.agent_id},
                 'semantic', ${memLevel}, 'fact', ${memId},
                 ${f.text}, NULL, NULL, ${contentHash(f.text)},
                 NULL, NULL, ${sess.session_id},
                 0.5, 0.5,
                 ${tNow}, ${earliest}, NULL, NULL, ${tNow},
                 ${f.occurred_start ?? null}, ${f.occurred_end ?? null},
                 ${tx.json(eventIds)}, 'db_only',
                 ${tx.json({ speaker: f.speaker ?? null, extractor_version: FACT_EXTRACTOR_VERSION, contract: notes ? 'member_notes' : 'dialogue' } as never)})
            `;
            await inheritPerms(tx, { child_id: fid, parent_ids: [memId] });
          }
        });
        factsCreated += facts.length;
      } catch (e) {
        console.error(`[compress] fact extraction failed (session=${sess.session_id}): ${(e as Error).message.slice(0, 200)}`);
      }
    }
    return { memCreated: 1 + factsCreated, evCount: evs.length };
  };

  const concurrency = Math.max(1, opts.concurrency ?? 1);
  if (concurrency === 1) {
    for (const sess of sessions) {
      const { memCreated, evCount } = await processOne(sess);
      memoriesCreated += memCreated;
      eventsConsumed += evCount;
    }
  } else {
    let idx = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const i = idx++;
        if (i >= sessions.length) return;
        const r = await processOne(sessions[i]!);
        memoriesCreated += r.memCreated;
        eventsConsumed += r.evCount;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  return {
    sessions_processed: sessions.length,
    memories_created: memoriesCreated,
    events_consumed: eventsConsumed,
  };
}

export interface EmbedBackfillOpts {
  embedder: import('./embedder.ts').Embedder;
  user_id?: string;
  batch_size?: number;
  text_cap?: number;        // default 4000 characters — cut to fit within the embedding model's input token limit
}
export interface EmbedBackfillResult {
  scanned: number;
  embedded: number;
  errors: number;
  skipped: number;
}

/** True only for a 4xx that would get the same answer if sent again — network errors, 5xx, 429 and quota exhaustion are the provider's problem and are not blamed on the row. */
export function isDeterministicEmbedRejection(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  if (/insufficient_quota|exceeded your current quota/i.test(msg)) return false;
  const m = /embed failed: (\d{3})\b/.exec(msg);
  if (!m) return false;
  const status = Number(m[1]);
  return status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

export async function embedBackfill(
  sql: DB, opts: EmbedBackfillOpts,
): Promise<EmbedBackfillResult> {
  const envBatch = Number(process.env['SEDEON_EMBED_BATCH_SIZE'] ?? '');
  const batchSize = opts.batch_size
    ?? (Number.isFinite(envBatch) && envBatch > 0 ? Math.floor(envBatch) : 50);
  const cap = opts.text_cap ?? 4000;
  const result: EmbedBackfillResult = { scanned: 0, embedded: 0, errors: 0, skipped: 0 };
  type Row = { id: string; topic_summary: string; compiled_truth: string | null; raw_dialogue: string | null };
  const textOf = (r: Row): string => [r.topic_summary, r.compiled_truth, r.raw_dialogue].filter(Boolean).join(' ').slice(0, cap);
  const store = async (rows: Row[], vecs: number[][]): Promise<void> => {
    await sql.begin(async (tx) => {
      for (let i = 0; i < rows.length; i++) {
        const literal = toVectorLiteral(vecs[i]!);
        await tx`
          UPDATE memories SET embedding = ${literal}::vector
          WHERE id = ${rows[i]!.id}
        `;
      }
    });
    result.embedded += rows.length;
  };

  while (true) {
    // Rows that were deterministically rejected (embed_error) are not picked — if one sat in the oldest batch and failed every time, all later memories would be left without vectors.
    // Ties on created_at are broken by id (so the batch boundary is the same every time).
    const rows = await sql<Row[]>`
      SELECT id, topic_summary, compiled_truth, raw_dialogue
      FROM memories
      WHERE embedding IS NULL
        AND invalid_at IS NULL
        AND NOT COALESCE(meta_json ? 'embed_error', false)
        AND ${opts.user_id ? sql`user_id = ${opts.user_id}` : sql`TRUE`}
      ORDER BY created_at ASC, id ASC
      LIMIT ${batchSize}
    `;
    if (rows.length === 0) break;
    result.scanned += rows.length;

    let vecs: number[][];
    try {
      vecs = await opts.embedder.embed(rows.map(textOf));
    } catch (e) {
      // On a provider-side failure, do not mark anything and stop — the next call retries the same rows, and blaming a row here would mark a healthy memory.
      if (!isDeterministicEmbedRejection(e)) {
        result.errors += rows.length;
        throw new Error(
          `embedBackfill: batch failed at scanned=${result.scanned}: ${(e as Error).message}`,
        );
      }
      // On a deterministic rejection, resend one row at a time to find which row caused it — mark only that row and fill the rest.
      if (rows.length === 1) { await markEmbedError(sql, rows[0]!.id, e); result.skipped++; continue; }
      for (const r of rows) {
        try {
          const [v] = await opts.embedder.embed([textOf(r)]);
          await store([r], [v!]);
        } catch (e1) {
          if (!isDeterministicEmbedRejection(e1)) {
            result.errors += 1;
            throw new Error(`embedBackfill: row ${r.id} failed at scanned=${result.scanned}: ${(e1 as Error).message}`);
          }
          await markEmbedError(sql, r.id, e1);
          result.skipped++;
        }
      }
      continue;
    }
    await store(rows, vecs);
  }
  if (result.skipped > 0) {
    console.error(`[embed] gave up embedding ${result.skipped} memories — the provider rejected that input (meta_json.embed_error). `
      + 'Those memories are left out of vector search and found only by keyword search. To retry, delete that key');
  }
  return result;
}

async function markEmbedError(sql: DB, id: string, e: unknown): Promise<void> {
  const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  await sql`
    UPDATE memories
       SET meta_json = COALESCE(meta_json, '{}'::jsonb) || jsonb_build_object('embed_error', jsonb_build_object('at', ${now()}::bigint, 'error', ${msg}::text))
     WHERE id = ${id}`;
}

export async function countMissingEmbeddings(
  sql: DB, opts: { user_id?: string; org_id?: string },
): Promise<{ pending: number; rejected: number }> {
  const [r] = await sql<Array<{ pending: number; rejected: number }>>`
    SELECT count(*) FILTER (WHERE NOT COALESCE(meta_json ? 'embed_error', false))::int AS pending,
           count(*) FILTER (WHERE COALESCE(meta_json ? 'embed_error', false))::int AS rejected
      FROM memories
     WHERE embedding IS NULL AND invalid_at IS NULL
       ${opts.user_id ? sql`AND user_id = ${opts.user_id}` : sql``}
       ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}`;
  return { pending: r?.pending ?? 0, rejected: r?.rejected ?? 0 };
}

export function missingEmbeddingsNote(c: { pending: number; rejected: number }): string {
  if (c.pending === 0 && c.rejected === 0) return '';
  const parts = [
    ...(c.pending > 0 ? [`${c.pending} not embedded yet`] : []),
    ...(c.rejected > 0 ? [`${c.rejected} rejected by the embedding provider`] : []),
  ];
  return `${c.pending + c.rejected} memories lack embeddings (${parts.join(', ')}) — semantic search cannot find them; keyword search and memory.grep still can.`;
}

// Nothing is deleted, only invalid_at is stamped — the state at that time must stay viewable with as_of.
export async function forget(sql: DB, memory_id: string): Promise<boolean> {
  const res = await sql`
    UPDATE memories SET invalid_at = ${now()}
    WHERE id = ${memory_id} AND invalid_at IS NULL
  `;
  return res.count > 0;
}

// memory.remember returns an event id, but a belief's parent must be a memories.id (FK) — an event id is resolved to the memory that holds that event, and if it is not compressed yet, compression is requested and the call is refused with parent_pending.
// No memory is made up on the spot — compression would later hold the same event again and there would be two grounds.
export async function resolveBeliefParent(sql: DB, opts: { user_id: string; parent_id: string }): Promise<{ parent_id: string; from_event?: string }> {
  const [mem] = await sql<Array<{ id: string }>>`SELECT id FROM memories WHERE id = ${opts.parent_id} AND user_id = ${opts.user_id}`;
  if (mem) return { parent_id: mem.id };
  const [ev] = await sql<Array<{ id: string; agent_id: string; session_id: string }>>`
    SELECT id, agent_id, session_id FROM events WHERE id = ${opts.parent_id} AND user_id = ${opts.user_id}`;
  if (!ev) throw new Error(`believe: parent_not_found — ${opts.parent_id} is neither a memory nor an event you recorded`);
  const [m] = await sql<Array<{ id: string }>>`
    SELECT id FROM memories
     WHERE user_id = ${opts.user_id} AND invalid_at IS NULL AND kind <> 'belief'
       AND source_event_ids @> ${sql.json([ev.id] as never)}
     ORDER BY (tmt_level = 'session') DESC, created_at ASC LIMIT 1`;
  if (m) return { parent_id: m.id, from_event: ev.id };
  const { enqueueJob } = await import('./jobs.ts');
  await enqueueJob(sql, 'consolidate_session', { user_id: opts.user_id, agent_id: ev.agent_id, session_id: ev.session_id }, 'belief_parent');
  throw new Error(`believe: parent_pending — ${ev.id} is an event that has not been consolidated into memory yet. Consolidation of its session was requested just now; call memory.believe again with the same id shortly and it will resolve to the consolidated memory.`);
}

export interface BelieveOutcome { id: string; superseded: string[]; kept_canon: string[] }

export async function believe(sql: DB, opts: BeliefOpts): Promise<string> {
  return (await believeDetailed(sql, opts)).id;
}

export async function believeDetailed(sql: DB, opts: BeliefOpts): Promise<BelieveOutcome> {
  if (opts.confidence < 0 || opts.confidence > 1 || !Number.isFinite(opts.confidence)) {
    throw new Error('believe: confidence must be a finite number in [0, 1]');
  }
  if (!opts.holder) throw new Error('believe: holder required (e.g. "agent:pat")');
  if (!opts.parent_id) {
    throw new Error('believe: --parent <fact_id> required — recall the subject to find the fact id.');
  }
  if (!opts.content.trim()) throw new Error('believe: content must be non-empty');
  opts = { ...opts, parent_id: (await resolveBeliefParent(sql, { user_id: opts.user_id, parent_id: opts.parent_id })).parent_id };

  const ts = opts.ts ?? now();

  const requireMode = process.env['SEDEON_REQUIRE_TOKEN'] ?? 'off';
  const believeMandatory = /\b(believe|all)\b/.test(requireMode);
  if (believeMandatory && !opts.capability_token) {
    throw new Error("believe: SEDEON_REQUIRE_TOKEN enforces token. capability_token required.");
  }

  // The verified token's jti is recorded as provenance.minted_by — if one token stamps beliefs for several holders, it shows they are one principal even though the holders differ.
  let mintedByJti: string | null = null;
  if (opts.capability_token) {
    if (!opts.verify_public_key) {
      throw new Error('believe: verify_public_key is required when capability_token is given');
    }
    const v = await verifyToken(sql, opts.capability_token, {
      publicKey: opts.verify_public_key, ts,
    });
    if (!v.ok) throw new Error(`believe: token rejected (${v.reason})`);
    if (v.claims.sub !== opts.holder) {
      throw new Error(`believe: sub_mismatch — token.sub='${v.claims.sub}' but holder='${opts.holder}'`);
    }
    if (!v.claims.caps.includes('memory:write')) {
      throw new Error(`believe: missing_capability — token.caps lacks 'memory:write' (got: ${v.claims.caps.join(',')})`);
    }
    mintedByJti = v.claims.jti;
  }
  const newId = ulid(ts);
  const type: MemoryType = opts.type ?? 'semantic';
  const tmt_level: TmtLevel = opts.tmt_level ?? 'persona';
  const agentId = opts.agent_id ?? opts.holder;
  let meta: Record<string, unknown> | null = mintedByJti
    ? { ...(opts.meta ?? {}), provenance: { ...((opts.meta as { provenance?: object } | undefined)?.provenance ?? {}), minted_by: mintedByJti } }
    : (opts.meta ?? null);
  // A derived (declassify) belief is independent of the original, but the derived_from provenance is not cut.
  const isDerived = opts.derived_from != null;
  if (isDerived) meta = { ...(meta ?? {}), derived_from: opts.derived_from };
  const cHash = contentHash(opts.content);
  const isPrivate = opts.is_private_default ?? false;
  let superseded: string[] = [];
  let keptCanon: string[] = [];

  await sql.begin(async (tx) => {
    // Insert the new belief first — the superseded_by of the previous row points to this id by FK.
    await tx`
      INSERT INTO memories
        (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, confidence,
         parent_id, topic_summary, compiled_truth, raw_dialogue,
         content_hash, source_event_ids, storage_tier,
         feedback_weight, importance_weight,
         created_at, valid_at, invalid_at, last_accessed,
         meta_json, superseded_by, is_private_default, belief_kind, observed_at)
      VALUES
        (${newId}, ${opts.user_id}, ${opts.org_id ?? opts.user_id}, ${agentId}, ${type}, ${tmt_level}, 'belief',
         ${opts.holder}, ${opts.confidence},
         ${opts.parent_id}, ${opts.content}, NULL, NULL,
         ${cHash}, ${tx.json([] as never)}, 'db_only',
         0.5, 0.5,
         ${ts}, ${ts}, NULL, ${ts},
         ${meta === null ? null : tx.json(meta as never)}, NULL, ${isPrivate}, ${opts.belief_kind ?? null}, ${opts.observed_at ?? null})
    `;

    // The new belief's source restriction is merged with that of the previous live belief — so replacing alone does not lift the restriction (lowering is done only by a derived_from derivation).
    // A derivation is not merged with the previous restriction — merging would raise the lowered restriction again.
    const prior = isDerived ? [] : await tx<Array<{ ca: string[] | null; sr: string[] | null }>>`
      SELECT p.contributor_agents_json AS ca, p.source_resources_json AS sr
        FROM memories m JOIN memory_perms p ON p.memory_id = m.id
       WHERE m.user_id = ${opts.user_id} AND m.parent_id = ${opts.parent_id} AND m.holder = ${opts.holder}
         AND m.kind = 'belief' AND m.invalid_at IS NULL AND m.id <> ${newId}
       LIMIT 1
    `;
    const unionSr = [...new Set([...(prior[0]?.sr ?? []), ...(opts.source_resources ?? [])])];
    const unionCa = [...new Set([...(prior[0]?.ca ?? [])])];   // inherits the previous contributors (there are no new contributors)
    if (unionSr.length > 0 || opts.source_resources !== undefined || prior.length > 0) {
      await tx`
        INSERT INTO memory_perms (memory_id, contributor_agents_json, source_resources_json, isolation_scope)
        VALUES (${newId}, ${tx.json(unionCa)}, ${tx.json(unionSr)}, 'shared')
      `;   // memory_perms is written only once (the schema's memory_perms_write_once trigger) — it is a new row, so there is no conflict
    }

    // Replaces the live belief of the same (parent_id, holder) (a derivation does not replace).
    // Canon and entries awaiting ratification are excluded here — an organization's commitments change only through explicit verbs (canon.supersede, revoke, annotate).
    if (!isDerived) {
      // Without COALESCE, for a belief whose meta_json is NULL both the comparison and its NOT are NULL, and that belief drops out of the replacement.
      const isCanon = tx`(COALESCE(meta_json->>'canon', '') = 'true' OR COALESCE(meta_json->>'canon_pending', '') = 'true')`;
      superseded = (await tx<Array<{ id: string }>>`
        UPDATE memories
           SET invalid_at = ${ts},
               superseded_by = ${newId}
         WHERE user_id = ${opts.user_id}
           AND parent_id = ${opts.parent_id}
           AND holder = ${opts.holder}
           AND kind = 'belief'
           AND invalid_at IS NULL
           AND id <> ${newId}
           AND NOT ${isCanon}
         RETURNING id
      `).map(r => r.id);
      keptCanon = (await tx<Array<{ id: string }>>`
        SELECT id FROM memories
         WHERE user_id = ${opts.user_id} AND parent_id = ${opts.parent_id} AND holder = ${opts.holder}
           AND kind = 'belief' AND invalid_at IS NULL AND id <> ${newId} AND ${isCanon}
         ORDER BY created_at, id
      `).map(r => r.id);
    }

    // org_id is written the same way as in the memories row above — so the org of the two rows cannot diverge.
    // actor is the holder — if the holder is an organization the real author would be lost, so it is kept as meta.writer only when it differs.
    await tx`
      INSERT INTO audit_log
        (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
      VALUES
        (${ulid(ts)}, ${ts}, ${opts.holder}, 'WRITE', 'memory', ${newId},
         'belief', ${tx.json({ parent_id: opts.parent_id, confidence: opts.confidence, ...(agentId !== opts.holder ? { writer: agentId } : {}) } as never)},
         ${opts.org_id ?? opts.user_id})
    `;
  });

  return { id: newId, superseded, kept_canon: keptCanon };
}

export interface WriteBriefingOpts {
  user_id: string;
  org_id?: string;
  agent_id: string;
  markdown: string;
  ts?: number;
  topic_summary?: string;
  meta?: Record<string, unknown>;
  /** The memories carried in the body — a briefing can also appear in another resident's recall, so it inherits their source restrictions as a union. */
  derived_from?: readonly string[];
  /** Sources of its own, added to the inherited ones — the audience it was written for (an agent granted every one of them reads it). */
  extra_sources?: readonly string[];
}

export async function writeBriefingEpisode(sql: DB, opts: WriteBriefingOpts): Promise<string> {
  if (!opts.user_id || !opts.agent_id) {
    throw new Error('writeBriefingEpisode: user_id and agent_id required');
  }
  if (!opts.markdown?.trim()) {
    throw new Error('writeBriefingEpisode: markdown required (non-empty)');
  }
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  const dateStr = new Date(ts).toISOString().slice(0, 10);
  const topic = opts.topic_summary ?? `Daily briefing for ${opts.agent_id} (${dateStr})`;
  const cHash = contentHash(opts.markdown);
  const meta = opts.meta ?? null;

  const { inheritPerms } = await import('./perms.ts');
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO memories
        (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, confidence,
         topic_summary, compiled_truth, raw_dialogue,
         content_hash, source_event_ids, storage_tier,
         feedback_weight, importance_weight,
         created_at, valid_at, invalid_at, last_accessed,
         meta_json)
      VALUES
        (${id}, ${opts.user_id}, ${opts.org_id ?? opts.user_id}, ${opts.agent_id}, 'episodic', 'daily', 'fact', NULL, NULL,
         ${topic}, ${opts.markdown}, NULL,
         ${cHash}, ${tx.json([])}, 'db_only',
         0.5, 0.5,
         ${ts}, ${ts}, NULL, ${ts},
         ${meta === null ? null : tx.json(meta as never)})
    `;
    // Attached in the same transaction — so there is no moment when an unrestricted briefing is visible
    await inheritPerms(tx, { child_id: id, parent_ids: opts.derived_from ?? [], ...(opts.extra_sources ? { extra_sources: opts.extra_sources } : {}) });
  });
  return id;
}
