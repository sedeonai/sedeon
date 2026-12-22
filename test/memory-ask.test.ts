import { describe, test, expect, afterEach } from 'bun:test';
import { openTestDb } from '../src/db.ts';
import { remember, compress } from '../src/memory.ts';
import {
  memoryAsk, memoryAskEnabled, readerSpecFromEnv, factContextDefaultsFromEnv,
  registerMemoryReader, unregisterMemoryReader, getMemoryReader, listMemoryReaderKinds,
  type MemoryReader,
} from '../src/memory-ask.ts';
import {
  registerLLMProvider, unregisterLLMProvider,
  type LLMProvider, type LLMMessage, type ChatResult,
} from '../src/llm-provider.ts';

function fakeProvider(name: string, script: Array<Partial<ChatResult>>, opts: { tools?: boolean } = {}) {
  const seen: LLMMessage[][] = [];
  let i = 0;
  const p: LLMProvider = {
    name,
    capabilities: opts.tools === false ? ['chat'] : ['chat', 'tool_calling'],
    defaultBaseUrl: 'https://example.invalid/v1',
    async chat(o) {
      seen.push(o.messages ?? []);
      const step = script[Math.min(i, script.length - 1)]!;
      i++;
      return { content: step.content ?? '', citedUrls: [], toolCalls: step.toolCalls ?? [] };
    },
  };
  registerLLMProvider(p);
  return { seen, calls: () => i };
}

const CFG = { provider: 'fake', model: 'm', config: { apiKey: 'k' } };

