import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { remember, compress, recall } from '../src/memory.ts';
import { makeCompressor, validateAndNormalize, type CompressOutput } from '../src/compressor.ts';

afterAll(async () => { await closeTestDb(); });

describe('compressor — model output', () => {
  test("'raw' is kept though the prompt does not offer it, as measured; an unknown level falls back to session", () => {
    expect(validateAndNormalize({ topic_summary: 's', tmt_level: 'raw' }).tmt_level).toBe('raw');
    expect(validateAndNormalize({ topic_summary: 's', tmt_level: 'bogus' }).tmt_level).toBe('session');
    expect(validateAndNormalize({ topic_summary: 's', tmt_level: 'daily' }).tmt_level).toBe('daily');
  });
});

describe('compressor — stub provider', () => {
  test('stub returns deterministic output for same input', async () => {
    const c = makeCompressor({ kind: 'stub' });
    const out1 = await c.compress({
      events: [
        { id: 'e1', kind: 'utterance', content: 'hello world', ts: 1700000000000 },
      ],
    });
    const out2 = await c.compress({
      events: [
        { id: 'e1', kind: 'utterance', content: 'hello world', ts: 1700000000000 },
      ],
    });
    expect(out1).toEqual(out2);
    expect(out1.topic_summary).toBe('hello world');
    expect(out1.type).toBe('episodic');
    expect(out1.tmt_level).toBe('session');
    expect(out1.meta.confidence).toBe(0.5);
    expect(out1.meta.causality).toEqual(['e1']);
  });

  test('stub uses first utterance over non-utterance', async () => {
    const c = makeCompressor({ kind: 'stub' });
    const out = await c.compress({
      events: [
        { id: 'e1', kind: 'tool_call', content: 'fetch_x', ts: 1 },
        { id: 'e2', kind: 'utterance', content: 'real topic', ts: 2 },
      ],
    });
    expect(out.topic_summary).toBe('real topic');
    expect(out.meta.causality).toEqual(['e1', 'e2']);
  });

  test('stub caps topic at 80 chars', async () => {
    const c = makeCompressor({ kind: 'stub' });
    const long = 'x'.repeat(200);
    const out = await c.compress({
      events: [{ id: 'e1', kind: 'utterance', content: long, ts: 1 }],
    });
    expect(out.topic_summary.length).toBe(80);
  });
});

describe('compress() — llm flag wiring', () => {
  test('llm=false (default) keeps stage-1 deterministic behavior', async () => {
    const sql = await openTestDb();
    await remember(sql, 'hello there', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const res = await compress(sql, { user_id: 'alice' });
    expect(res.memories_created).toBe(1);

    const rows = await sql<Array<{ type: string; tmt_level: string; meta_json: unknown }>>`
      SELECT type, tmt_level, meta_json FROM memories
    `;
    expect(rows[0]!.type).toBe('episodic');
    expect(rows[0]!.tmt_level).toBe('session');
    expect(rows[0]!.meta_json).toBeNull();
  });

  test('llm=true with stub writes 5 meta keys + LLM-decided type/tmt_level', async () => {
    const sql = await openTestDb();
    await remember(sql, '내일 오후 3시 김철수와 미팅',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    const compressor = makeCompressor({ kind: 'stub' });
    const res = await compress(sql, {
      user_id: 'alice', llm: true, compressor,
    });
    expect(res.memories_created).toBe(1);

    const rows = await sql<Array<{
      type: string; tmt_level: string; compiled_truth: string | null;
      meta_json: CompressOutput['meta'] | null;
    }>>`
      SELECT type, tmt_level, compiled_truth, meta_json FROM memories
    `;
    expect(rows[0]!.type).toBe('episodic');
    expect(rows[0]!.tmt_level).toBe('session');
    expect(rows[0]!.meta_json).not.toBeNull();

    const meta = rows[0]!.meta_json!;
    expect(meta).toHaveProperty('location');
    expect(meta).toHaveProperty('intent');
    expect(meta).toHaveProperty('causality');
    expect(meta).toHaveProperty('future');
    expect(meta).toHaveProperty('confidence');
    expect(typeof meta.confidence).toBe('number');
    expect(Array.isArray(meta.causality)).toBe(true);
  });

  test('llm=true without compressor throws clear error', async () => {
    const sql = await openTestDb();
    await remember(sql, 'x', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect(compress(sql, { user_id: 'alice', llm: true })).rejects.toThrow(/compressor/);
  });

  test('llm output is recallable via recall (tsvector still works)', async () => {
    const sql = await openTestDb();
    await remember(sql, 'temperature is 22 degrees',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    const compressor = makeCompressor({ kind: 'stub' });
    await compress(sql, { user_id: 'alice', llm: true, compressor });

    const hits = await recall(sql, { user_id: 'alice', query: 'temperature' });
    expect(hits.length).toBe(1);
    expect(hits[0]!.topic_summary).toContain('temperature');
  });

  test('two sessions with llm=true → two memories, both with meta', async () => {
    const sql = await openTestDb();
    await remember(sql, 'first session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await remember(sql, 'second session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's2' });
    const compressor = makeCompressor({ kind: 'stub' });
    const res = await compress(sql, { user_id: 'alice', llm: true, compressor });
    expect(res.memories_created).toBe(2);

    const rows = await sql<Array<{ meta_json: unknown }>>`
      SELECT meta_json FROM memories ORDER BY topic_summary
    `;
    expect(rows.length).toBe(2);
    expect(rows[0]!.meta_json).not.toBeNull();
    expect(rows[1]!.meta_json).not.toBeNull();
  });
});

describe('compressor — output validation', () => {
  test('factory accepts kind option', () => {
    const stubC = makeCompressor({ kind: 'stub' });
    expect(stubC.kind).toBe('stub');
    expect(stubC.model).toBe('stub-deterministic');
  });

  test('unknown kind throws', () => {
    // @ts-expect-error — deliberately invalid kind
    expect(() => makeCompressor({ kind: 'unknown' })).toThrow(/unknown/);
  });
});
