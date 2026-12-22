// Finding the words of a query inside a text — used to cut raw text around a match (context slices, reranker input) and for recall's snippet.

/** Hangul, kana or Han — text in these scripts does not split into words at spaces: a Korean particle stays attached to its word, and Japanese and Chinese are written without spaces. */
export const CJK_CHAR = /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

const STOP_WORDS = new Set([
  'a','an','the','is','are','was','were','do','does','did','what','where','when','who','how','why',
  'can','could','would','should','will','may','might','i','you','my','your','me','to','of','in','at',
  'on','for','and','or','but','it','this','that','these','those','with','from','by','as','about','have',
  'had','has','be','been','being','if','then','than','so','because','also',
]);

/** Latin words count from three characters (stop words dropped), words with CJK characters from two — most Korean, Japanese and Chinese nouns are two characters long.
 *  A word without CJK characters keeps only a-z and 0-9, as the memory system was measured — 'café' becomes 'caf'. */
export function extractKeywords(query: string): string[] {
  return query.toLowerCase().split(/\s+/)
    .map(w => w.replace(CJK_CHAR.test(w) ? /[^\p{L}\p{N}]/gu : /[^a-z0-9\uAC00-\uD7A3]/g, ''))
    .filter(w => (CJK_CHAR.test(w) ? w.length >= 2 : w.length >= 3) && !STOP_WORDS.has(w));
}

// Bounds the part search for a long query written without spaces.
const MAX_PART = 64;

/** The longest part of kw — two characters or more, shorter than kw — that occurs in lower; a tie goes to the part that comes first in kw (a Korean stem comes before its particle). */
function longestPart(lower: string, kw: string): string | null {
  const cs = Array.from(kw);
  const limit = Math.min(cs.length - 1, MAX_PART);
  let best: string | null = null;
  let bestLen = 1;
  for (let s = 0; s + bestLen + 1 <= cs.length; s++) {
    // Only a part longer than the best so far is worth checking, and a part can only occur if its own front does — so each start costs one failed check at most.
    let len = bestLen + 1;
    while (len <= limit && s + len <= cs.length) {
      const part = cs.slice(s, s + len).join('');
      if (!lower.includes(part)) break;
      best = part; bestLen = len; len++;
    }
  }
  return best;
}

/** What to look for in the text for one keyword: the keyword itself, else — for a keyword with CJK characters — its longest part that occurs (the same word with another particle, or one phrase of a Japanese query written without spaces). */
export function keywordNeedle(lower: string, kw: string): string | null {
  if (lower.includes(kw)) return kw;
  return CJK_CHAR.test(kw) ? longestPart(lower, kw) : null;
}

/** The earliest whole keyword in lower; only when none occurs, the longest part of a CJK keyword — a shorter part is weaker evidence, so length decides before position. */
export function firstKeywordMatch(lower: string, keywords: string[]): { pos: number; len: number } | null {
  let best: { pos: number; len: number } | null = null;
  for (const kw of keywords) {
    const pos = lower.indexOf(kw);
    if (pos >= 0 && (!best || pos < best.pos)) best = { pos, len: kw.length };
  }
  if (best) return best;
  for (const kw of keywords) {
    if (!CJK_CHAR.test(kw)) continue;
    const part = longestPart(lower, kw);
    if (!part) continue;
    const pos = lower.indexOf(part);
    if (!best || part.length > best.len || (part.length === best.len && pos < best.pos)) best = { pos, len: part.length };
  }
  return best;
}

/** A short excerpt around the first match, the match marked with «» — the same marks the full-text snippet uses. */
export function keywordSnippet(text: string, query: string, radius = 40): string {
  const m = firstKeywordMatch(text.toLowerCase(), extractKeywords(query));
  if (!m) return text.length <= radius * 2 ? text : `${text.slice(0, radius * 2)}…`;
  const s = Math.max(0, m.pos - radius), e = Math.min(text.length, m.pos + m.len + radius);
  return `${s > 0 ? '…' : ''}${text.slice(s, m.pos)}«${text.slice(m.pos, m.pos + m.len)}»${text.slice(m.pos + m.len, e)}${e < text.length ? '…' : ''}`;
}
