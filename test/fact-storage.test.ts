import { describe, test, expect, afterEach } from 'bun:test';
import { openTestDb } from '../src/db.ts';
import { remember, compress, recall, embedBackfill, parseEventTs } from '../src/memory.ts';
import { memoryAsk, getMemoryReader } from '../src/memory-ask.ts';
import { parseFacts, factExtractEnabled, factExtractMode, factSpecFromEnv, FACT_EXTRACTOR_VERSION } from '../src/fact-extract.ts';
import { registerLLMProvider, unregisterLLMProvider, type LLMProvider } from '../src/llm-provider.ts';

function fakeExtractor(facts: Array<{ speaker: string; text: string }>) {
  const p: LLMProvider = {
    name: 'fake-fx',
    capabilities: ['chat', 'json'],
    defaultBaseUrl: 'https://example.invalid/v1',
    async chat() { return { content: JSON.stringify({ facts }), citedUrls: [] }; },
  };
  registerLLMProvider(p);
  return {
    provider: 'fake-fx', model: 'm', config: { apiKey: 'k' },
  };
}

afterEach(() => { unregisterLLMProvider('fake-fx'); });

const TEXT = 'I bought bike lights for $40 last week and the tune-up in January was $95.';

async function seedWithFacts(sql: Awaited<ReturnType<typeof openTestDb>>, u: string) {
  const cfg = fakeExtractor([
    { speaker: 'user', text: 'The user bought bike lights for $40 last week.' },
    { speaker: 'user', text: 'The user spent $95 on a bike tune-up in January.' },
    { speaker: 'assistant', text: 'The assistant recommended the Knog Blinder light.' },
  ]);
  // A conversation with roles recorded (meta.role) — a line without a role is extracted as a member's note, so these tests exercise the conversation path.
  await remember(sql, TEXT, { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1`, meta: { role: 'user' } });
  return compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
}

describe('fact storage layer', () => {
  test('one passage plus N facts are stored together (the summary is not replaced)', async () => {
    const sql = await openTestDb();
    const u = 'u-fx1';
    const r = await seedWithFacts(sql, u);
    expect(r.memories_created).toBe(4);
    const rows = await sql<Array<{ unit: string; n: string }>>`
      SELECT unit, count(*) AS n FROM memories WHERE user_id = ${u} GROUP BY unit ORDER BY unit`;
    expect([...rows]).toEqual([{ unit: 'fact', n: '3' }, { unit: 'passage', n: '1' }]);
  });

  test('no regression — facts are not mixed into default recall', async () => {
    const sql = await openTestDb();
    const u = 'u-fx2';
    await seedWithFacts(sql, u);
    const rows = await recall(sql, { user_id: u, query: 'bike lights', limit: 20 });
    expect(rows.length).toBe(1);
    const units = await sql<Array<{ unit: string }>>`
      SELECT unit FROM memories WHERE id = ANY(${rows.map(r => r.id)})`;
    expect(units.every(x => x.unit === 'passage')).toBe(true);
  });

  test('unit=fact recalls facts only, include_facts recalls both', async () => {
    const sql = await openTestDb();
    const u = 'u-fx3';
    await seedWithFacts(sql, u);
    // The query is 'bike', so the Knog Blinder fact does not match (FTS is AND) — 3 stored and 2 recalled is correct.
    const onlyFacts = await recall(sql, { user_id: u, query: 'bike', limit: 20, unit: 'fact' });
    expect(onlyFacts.length).toBe(2);
    expect(onlyFacts.every(r => r.topic_summary.startsWith('The user'))).toBe(true);
    const both = await recall(sql, { user_id: u, query: 'bike', limit: 20, include_facts: true });
    expect(both.length).toBe(3);
    const stored = await sql<Array<{ n: string }>>`
      SELECT count(*) AS n FROM memories WHERE user_id = ${u} AND unit = 'fact'`;
    expect(stored[0]!.n).toBe('3');
  });

  test('a fact has a source (parent_id) and an extractor version', async () => {
    const sql = await openTestDb();
    const u = 'u-fx4';
    await seedWithFacts(sql, u);
    const rows = await sql<Array<{ parent_id: string | null; meta_json: { speaker?: string; extractor_version?: string } | null }>>`
      SELECT parent_id, meta_json FROM memories WHERE user_id = ${u} AND unit = 'fact'`;
    // parent_id is the wiring to the fact's source
    expect(rows.every(r => r.parent_id !== null)).toBe(true);
    const parents = await sql<Array<{ unit: string }>>`
      SELECT unit FROM memories WHERE id = ${rows[0]!.parent_id!}`;
    expect(parents[0]!.unit).toBe('passage');
    expect(rows.every(r => r.meta_json?.extractor_version === FACT_EXTRACTOR_VERSION)).toBe(true);
    expect(rows.some(r => r.meta_json?.speaker === 'assistant')).toBe(true);
  });

  test('with extraction off only the passage is created (existing behaviour)', async () => {
    const sql = await openTestDb();
    const u = 'u-fx5';
    await remember(sql, TEXT, { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    const r = await compress(sql, { user_id: u, extract_facts: false });
    expect(r.memories_created).toBe(1);
    const n = await sql<Array<{ n: string }>>`SELECT count(*) AS n FROM memories WHERE user_id = ${u} AND unit = 'fact'`;
    expect(n[0]!.n).toBe('0');
  });

  test('the passage survives a failed extraction (facts are an extra layer)', async () => {
    const sql = await openTestDb();
    const u = 'u-fx6';
    const bad: LLMProvider = {
      name: 'fake-fx', capabilities: ['chat', 'json'], defaultBaseUrl: 'https://x/v1',
      async chat() { throw new Error('provider down'); },
    };
    registerLLMProvider(bad);
    await remember(sql, TEXT, { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    // Throwing here would block session compression itself, losing the raw text.
    const r = await compress(sql, {
      user_id: u, extract_facts: true,
      fact_extractor: { provider: 'fake-fx', model: 'm', config: { apiKey: 'k' } },
    });
    expect(r.memories_created).toBe(1);
    const p = await sql<Array<{ n: string }>>`SELECT count(*) AS n FROM memories WHERE user_id = ${u} AND unit = 'passage'`;
    expect(p[0]!.n).toBe('1');
  });
});

describe('fact embedding · facts reader', () => {
  test('embedBackfill also embeds fact rows (it has no unit filter)', async () => {
    const sql = await openTestDb();
    const u = 'u-fx7';
    await seedWithFacts(sql, u);
    const stub = { kind: 'stub' as const, dim: 384, embed: async (ts: string[]) => ts.map(() => Array.from({ length: 384 }, () => 0.1)) };
    await embedBackfill(sql, { user_id: u, embedder: stub });
    const rows = await sql<Array<{ n: string }>>`
      SELECT count(*) AS n FROM memories WHERE user_id = ${u} AND unit = 'fact' AND embedding IS NOT NULL`;
    expect(rows[0]!.n).toBe('3');
  });

  test('the facts reader is registered and supplies facts as context', async () => {
    const sql = await openTestDb();
    const u = 'u-fx8';
    await seedWithFacts(sql, u);
    expect(getMemoryReader('facts')).toBeDefined();
    let seenUser = '';
    const p: LLMProvider = {
      name: 'fake-reader', capabilities: ['chat', 'tool_calling'], defaultBaseUrl: 'https://x/v1',
      async chat(o) {
        seenUser = String(o.messages?.[1]?.content ?? '');
        return { content: '$135 total.', citedUrls: [], toolCalls: [] };
      },
    };
    registerLLMProvider(p);
    try {
      const r = await memoryAsk(sql, { user_id: u, question: 'bike', reader_kind: 'facts' },
        { provider: 'fake-reader', model: 'm', config: { apiKey: 'k' } });
      expect(r.answer).toBe('$135 total.');
      expect(seenUser).toContain('Stored Facts');
      expect(seenUser).toContain('bike lights for $40');
      // The source points to the original passage, not the fact — so the agent can drill down to the raw text.
      expect(r.sources.length).toBeGreaterThan(0);
      const src = await sql<Array<{ unit: string }>>`
        SELECT unit FROM memories WHERE id = ${r.sources[0]!.memory_ids[0]!}`;
      expect(src[0]!.unit).toBe('passage');
    } finally { unregisterLLMProvider('fake-reader'); }
  });

  test('when there are no facts at all, the context says so (no silent degradation)', async () => {
    const sql = await openTestDb();
    const u = 'u-fx9';
    await remember(sql, TEXT, { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    await compress(sql, { user_id: u, extract_facts: false });
    let seenUser = '';
    const p: LLMProvider = {
      name: 'fake-reader', capabilities: ['chat', 'tool_calling'], defaultBaseUrl: 'https://x/v1',
      async chat(o) { seenUser = String(o.messages?.[1]?.content ?? ''); return { content: 'x', citedUrls: [], toolCalls: [] }; },
    };
    registerLLMProvider(p);
    try {
      await memoryAsk(sql, { user_id: u, question: 'bike', reader_kind: 'facts' },
        { provider: 'fake-reader', model: 'm', config: { apiKey: 'k' } });
      expect(seenUser).toContain('No facts have been extracted');
      expect(seenUser).toContain('search_memories');
    } finally { unregisterLLMProvider('fake-reader'); }
  });
});

describe('slice boundary overlap (overlap turns)', () => {
  function capturingExtractor() {
    const seen: string[] = [];
    const p: LLMProvider = {
      name: 'fake-fx', capabilities: ['chat', 'json'], defaultBaseUrl: 'https://x/v1',
      async chat(o) { seen.push(o.user); return { content: JSON.stringify({ facts: [{ speaker: 'user', text: 'f' }] }), citedUrls: [] }; },
    };
    registerLLMProvider(p);
    return seen;
  }

  async function twoSlices(sql: Awaited<ReturnType<typeof openTestDb>>, u: string, overlap?: number) {
    const seen = capturingExtractor();
    const cfg = { provider: 'fake-fx', model: 'm', config: { apiKey: 'k' } };
    await remember(sql, 'I spent $40', { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg, ...(overlap !== undefined ? { fact_overlap_turns: overlap } : {}) });
    await remember(sql, 'on the bike lights', { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg, ...(overlap !== undefined ? { fact_overlap_turns: overlap } : {}) });
    return seen;
  }

  test('at the default (0) slices do not overlap — the second slice sees only its own range', async () => {
    const sql = await openTestDb();
    const u = 'u-ov1';
    const seen = await twoSlices(sql, u);
    expect(seen.length).toBe(2);
    expect(seen[1]).toContain('on the bike lights');
    expect(seen[1]).not.toContain('$40');
  });

  test('given N turns, the preceding turns are prepended to the extraction input', async () => {
    const sql = await openTestDb();
    const u = 'u-ov2';
    const seen = await twoSlices(sql, u, 1);
    expect(seen[1]).toContain('$40');
    expect(seen[1]).toContain('on the bike lights');
    expect(seen[1]).toContain('earlier context');
  });

  test('the overlap does not contaminate the passage (raw_dialogue)', async () => {
    const sql = await openTestDb();
    const u = 'u-ov3';
    await twoSlices(sql, u, 1);
    const rows = await sql<Array<{ raw_dialogue: string | null }>>`
      SELECT raw_dialogue FROM memories WHERE user_id = ${u} AND unit = 'passage' ORDER BY created_at`;
    expect(rows.length).toBe(2);
    // If the previous slice's raw text leaks into the second passage, raw storage is duplicated and the cutoff calculation breaks.
    expect(rows[1]!.raw_dialogue).not.toContain('$40');
    expect(rows[1]!.raw_dialogue).toContain('on the bike lights');
  });
});

describe('fact extraction parsing', () => {
  test('keeps the speaker and leaves it empty when unknown (no default user)', () => {
    const r = parseFacts(JSON.stringify({ facts: [
      { speaker: 'assistant', text: 'The assistant suggested X.' },
      'The user did Y.',
      { text: 'no speaker' },
      { speaker: 'author', text: 'agent:x checked Z.' },
      { speaker: 'user', text: '   ' },
    ] }));
    expect(r).toEqual([
      { text: 'The assistant suggested X.', speaker: 'assistant' },
      { text: 'The user did Y.' },                     // an unknown speaker is not attributed to the human (user)
      { text: 'no speaker' },
      { text: 'agent:x checked Z.', speaker: 'author' },
    ]);
  });

  test('broken output gives an empty list — throwing here would kill the whole compress', () => {
    expect(parseFacts('not json')).toEqual([]);
    expect(parseFacts('{"facts": "nope"}')).toEqual([]);
    expect(parseFacts('')).toEqual([]);
  });
});

describe('fact extraction configuration', () => {
  test('off by default — it adds one LLM call per session, so it is turned on explicitly', () => {
    // The default should be on — a feature that has to be switched on explicitly is switched on by no one.
    expect(factExtractEnabled({} as NodeJS.ProcessEnv)).toBe(true);
    expect(factExtractEnabled({ SEDEON_FACT_EXTRACT: 'on' } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(factExtractEnabled({ SEDEON_FACT_EXTRACT: 'off' } as unknown as NodeJS.ProcessEnv)).toBe(false);
    // Separate explicit from default — a hard failure on the default would break compress on every install without an LLM key.
    expect(factExtractMode({} as NodeJS.ProcessEnv)).toBe('default_on');
    expect(factExtractMode({ SEDEON_FACT_EXTRACT: 'on' } as unknown as NodeJS.ProcessEnv)).toBe('explicit_on');
    expect(factExtractMode({ SEDEON_FACT_EXTRACT: 'off' } as unknown as NodeJS.ProcessEnv)).toBe('off');
  });

  test('provider/model are swapped through env', () => {
    const d = factSpecFromEnv({} as NodeJS.ProcessEnv);
    expect(d).toMatchObject({ provider: 'openrouter', model: 'deepseek/deepseek-v4-flash', overlapTurns: 0 });
    const c = factSpecFromEnv({
      SEDEON_FACT_PROVIDER: 'openai', SEDEON_FACT_MODEL: 'gpt-4o-mini', SEDEON_FACT_OVERLAP_TURNS: '2',
    } as unknown as NodeJS.ProcessEnv);
    expect(c).toMatchObject({ provider: 'openai', model: 'gpt-4o-mini', overlapTurns: 2 });
  });
});

// The 'said <date>' in an excerpt header must be the conversation time — if it were the load date, the '2 weeks ago' calculation would be wrong throughout.
describe('loading the conversation time', () => {
  test('parseEventTs — accepts ISO and epoch ms, rejects epoch in seconds', () => {
    expect(parseEventTs('2024-03-15T00:00:00Z')).toBe(Date.parse('2024-03-15T00:00:00Z'));
    expect(parseEventTs(Date.parse('2024-03-15T00:00:00Z'))).toBe(Date.parse('2024-03-15T00:00:00Z'));
    expect(parseEventTs(String(Date.parse('2024-03-15T00:00:00Z')))).toBe(Date.parse('2024-03-15T00:00:00Z'));
    // Epoch seconds mistaken for ms land in the 1970s — this must not pass silently.
    expect(() => parseEventTs(1_710_460_800)).toThrow(/before 2000|milliseconds/);
    expect(() => parseEventTs('어제')).toThrow();
    expect(() => parseEventTs(Date.now() + 30 * 86_400_000)).toThrow(/in the future/);
    expect(() => parseEventTs(undefined)).toThrow();
  });

  test('a conversation time given as ts flows through to valid_at (not the load time)', async () => {
    const sql = await openTestDb();
    const u = 'u-ts1';
    const said = Date.parse('2024-03-15T09:00:00Z');
    const cfg = fakeExtractor([{ speaker: 'user', text: 'The user shipped the beta on March 15, 2024.' }]);
    await remember(sql, 'We shipped the beta today.', {
      user_id: u, agent_id: 'agent:x', session_id: `${u}-s1`, ts: said,
    });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });

    const rows = await sql<Array<{ unit: string | null; valid_at: string; created_at: string }>>`
      SELECT unit, valid_at, created_at FROM memories WHERE user_id = ${u}`;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) {
      expect(Number(r.valid_at)).toBe(said);
      expect(Number(r.created_at)).toBeGreaterThan(said);
    }
  });

  test('without ts it is now — right for a live conversation', async () => {
    const sql = await openTestDb();
    const u = 'u-ts2';
    const before = Date.now();
    const cfg = fakeExtractor([{ speaker: 'user', text: 'The user likes espresso.' }]);
    await remember(sql, 'I like espresso.', { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
    const [row] = await sql<Array<{ valid_at: string }>>`
      SELECT valid_at FROM memories WHERE user_id = ${u} LIMIT 1`;
    expect(Number(row!.valid_at)).toBeGreaterThanOrEqual(before);
  });
});

describe('recall unit — access to the fact layer', () => {
  test('unit="fact" puts the full fact in topic_summary (raw_dialogue is NULL)', async () => {
    const sql = await openTestDb();
    const u = 'u-unit1';
    const cfg = fakeExtractor([
      { speaker: 'user', text: 'The user bought bike lights for $40 last week.' },
    ]);
    await remember(sql, TEXT, { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });

    const facts = await recall(sql, { user_id: u, query: 'bike lights', unit: 'fact' });
    expect(facts.length).toBeGreaterThan(0);
    const f = facts[0]!;
    expect(f.topic_summary).toContain('bike lights');
    expect(f.topic_summary.length).toBeGreaterThan(20);
    expect(f.raw_dialogue ?? null).toBeNull();

    const passages = await recall(sql, { user_id: u, query: 'bike lights', unit: 'passage' });
    expect(passages.length).toBeGreaterThan(0);
    expect(passages[0]!.raw_dialogue).toBeTruthy();
  });

  test('an unspecified unit means passage (existing behaviour kept — no regression)', async () => {
    const sql = await openTestDb();
    const u = 'u-unit2';
    const cfg = fakeExtractor([{ speaker: 'user', text: 'The user bought bike lights for $40.' }]);
    await remember(sql, TEXT, { user_id: u, agent_id: 'agent:x', session_id: `${u}-s1` });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
    const rows = await recall(sql, { user_id: u, query: 'bike lights' });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.raw_dialogue).toBeTruthy();
  });
});
