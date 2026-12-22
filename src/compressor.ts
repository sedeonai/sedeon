import { openaiWaitMs, isRetryableStatus, fallbackBackoffMs, DEFAULT_MAX_RETRIES } from './openai-retry.ts';
import { resolveOpenAICompatBinding } from './llm-provider.ts';

export type CompressorKind = 'openai' | 'stub';
// Connecting to OpenAI directly needs a model name without the provider prefix, so there are two defaults.
export const COMPRESS_MODEL_DEFAULT = 'deepseek/deepseek-v4-flash';
export const COMPRESS_MODEL_OPENAI_DEFAULT = 'gpt-4o-mini';

export interface CompressEventInput {
  id: string;
  kind: string;
  content: string;
  ts: number;
}

export interface StandardMeta {
  location: string | null;
  intent: { goal: string; deadline?: string } | null;
  causality: string[];
  future: { action: string; by?: string } | null;
  confidence: number;
  referenced_dates: string[];
}

export interface CompressOutput {
  topic_summary: string;
  type: 'core' | 'episodic' | 'semantic' | 'procedural' | 'resource' | 'kv';
  tmt_level: 'raw' | 'session' | 'daily' | 'weekly' | 'persona';
  compiled_truth: string | null;
  meta: StandardMeta;
}

export interface Compressor {
  kind: CompressorKind;
  model: string;
  compress(input: { events: CompressEventInput[] }): Promise<CompressOutput>;
}

export interface CompressorOpts {
  kind?: CompressorKind;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
}

const SYSTEM_PROMPT = `You are a conversation memory extractor. Analyze the given events and output the JSON below.

Include every required key; leave none out:
{
  "topic_summary": string,        // a one-sentence summary of about 50 tokens
  "type": "episodic" | "semantic" | "procedural" | "core" | "resource" | "kv",
  "tmt_level": "session" | "daily" | "weekly" | "persona",
  "compiled_truth": string | null,  // the core that has settled into fact (null for opinions and guesses)
  "meta": {
    "location": string | null,
    "intent": { "goal": string, "deadline": ISO8601 string optional } | null,
    "causality": string[],        // cite the input event ids (source tracking)
    "future": { "action": string, "by": ISO8601 string optional } | null,
    "confidence": number,         // 0~1, confidence in the extraction
    "referenced_dates": string[]  // M-1 time anchoring: relative/absolute time expressions in the content, converted to ISO YYYY-MM-DD
  }
}

Classification guide:
- "episodic": an event at a specific time (most conversations)
- "semantic": general facts/knowledge ("X is Y")
- "procedural": methods/procedures/workflows
- "core": always-in-context, constitution level (mission, core principles)
- if the type is unclear, episodic

tmt_level defaults to session. Regular retrospectives and daily wrap-ups are daily. Permanent facts are persona.

**Preserve proper nouns (added 2026-05-18 after the Phase F diagnosis)**:
- Place names ("Serenity Yoga", "Modern Art Museum"), names of people, products and organizations, titles of books/movies/songs, and brand names go into topic_summary and compiled_truth *exactly as in the original*.
- Do not generalize or abstract them (no expressions like "the yoga studio" or "an art museum" — use the original name).
- Reason: when a downstream LLM answers a question like "Where do I take yoga?" from retrieved memory, it can answer only if *the original proper noun is still there*.

**Extracting referenced_dates (M-1 Phase F.5 time anchoring, 2026-05-22)**:
- The ts field (ISO8601 timestamp) of an input event is when the session took place — the reference point for every relative time expression.
- Whenever you find an expression in the content that points to a time, convert it to ISO YYYY-MM-DD and put it in the referenced_dates array.
- Examples of expressions to handle (assuming ts=2023-03-04):
  - "today" / "tonight" → "2023-03-04"
  - "yesterday" → "2023-03-03"
  - "last Friday" → the Friday just before (2023-03-03)
  - "two weeks ago" / "last month" → "2023-02-18" / "2023-02-04"
  - "next Tuesday" → the Tuesday just after
  - absolute forms "March 10" / "June 3rd, 2023" → "2023-03-10" / "2023-06-03"
- If it *cannot be interpreted*, or there is *no* time expression *at all*, an empty array \`[]\`. Do not guess.
- If one memory mentions several points in time, put in *all* of them (e.g. ["2023-03-04", "2023-01-18"]).
- Reason: when a downstream LLM answers questions like "How many weeks ago" / "What event happened on March 10", *the converted absolute dates* are essential for ranking + reasoning.

<!-- Earlier atomic fact decomposition guide removed (2026-05-22): attempts to borrow the honcho concept showed a trade-off pattern in t36/t37
       t36 (atomic everything): with -6.2pp / no +8.3pp swap. The *format-dependent* pattern again.
       t37 (topic unified + compiled atomic): topic abstraction made retrieval miss 81% = catastrophic.
       Conclusion: in our setting, atomic fact decomposition is a *net loss on the with-meta benchmark*. Keeping the baseline is the answer.
       See study notes §16.9 + §16.10. -->


Respond with JSON only, no other text.`;

