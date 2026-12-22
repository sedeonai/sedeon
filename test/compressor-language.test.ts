import { test, expect, describe } from 'bun:test';
import { compressSystemPrompt } from '../src/compressor.ts';

const ev = (...contents: string[]) => contents.map((content) => ({ content }));

describe('compressor output-language hint', () => {
  const base = compressSystemPrompt(ev('We moved the release from March 10 to March 24.'));

  test('English input gets the prompt unchanged', () => {
    expect(base).not.toContain('Output language');
    expect(compressSystemPrompt(ev('Rotate the staging keys before Friday.', 'Done — the old ones are revoked.'))).toBe(base);
  });

  test('mostly Korean input gets the prompt plus the Korean hint', () => {
    const p = compressSystemPrompt(ev('릴리스를 3월 10일에서 3월 24일로 미루기로 했습니다.'));
    expect(p.startsWith(base)).toBe(true);
    expect(p.slice(base.length)).toBe('\n\nOutput language: the input events are in Korean — write the text in topic_summary, compiled_truth and meta in Korean.');
  });

  test('mostly Japanese input gets the prompt plus the Japanese hint', () => {
    const p = compressSystemPrompt(ev('リリースを3月10日から3月24日に延期することにしました。', 'APIを再起動しないこと。'));
    expect(p.startsWith(base)).toBe(true);
    expect(p.slice(base.length)).toBe('\n\nOutput language: the input events are in Japanese — write the text in topic_summary, compiled_truth and meta in Japanese.');
  });

  test('a Japanese word inside Korean text gives the Korean hint, and inside English text leaves the prompt unchanged', () => {
    expect(compressSystemPrompt(ev('오늘 회의에서 「カイゼン」 이야기를 했다.')).endsWith('in Korean.')).toBe(true);
    expect(compressSystemPrompt(ev('We talked about kaizen (カイゼン) in the retro today.'))).toBe(base);
  });

  test('a Korean word inside English text leaves the prompt unchanged — the hint needs Hangul to outnumber Latin letters', () => {
    expect(compressSystemPrompt(ev('We shipped the 업그레이드 to staging today.'))).toBe(base);
  });
});
