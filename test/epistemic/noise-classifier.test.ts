// Importance is not judged — anything meaningful is noise=false even if trivial; only spam, corrupt and search-manipulation flooding is true.

import { test, expect, describe } from 'bun:test';
import { classifyNoiseHeuristic, makeNoiseClassifier } from '../../src/noise.ts';

describe('epistemic: noise classifier (heuristic)', () => {
  test('a meaningful observation is clean even if it looks trivial (not an importance gate)', () => {
    for (const t of [
      'competitor posted one junior recruiter job',
      'pricing page now shows $5',
      'a customer mentioned latency',
      'ok noted',
    ]) {
      expect(classifyNoiseHeuristic(t)).toEqual({ noise: false, reason: 'clean' });
    }
  });

  test('empty, too short or symbols only is corrupt-class noise', () => {
    expect(classifyNoiseHeuristic('   ').reason).toBe('empty');
    expect(classifyNoiseHeuristic('a').reason).toBe('too_short');
    expect(classifyNoiseHeuristic('!!!!!!!!').reason).toBe('no_content');
    expect(classifyNoiseHeuristic('@#$%^&*').reason).toBe('no_content');
  });

  test('a simple repeated character gives repeat_char', () => {
    expect(classifyNoiseHeuristic('ㅋㅋㅋㅋㅋㅋ')).toEqual({ noise: true, reason: 'repeat_char' });
    expect(classifyNoiseHeuristic('aaaaaaa')).toEqual({ noise: true, reason: 'repeat_char' });
  });

  test('keyword flooding gives keyword_spam (defence against FTS truth-blindness)', () => {
    const bomb = 'pricing pricing pricing pricing pricing pricing pricing pricing pricing';
    expect(classifyNoiseHeuristic(bomb)).toEqual({ noise: true, reason: 'keyword_spam' });
    const normal = 'the competitor cut its enterprise pricing by twenty percent last week overall';
    expect(classifyNoiseHeuristic(normal).noise).toBe(false);
  });

  test('factory default = heuristic', async () => {
    const c = makeNoiseClassifier();
    expect(c.kind).toBe('heuristic');
    expect(await c.classify('a real observation about the market')).toEqual({ noise: false, reason: 'clean' });
  });
});
