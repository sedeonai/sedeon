import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { buildContext, resolveTemporalAnchors, relevantSlice, multiMatchSlice, sliceForMode } from '../src/context.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertMem(
  sql: DB,
  o: { user_id: string; topic: string; truth?: string; raw?: string; session?: string; ts?: number;
       meta?: Record<string, unknown> },
): Promise<string> {
  const id = ulid();
  const t = o.ts ?? now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, topic_summary, compiled_truth, raw_dialogue,
       context, meta_json, content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${o.user_id}, NULL, 'semantic', 'session',
       ${o.topic}, ${o.truth ?? null}, ${o.raw ?? null}, ${o.session ?? null},
       ${o.meta ? sql.json(o.meta as never) : null},
       ${contentHash(o.topic + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('buildContext — assembled result', () => {
  test('session mode: groups recall results into sessions and returns the text with its sources', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, topic: 'yoga class schedule downtown', truth: 'Tuesday evening yoga at Downtown Studio', session: 's1' });
    await insertMem(sql, { user_id: u, topic: 'yoga instructor name', truth: 'Instructor is Maya', session: 's1' });
    await insertMem(sql, { user_id: u, topic: 'gym membership yoga', truth: 'Gym plan includes yoga', session: 's2' });

    const ctx = await buildContext(sql, { user_id: u, query: 'yoga', hybrid: false });

    expect(ctx.text.length).toBeGreaterThan(0);
    expect(ctx.stats.pool).toBeGreaterThan(0);
    expect(ctx.sessions.length).toBeGreaterThan(0);
    expect(ctx.sessions[0]!.memory_ids.length).toBeGreaterThan(0);
    expect(ctx.truncated).toBe(false);
  });

  test('an empty block (not an exception) when there are no recall results', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, topic: 'completely unrelated content', session: 's1' });

    const ctx = await buildContext(sql, { user_id: u, query: 'zzzznonexistentquery', hybrid: false });
    expect(ctx.text).toBe('');
    expect(ctx.sessions).toEqual([]);
    expect(ctx.stats.pool).toBe(0);
  });

  test('include_meta defaults to false — measurement showed no gain, so it is not included by default', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, {
      user_id: u, topic: 'travel plan to Tokyo', truth: 'Trip in May', session: 's1',
      meta: { entities: ['Tokyo'], sentiment: 'positive' },
    });

    const def = await buildContext(sql, { user_id: u, query: 'Tokyo', hybrid: false });
    const on = await buildContext(sql, { user_id: u, query: 'Tokyo', hybrid: false, include_meta: true });
    expect(def.text).not.toBe(on.text);
  });

  test('max_chars: past the limit, drops the later (less relevant) sessions first and marks truncated', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    for (let i = 0; i < 6; i++) {
      await insertMem(sql, {
        user_id: u, session: `s${i}`,
        topic: `project alpha status update ${i}`,
        truth: `Detail ${i}: ` + 'lorem ipsum dolor sit amet '.repeat(40),
      });
    }
    const full = await buildContext(sql, { user_id: u, query: 'project alpha', hybrid: false });
    const cut = await buildContext(sql, { user_id: u, query: 'project alpha', hybrid: false, max_chars: 400 });

    expect(full.truncated).toBe(false);
    expect(cut.truncated).toBe(true);
    expect(cut.sessions.length).toBeLessThan(full.sessions.length);
    expect(cut.stats.chars).toBeLessThan(full.stats.chars);
  });

  test('flat mode: recall order as is, without session grouping', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, topic: 'budget report q1', session: 's1' });
    await insertMem(sql, { user_id: u, topic: 'budget report q2', session: 's2' });

    const ctx = await buildContext(sql, { user_id: u, query: 'budget report', hybrid: false, mode: 'flat', limit: 5 });
    expect(ctx.text.length).toBeGreaterThan(0);
    expect(ctx.sessions.every((s) => s.memory_ids.length === 1)).toBe(true);
  });

  test('time expressions are resolved to absolute dates and carried in the block', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    // FTS uses AND, so every query word must appear in the text to be recalled.
    await insertMem(sql, {
      user_id: u, session: 's1',
      topic: 'dentist appointment two weeks ago',
      truth: 'Went to the dentist two weeks ago for a checkup',
    });

    const ctx = await buildContext(sql, {
      user_id: u, query: 'dentist two weeks ago',
      question_date: '2023/04/15 (Sat) 10:00', hybrid: false,
    });
    expect(ctx.anchors.length).toBeGreaterThan(0);
    expect(ctx.anchors[0]!.iso).toBe('2023-04-01');
    expect(ctx.text).toContain('Resolved Temporal Anchors');
    expect(ctx.text).toContain('2023-04-01');
  });

  // MCP (memory.brief) does not inject an embedder — if the default does not follow whether an embedder exists, the consumer dies silently.
  test('calling without an embedder does not crash (works FTS-only)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, topic: 'quarterly planning meeting', truth: 'Planning for Q3', session: 's1' });

    const ctx = await buildContext(sql, { user_id: u, query: 'quarterly planning' });
    expect(ctx.text.length).toBeGreaterThan(0);
    expect(ctx.stats.pool).toBeGreaterThan(0);
  });

  test('recency_rank: recency rank in the session header (on by default — English notation, knowledge-update +5.5pp)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const day = 86400000;
    const base = now() - 30 * day;
    await insertMem(sql, { user_id: u, session: 'old', ts: base,          topic: 'race personal best record', truth: 'PB was 27:12' });
    await insertMem(sql, { user_id: u, session: 'new', ts: base + 20*day, topic: 'race personal best record', truth: 'PB improved to 25:50' });

    const on = await buildContext(sql, { user_id: u, query: 'personal best record', hybrid: false });
    expect(on.text).toContain('recency 1/');
    const newestLine = on.text.split('\n').find(l => l.includes('recency 1/'))!;
    expect(newestLine).toContain(new Date(base + 20*day).toISOString().slice(0, 10));

    const off = await buildContext(sql, { user_id: u, query: 'personal best record', hybrid: false, recency_rank: false });
    expect(off.text).not.toContain('recency ');
  });

  test('does not resolve when resolve_time=false', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, topic: 'dentist appointment', session: 's1' });

    const ctx = await buildContext(sql, {
      user_id: u, query: 'two weeks ago dentist', question_date: '2023/04/15 (Sat) 10:00',
      resolve_time: false, hybrid: false,
    });
    expect(ctx.anchors).toEqual([]);
    expect(ctx.text).not.toContain('Resolved Temporal Anchors');
  });
});