// With this prompt, some Korean input came back in English, as some Japanese input did with the Korean prompt it was
// translated from. The hint names the language only when the events are mostly in it, so every other request gets the
// prompt unchanged — a general "write in the input's language" rule in the Korean prompt pulled English input into Korean.
const languageHint = (language: string): string =>
  `\n\nOutput language: the input events are in ${language} — write the text in topic_summary, compiled_truth and meta in ${language}.`;

/** The system prompt for one compression: the prompt, plus a language hint — Japanese when kana outnumber Hangul and Japanese script outnumbers Latin letters, Korean when Hangul outnumbers both kana and Latin letters. */
export function compressSystemPrompt(events: ReadonlyArray<{ content: string }>): string {
  const text = events.map((e) => e.content).join('\n');
  const count = (re: RegExp): number => text.match(re)?.length ?? 0;
  const kana = count(/[぀-ヿ]/g);
  const hangul = count(/[가-힣]/g);
  const han = count(/[一-鿿]/g);
  const latin = count(/[A-Za-z]/g);
  if (kana > hangul && kana + han > latin) return SYSTEM_PROMPT + languageHint('Japanese');
  if (hangul > kana && hangul > latin) return SYSTEM_PROMPT + languageHint('Korean');
  return SYSTEM_PROMPT;
}

function makeOpenAICompressor(opts: CompressorOpts): Compressor {
  const { baseUrl, model, apiKeyEnv } = resolveOpenAICompatBinding({
    baseUrl: opts.baseUrl, model: opts.model,
    baseUrlEnv: 'SEDEON_COMPRESS_BASE_URL', modelEnv: 'SEDEON_COMPRESS_MODEL',
    keyEnvEnv: 'SEDEON_COMPRESS_API_KEY_ENV',
    openrouterModel: COMPRESS_MODEL_DEFAULT, openaiModel: COMPRESS_MODEL_OPENAI_DEFAULT,
  });
  const apiKey = opts.apiKey ?? process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`OpenAI compressor: ${apiKeyEnv} required`);

  return {
    kind: 'openai',
    model,
    async compress(input): Promise<CompressOutput> {
      const userPayload = JSON.stringify(
        input.events.map((e) => ({
          id: e.id,
          kind: e.kind,
          ts: new Date(e.ts).toISOString(),
          content: e.content,
        })),
      );

      let res: Response;
      for (let attempt = 0; ; attempt++) {
        // Also retry network failures and timeouts that fetch throws — if they escape the loop, the facts of that chunk are lost for good.
        const timeoutMs = Number(process.env['SEDEON_COMPRESS_TIMEOUT_MS'] ?? '') || 180_000;
        try {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: compressSystemPrompt(input.events) },
              { role: 'user', content: userPayload },
            ],
            response_format: { type: 'json_object' },
            temperature: 0.2,  // more deterministic (summaries need consistency)
          }),
        });
        } catch (e) {
          const err = e as Error & { cause?: { code?: string } };
          const why = `${err.name}${err.cause?.code ? '/' + err.cause.code : ''}: ${err.message.slice(0, 80)}`;
          if (attempt >= DEFAULT_MAX_RETRIES) {
            throw new Error(`compress: network failure ${DEFAULT_MAX_RETRIES + 1} times — ${why}`);
          }
          console.warn(`[compress] network failure (${why}) — retry ${attempt + 1}/${DEFAULT_MAX_RETRIES}`);
          await new Promise((r) => setTimeout(r, fallbackBackoffMs(attempt)));
          continue;
        }
        if (res.ok) break;
        if (!isRetryableStatus(res.status) || attempt >= DEFAULT_MAX_RETRIES) break;
        const headerWait = openaiWaitMs(res);
        const waitMs = headerWait > 0 ? headerWait : fallbackBackoffMs(attempt);
        console.warn(`[compress] HTTP ${res.status} — retry ${attempt + 1}/${DEFAULT_MAX_RETRIES} in ${waitMs}ms`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`OpenAI compress failed: ${res.status} ${text.slice(0, 200)}`);
      }
      const body = await res.json() as {
        choices: Array<{ message: { content: string } }>;
      };
      const raw = body.choices[0]?.message.content;
      if (!raw) throw new Error('OpenAI compress: empty response');

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        throw new Error(`OpenAI compress: invalid JSON: ${raw.slice(0, 200)}`);
      }
      return validateAndNormalize(parsed);
    },
  };
}

