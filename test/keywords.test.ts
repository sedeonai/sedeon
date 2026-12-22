// Finding query words in raw text — Korean words carry particles, and Japanese and Chinese are written without spaces, so their words are matched by parts.
import { describe, test, expect } from 'bun:test';
import { extractKeywords, firstKeywordMatch, keywordNeedle, keywordSnippet } from '../src/keywords.ts';
import { relevantSlice, multiMatchSlice } from '../src/context.ts';

const filler = (n: number, unit: string): string => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

describe('extractKeywords', () => {
  test('words without CJK characters give the same keywords as the rule the memory system was measured with — accented letters included', () => {
    const before = (q: string): string[] => {
      const stop = new Set(['a','an','the','is','are','was','were','do','does','did','what','where','when','who','how','why',
        'can','could','would','should','will','may','might','i','you','my','your','me','to','of','in','at',
        'on','for','and','or','but','it','this','that','these','those','with','from','by','as','about','have',
        'had','has','be','been','being','if','then','than','so','because','also']);
      return q.toLowerCase().split(/\s+/).map(w => w.replace(/[^a-z0-9]/g, '')).filter(w => w.length >= 3 && !stop.has(w));
    };
    for (const q of ['When did we move the meeting to Friday?', "What's the Q3 budget (in USD)?", 'how many hours did I spend on yoga', 'e-mail re: API-key rotation #42',
      'Did Zoë like the café in Málaga?', 'naïve résumé for the “Hadestown” tour', 'Marinestützpunkt Überblick', 'Привет meeting notes']) {
      expect(extractKeywords(q)).toEqual(before(q));
    }
  });

  test('words with Hangul, kana or Han count from two characters, and kana and Han are kept', () => {
    expect(extractKeywords('회의 일정')).toEqual(['회의', '일정']);
    expect(extractKeywords('会議の日程')).toEqual(['会議の日程']);
    expect(extractKeywords('リリース 日程?')).toEqual(['リリース', '日程']);
    expect(extractKeywords('发布 日期')).toEqual(['发布', '日期']);
  });

  test('a single CJK character is not a keyword', () => {
    expect(extractKeywords('차 회의')).toEqual(['회의']);
  });
});

describe('matching a keyword by its parts', () => {
  test('a Korean word matches the same word with another particle', () => {
    expect(keywordNeedle('회의는 다음 주로 미뤘습니다', '회의를')).toBe('회의');
  });

  test('a Japanese query without spaces matches its longest phrase in the text', () => {
    expect(keywordNeedle('リリースの日程は金曜日に決まった', 'リリースの日程はいつ')).toBe('リリースの日程は');
  });

  test('a two-character word has no smaller part, and an English word is matched whole only', () => {
    expect(keywordNeedle('회의는', '일정')).toBeNull();
    expect(keywordNeedle('we met on friday', 'meeting')).toBeNull();
  });

  test('a whole keyword wins over a part of another, even a later one', () => {
    const lower = 'aaa 미뤘다 bbb 회의 ccc';
    expect(firstKeywordMatch(lower, ['미뤘습니다', '회의'])).toEqual({ pos: lower.indexOf('회의'), len: 2 });
  });

  test('among parts, the longer one wins over the earlier one', () => {
    const lower = 'xx 일정 yy 배포하려면 zz';
    expect(firstKeywordMatch(lower, ['일정은', '배포하려고'])).toEqual({ pos: lower.indexOf('배포하려'), len: 4 });
  });

  test('the snippet marks the match', () => {
    expect(keywordSnippet('어제 회의를 다음 주로 미뤘습니다', '회의')).toBe('어제 «회의»를 다음 주로 미뤘습니다');
    expect(keywordSnippet(`${filler(100, '가')} 회의 ${filler(100, '나')}`, '회의', 10)).toBe(`…${filler(9, '가')} «회의» ${filler(9, '나')}…`);
  });
});

describe('slices around a CJK match', () => {
  test('relevantSlice finds a Korean word with another particle in the middle of a long text', () => {
    const raw = `${filler(5000, '점심 메뉴 이야기. ')}회의는 다음 주로 미뤘습니다. ${filler(5000, '날씨 이야기. ')}`;
    expect(relevantSlice(raw, '회의를 언제로 미뤘지', 3000)).toContain('회의는 다음 주로 미뤘습니다');
  });

  test('relevantSlice finds a Japanese phrase from a question written without spaces', () => {
    const raw = `${filler(5000, '天気の話をした。')}リリースの日程は金曜日に決まった。${filler(5000, 'ランチの話をした。')}`;
    expect(relevantSlice(raw, 'リリースの日程はいつ', 3000)).toContain('リリースの日程は金曜日に決まった');
  });

  test('multiMatchSlice gathers every place a two-character Korean word occurs', () => {
    const raw = `${filler(4000, '날씨 이야기. ')}첫 회의는 월요일. ${filler(4000, '날씨 이야기. ')}두 번째 회의를 수요일로. ${filler(4000, '날씨 이야기. ')}`;
    const got = multiMatchSlice(raw, '회의', 3000, 600);
    expect(got).toContain('첫 회의는 월요일');
    expect(got).toContain('두 번째 회의를 수요일로');
  });
});