// Mixing notation in a language different from the corpus is itself a confound.
describe('meta_lang — notation language follows the corpus', () => {
  test('a Korean corpus gets Korean notation (auto)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const day = 86400000, base = now() - 30 * day;
    await insertMem(sql, { user_id: u, session: 'a', ts: base,           topic: '달리기 개인 기록', truth: '개인 최고 기록은 27분 12초였다' });
    await insertMem(sql, { user_id: u, session: 'b', ts: base + 20*day,  topic: '달리기 개인 기록', truth: '개인 최고 기록을 25분 50초로 단축했다' });

    const ctx = await buildContext(sql, { user_id: u, query: '달리기 개인 기록', hybrid: false });
    expect(ctx.text).toContain('최신순 1/');
    expect(ctx.text).not.toContain('recency ');
  });

  test('an English corpus gets English notation (auto)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const day = 86400000, base = now() - 30 * day;
    await insertMem(sql, { user_id: u, session: 'a', ts: base,          topic: 'running personal record', truth: 'PB was 27:12' });
    await insertMem(sql, { user_id: u, session: 'b', ts: base + 20*day, topic: 'running personal record', truth: 'PB improved to 25:50' });

    const ctx = await buildContext(sql, { user_id: u, query: 'running personal record', hybrid: false });
    expect(ctx.text).toContain('recency 1/');
    expect(ctx.text).not.toContain('최신순');
  });

  test('an explicit setting overrides the estimate', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, session: 'a', topic: 'running personal record', truth: 'PB was 27:12' });
    const ctx = await buildContext(sql, { user_id: u, query: 'running personal record', hybrid: false, meta_lang: 'ko' });
    expect(ctx.text).toContain('최신순');
  });
});

describe('resolveTemporalAnchors — promoted pure function', () => {
  const qd = '2023/04/15 (Sat) 10:00';
  test('resolves relative expressions', () => {
    expect(resolveTemporalAnchors('two weeks ago', qd)[0]!.iso).toBe('2023-04-01');
    expect(resolveTemporalAnchors('yesterday', qd)[0]!.iso).toBe('2023-04-14');
    expect(resolveTemporalAnchors('3 days ago', qd)[0]!.iso).toBe('2023-04-12');
  });
  test('an empty array when there is no question time (does not guess)', () => {
    expect(resolveTemporalAnchors('two weeks ago', undefined)).toEqual([]);
  });
})

