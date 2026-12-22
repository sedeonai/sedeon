import { describe, test, expect } from 'bun:test';
import { splitForExtraction, extractFactsDetailed, parseFacts } from '../src/fact-extract.ts';
import { registerLLMProvider, unregisterLLMProvider, type LLMProvider } from '../src/llm-provider.ts';

const cfg = (provider: string) => ({ provider, model: 'm', config: { apiKey: 'k' } });

describe('splitForExtraction — splits without cutting', () => {
  test('at or under the limit it stays one piece', () => {
    expect(splitForExtraction('짧은 대화', 100)).toEqual(['짧은 대화']);
  });

  test('splits only on line boundaries — cutting mid-utterance lets qualifiers cross pieces', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i} ${'x'.repeat(40)}`);
    const parts = splitForExtraction(lines.join('\n'), 100);
    expect(parts.length).toBeGreaterThan(1);
    for (const l of lines) expect(parts.some(p => p.includes(l))).toBe(true);
  });

  test('a line that exceeds the limit on its own is sent separately (not cut)', () => {
    const huge = 'A'.repeat(500);
    const parts = splitForExtraction(`짧은 줄\n${huge}\n또 짧은 줄`, 100);
    expect(parts).toContain(huge);
  });

  test('the whole input is preserved — no characters are lost', () => {
    const text = Array.from({ length: 50 }, (_, i) => `turn ${i}: ${'가'.repeat(30)}`).join('\n');
    const parts = splitForExtraction(text, 200);
    expect(parts.join('\n')).toBe(text);
  });
});

describe('extractFactsDetailed — reports what happened', () => {
  const mkProvider = (name: string, reply: (user: string) => string): LLMProvider => ({
    name, capabilities: ['chat', 'json'],
    async chat(req: { user?: string }) { return { content: reply(req.user ?? ''), model: 'm' }; },
  } as unknown as LLMProvider);

  test('a long input is read by multiple calls **entirely** (it used to read only the first 24,000 characters)', async () => {
    let calls = 0;
    const seen: string[] = [];
    registerLLMProvider(mkProvider('p-split', (u) => {
      calls++; seen.push(u);
      return JSON.stringify({ facts: [{ speaker: 'user', text: `fact from call ${calls}` }] });
    }));
    try {
      const text = Array.from({ length: 20 }, (_, i) => `line ${i} ${'x'.repeat(90)}`).join('\n');
      const r = await extractFactsDetailed(text, { ...cfg('p-split'), maxChars: 300 });
      expect(r.parts).toBeGreaterThan(1);
      expect(r.facts.length).toBe(r.parts);
      expect(r.dropped_chars).toBe(0);
      expect(seen.join('\n')).toContain('line 19');
    } finally { unregisterLLMProvider('p-split'); }
  });

  test('when output is truncated and parsing breaks, it surfaces as truncated_parts (no silent zero)', async () => {
    registerLLMProvider(mkProvider('p-trunc', () => '{"facts": [{"speaker":"user","text":"잘린'));
    try {
      const r = await extractFactsDetailed('내용이 있는 원문', cfg('p-trunc'));
      expect(r.facts).toEqual([]);
      expect(r.parts).toBe(1);
      expect(r.truncated_parts).toBe(1);
    } finally { unregisterLLMProvider('p-trunc'); }
  });

  test('an answer with no facts for a part with content is asked again and then counted as cut output, as measured', async () => {
    let calls = 0;
    registerLLMProvider(mkProvider('p-empty', () => { calls++; return JSON.stringify({ facts: [] }); }));
    try {
      const r = await extractFactsDetailed('내용이 있는 원문', cfg('p-empty'));
      expect(r.facts).toEqual([]);
      // A part with content and no facts counts as cut output — a false alarm beats passing it silently.
      expect([r.truncated_parts, r.empty_parts, calls]).toEqual([1, 0, 3]);
    } finally { unregisterLLMProvider('p-empty'); }
  });

  test('when the total character budget is exceeded, it reports the number of unread characters (by characters, not piece count)', async () => {
    registerLLMProvider(mkProvider('p-drop', () => JSON.stringify({ facts: [{ speaker: 'user', text: 'f' }] })));
    const prev = process.env['SEDEON_FACT_MAX_TOTAL_CHARS'];
    process.env['SEDEON_FACT_MAX_TOTAL_CHARS'] = '500';   // also checks that it is read at call time
    try {
      const text = Array.from({ length: 40 }, (_, i) => `line ${i} ${'y'.repeat(90)}`).join('\n');
      const r = await extractFactsDetailed(text, { ...cfg('p-drop'), maxChars: 200 });
      expect(r.dropped_chars).toBeGreaterThan(0);
      expect(r.parts).toBeLessThanOrEqual(3);
    } finally {
      unregisterLLMProvider('p-drop');
      if (prev === undefined) delete process.env['SEDEON_FACT_MAX_TOTAL_CHARS'];
      else process.env['SEDEON_FACT_MAX_TOTAL_CHARS'] = prev;
    }
  });

  test('an empty input makes no call at all', async () => {
    let calls = 0;
    registerLLMProvider(mkProvider('p-none', () => { calls++; return '{"facts":[]}'; }));
    try {
      const r = await extractFactsDetailed('   ', cfg('p-none'));
      expect(r).toEqual({ facts: [], parts: 0, dropped_chars: 0, truncated_parts: 0, empty_parts: 0 });
      expect(calls).toBe(0);
    } finally { unregisterLLMProvider('p-none'); }
  });
});

describe('parseFacts — keeps the existing contract', () => {
  test('broken JSON is an empty list (not an exception) — the caller decides', () => {
    expect(parseFacts('{"facts": [')).toEqual([]);
    expect(parseFacts('')).toEqual([]);
  });
});
