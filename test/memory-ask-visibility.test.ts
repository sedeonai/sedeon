// Everything a reader receives must pass the same gate as recall and grep — tool results are checked per tool (if one tool is blocked but another returns the same body, the whole context cannot tell).
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { memoryAsk } from '../src/memory-ask.ts';
import { setMemoryPerm, grantAgentResource } from '../src/perms.ts';
import { registerLLMProvider, unregisterLLMProvider, type LLMMessage, type LLMToolCall } from '../src/llm-provider.ts';

afterAll(async () => { await closeTestDb(); });

const ME = 'agent:contractor', HR = 'agent:hr';
const T0 = Date.UTC(2026, 9, 1, 9, 0, 0);

async function row(sql: DB, u: string, o: { text: string; topic?: string; context?: string; at: number; unit?: 'passage' | 'fact'; parent?: string; meta?: Record<string, unknown> }): Promise<string> {
  const id = ulid();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, parent_id, content_hash, source_event_ids,
                          storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind, meta_json)
    VALUES (${id}, ${u}, ${u}, 'agent:w', 'episodic', 'session', ${o.topic ?? o.text.slice(0, 40)}, ${o.unit === 'fact' ? null : o.text}, ${o.context ?? null}, ${o.parent ?? null},
            ${contentHash(id)}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${o.at}, ${o.at}, ${o.at}, ${o.unit ?? 'passage'}, 'fact', ${o.meta ? sql.json(o.meta as never) : null})`;
  return id;
}

function scriptedProvider(name: string, calls: LLMToolCall[]) {
  const seen: LLMMessage[][] = [];
  registerLLMProvider({ name, capabilities: ['chat', 'tool_calling'], defaultBaseUrl: 'https://example.invalid/v1',
    async chat(o) {
      // Each reader calls in a different shape — agentic and facts use messages, single-shot uses system and user strings.
      seen.push(o.messages ?? [{ role: 'system', content: String((o as { system?: string }).system ?? '') }, { role: 'user', content: String((o as { user?: string }).user ?? '') }]);
      const first = !(o.messages ?? []).some(m => m.role === 'tool');
      return first && calls.length ? { content: '', citedUrls: [], toolCalls: calls } : { content: 'ok', citedUrls: [], toolCalls: [] };
    } });
  const toolResult = (id: string): string => seen.flat().filter(m => m.role === 'tool' && (m as { tool_call_id?: string }).tool_call_id === id)
    .map(m => String(m.content ?? '')).join('\n');
  const firstPrompt = (): string => (seen[0] ?? []).map(m => String(m.content ?? '')).join('\n');
  return { seen, toolResult, firstPrompt, stop: () => unregisterLLMProvider(name) };
}
const CFG = (provider: string) => ({ provider, model: 'm', config: { apiKey: 'k' } });

describe('memory.ask — gate on what the reader sees', () => {
  test('agentic (per tool) and single-shot (first context) — a confidential passage does not reach a viewer without clearance', async () => {
    const sql = await openTestDb();
    const U = `org:ask-vis-a-${Date.now()}`;
    await row(sql, U, { text: 'NWPASS Northwind board meeting fixed the price at 29 billion won.', context: 's-conf', at: T0, meta: { confidential: true } });
    await row(sql, U, { text: 'NWOPEN Northwind board meeting notes are public.', context: 's-open', at: T0 + 1000 });
    for (const [who, sees] of [[ME, false], [HR, true]] as const) {
      const ag = scriptedProvider('vis-agentic', [
        { id: 't1', function: { name: 'search_memories', arguments: JSON.stringify({ query: 'Northwind board meeting' }) } },
        { id: 't2', function: { name: 'grep_memories', arguments: JSON.stringify({ pattern: 'board meeting' }) } }]);
      try {
        await memoryAsk(sql, { user_id: U, org_id: U, question: 'What did the Northwind board meeting decide?', viewer_agent_id: who, sees_confidential: sees, reader_kind: 'agentic' }, CFG('vis-agentic'));
        for (const id of ['t1', 't2']) {
          const r = ag.toolResult(id);
          expect(r.includes('NWOPEN'), `${who} ${id}: the public passage is delivered (so the test is not vacuous)`).toBe(true);
          expect(r.includes('NWPASS'), `${who} ${id}: confidential passage`).toBe(sees);
        }
      } finally { ag.stop(); }
      const ss = scriptedProvider('vis-single', []);
      try {
        await memoryAsk(sql, { user_id: U, org_id: U, question: 'Northwind board meeting', viewer_agent_id: who, sees_confidential: sees, reader_kind: 'single-shot' }, CFG('vis-single'));
        expect(ss.firstPrompt().includes('NWOPEN'), `${who} single-shot: public`).toBe(true);
        expect(ss.firstPrompt().includes('NWPASS'), `${who} single-shot: confidential`).toBe(sees);
      } finally { ss.stop(); }
    }
  }, 60_000);

  test('facts reader — the raw-text chunk and expand_context hide raw text from a restricted source and confidential neighbours; with access they are visible and a read is recorded', async () => {
    const sql = await openTestDb();
    const U = `org:ask-vis-f-${Date.now()}`;
    const open = await row(sql, U, { text: 'NWOPEN the earlier meeting was public.', context: 's1', at: T0 - 60_000 });
    const restricted = await row(sql, U, { text: 'NWSAL the Northwind salary band is 9 to 11 thousand.', context: 's2', at: T0 });
    const conf = await row(sql, U, { text: 'NWCONF the later meeting fixed the acquisition price.', context: 's3', at: T0 + 60_000, meta: { confidential: true } });
    await setMemoryPerm(sql, { memory_id: restricted, contributor_agents: [], source_resources: ['gdoc:salary'] });
    // A fact does not inherit the restriction of its raw text and is visible to everyone — it must be blocked where it leads to the raw text.
    await row(sql, U, { text: 'Northwind salary band is 9 to 11 thousand', topic: 'Northwind salary band is 9 to 11 thousand', unit: 'fact', parent: restricted, at: T0 });
    await grantAgentResource(sql, { agent_id: HR, resource_id: 'gdoc:salary', actor: U });
    // A fact marked confidential — measures how the fact-layer search passes on the clearance (kept unrelated to the question: f1 must be the fact above).
    await row(sql, U, { text: 'NWFACTC acquisition reserve is 5 billion', topic: 'NWFACTC acquisition reserve is 5 billion', unit: 'fact', at: T0 + 1000, meta: { confidential: true } });
    const cases: Array<[string, boolean, { chunk: boolean; anchor: boolean; open: boolean; conf: boolean }]> = [
      [ME, false, { chunk: false, anchor: false, open: false, conf: false }],   // without access to the anchor raw text the answer is "none" (neighbours are not given either)
      [HR, false, { chunk: true, anchor: true, open: true, conf: false }],
      [HR, true, { chunk: true, anchor: true, open: true, conf: true }],
    ];
    for (const [who, sees, want] of cases) {
      const before = Number((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM resource_reads WHERE agent_id = ${who} AND memory_id = ${restricted} AND site = 'ask'`)[0]!.n);
      const fr = scriptedProvider('vis-facts', [
        { id: 'e1', function: { name: 'expand_context', arguments: JSON.stringify({ ref: 'f1', before: 1, after: 1 }) } },
        { id: 's1', function: { name: 'search_facts', arguments: JSON.stringify({ query: 'acquisition reserve' }) } },
        { id: 'm1', function: { name: 'search_memories', arguments: JSON.stringify({ query: 'later meeting acquisition price' }) } }]);
      try {
        await memoryAsk(sql, { user_id: U, org_id: U, question: 'Northwind salary band', viewer_agent_id: who, sees_confidential: sees,
          reader_kind: 'facts', fact_chunk_chars: 20_000 }, CFG('vis-facts'));
        const label = `${who}${sees ? '+등급' : ''}`;
        expect(fr.firstPrompt().includes('salary band is 9 to 11'), `${label}: the fact is visible (precondition)`).toBe(true);
        expect(fr.firstPrompt().includes('NWSAL'), `${label}: restricted raw text in the raw-text chunk`).toBe(want.chunk);
        const ex = fr.toolResult('e1');
        expect(ex.length, `${label}: expand_context ran`).toBeGreaterThan(0);
        expect(ex.includes('NWSAL'), `${label}: expand anchor raw text`).toBe(want.anchor);
        if (!want.anchor) expect(ex, label).toContain('source passage not found');
        expect(ex.includes('NWOPEN'), `${label}: public neighbour`).toBe(want.open);
        expect(ex.includes('NWCONF'), `${label}: confidential neighbour`).toBe(want.conf);
        expect(fr.toolResult('s1').length, `${label}: search_facts ran`).toBeGreaterThan(0);
        expect(fr.toolResult('s1').includes('NWFACTC'), `${label}: confidential fact from search_facts`).toBe(sees);
        expect(fr.toolResult('m1').length, `${label}: the raw-text escape hatch ran`).toBeGreaterThan(0);
        expect(fr.toolResult('m1').includes('NWCONF'), `${label}: confidential raw text from the raw-text escape hatch`).toBe(sees);
      } finally { fr.stop(); }
      // First context (seed_sessions) — the chunk is turned off so it does not mix with the raw-text chunk
      const sd = scriptedProvider('vis-seed', []);
      try {
        await memoryAsk(sql, { user_id: U, org_id: U, question: 'later meeting acquisition price', viewer_agent_id: who, sees_confidential: sees,
          reader_kind: 'facts', fact_chunk_chars: 0, seed_sessions: true }, CFG('vis-seed'));
        expect(sd.firstPrompt().includes('NWCONF'), `${who}${sees ? '+등급' : ''}: confidential raw text from the seed`).toBe(sees);
      } finally { sd.stop(); }
      const after = Number((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM resource_reads WHERE agent_id = ${who} AND memory_id = ${restricted} AND site = 'ask'`)[0]!.n);
      expect(after > before, `${who}: a read is recorded when restricted raw text was received`).toBe(want.anchor);
    }
    void open; void conf;
  }, 60_000);
});