describe('multiMatchSlice — gathering scattered items', () => {
  const filler = 'x'.repeat(4000);
  const raw = `I raised $5,000 at the bike-a-thon. ${filler} Then a charity walk raised $250. ${filler} The bake sale brought in $600 more.`;
  const q = 'How much money did I raise in total for charity?';

  test('relevantSlice, which sees only the first match, misses the later amounts', () => {
    const got = relevantSlice(raw, q, 3000);
    expect(got).toContain('$5,000');
    expect(got).not.toContain('$600');
  });

  test('multiMatchSlice includes all three scattered items', () => {
    const got = multiMatchSlice(raw, q, 6000, 900);
    expect(got).toContain('$5,000');
    expect(got).toContain('$250');
    expect(got).toContain('$600');
    expect(got.length).toBeLessThan(raw.length);
  });

  test('leaves […] where text is omitted (so the model does not misread it as "everything")', () => {
    const got = multiMatchSlice(raw, q, 6000, 900);
    expect(got).toContain('…');
  });

  test('keeps the spans in document order (preserves time order)', () => {
    const got = multiMatchSlice(raw, q, 6000, 900);
    expect(got.indexOf('$5,000')).toBeLessThan(got.indexOf('$250'));
    expect(got.indexOf('$250')).toBeLessThan(got.indexOf('$600'));
  });

  test('the raw text unchanged when it fits the budget', () => {
    expect(multiMatchSlice('short text about money', 'money', 6000)).toBe('short text about money');
  });

  test('falls back to relevantSlice when nothing matches', () => {
    const got = multiMatchSlice('y'.repeat(9000), 'zebra quantum', 3000);
    expect(got.length).toBeLessThanOrEqual(3100);
  });

  test('sliceForMode dispatches by mode', () => {
    expect(sliceForMode(raw, q, 'raw-full')).toBe(raw);
    const multi = sliceForMode(raw, q, 'multi');
    expect(multi).toContain('$600');
    const win = sliceForMode(raw, q, 'window');
    expect(win).not.toContain('$600');
  });
});
;

// A fact row has NULL raw_dialogue and compiled_truth and its full text is in topic_summary — it must be labeled fact: so the reader does not misread it as a short label.
describe('buildContext unit — fact layer', () => {
  async function seedBoth(sql: DB, u: string) {
    const { remember, compress } = await import('../src/memory.ts');
    const { registerLLMProvider, unregisterLLMProvider } = await import('../src/llm-provider.ts');
    registerLLMProvider({
      name: 'p-ctx', capabilities: ['chat', 'json'],
      defaultBaseUrl: 'https://example.invalid/v1',
      async chat() {
        return { content: JSON.stringify({ facts: [{ speaker: 'user', text: 'The user practiced yoga for 30 minutes on Tuesday.' }] }), citedUrls: [] };
      },
    });
    try {
      await remember(sql, 'I practiced yoga for 30 minutes on Tuesday at the studio downtown.',
        { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
      await compress(sql, {
        user_id: u, extract_facts: true,
        fact_extractor: { provider: 'p-ctx', model: 'm', config: { apiKey: 'k' } },
      });
    } finally { unregisterLLMProvider('p-ctx'); }
  }

  test('with unit="fact" the facts go into the block labeled `fact:`', async () => {
    const sql = await openTestDb();
    const u = 'u-ctx-fact';
    await seedBoth(sql, u);
    const ctx = await buildContext(sql, { user_id: u, query: 'yoga', hybrid: false, unit: 'fact' });
    expect(ctx.text).toContain('practiced yoga');
    expect(ctx.text).toContain('fact:');
    expect(ctx.text).not.toContain('raw:');
  });

  test('passage when unspecified — existing behavior unchanged (zero regression)', async () => {
    const sql = await openTestDb();
    const u = 'u-ctx-pass';
    await seedBoth(sql, u);
    const ctx = await buildContext(sql, { user_id: u, query: 'yoga', hybrid: false });
    expect(ctx.text).toContain('topic:');
    expect(ctx.text).toContain('studio downtown');
  });
});

describe('question date forms', () => {
  test('D5: ISO dates resolve relative times like the slash form does', () => {
    const want = [{ expression: 'yesterday', iso: '2023-04-14' }];
    for (const qd of ['2023/04/15 (Sat) 10:00', '2023/04/15', '2023-04-15', '2023-04-15T10:00', '2023-04-15T10:00:00Z', '2023-04-15T10:00:00.250+00:00']) {
      expect(resolveTemporalAnchors('what did I do yesterday', qd), qd).toEqual(want);
    }
    expect(resolveTemporalAnchors('what did I do yesterday', '2023-04-15T01:00:00+09:00')).toEqual([{ expression: 'yesterday', iso: '2023-04-13' }]);
    expect(resolveTemporalAnchors('what did I do yesterday', 'last spring')).toEqual([]);
  });
});