async function seed(sql: Awaited<ReturnType<typeof openTestDb>>, u: string) {
  await remember(sql, 'I jogged 45 minutes on Monday and 30 minutes on Wednesday.',
    { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
  await compress(sql, { user_id: u });
}

afterEach(() => { unregisterLLMProvider('fake'); unregisterMemoryReader('fake-reader'); });

describe('memory.ask', () => {
  test('without tool calls the first response is the answer and sources come with it', async () => {
    const sql = await openTestDb();
    const u = 'u-ask1';
    await seed(sql, u);
    fakeProvider('fake', [{ content: '75 minutes total.' }]);
    // Write the query in terms FTS can match — the test has no embedder so it is FTS-only, and FTS is AND, so a single word missing from the corpus gives 0 hits.
    const r = await memoryAsk(sql, { user_id: u, question: 'jogged minutes' }, CFG);
    expect(r.answer).toBe('75 minutes total.');
    expect(r.tool_calls).toBe(0);
    expect(r.hit_cap).toBe(false);
    // If sources is empty the agent cannot descend to the raw text.
    expect(r.sources.length).toBeGreaterThan(0);
    expect(r.sources[0]!.memory_ids.length).toBeGreaterThan(0);
  });

  test('grep tool results are returned to the model', async () => {
    const sql = await openTestDb();
    const u = 'u-ask2';
    await seed(sql, u);
    const f = fakeProvider('fake', [
      { toolCalls: [{ id: 't1', function: { name: 'grep_memories', arguments: '{"pattern":"\\\\d+ minutes"}' } }] },
      { content: '45 + 30 = 75 minutes.' },
    ]);
    const r = await memoryAsk(sql, { user_id: u, question: 'total jogging time?' }, CFG);
    expect(r.answer).toBe('45 + 30 = 75 minutes.');
    expect(r.tool_calls).toBe(1);
    const second = f.seen[1]!;
    const toolMsg = second.find(m => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.content).toContain('45 minutes');
  });

  test('the search tool accumulates new sessions into sources', async () => {
    const sql = await openTestDb();
    const u = 'u-ask3';
    await seed(sql, u);
    await remember(sql, 'The deadline moved to March 12.',
      { user_id: u, agent_id: 'agent:x', session_id: `${u}-s2` });
    await compress(sql, { user_id: u });
    fakeProvider('fake', [
      { toolCalls: [{ id: 't1', function: { name: 'search_memories', arguments: '{"query":"deadline"}' } }] },
      { content: 'March 12.' },
    ]);
    const r = await memoryAsk(sql, { user_id: u, question: 'when is the deadline?' }, CFG);
    expect(r.answer).toBe('March 12.');
    expect(r.sources.length).toBeGreaterThan(0);
  });

  test('when the limit is used up it asks once more without tools to force a conclusion', async () => {
    const sql = await openTestDb();
    const u = 'u-ask4';
    await seed(sql, u);
    const f = fakeProvider('fake', [
      { content: 'Let me check…', toolCalls: [{ id: 't', function: { name: 'grep_memories', arguments: '{"pattern":"minutes"}' } }] },
    ]);
    const r = await memoryAsk(sql, { user_id: u, question: 'total?', max_iters: 2 }, CFG);
    expect(r.hit_cap).toBe(true);
    expect(r.iterations).toBe(2);
    const last = f.seen[f.seen.length - 1]!;
    expect(last[last.length - 1]!.role).toBe('user');
    expect(String(last[last.length - 1]!.content)).toContain('used all your tool calls');
  });

  test('a tool failure does not break the loop and comes back as an error string', async () => {
    const sql = await openTestDb();
    const u = 'u-ask5';
    await seed(sql, u);
    const f = fakeProvider('fake', [
      { toolCalls: [{ id: 't1', function: { name: 'grep_memories', arguments: 'not json' } }] },
      { content: 'done' },
    ]);
    const r = await memoryAsk(sql, { user_id: u, question: 'q' }, CFG);
    expect(r.answer).toBe('done');
    const toolMsg = f.seen[1]!.find(m => m.role === 'tool');
    expect(String(toolMsg!.content)).toStartWith('error:');
  });

  test('a provider without tool_calling is refused rather than silently degraded', async () => {
    const sql = await openTestDb();
    const u = 'u-ask6';
    await seed(sql, u);
    fakeProvider('fake', [{ content: 'x' }], { tools: false });
    // Running without tools removes "looking again" and becomes a single-shot read — that is a different condition
    await expect(memoryAsk(sql, { user_id: u, question: 'q' }, CFG)).rejects.toThrow(/tool_calling/);
  });

  test('empty recall does not kill the run — the model must be able to recover with search', async () => {
    const sql = await openTestDb();
    const u = 'u-ask8';
    await seed(sql, u);
    // A phrasing FTS cannot match → initial context is 0. The loop must still work because tools exist.
    fakeProvider('fake', [
      { toolCalls: [{ id: 't1', function: { name: 'search_memories', arguments: '{"query":"jogged minutes"}' } }] },
      { content: '75 minutes.' },
    ]);
    const r = await memoryAsk(sql, { user_id: u, question: 'zzz unrelated phrasing' }, CFG);
    expect(r.answer).toBe('75 minutes.');
    expect(r.sources.length).toBeGreaterThan(0);
  });

  test('an unregistered reader throws instead of silently falling back', async () => {
    const sql = await openTestDb();
    const u = 'u-ask9';
    await seed(sql, u);
    // A fallback would be recorded under the same name although the condition differs.
    await expect(memoryAsk(sql, { user_id: u, question: 'q', reader_kind: 'nope' }, CFG))
      .rejects.toThrow(/unknown reader/);
  });

  test('fact_grouped=on groups facts by excerpt (and loses none)', async () => {
    const sql = await openTestDb();
    const u = 'u-ask-grp';
    // Two different sessions → different passages → must become two excerpt chunks
    const factProvider: LLMProvider = {
      name: 'p-grp', capabilities: ['chat', 'json'],
      async chat(o: { user?: string }) {
        const seen = String(o.user ?? '');
        return { content: JSON.stringify({ facts: seen.includes('Monday')
          ? [{ speaker: 'user', text: 'The user jogged 45 minutes on Monday.' },
             { speaker: 'user', text: 'The user jogged 30 minutes on Wednesday.' }]
          : [{ speaker: 'user', text: 'The user jogged 20 minutes on Friday.' }] }), model: 'm' };
      },
    } as unknown as LLMProvider;
    registerLLMProvider(factProvider);
    try {
      await remember(sql, 'I jogged 45 minutes on Monday and 30 on Wednesday.',
        { user_id: u, agent_id: 'a', session_id: `${u}-s1`, ts: Date.parse('2024-03-01T00:00:00Z') });
      await remember(sql, 'I jogged again, 20 minutes.',
        { user_id: u, agent_id: 'a', session_id: `${u}-s2`, ts: Date.parse('2024-03-08T00:00:00Z') });
      await compress(sql, {
        user_id: u, extract_facts: true,
        fact_extractor: { provider: 'p-grp', model: 'm', config: { apiKey: 'k' } },
      });

      // The flat side is made explicitly — the default is grouped, so passing nothing is not flat.
      const flat = fakeProvider('fake', [{ content: 'ok' }]);
      await memoryAsk(sql, {
        user_id: u, question: 'jogged', reader_kind: 'facts', fact_grouped: false, fact_chunk_chars: 0,
      }, CFG);
      const flatCtx = String(flat.seen[0]![1]!.content);
      unregisterLLMProvider('fake');

      const grp = fakeProvider('fake', [{ content: 'ok' }]);
      await memoryAsk(sql, { user_id: u, question: 'jogged', reader_kind: 'facts', fact_grouped: true }, CFG);
      const grpCtx = String(grp.seen[0]![1]!.content);

      expect(flatCtx).not.toContain('### excerpt');
      expect(grpCtx).toContain('### excerpt 1');
      expect(grpCtx).toContain('### excerpt 2');
      // Grouping must not drop any fact — the line count must be the same.
      const facts = (s: string): string[] => s.split('\n').filter(l => l.startsWith('- ['));
      expect(facts(grpCtx).length).toBe(facts(flatCtx).length);
      expect(facts(grpCtx).length).toBeGreaterThan(0);
      // Chunk order is by **time spoken** — the 3/01 excerpt comes before the 3/08 excerpt
      expect(grpCtx.indexOf('Monday')).toBeLessThan(grpCtx.indexOf('Friday'));
    } finally { unregisterLLMProvider('p-grp'); }
  });

  test('the assembly knob is off by default, turned on by env, and explicit opts beat env', async () => {
    const sql = await openTestDb();
    const u = 'u-ask-env';
    await seed(sql, u);
    const KEYS = {
      g: 'SEDEON_MEMORY_ASK_FACT_GROUPED', l: 'SEDEON_MEMORY_ASK_FACT_LIMIT',
      p: 'SEDEON_MEMORY_ASK_FACT_POOL', c: 'SEDEON_MEMORY_ASK_FACT_CHUNK_CHARS',
    };
    const saved = [...Object.values(KEYS), 'SEDEON_MEMORY_ASK_CONTEXT'].map(k => [k, process.env[k]] as const);
    try {
      for (const [k] of saved) delete process.env[k];
      expect(factContextDefaultsFromEnv()).toEqual({
        fact_grouped: true, fact_limit: 100, fact_pool: 100, fact_chunk_chars: 24000,
      });

      process.env['SEDEON_MEMORY_ASK_CONTEXT'] = 'compact';
      expect(factContextDefaultsFromEnv()).toEqual({});
      // A typo or unknown value stays rich — silently expensive is better than silently degraded.
      process.env['SEDEON_MEMORY_ASK_CONTEXT'] = 'Compact';
      expect(factContextDefaultsFromEnv().fact_chunk_chars).toBe(24000);
      process.env['SEDEON_MEMORY_ASK_CONTEXT'] = 'rich';
      expect(factContextDefaultsFromEnv()).toEqual({
        fact_grouped: true, fact_limit: 100, fact_pool: 100, fact_chunk_chars: 24000,
      });
      process.env[KEYS.c] = '8000';
      expect(factContextDefaultsFromEnv().fact_chunk_chars).toBe(8000);
      delete process.env['SEDEON_MEMORY_ASK_CONTEXT'];
      delete process.env[KEYS.c];

      process.env[KEYS.g] = 'on';
      process.env[KEYS.l] = '100';
      process.env[KEYS.p] = '100';
      process.env[KEYS.c] = '24000';
      expect(factContextDefaultsFromEnv()).toEqual({
        fact_grouped: true, fact_limit: 100, fact_pool: 100, fact_chunk_chars: 24000,
      });

      const fake = fakeProvider('fake', [{ content: 'ok' }]);
      await memoryAsk(sql, {
        user_id: u, question: 'jogged', reader_kind: 'facts', fact_grouped: false, fact_chunk_chars: 0,
      }, CFG);
      expect(String(fake.seen[0]![1]!.content)).not.toContain('### excerpt');

      // An invalid value counts as that knob being unset — compact is the only proper way to turn excerpts off, and a second way (setting the knob to 0) is not created.
      process.env[KEYS.c] = '0';
      process.env[KEYS.l] = 'abc';
      const d = factContextDefaultsFromEnv();
      expect(d.fact_chunk_chars).toBe(24000);
      expect(d.fact_limit).toBe(100);
      // In compact the same invalid value stays "not turned on" (there is no preset to override)
      process.env['SEDEON_MEMORY_ASK_CONTEXT'] = 'compact';
      const dc = factContextDefaultsFromEnv();
      expect(dc.fact_chunk_chars).toBeUndefined();
      expect(dc.fact_limit).toBeUndefined();
    } finally {
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  // The code does the calculation (the reader only decides what to subtract) and always shows the operands used — the reader must be able to catch a wrongly chosen fact.
  test('for interval the code subtracts the dates and shows the facts it used', async () => {
    const sql = await openTestDb();
    const u = 'u-ask-calc';
    const factProvider: LLMProvider = {
      name: 'p-calc', capabilities: ['chat', 'json'],
      async chat() {
        return { content: JSON.stringify({ facts: [
          { speaker: 'user', text: 'The user completed the transaction feature on January 15, 2024.', occurred: '2024-01-15' },
          { speaker: 'user', text: 'The final deployment deadline is March 15, 2024.', occurred: '2024-03-15' },
        ] }), model: 'm' };
      },
    } as unknown as LLMProvider;
    registerLLMProvider(factProvider);
    try {
      await remember(sql, 'I completed the transaction feature and set a deployment deadline.',
        { user_id: u, agent_id: 'a', session_id: 'calc-s1', ts: Date.parse('2024-01-20T00:00:00Z') });
      await compress(sql, {
        user_id: u, extract_facts: true,
        fact_extractor: { provider: 'p-calc', model: 'm', config: { apiKey: 'k' } },
      });

      const f = fakeProvider('fake', [
        { toolCalls: [{ id: 't1', function: { name: 'interval', arguments: '{"event_a":"transaction feature completed","event_b":"deployment deadline"}' } }] },
        { content: '60 days.' },
      ]);
      const r = await memoryAsk(sql, {
        user_id: u, question: 'how many days between them?', reader_kind: 'facts', calc_tools: true,
      }, CFG);
      expect(r.answer).toBe('60 days.');
      const toolMsg = f.seen[1]!.find(m => m.role === 'tool')!;
      const text = String(toolMsg.content);
      expect(text).toContain('60 days');
      expect(text).toContain('2024-01-15');
      expect(text).toContain('2024-03-15');
      expect(text).toContain('transaction feature');
      expect(text).toContain('ignore this number');
    } finally { unregisterLLMProvider('p-calc'); }
  });

  test('the calculation tool is off by default — it is visible to the model only when turned on', async () => {
    const sql = await openTestDb();
    const u = 'u-ask-calcoff';
    await seed(sql, u);
    const off = fakeProvider('fake', [{ content: 'ok' }]);
    await memoryAsk(sql, { user_id: u, question: 'jogged', reader_kind: 'facts' }, CFG);
    // The tool list goes into the provider call arguments, so here it is checked through the **system prompt**
    expect(String(off.seen[0]![0]!.content)).not.toContain('Counting and dates');
    unregisterLLMProvider('fake');

    const on = fakeProvider('fake', [{ content: 'ok' }]);
    await memoryAsk(sql, { user_id: u, question: 'jogged', reader_kind: 'facts', calc_tools: true }, CFG);
    expect(String(on.seen[0]![0]!.content)).toContain('Counting and dates');
  });

  test('without dates it does not invent a number and answers that there is none', async () => {
    const sql = await openTestDb();
    const u = 'u-ask-nodate';
    await seed(sql, u);   // a corpus with only facts that have no occurred
    const f = fakeProvider('fake', [
      { toolCalls: [{ id: 't1', function: { name: 'interval', arguments: '{"event_a":"jogging","event_b":"race"}' } }] },
      { content: 'not recorded' },
    ]);
    await memoryAsk(sql, { user_id: u, question: 'days between?', reader_kind: 'facts', calc_tools: true }, CFG);
    const toolMsg = f.seen[1]!.find(m => m.role === 'tool')!;
    expect(String(toolMsg.content)).toContain('No dated fact found');
    expect(String(toolMsg.content)).not.toMatch(/\d+ days/);
  });

  test('an unregistered provider fails immediately', async () => {
    const sql = await openTestDb();
    const u = 'u-ask7';
    await seed(sql, u);
    await expect(memoryAsk(sql, { user_id: u, question: 'q' },
      { provider: 'nope', model: 'm', config: { apiKey: 'k' } })).rejects.toThrow(/unknown provider/);
  });
});

describe('MemoryReaderRegistry', () => {
  test('the two built-in readers are registered (they differ in strategy, not vendor)', () => {
    const kinds = listMemoryReaderKinds();
    expect(kinds).toContain('agentic');
    expect(kinds).toContain('single-shot');
    expect(getMemoryReader('agentic')!.capabilities).toContain('tools');
    expect(getMemoryReader('single-shot')!.capabilities).not.toContain('tools');
  });

  test('single-shot reads only once, without tools', async () => {
    const sql = await openTestDb();
    const u = 'u-ss';
    await seed(sql, u);
    const f = fakeProvider('fake', [{ content: '75 minutes.' }]);
    const r = await memoryAsk(sql, { user_id: u, question: 'jogged minutes', reader_kind: 'single-shot' }, CFG);
    expect(r.answer).toBe('75 minutes.');
    expect(r.tool_calls).toBe(0);
    expect(f.calls()).toBe(1);
    expect(r.sources.length).toBeGreaterThan(0);
  });

  test('an external reader can be registered and swapped in (even without an LLM)', async () => {
    const sql = await openTestDb();
    const u = 'u-reg';
    await seed(sql, u);
    const custom: MemoryReader = {
      kind: 'fake-reader',
      capabilities: ['no_llm', 'sources'],
      requiresLLM: false,
      async read() {
        return { answer: 'from custom reader', sources: [], tool_calls: 0, iterations: 0, hit_cap: false };
      },
    };
    registerMemoryReader(custom);
    const r = await memoryAsk(sql, { user_id: u, question: 'q', reader_kind: 'fake-reader' }, CFG);
    expect(r.answer).toBe('from custom reader');
  });
});

describe('memory.ask settings', () => {
  test('exposure is off by default — it must be turned on explicitly', () => {
    expect(memoryAskEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(memoryAskEnabled({ SEDEON_MEMORY_ASK: 'true' } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(memoryAskEnabled({ SEDEON_MEMORY_ASK: 'on' } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });

  test('the reader is swapped through env (the default is a cheap thinking-off model)', () => {
    const d = readerSpecFromEnv({} as NodeJS.ProcessEnv);
    expect(d.reader).toBe('agentic');
    expect(d.provider).toBe('openrouter');
    expect(d.model).toBe('deepseek/deepseek-v4-flash');
    const c = readerSpecFromEnv({
      SEDEON_MEMORY_ASK_PROVIDER: 'openai',
      SEDEON_MEMORY_ASK_MODEL: 'gpt-4o-mini',
      SEDEON_MEMORY_ASK_BASE_URL: 'https://x/v1',
      SEDEON_MEMORY_ASK_MAX_ITERS: '3',
      SEDEON_MEMORY_ASK_READER: 'single-shot',
    } as unknown as NodeJS.ProcessEnv);
    expect(c).toMatchObject({
      reader: 'single-shot', provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://x/v1', maxIters: 3 });
  });
});

// The check is a trigger, not a gate — an answer is produced whatever the verdict (so the judge's error rate does not become the no-answer rate).
describe('memory.ask grounding check', () => {
  const verdict = (v: string, missing = ''): { content: string } =>
    ({ content: JSON.stringify({ verdict: v, confidence: 0.9, missing }) });

  /** Plants facts for real — factsReader sees only unit='fact', so with passages alone the check is skipped. */
  async function seedFacts(
    sql: Awaited<ReturnType<typeof openTestDb>>, u: string,
    utterances: Array<[string, string[]]>,
  ) {
    const p: LLMProvider = {
      name: 'p-ev', capabilities: ['chat', 'json'],
      defaultBaseUrl: 'https://example.invalid/v1',
      async chat(o: { user?: string }) {
        const seen = String(o.user ?? '');
        const hit = utterances.find(([text]) => seen.includes(text.slice(0, 30)));
        return { content: JSON.stringify({ facts: (hit?.[1] ?? []).map(t => ({ speaker: 'user', text: t })) }), citedUrls: [] };
      },
    };
    registerLLMProvider(p);
    try {
      for (const [text, ] of utterances) {
        await remember(sql, text, { user_id: u, agent_id: 'agent:x', session_id: `${u}-${text.slice(0, 6)}` });
      }
      await compress(sql, {
        user_id: u, extract_facts: true,
        fact_extractor: { provider: 'p-ev', model: 'm', config: { apiKey: 'k' } },
      });
    } finally { unregisterLLMProvider('p-ev'); }
  }

  test('off by default — no judge call is made at all', async () => {
    const sql = await openTestDb();
    const u = 'u-ev-off';
    await seedFacts(sql, u, [['I jogged 45 minutes on Monday.', ['The user jogged 45 minutes on Monday.']]]);
    const f = fakeProvider('fake', [{ content: '45 minutes.' }]);
    const r = await memoryAsk(sql, { user_id: u, question: 'jogged', reader_kind: 'facts' }, CFG);
    expect(r.evidence).toBeUndefined();
    expect(f.calls()).toBe(1);
    unregisterLLMProvider('fake');
  });

  test('"yes" answers as is, without a re-search', async () => {
    const sql = await openTestDb();
    const u = 'u-ev-yes';
    await seedFacts(sql, u, [['I jogged 45 minutes on Monday.', ['The user jogged 45 minutes on Monday.']]]);
    const f = fakeProvider('fake', [verdict('yes'), { content: '45 minutes.' }]);
    const r = await memoryAsk(sql, {
      user_id: u, question: 'jogged', reader_kind: 'facts', evidence_check: true,
    }, CFG);
    expect(r.evidence?.verdict).toBe('yes');
    expect(r.evidence?.researched).toBe(false);
    expect(r.answer).toBe('45 minutes.');
    expect(f.calls()).toBe(2);
    unregisterLLMProvider('fake');
  });

  test('"no" re-searches with missing and **the answer still comes out**', async () => {
    const sql = await openTestDb();
    const u = 'u-ev-no';
    // Plant a spot that only the re-search can hit — otherwise added=0 and the re-search cannot be confirmed.
    await seedFacts(sql, u, [
      ['I jogged 45 minutes on Monday.', ['The user jogged 45 minutes on Monday.']],
      ['My physiotherapist appointment is Friday.', ['The user has a physiotherapist appointment on Friday.']],
    ]);
    const f = fakeProvider('fake', [
      verdict('no', 'physiotherapist appointment'),
      verdict('yes'),
      { content: 'Friday.' },
    ]);
    const r = await memoryAsk(sql, {
      user_id: u, question: 'jogged', reader_kind: 'facts', evidence_check: true, evidence_research: true,
    }, CFG);
    expect(r.evidence?.researched).toBe(true);
    expect(r.evidence?.added).toBeGreaterThan(0);
    expect(r.evidence?.verdict).toBe('yes');
    expect(r.answer).toBe('Friday.');
    expect(f.calls()).toBe(3);
    unregisterLLMProvider('fake');
  });

  test('the answer path stays alive even when the judge breaks', async () => {
    const sql = await openTestDb();
    const u = 'u-ev-broken';
    await seedFacts(sql, u, [['I jogged 45 minutes on Monday.', ['The user jogged 45 minutes on Monday.']]]);
    const f = fakeProvider('fake', [
      { content: 'not json at all' },
      { content: '45 minutes.' },
    ]);
    const r = await memoryAsk(sql, {
      user_id: u, question: 'jogged', reader_kind: 'facts', evidence_check: true,
    }, CFG);
    expect(r.evidence).toBeUndefined();
    expect(r.answer).toBe('45 minutes.');
    expect(f.calls()).toBe(2);
    unregisterLLMProvider('fake');
  });

  test('re-search is off by default — it damages the signal (capture rate drops)', async () => {
    const sql = await openTestDb();
    const u = 'u-ev-noresearch';
    await seedFacts(sql, u, [
      ['I jogged 45 minutes on Monday.', ['The user jogged 45 minutes on Monday.']],
      ['My physiotherapist appointment is Friday.', ['The user has a physiotherapist appointment on Friday.']],
    ]);
    const f = fakeProvider('fake', [
      verdict('no', 'physiotherapist appointment'),
      { content: 'I do not have that.' },
    ]);
    const r = await memoryAsk(sql, {
      user_id: u, question: 'jogged', reader_kind: 'facts', evidence_check: true,
    }, CFG);
    expect(r.evidence?.verdict).toBe('no');
    expect(r.evidence?.researched).toBe(false);
    expect(f.calls()).toBe(2);
    unregisterLLMProvider('fake');
  });

  test('can also be turned on by env (off by default)', () => {
    const K = 'SEDEON_MEMORY_ASK_EVIDENCE_CHECK';
    const saved = process.env[K];
    try {
      delete process.env[K];
      expect(factContextDefaultsFromEnv().evidence_check).toBeUndefined();
      process.env[K] = 'on';
      expect(factContextDefaultsFromEnv().evidence_check).toBe(true);
      process.env[K] = 'off';
      expect(factContextDefaultsFromEnv().evidence_check).toBe(false);
    } finally { if (saved === undefined) delete process.env[K]; else process.env[K] = saved; }
  });
});

// The judge sees the same context as the reader (including raw-text excerpts) — the raw text is what tells apart a case where the topic is mentioned but the detail is missing.
describe('memory.ask grounding check — judge input', () => {
  test('the judge also sees raw-text excerpts (same context as the reader)', async () => {
    const sql = await openTestDb();
    const u = 'u-ev-split';
    const p: LLMProvider = {
      name: 'p-ev2', capabilities: ['chat', 'json'],
      defaultBaseUrl: 'https://example.invalid/v1',
      async chat() { return { content: JSON.stringify({ facts: [{ speaker: 'user', text: 'The user jogged 45 minutes on Monday.' }] }), citedUrls: [] }; },
    };
    registerLLMProvider(p);
    try {
      await remember(sql, 'I jogged 45 minutes on Monday at the riverside track.',
        { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
      await compress(sql, {
        user_id: u, extract_facts: true,
        fact_extractor: { provider: 'p-ev2', model: 'm', config: { apiKey: 'k' } },
      });
    } finally { unregisterLLMProvider('p-ev2'); }

    // Judge calls arrive as system/user and reader calls as messages — tell them apart.
    const seenUser: string[] = [];
    const seenMsgs: string[] = [];
    const fake: LLMProvider = {
      name: 'fake', capabilities: ['chat', 'tool_calling'],
      defaultBaseUrl: 'https://example.invalid/v1',
      async chat(o: { user?: string; messages?: LLMMessage[] }) {
        if (o.messages?.length) seenMsgs.push(String(o.messages[1]?.content ?? ''));
        else seenUser.push(String(o.user ?? ''));
        return { content: seenUser.length && !o.messages ? '{"verdict":"yes","confidence":0.9,"missing":""}' : 'ok', citedUrls: [], toolCalls: [] };
      },
    };
    registerLLMProvider(fake);
    await memoryAsk(sql, {
      user_id: u, question: 'jogged', reader_kind: 'facts',
      evidence_check: true, fact_chunk_chars: 24000, fact_grouped: true,
    }, CFG);
    unregisterLLMProvider('fake');

    expect(seenUser.length).toBe(1);
    expect(seenMsgs.length).toBe(1);
    expect(seenMsgs[0]).toContain('## Original sources');
    expect(seenUser[0]).toContain('## Original sources');
    expect(seenUser[0]).toContain('riverside track');
  });
});

// A hedge is added only on a "no" verdict — partial has low precision for predicting wrong answers, so it is not used.
describe('memory.ask grounding hedge', () => {
  const verdict = (v: string): { content: string } =>
    ({ content: JSON.stringify({ verdict: v, confidence: 0.9, missing: '' }) });
  async function seed1(sql: Awaited<ReturnType<typeof openTestDb>>, u: string) {
    const p: LLMProvider = {
      name: 'p-h', capabilities: ['chat', 'json'], defaultBaseUrl: 'https://example.invalid/v1',
      async chat() { return { content: JSON.stringify({ facts: [{ speaker: 'user', text: 'The user jogged 45 minutes on Monday.' }] }), citedUrls: [] }; },
    };
    registerLLMProvider(p);
    try {
      await remember(sql, 'I jogged 45 minutes on Monday.', { user_id: u, agent_id: 'a', session_id: `${u}-s1` });
      await compress(sql, { user_id: u, extract_facts: true, fact_extractor: { provider: 'p-h', model: 'm', config: { apiKey: 'k' } } });
    } finally { unregisterLLMProvider('p-h'); }
  }

  test('a "no" verdict adds a hedge', async () => {
    const sql = await openTestDb(); const u = 'u-h-no';
    await seed1(sql, u);
    fakeProvider('fake', [verdict('no'), { content: 'Probably 45 minutes.' }]);
    const r = await memoryAsk(sql, { user_id: u, question: 'jogged', reader_kind: 'facts', evidence_check: true, evidence_hedge: true }, CFG);
    expect(r.answer).toContain('could not find supporting evidence');
    expect(r.answer).toContain('Probably 45 minutes.');
    unregisterLLMProvider('fake');
  });

  test('no hedge on partial or yes — the signal would be diluted', async () => {
    for (const v of ['partial', 'yes']) {
      const sql = await openTestDb(); const u = `u-h-${v}`;
      await seed1(sql, u);
      fakeProvider('fake', [verdict(v), { content: '45 minutes.' }]);
      const r = await memoryAsk(sql, { user_id: u, question: 'jogged', reader_kind: 'facts', evidence_check: true, evidence_hedge: true }, CFG);
      expect(r.answer).toBe('45 minutes.');
      unregisterLLMProvider('fake');
    }
  });

  test('without turning hedge on, no hedge is added even for "no" (off by default)', async () => {
    const sql = await openTestDb(); const u = 'u-h-off';
    await seed1(sql, u);
    fakeProvider('fake', [verdict('no'), { content: '45 minutes.' }]);
    const r = await memoryAsk(sql, { user_id: u, question: 'jogged', reader_kind: 'facts', evidence_check: true }, CFG);
    expect(r.answer).toBe('45 minutes.');
    unregisterLLMProvider('fake');
  });
});
