export type NoiseKind = 'heuristic' | 'openai';
export const NOISE_MODEL_DEFAULT = 'gpt-4o-mini';

export interface NoiseVerdict {
  noise: boolean;
  reason: string;
}

export interface NoiseClassifier {
  kind: NoiseKind;
  classify(text: string): Promise<NoiseVerdict>;
}

export interface NoiseClassifierOpts {
  kind?: NoiseKind;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
}

// Filters only noise — importance cannot be known at observation time, so even weak-looking observations are kept (exact duplicates are filtered first by observe.ts).
const MIN_CONTENT_LEN = 3;

const HAS_CONTENT_CHAR = /[\p{L}\p{N}]/u;
const REPEAT_CHAR = /^(.)\1{3,}$/u;

export function classifyNoiseHeuristic(text: string): NoiseVerdict {
  const t = text.trim();
  if (t.length === 0) return { noise: true, reason: 'empty' };
  if (t.length < MIN_CONTENT_LEN) return { noise: true, reason: 'too_short' };
  if (!HAS_CONTENT_CHAR.test(t)) return { noise: true, reason: 'no_content' };

  const collapsed = t.replace(/\s+/g, '');
  if (REPEAT_CHAR.test(collapsed)) return { noise: true, reason: 'repeat_char' };

  // Repeating the same word manipulates full-text search ranking — many tokens with a low unique ratio count as noise.
  const tokens = t.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length >= 8) {
    const uniqueRatio = new Set(tokens).size / tokens.length;
    if (uniqueRatio < 0.3) return { noise: true, reason: 'keyword_spam' };
  }
  return { noise: false, reason: 'clean' };
}

function makeHeuristicClassifier(): NoiseClassifier {
  return {
    kind: 'heuristic',
    async classify(text: string): Promise<NoiseVerdict> {
      return classifyNoiseHeuristic(text);
    },
  };
}

const SYSTEM_PROMPT = `You are a noise classifier for external observation records. Judge only whether the given text is a meaningful observation
or noise (spam / broken text / meaningless junk / keyword stuffing meant to manipulate search).

Never judge importance — if the meaning gets across, noise=false, even when it looks trivial.
Look only at "Is this an observation a person can read and understand?"

Output JSON only: { "noise": true|false, "reason": "about 10 characters" }`;

function makeOpenAIClassifier(opts: NoiseClassifierOpts): NoiseClassifier {
  const apiKeyEnv = process.env['SEDEON_NOISE_API_KEY_ENV']
    ?? process.env['SEDEON_SCORE_API_KEY_ENV'] ?? 'OPENAI_API_KEY';
  const apiKey = opts.apiKey ?? process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`OpenAI noise classifier: ${apiKeyEnv} required`);
  const model = opts.model
    ?? process.env['SEDEON_NOISE_MODEL'] ?? process.env['SEDEON_SCORE_MODEL'] ?? NOISE_MODEL_DEFAULT;
  const baseUrl = opts.baseUrl
    ?? process.env['SEDEON_NOISE_BASE_URL'] ?? process.env['SEDEON_SCORE_BASE_URL'] ?? 'https://api.openai.com/v1';

  return {
    kind: 'openai',
    async classify(text: string): Promise<NoiseVerdict> {
      const fast = classifyNoiseHeuristic(text);
      if (fast.noise) return fast;

      let res: Response;
      for (let attempt = 0; ; attempt++) {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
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
        throw new Error(`OpenAI noise classifier failed: ${res.status} ${t.slice(0, 200)}`);
      }
      const body = await res.json() as { choices: Array<{ message: { content: string } }> };
      const raw = body.choices[0]?.message.content;
      if (!raw) throw new Error('OpenAI noise classifier: empty response');
      let parsed: unknown;
      try { parsed = JSON.parse(raw); }
      catch { throw new Error(`OpenAI noise classifier: invalid JSON: ${raw.slice(0, 200)}`); }
      const o = (parsed ?? {}) as Record<string, unknown>;
      const isNoise = o['noise'] === true;
      const reason = typeof o['reason'] === 'string' ? `llm:${o['reason']}` : (isNoise ? 'llm:noise' : 'clean');
      return { noise: isNoise, reason: isNoise ? reason : 'clean' };
    },
  };
}

export function makeNoiseClassifier(opts: NoiseClassifierOpts = {}): NoiseClassifier {
  const kind: NoiseKind = opts.kind
    ?? (process.env['SEDEON_NOISE_CLASSIFIER'] as NoiseKind | undefined)
    ?? 'heuristic';
  if (kind === 'heuristic') return makeHeuristicClassifier();
  if (kind === 'openai') return makeOpenAIClassifier(opts);
  throw new Error(`unknown noise classifier kind: ${kind}`);
}
