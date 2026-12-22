import { test, expect, describe } from 'bun:test';
import {
  makeStubExtractorForTest, normalize,
  type Extracted,
} from '../src/kg-extractor.ts';

describe('normalize', () => {
  test('lowercase + trim', () => {
    expect(normalize('  Project Alpha  ')).toBe('project alpha');
  });

  test('strips punctuation', () => {
    expect(normalize('Hello, World!')).toBe('hello world');
  });

  test('collapses consecutive whitespace to one', () => {
    expect(normalize('user   feedback   loop')).toBe('user feedback loop');
  });

  test('empty string gives empty string', () => {
    expect(normalize('')).toBe('');
    expect(normalize('   ')).toBe('');
  });

  test('keeps hyphens', () => {
    expect(normalize('Multi-Agent System')).toBe('multi-agent system');
  });
});

describe('stub extractor', () => {
  test('empty input gives an empty array', async () => {
    const ext = makeStubExtractorForTest();
    const out: Extracted = await ext.extract('');
    expect(out.phrases).toEqual([]);
    expect(out.triples).toEqual([]);
  });

  test('phrases are tokens of 4 or more characters only', async () => {
    const ext = makeStubExtractorForTest();
    const out = await ext.extract('I go to Tokyo');
    expect(out.phrases).toContain('tokyo');
    expect(out.phrases).not.toContain('i');
    expect(out.phrases).not.toContain('go');
    expect(out.phrases).not.toContain('to');
  });

  test('removes duplicates', async () => {
    const ext = makeStubExtractorForTest();
    const out = await ext.extract('Alice met Alice and Alice');
    const aliceCount = out.phrases.filter((p) => p === 'alice').length;
    expect(aliceCount).toBe(1);
  });

  test('builds triples from adjacent phrases (2 or more)', async () => {
    const ext = makeStubExtractorForTest();
    const out = await ext.extract('Alice works with Bob');
    expect(out.phrases.length).toBeGreaterThanOrEqual(2);
    expect(out.triples.length).toBeGreaterThanOrEqual(1);
    expect(out.triples[0]!.s).toBe(out.phrases[0]!);
    expect(out.triples[0]!.p).toBe('related_to');
    expect(out.triples[0]!.o).toBe(out.phrases[1]!);
  });

  test('deterministic — same input gives same output', async () => {
    const ext = makeStubExtractorForTest();
    const a = await ext.extract('Sample text with Alice meeting Bob');
    const b = await ext.extract('Sample text with Alice meeting Bob');
    expect(a).toEqual(b);
  });
});