function makeStubCompressor(opts: CompressorOpts): Compressor {
  const model = opts.model ?? 'stub-deterministic';
  return {
    kind: 'stub',
    model,
    async compress(input): Promise<CompressOutput> {
      const firstUtterance = input.events.find((e) => e.kind === 'utterance');
      const topic = (firstUtterance?.content ?? input.events[0]?.content ?? '').slice(0, 80);
      return {
        topic_summary: topic,
        type: 'episodic',
        tmt_level: 'session',
        compiled_truth: null,
        meta: {
          location: null,
          intent: null,
          causality: input.events.map((e) => e.id),
          future: null,
          confidence: 0.5,
          referenced_dates: [],
        },
      };
    },
  };
}

const TYPES = ['core', 'episodic', 'semantic', 'procedural', 'resource', 'kv'] as const;
// 'raw' is accepted though the prompt does not offer it — kept as the memory system was measured.
const LEVELS = ['raw', 'session', 'daily', 'weekly', 'persona'] as const;

export function validateAndNormalize(p: unknown): CompressOutput {
  if (typeof p !== 'object' || p === null) {
    throw new Error(`compress output: not an object`);
  }
  const o = p as Record<string, unknown>;
  const topic_summary = typeof o['topic_summary'] === 'string' ? o['topic_summary'] : '';
  if (!topic_summary) throw new Error('compress output: topic_summary missing');

  const type = TYPES.includes(o['type'] as never)
    ? (o['type'] as CompressOutput['type'])
    : 'episodic';
  const tmt_level = LEVELS.includes(o['tmt_level'] as never)
    ? (o['tmt_level'] as CompressOutput['tmt_level'])
    : 'session';
  const compiled_truth = typeof o['compiled_truth'] === 'string' ? o['compiled_truth'] : null;

  const metaRaw = (o['meta'] ?? {}) as Record<string, unknown>;
  const meta: StandardMeta = {
    location: typeof metaRaw['location'] === 'string' ? metaRaw['location'] : null,
    intent: validateIntent(metaRaw['intent']),
    causality: Array.isArray(metaRaw['causality'])
      ? (metaRaw['causality'] as unknown[]).filter((x) => typeof x === 'string') as string[]
      : [],
    future: validateFuture(metaRaw['future']),
    confidence: typeof metaRaw['confidence'] === 'number'
      ? Math.max(0, Math.min(1, metaRaw['confidence']))
      : 0.5,
    referenced_dates: Array.isArray(metaRaw['referenced_dates'])
      ? (metaRaw['referenced_dates'] as unknown[])
          .filter((x): x is string => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x))
      : [],
  };

  return { topic_summary, type, tmt_level, compiled_truth, meta };
}

function validateIntent(x: unknown): StandardMeta['intent'] {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (typeof o['goal'] !== 'string') return null;
  const deadline = typeof o['deadline'] === 'string' ? o['deadline'] : undefined;
  return deadline ? { goal: o['goal'], deadline } : { goal: o['goal'] };
}

function validateFuture(x: unknown): StandardMeta['future'] {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (typeof o['action'] !== 'string') return null;
  const by = typeof o['by'] === 'string' ? o['by'] : undefined;
  return by ? { action: o['action'], by } : { action: o['action'] };
}

export function makeCompressor(opts: CompressorOpts = {}): Compressor {
  const kind: CompressorKind = opts.kind
    ?? (process.env['SEDEON_COMPRESSOR'] as CompressorKind | undefined)
    ?? 'openai';
  if (kind === 'stub') return makeStubCompressor(opts);
  if (kind === 'openai') return makeOpenAICompressor(opts);
  throw new Error(`unknown compressor kind: ${kind}`);
}
