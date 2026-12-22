import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import {
  remember, compress, findCompressCandidates, embedBackfill, countMissingEmbeddings, missingEmbeddingsNote, isDeterministicEmbedRejection,
} from '../src/memory.ts';
import { makeEmbedder } from '../src/embedder.ts';
import { parseFacts, parseFactsDetailed, extractFactsDetailed, FACTS_PER_PART } from '../src/fact-extract.ts';
import { registerLLMProvider, unregisterLLMProvider } from '../src/llm-provider.ts';
import type { Compressor } from '../src/compressor.ts';

afterAll(async () => { await closeTestDb(); });

async function passage(sql: DB, user: string, text: string): Promise<string> {
  const id = ulid(); const t = now();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash,
                          source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${user}, ${user}, 'agent:w', 'episodic', 'session', ${text}, ${text}, ${ulid()}, ${contentHash(id + text)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact')`;
  return id;
}

describe('the compression cursor follows consumed events', () => {
  test('an event committed late with a recorded_at earlier than the compression time is included by the next compression (once)', async () => {
    const sql = await openTestDb();
    const U = `u-wmc-late-${Date.now()}`;
    await remember(sql, 'first utterance', { user_id: U, agent_id: 'agent:a', session_id: 'S' });
    expect((await compress(sql, { user_id: U, extract_facts: false })).memories_created).toBe(1);
    const [mem] = await sql<Array<{ created_at: string }>>`SELECT created_at FROM memories WHERE user_id = ${U} AND unit = 'passage'`;
    // An INSERT in flight during the compression SELECT — its recorded_at is earlier than the compression time
    await sql`
      INSERT INTO events (id, ts, recorded_at, agent_id, user_id, org_id, session_id, kind, content, content_hash)
      VALUES (${ulid()}, ${now()}, ${Number(mem!.created_at) - 5}, 'agent:a', ${U}, ${U}, 'S', 'utterance', 'late in-flight utterance', ${contentHash('late' + U)})`;
    expect(await findCompressCandidates(sql, { user_id: U })).toHaveLength(1);
    const second = await compress(sql, { user_id: U, extract_facts: false });
    expect(second.events_consumed).toBe(1);
    const [late] = await sql<Array<{ raw_dialogue: string }>>`
      SELECT raw_dialogue FROM memories WHERE user_id = ${U} AND raw_dialogue LIKE '%late in-flight%'`;
    expect(late?.raw_dialogue).not.toContain('first utterance');
    expect((await compress(sql, { user_id: U, extract_facts: false })).memories_created).toBe(0);
  });

  test('compression of another agent using the same session_id does not hide my earlier events', async () => {
    const sql = await openTestDb();
    const U = `u-wmc-agents-${Date.now()}`;
    await remember(sql, 'agent b said this first', { user_id: U, agent_id: 'agent:b', session_id: 'S2', ts: now() - 1000 });
    await remember(sql, 'agent a said this', { user_id: U, agent_id: 'agent:a', session_id: 'S2' });
    await compress(sql, { user_id: U, agent_id: 'agent:a', extract_facts: false });
    const cands = await findCompressCandidates(sql, { user_id: U, agent_id: 'agent:b' });
    expect(cands.map(c => ({ user_id: c.user_id, agent_id: c.agent_id, session_id: c.session_id }))).toEqual([{ user_id: U, agent_id: 'agent:b', session_id: 'S2' }]);
    const r = await compress(sql, { user_id: U, agent_id: 'agent:b', extract_facts: false });
    expect(r.events_consumed).toBe(1);
  });

  test('the cursor moves even when the LLM compressor picks daily (the same event is not included again)', async () => {
    const sql = await openTestDb();
    const U = `u-wmc-daily-${Date.now()}`;
    const compressor: Compressor = {
      kind: 'stub', model: 'fake',
      async compress(input) {
        return { topic_summary: input.events[0]!.content.slice(0, 40), type: 'episodic', tmt_level: 'daily', compiled_truth: null,
          meta: { location: null, intent: null, causality: [], future: null, confidence: 0.5, referenced_dates: [] } };
      },
    };
    await remember(sql, 'daily level utterance', { user_id: U, agent_id: 'agent:a', session_id: 'S3' });
    expect((await compress(sql, { user_id: U, llm: true, compressor, extract_facts: false })).memories_created).toBe(1);
    const again = await compress(sql, { user_id: U, llm: true, compressor, extract_facts: false });
    expect(again.memories_created).toBe(0);
    const [n] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM memories WHERE user_id = ${U}`;
    expect(n!.n).toBe(1);
  });
});

describe('embedding is not blocked by one row', () => {
  const stub = makeEmbedder({ kind: 'stub' });
  const poisoned = { ...stub, async embed(texts: string[]) {
    if (texts.some(t => t.includes('POISON'))) throw new Error('OpenAI embed failed: 400 {"error":{"message":"input too long"}}');
    return stub.embed(texts);
  } };

  test('only the rejected row is marked and the rest are filled · the next call does not pick that row again', async () => {
    const sql = await openTestDb();
    const U = `u-wmc-emb-${Date.now()}`;
    const good1 = await passage(sql, U, 'good one');
    const bad = await passage(sql, U, 'POISON input');
    const good2 = await passage(sql, U, 'good two');
    const r1 = await embedBackfill(sql, { embedder: poisoned, user_id: U });
    expect(r1).toEqual({ scanned: 3, embedded: 2, errors: 0, skipped: 1 });
    const rows = await sql<Array<{ id: string; has: boolean; err: boolean }>>`
      SELECT id, embedding IS NOT NULL AS has, COALESCE(meta_json ? 'embed_error', false) AS err FROM memories WHERE user_id = ${U}`;
    const by = new Map(rows.map(r => [r.id, r]));
    expect(by.get(good1)?.has && by.get(good2)?.has).toBe(true);
    expect(by.get(bad)?.err).toBe(true);
    expect((await embedBackfill(sql, { embedder: poisoned, user_id: U })).scanned).toBe(0);
    const c = await countMissingEmbeddings(sql, { user_id: U });
    expect(c).toEqual({ pending: 0, rejected: 1 });
    expect(missingEmbeddingsNote(c)).toBe('1 memories lack embeddings (1 rejected by the embedding provider) — semantic search cannot find them; keyword search and memory.grep still can.');
  });

  test('provider-side failures (5xx · network · quota) stop without blaming the row', async () => {
    const sql = await openTestDb();
    const U = `u-wmc-emb2-${Date.now()}`;
    await passage(sql, U, 'pending row');
    const down = { ...stub, async embed(): Promise<number[][]> { throw new Error('OpenAI embed: 503 after 3 retries'); } };
    await expect(embedBackfill(sql, { embedder: down, user_id: U })).rejects.toThrow(/batch failed/);
    const [m] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM memories WHERE user_id = ${U} AND meta_json ? 'embed_error'`;
    expect(m!.n).toBe(0);
    expect(await countMissingEmbeddings(sql, { user_id: U })).toEqual({ pending: 1, rejected: 0 });
  });

  test('isDeterministicEmbedRejection — 4xx only (429 · quota exhausted · 5xx · network excluded)', () => {
    expect(isDeterministicEmbedRejection(new Error('OpenAI embed failed: 400 bad input'))).toBe(true);
    expect(isDeterministicEmbedRejection(new Error('OpenAI embed failed: 422 x'))).toBe(true);
    expect(isDeterministicEmbedRejection(new Error('OpenAI embed failed: 429 slow down'))).toBe(false);
    expect(isDeterministicEmbedRejection(new Error('OpenAI embed: 503 after 3 retries'))).toBe(false);
    expect(isDeterministicEmbedRejection(new Error('OpenAI embed: insufficient_quota — refill'))).toBe(false);
    expect(isDeterministicEmbedRejection(new Error('OpenAI embed: network failure 4 times — timeout'))).toBe(false);
    expect(missingEmbeddingsNote({ pending: 0, rejected: 0 })).toBe('');
  });
});

describe('counts when the per-chunk fact limit is exceeded', () => {
  const many = (n: number) => JSON.stringify({ facts: Array.from({ length: n }, (_, i) => ({ speaker: 'user', text: `fact ${i}` })) });

  test('parseFactsDetailed — count over the limit · parseFacts unchanged', () => {
    expect(FACTS_PER_PART).toBe(60);
    expect(parseFactsDetailed(many(70))).toEqual({ facts: parseFacts(many(70)), capped: 10 });
    expect(parseFacts(many(70))).toHaveLength(60);
    expect(parseFactsDetailed(many(5)).capped).toBe(0);
    expect(parseFactsDetailed('not json')).toEqual({ facts: [], capped: 0 });
  });

  test('extractFactsDetailed carries capped_facts (not when 0)', async () => {
    registerLLMProvider({ name: 'wmc-dense', capabilities: ['chat', 'json'], defaultBaseUrl: 'https://example.invalid/v1',
      async chat() { return { content: many(75), citedUrls: [] }; } });
    registerLLMProvider({ name: 'wmc-sparse', capabilities: ['chat', 'json'], defaultBaseUrl: 'https://example.invalid/v1',
      async chat() { return { content: many(3), citedUrls: [] }; } });
    try {
      const dense = await extractFactsDetailed('user: a dense part', { provider: 'wmc-dense', model: 'm', config: { apiKey: 'k' } });
      expect(dense.facts).toHaveLength(60);
      expect(dense.capped_facts).toBe(15);
      const sparse = await extractFactsDetailed('user: a sparse part', { provider: 'wmc-sparse', model: 'm', config: { apiKey: 'k' } });
      expect(sparse.facts).toHaveLength(3);
      expect('capped_facts' in sparse).toBe(false);
    } finally { unregisterLLMProvider('wmc-dense'); unregisterLLMProvider('wmc-sparse'); }
  });
});
