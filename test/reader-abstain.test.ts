import { describe, test, expect } from 'bun:test';
import { normalizeAbstention } from '../src/memory-ask.ts';

describe('normalizeAbstention', () => {
  test('turns the declaration into a sentence a human reads', () => {
    expect(normalizeAbstention('NOT_IN_MEMORY: which ESLint rules were enforced'))
      .toBe('Based on the stored conversations, there is no information about which ESLint rules were enforced');
  });

  test('tolerates surrounding whitespace, letter case and multiple lines', () => {
    expect(normalizeAbstention('  not_in_memory:   the prioritization criteria  '))
      .toContain('the prioritization criteria');
  });

  test('a generic sentence when it does not say what is missing', () => {
    expect(normalizeAbstention('NOT_IN_MEMORY:')).toBe(
      'Based on the stored conversations, there is no information about that.');
  });

  test('without a declaration the raw text is returned as is — a normal answer is left alone', () => {
    const ans = 'The user signed the lease on February 14th. [f3]';
    expect(normalizeAbstention(ans)).toBe(ans);
  });

  test('the word appearing by chance inside an answer is left alone unless it starts the sentence', () => {
    const ans = 'The user asked whether NOT_IN_MEMORY is a valid token, and the assistant said yes.';
    expect(normalizeAbstention(ans)).toBe(ans);
  });
});
