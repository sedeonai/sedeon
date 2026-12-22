import { describe, test, expect, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { remember, compress, recall } from '../src/memory.ts';
import { parseOccurred, parseFacts } from '../src/fact-extract.ts';
import { registerLLMProvider, unregisterLLMProvider, type LLMProvider } from '../src/llm-provider.ts';

afterAll(async () => { await closeTestDb(); });

const D = (s: string): number => Date.parse(s);

describe('parseOccurred — leave it empty when unknown', () => {
  test('accepts year, year-month and full date, and normalizes to the start of the range', () => {
    expect(parseOccurred('2024-03-15')).toBe(D('2024-03-15T00:00:00Z'));
    expect(parseOccurred('2024-03')).toBe(D('2024-03-01T00:00:00Z'));
    expect(parseOccurred('2024')).toBe(D('2024-01-01T00:00:00Z'));
    expect(parseOccurred('2024-03-15T09:30:00Z')).toBe(D('2024-03-15T09:30:00Z'));
  });

  test('unreadable input gives undefined — no guessing', () => {
    for (const v of ['last month', '', '   ', 'unknown', null, undefined, 42, {}]) {
      expect(parseOccurred(v)).toBeUndefined();
    }
  });

  test("a date-time without a zone is read in the server's zone, as the memory system was measured", async () => {
    const proc = Bun.spawn(['bun', '-e', "import { parseOccurred } from './src/fact-extract.ts'; console.log(JSON.stringify([parseOccurred('2024-03-15T09:30'), parseOccurred('2024-03-15T09:30:00+09:00')]))"], {
      cwd: process.cwd(), env: { ...process.env, TZ: 'Asia/Seoul' }, stdout: 'pipe', stderr: 'pipe',
    });
    const out = (await new Response(proc.stdout).text()).trim();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(out)).toEqual([D('2024-03-15T00:30:00Z'), D('2024-03-15T00:30:00Z')]);
  });

  test('a year outside the range of human conversation is treated as a hallucination', () => {
    expect(parseOccurred('0024-03-15')).toBeUndefined();
    expect(parseOccurred('9999-01-01')).toBeUndefined();
  });
});

describe('parseFacts — carries the event time onto the fact', () => {
  test('carries occurred when present; the field is absent otherwise', () => {
    const out = parseFacts(JSON.stringify({ facts: [
      { speaker: 'user', text: '지난달 계약했다', occurred: '2024-02' },
      { speaker: 'assistant', text: '추천했다' },
    ] }));
    expect(out[0]!.occurred_start).toBe(D('2024-02-01T00:00:00Z'));
    expect(out[1]!.occurred_start).toBeUndefined();
  });

  test('drops the range when the end precedes the start (a wrong range is worse than none)', () => {
    const out = parseFacts(JSON.stringify({ facts: [
      { speaker: 'user', text: '여행', occurred: '2024-05-10', occurred_end: '2024-05-03' },
    ] }));
    expect(out[0]!.occurred_start).toBe(D('2024-05-10T00:00:00Z'));
    expect(out[0]!.occurred_end).toBeUndefined();
  });

  test('keeps a valid range', () => {
    const out = parseFacts(JSON.stringify({ facts: [
      { speaker: 'user', text: '여행', occurred: '2024-05-03', occurred_end: '2024-05-09' },
    ] }));
    expect(out[0]!.occurred_end).toBe(D('2024-05-09T00:00:00Z'));
  });
});

describe('storage and recall — lives apart from the utterance time', () => {
  test('compress stores the event time and recall returns it unchanged', async () => {
    const sql = await openTestDb();
    const U = 'occurred-user';
    const provider: LLMProvider = {
      name: 'p-occ', capabilities: ['chat', 'json'],
      async chat() {
        return { content: JSON.stringify({ facts: [
          { speaker: 'user', text: 'The user signed the lease.', occurred: '2024-02-14' },
          { speaker: 'user', text: 'The user likes tea.' },
        ] }), model: 'm' };
      },
    } as unknown as LLMProvider;
    registerLLMProvider(provider);
    try {
      const said = D('2024-03-10T00:00:00Z');
      await remember(sql, 'I signed the lease last month, by the way I like tea.', {
        user_id: U, agent_id: 'a', session_id: 's1', kind: 'utterance', ts: said,
      });
      await compress(sql, {
        user_id: U, extract_facts: true,
        fact_extractor: { provider: 'p-occ', model: 'm', config: { apiKey: 'k' } },
      });

      // websearch_to_tsquery is AND, so searching 'lease tea' at once finds nothing — recall them separately.
      const [lease] = await recall(sql, { user_id: U, query: 'lease', limit: 10, unit: 'fact' });
      const [tea] = await recall(sql, { user_id: U, query: 'tea', limit: 10, unit: 'fact' });
      expect(lease).toBeDefined(); expect(tea).toBeDefined();

      expect(lease!.occurred_start).toBe(D('2024-02-14T00:00:00Z'));
      expect(lease!.valid_at).toBe(said);
      // a fact with no event date is null (it is not filled from the utterance time)
      expect(tea!.occurred_start).toBeNull();
      expect(tea!.valid_at).toBe(said);
    } finally { unregisterLLMProvider('p-occ'); }
  });
});
