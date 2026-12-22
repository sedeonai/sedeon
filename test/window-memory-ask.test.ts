import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { memoryAsk } from '../src/memory-ask.ts';
import { registerLLMProvider, unregisterLLMProvider, type LLMMessage, type LLMToolCall } from '../src/llm-provider.ts';

afterAll(async () => { await closeTestDb(); });

const T0 = Date.UTC(2026, 9, 1, 9, 0, 0);

async function row(sql: DB, u: string, o: { text: string; unit?: 'passage' | 'fact'; parent?: string; at?: number; occurred?: number; context?: string }): Promise<string> {
  const id = ulid();
  const at = o.at ?? T0;
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, parent_id, content_hash, source_event_ids,
                          storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind, occurred_start)
    VALUES (${id}, ${u}, ${u}, 'agent:w', 'episodic', 'session', ${o.unit === 'fact' ? o.text : o.text.slice(0, 40)}, ${o.unit === 'fact' ? null : o.text},
            ${o.context ?? null}, ${o.parent ?? null}, ${contentHash(id)}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${at}, ${at}, ${at},
            ${o.unit ?? 'passage'}, 'fact', ${o.occurred ?? null})`;
  return id;
}

function scripted(name: string, calls: LLMToolCall[]) {
  const seen: LLMMessage[][] = [];
  const judge: string[] = [];
  registerLLMProvider({ name, capabilities: ['chat', 'tool_calling', 'json'], defaultBaseUrl: 'https://example.invalid/v1',
    async chat(o) {
      if (!o.messages) { judge.push(String((o as { user?: string }).user ?? '')); return { content: '{"verdict":"yes","confidence":0.9,"missing":""}', citedUrls: [] }; }
      seen.push(o.messages);
      const first = !o.messages.some(m => m.role === 'tool');
      return first && calls.length ? { content: '', citedUrls: [], toolCalls: calls } : { content: 'ok', citedUrls: [], toolCalls: [] };
    } });
  return {
    judge,
    firstPrompt: (): string => (seen[0] ?? []).map(m => String(m.content ?? '')).join('\n'),
    toolResult: (id: string): string => seen.flat().filter(m => m.role === 'tool' && (m as { tool_call_id?: string }).tool_call_id === id).map(m => String(m.content ?? '')).join('\n'),
    stop: () => unregisterLLMProvider(name),
  };
}
const CFG = (provider: string) => ({ provider, model: 'm', config: { apiKey: 'k' } });

describe('say so when truncating', () => {
  test('expand_context — raw text over 4,000 chars ends with a marker and a way to read the rest', async () => {
    const sql = await openTestDb();
    const U = `org:wma-exp-${Date.now()}`;
    const long = `Northwind salary band discussion. ${'detail '.repeat(700)}TAILMARK the band is 9 to 11 thousand.`;
    expect(long.length).toBeGreaterThan(4000);
    const p = await row(sql, U, { text: long, context: 's1' });
    await row(sql, U, { text: 'Northwind salary band is 9 to 11 thousand', unit: 'fact', parent: p });
    const fr = scripted('wma-exp', [{ id: 'e1', function: { name: 'expand_context', arguments: JSON.stringify({ ref: 'f1', before: 0, after: 0 }) } }]);
    try {
      await memoryAsk(sql, { user_id: U, org_id: U, question: 'Northwind salary band', reader_kind: 'facts', fact_chunk_chars: 0 }, CFG('wma-exp'));
      const ex = fr.toolResult('e1');
      expect(ex).toContain('THE PASSAGE THIS FACT CAME FROM');
      expect(ex).not.toContain('TAILMARK');
      expect(ex).toMatch(new RegExp(`… \\[\\+${long.length - 4000} chars — the passage continues; search_memories returns whole sessions\\]`));
    } finally { fr.stop(); }
  });

  test('grounds-check judge input — over 24,000 chars a marker is added', async () => {
    const sql = await openTestDb();
    const U = `org:wma-judge-${Date.now()}`;
    const big = `Northwind salary band record. ${'x'.repeat(23_900)}`;
    const p = await row(sql, U, { text: big, context: 's1' });
    await row(sql, U, { text: 'Northwind salary band is 9 to 11 thousand', unit: 'fact', parent: p });
    const fr = scripted('wma-judge', []);
    try {
      await memoryAsk(sql, { user_id: U, org_id: U, question: 'Northwind salary band', reader_kind: 'facts', fact_chunk_chars: 24_000, evidence_check: true }, CFG('wma-judge'));
      expect(fr.judge.length).toBeGreaterThan(0);
      expect(fr.judge[0]!).toMatch(/… \[\+\d+ chars — the rest of the stored facts were not shown to this check\]/);
    } finally { fr.stop(); }
  });
});

describe('folded · missing · chosen', () => {
  test('Korean facts do not fold into numbers · true duplicates are folded and the count is reported', async () => {
    const sql = await openTestDb();
    const U = `org:wma-ko-${Date.now()}`;
    await row(sql, U, { text: '회의 결정: 3시에 시작한다', unit: 'fact', at: T0 });
    await row(sql, U, { text: '회의 결정: 예산은 3억이다', unit: 'fact', at: T0 + 1000 });
    await row(sql, U, { text: '회의 결정: 예산은 3억이다', unit: 'fact', at: T0 + 2000 });
    const fr = scripted('wma-ko', []);
    try {
      await memoryAsk(sql, { user_id: U, org_id: U, question: '회의 결정', reader_kind: 'facts', fact_chunk_chars: 0, fact_grouped: false }, CFG('wma-ko'));
      const prompt = fr.firstPrompt();
      expect(prompt).toContain('3시에 시작한다');
      expect(prompt).toContain('예산은 3억이다');
      expect(prompt).toMatch(/2 stored fact\(s\) for "회의 결정" \(1 duplicate folded\), oldest first/);
    } finally { fr.stop(); }
  });

  test('when facts exist but do not match, it says "did not match", not "never extracted"', async () => {
    const sql = await openTestDb();
    const U = `org:wma-none-${Date.now()}`;
    await row(sql, U, { text: 'alpha beta gamma happened', unit: 'fact' });
    const fr = scripted('wma-none', []);
    try {
      await memoryAsk(sql, { user_id: U, org_id: U, question: 'zzzq qqqz', reader_kind: 'facts', fact_chunk_chars: 0 }, CFG('wma-none'));
      expect(fr.firstPrompt()).toContain('No stored facts matched this question');
      expect(fr.firstPrompt()).not.toContain('No facts have been extracted');
    } finally { fr.stop(); }
  });

  test('timeline — when giving only the earliest n, it says how many in total', async () => {
    const sql = await openTestDb();
    const U = `org:wma-tl-${Date.now()}`;
    for (let i = 0; i < 5; i++) {
      await row(sql, U, { text: `sprint deadline milestone ${i} was set`, unit: 'fact', occurred: Date.UTC(2026, 0, 1 + i) });
    }
    const fr = scripted('wma-tl', [{ id: 't1', function: { name: 'timeline', arguments: JSON.stringify({ query: 'sprint deadline milestone', limit: 2 }) } }]);
    try {
      await memoryAsk(sql, { user_id: U, org_id: U, question: 'sprint deadline milestone', reader_kind: 'facts', fact_chunk_chars: 0, calc_tools: true }, CFG('wma-tl'));
      const t = fr.toolResult('t1');
      expect(t).toMatch(/^earliest 2 of 5 dated fact\(s\) for "sprint deadline milestone" — 3 later one\(s\) not shown; raise limit \(max 40\) to see them \(taken from the 5 best-matching facts\):/);
      expect(t).toContain('2026-01-01');
      expect(t).toContain('2026-01-02');
      expect(t).not.toContain('2026-01-05');
    } finally { fr.stop(); }
  });
});
