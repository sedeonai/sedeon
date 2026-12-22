export type ScorerKind = 'openai' | 'stub';
export const SCORE_MODEL_DEFAULT = 'gpt-4o-mini';

export interface ScoreResult {
  score: number;            // clamped to an integer 1~10
  reason?: string;
}

export interface Scorer {
  kind: ScorerKind;
  model: string;
  score(text: string): Promise<ScoreResult>;
  stats(): { hits: number; misses: number; size: number };
}

export interface ScorerOpts {
  kind?: ScorerKind;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  cache_size?: number;
}

const SYSTEM_PROMPT = `You are a conversation importance scorer. Read the given utterance and score it with an integer from 1 to 10.

Criteria:
- 1~3: small talk/greetings/filler ("lol", "hi", "okay")
- 4~6: everyday information exchange, light questions/answers
- 7~8: appointments, plans, decisions, important facts
- 9~10: declarations of core intent, life decisions, anniversaries, names, major events

Output JSON only:
{ "score": integer 1~10, "reason": "about 10 characters" }`;

class SmallLRU<V> {
  private cap: number;
  private map: Map<string, V>;
  hits = 0;
  misses = 0;
  constructor(cap: number) {
    this.cap = Math.max(1, cap);
    this.map = new Map();
  }
  get(k: string): V | undefined {
    const v = this.map.get(k);
    if (v !== undefined) {
      // re-insert to refresh recency
      this.map.delete(k);
      this.map.set(k, v);
      this.hits++;
      return v;
    }
    this.misses++;
    return undefined;
  }
  set(k: string, v: V): void {
    if (this.map.has(k)) this.map.delete(k);
    this.map.set(k, v);
    if (this.map.size > this.cap) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }
  get size(): number { return this.map.size; }
}

function clampScore(n: unknown): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 5;
  return Math.max(1, Math.min(10, Math.round(n)));
}

function makeOpenAIScorer(opts: ScorerOpts): Scorer {
  const apiKeyEnv = process.env['SEDEON_SCORE_API_KEY_ENV'] ?? 'OPENAI_API_KEY';
  const apiKey = opts.apiKey ?? process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`OpenAI scorer: ${apiKeyEnv} required`);
  const model = opts.model ?? process.env['SEDEON_SCORE_MODEL'] ?? SCORE_MODEL_DEFAULT;
  const baseUrl = opts.baseUrl ?? process.env['SEDEON_SCORE_BASE_URL'] ?? 'https://api.openai.com/v1';
  const cache = new SmallLRU<ScoreResult>(opts.cache_size ?? 1024);

  return {
    kind: 'openai',
    model,
    async score(text: string): Promise<ScoreResult> {
      const cached = cache.get(text);
      if (cached) return cached;

      let res: Response;
      for (let attempt = 0; ; attempt++) {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              { role: 'user', content: text },
            ],
            response_format: { type: 'json_object' },
            temperature: 0,
          }),
        });
        if (res.ok) break;
        const retryable = res.status === 429 || res.status === 502 ||
                          res.status === 503 || res.status === 504;
        if (!retryable || attempt >= 5) break;
        const ra = Number(res.headers.get('retry-after')) || 0;
        const waitMs = ra > 0 ? ra * 1000 : Math.min(16000, 1000 * 2 ** attempt);
        await new Promise((r) => setTimeout(r, waitMs));
      }
      if (!res.ok) {
        const t = await res.text();
        throw new Error(`OpenAI scorer failed: ${res.status} ${t.slice(0, 200)}`);
      }
      const body = await res.json() as {
        choices: Array<{ message: { content: string } }>;
      };
      const raw = body.choices[0]?.message.content;
      if (!raw) throw new Error('OpenAI scorer: empty response');

      let parsed: unknown;
      try { parsed = JSON.parse(raw); }
      catch { throw new Error(`OpenAI scorer: invalid JSON: ${raw.slice(0, 200)}`); }

      const o = (parsed ?? {}) as Record<string, unknown>;
      const result: ScoreResult = {
        score: clampScore(o['score']),
        reason: typeof o['reason'] === 'string' ? o['reason'] : undefined,
      };
      cache.set(text, result);
      return result;
    },
    stats() { return { hits: cache.hits, misses: cache.misses, size: cache.size }; },
  };
}

function makeStubScorer(opts: ScorerOpts): Scorer {
  const model = opts.model ?? 'stub-deterministic';
  const cache = new SmallLRU<ScoreResult>(opts.cache_size ?? 1024);
  const customMap: ((text: string) => number) | undefined =
    (opts as ScorerOpts & { map?: (t: string) => number }).map;

  return {
    kind: 'stub',
    model,
    async score(text: string): Promise<ScoreResult> {
      const cached = cache.get(text);
      if (cached) return cached;
      let s: number;
      if (customMap) {
        s = clampScore(customMap(text));
      } else {
        // \b word boundaries do not work consistently for Hangul, so match as substrings.
        const hi = /(결정|약속|미팅|회의|deadline|내일|모레|중요|기억해|반드시)/.test(text);
        const lo = (/^(ㅋ+|ㅎ+|ok|넵|네|음|어|hi|hello|안녕)$/i.test(text.trim())) ||
                   (text.trim().length < 4);
        if (hi) s = 8;
        else if (lo) s = 2;
        else s = Math.min(7, Math.max(3, Math.ceil(text.length / 30)));
      }
      const result: ScoreResult = { score: s, reason: 'stub' };
      cache.set(text, result);
      return result;
    },
    stats() { return { hits: cache.hits, misses: cache.misses, size: cache.size }; },
  };
}

export function makeScorer(opts: ScorerOpts = {}): Scorer {
  const kind: ScorerKind = opts.kind
    ?? (process.env['SEDEON_SCORER'] as ScorerKind | undefined)
    ?? 'openai';
  if (kind === 'stub') return makeStubScorer(opts);
  if (kind === 'openai') return makeOpenAIScorer(opts);
  throw new Error(`unknown scorer kind: ${kind}`);
}

/** For tests — a stub with an arbitrary mapping forced in. */
export function makeStubScorerWithMap(map: (text: string) => number): Scorer {
  return makeStubScorer({ kind: 'stub', map } as ScorerOpts & { map: typeof map });
}
