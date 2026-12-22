import {
  openaiWaitMs, isRetryableStatus, fallbackBackoffMs, DEFAULT_MAX_RETRIES,
} from './openai-retry.ts';
import { resolveOpenAICompatBinding } from './llm-provider.ts';

export interface Triple {
  s: string;
  p: string;
  o: string;
}

export interface Extracted {
  phrases: string[];
  triples: Triple[];
}

export type ExtractorKind = 'openai' | 'stub';

export interface KgExtractor {
  readonly kind: ExtractorKind;
  readonly model: string;
  extract(text: string): Promise<Extracted>;
}

export interface ExtractorOpts {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  provider?: { only?: string[]; quantizations?: string[] };
}

const KG_MODEL_DEFAULT = 'deepseek/deepseek-v4-flash';
const KG_MODEL_OPENAI_DEFAULT = 'gpt-4o-mini';

const SYSTEM_PROMPT = `Extract noun phrases and relations from the given text.

Output a single JSON object with this shape:
{
  "phrases": ["normalized noun phrase 1", "normalized noun phrase 2", ...],
  "triples": [{"s": "subject", "p": "predicate", "o": "object"}, ...]
}

Rules:
- Noun phrases: lowercase, singular form (e.g., "project alpha", "user feedback").
  Include people, organizations, locations, concrete objects, abstract concepts.
  Exclude pronouns ("he", "it") and filler words.
- Triples: extract (subject, predicate, object) facts. Subject and object MUST appear
  in phrases array. Predicate is a short verb phrase (e.g., "works at", "owns",
  "is a kind of"). Keep predicate concise (1-3 words).
- Deduplicate phrases. If a phrase is mentioned multiple times, include it only once.
- Output empty arrays if the text has no extractable entities/relations.
- Output ONLY the JSON object, no markdown fences, no commentary.`;

// The result is stored as kg_nodes.normalized_text and queries go through the same function — changing the rules makes existing indexes and queries disagree.
export function normalize(phrase: string): string {
  if (!phrase) return '';
  let s = phrase.toLowerCase().trim();
  // remove some punctuation (hyphens between words are kept)
  s = s.replace(/[.,;:!?'"`()[\]{}]/g, '');
  s = s.replace(/\s+/g, ' ');
  return s.trim();
}

function dedupePhrases(phrases: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of phrases) {
    const n = normalize(p);
    if (!n) continue;
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function validateAndNormalize(raw: unknown): Extracted {
  if (!raw || typeof raw !== 'object') {
    throw new Error('extractor: response not an object');
  }
  const r = raw as { phrases?: unknown; triples?: unknown };
  const phrases = Array.isArray(r.phrases)
    ? r.phrases.filter((p): p is string => typeof p === 'string')
    : [];
  const triplesRaw = Array.isArray(r.triples) ? r.triples : [];
  const triples: Triple[] = [];
  for (const t of triplesRaw) {
    if (!t || typeof t !== 'object') continue;
    const tt = t as { s?: unknown; p?: unknown; o?: unknown };
    if (typeof tt.s !== 'string' || typeof tt.p !== 'string' || typeof tt.o !== 'string') continue;
    const s = normalize(tt.s);
    const p = tt.p.trim();
    const o = normalize(tt.o);
    if (!s || !p || !o) continue;
    triples.push({ s, p, o });
  }
  return { phrases: dedupePhrases(phrases), triples };
}

function makeOpenAIExtractor(opts: ExtractorOpts): KgExtractor {
  const { baseUrl, model, apiKeyEnv } = resolveOpenAICompatBinding({
    baseUrl: opts.baseUrl, model: opts.model,
    baseUrlEnv: 'SEDEON_KG_BASE_URL', modelEnv: 'SEDEON_KG_MODEL',
    keyEnvEnv: 'SEDEON_KG_API_KEY_ENV',
    openrouterModel: KG_MODEL_DEFAULT, openaiModel: KG_MODEL_OPENAI_DEFAULT,
  });
  const apiKey = opts.apiKey ?? process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`KG extractor: ${apiKeyEnv} required`);

  return {
    kind: 'openai',
    model,
    async extract(text): Promise<Extracted> {
      if (!text || !text.trim()) return { phrases: [], triples: [] };

      const body: Record<string, unknown> = {
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: text },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.0,  // NER favors determinism above all
      };
      // Extraction needs no reasoning, but deepseek-v4 turns it on by default, which is much slower and costlier — turn it off with OpenRouter's reasoning field.
      // Attach it to the v4 family only — earlier models do not support reasoning, and sending it with require_parameters gives a 404.
      if (model.startsWith('deepseek/deepseek-v4') && process.env['SEDEON_KG_REASONING'] !== 'on') {
        body['reasoning'] = { enabled: false };
      }
      if (opts.provider) {
        body['provider'] = opts.provider;  // OpenRouter passthrough
      }

      let res: Response;
      for (let attempt = 0; ; attempt++) {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        if (res.ok) break;
        if (!isRetryableStatus(res.status) || attempt >= DEFAULT_MAX_RETRIES) break;
        const headerWait = openaiWaitMs(res);
        const waitMs = headerWait > 0 ? headerWait : fallbackBackoffMs(attempt);
        await new Promise((r) => setTimeout(r, waitMs));
      }
      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`KG extractor failed: ${res.status} ${txt.slice(0, 200)}`);
      }
      const out = await res.json() as {
        choices: Array<{ message: { content: string } }>;
      };
      const raw = out.choices[0]?.message.content;
      if (!raw) throw new Error('KG extractor: empty response');

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`KG extractor: invalid JSON: ${raw.slice(0, 200)}`);
      }
      return validateAndNormalize(parsed);
    },
  };
}

// Deterministic fake extractor — for wiring tests only, so do not use it to evaluate quality.
function makeStubExtractor(): KgExtractor {
  return {
    kind: 'stub',
    model: 'stub-deterministic',
    async extract(text): Promise<Extracted> {
      if (!text) return { phrases: [], triples: [] };
      const tokens = text.split(/\s+/);
      const candidates = tokens
        .map((t) => t.replace(/[.,;:!?'"`()[\]{}]/g, ''))
        .filter((t) => t.length >= 4)
        .filter((t) => /^[A-Za-z]/.test(t));
      const phrases = dedupePhrases(candidates);
      const triples: Triple[] = [];
      if (phrases.length >= 2 && phrases[0] && phrases[1]) {
        triples.push({ s: phrases[0], p: 'related_to', o: phrases[1] });
      }
      if (phrases.length >= 3 && phrases[1] && phrases[2]) {
        triples.push({ s: phrases[1], p: 'related_to', o: phrases[2] });
      }
      return { phrases, triples };
    },
  };
}

export function makeExtractor(opts: ExtractorOpts = {}): KgExtractor {
  const kind = (process.env['SEDEON_KG_EXTRACTOR'] as ExtractorKind | undefined) ?? 'openai';
  if (kind === 'openai') return makeOpenAIExtractor(opts);
  if (kind === 'stub') return makeStubExtractor();
  throw new Error(`Unknown extractor kind: ${kind as string}`);
}

export function makeStubExtractorForTest(): KgExtractor {
  return makeStubExtractor();
}
