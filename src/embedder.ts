import { openaiWaitMs, isRetryableStatus, fallbackBackoffMs, DEFAULT_MAX_RETRIES } from './openai-retry.ts';
import { resolveOpenAICompatBinding } from './llm-provider.ts';

// Change together with memories.embedding vector(384) in the schema — changing the dimension means changing the DB column too, and pgvector HNSW indexes up to 2000 dimensions, so anything larger is not indexed.
export const EMBED_DIM_DEFAULT = Number(process.env['SEDEON_EMBEDDING_DIM'] ?? '384');
// The default path is OpenRouter, so the model name gets an openai/ prefix.
export const EMBED_MODEL_DEFAULT = 'openai/text-embedding-3-small';
export const EMBED_MODEL_OPENAI_DEFAULT = 'text-embedding-3-small';

export type EmbedderKind = 'openai' | 'stub';

export interface Embedder {
  kind: EmbedderKind;
  dim: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface EmbedderOpts {
  kind?: EmbedderKind;
  model?: string;
  dim?: number;
  apiKey?: string;
  baseUrl?: string;
}

function makeOpenAIEmbedder(opts: EmbedderOpts): Embedder {
  const { baseUrl, model, apiKeyEnv } = resolveOpenAICompatBinding({
    baseUrl: opts.baseUrl, model: opts.model,
    baseUrlEnv: 'SEDEON_EMBEDDER_BASE_URL', modelEnv: 'SEDEON_EMBEDDING_MODEL',
    keyEnvEnv: 'SEDEON_EMBEDDER_API_KEY_ENV',
    openrouterModel: EMBED_MODEL_DEFAULT, openaiModel: EMBED_MODEL_OPENAI_DEFAULT,
  });
  const apiKey = opts.apiKey ?? process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`OpenAI embedder: ${apiKeyEnv} required`);
  const dim = opts.dim ?? EMBED_DIM_DEFAULT;

  return {
    kind: 'openai',
    dim,
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      for (let attempt = 0; ; attempt++) {
        // Network errors · timeouts are retried too — embedding is deterministic for the same text · model, so a retry does not change what is stored.
        const timeoutMs = Number(process.env['SEDEON_EMBED_TIMEOUT_MS'] ?? '') || 120_000;
        let res: Response;
        try {
          res = await fetch(`${baseUrl}/embeddings`, {
            method: 'POST',
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
              'Authorization': `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model, input: texts, dimensions: dim, encoding_format: 'float',
            }),
          });
        } catch (e) {
          if (attempt >= DEFAULT_MAX_RETRIES) {
            throw new Error(`OpenAI embed: network failure ${DEFAULT_MAX_RETRIES + 1} times — ${(e as Error).message.slice(0, 120)}`);
          }
          console.warn(`[embed] network failure (${(e as Error).name}) — retry ${attempt + 1}/${DEFAULT_MAX_RETRIES}`);
          await new Promise(r => setTimeout(r, fallbackBackoffMs(attempt)));
          continue;
        }
        if (isRetryableStatus(res.status)) {
          // Even for 429, insufficient_quota is a permanent failure so it is not retried — retrying would wait minutes in vain.
          if (res.status === 429) {
            const peek = (await res.clone().text()).slice(0, 500);
            if (peek.includes('insufficient_quota') || peek.includes('exceeded your current quota')) {
              throw new Error(`OpenAI embed: insufficient_quota — set SEDEON_EMBEDDER_BASE_URL or refill billing. body=${peek.slice(0, 200)}`);
            }
          }
          if (attempt >= DEFAULT_MAX_RETRIES) {
            throw new Error(`OpenAI embed: ${res.status} after ${DEFAULT_MAX_RETRIES} retries`);
          }
          const headerWait = openaiWaitMs(res);
          const wait = headerWait > 0 ? headerWait : fallbackBackoffMs(attempt);
          await new Promise(r => setTimeout(r, wait));
          continue;
        }
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`OpenAI embed failed: ${res.status} ${text.slice(0, 200)}`);
        }
        const body = await res.json() as {
          data: Array<{ embedding: number[]; index: number }>;
        };
        // Do not trust the order of response data; align to input order by index.
        const sorted = [...body.data].sort((a, b) => a.index - b.index);
        return sorted.map((d) => d.embedding);
      }
    },
  };
}

function makeStubEmbedder(opts: EmbedderOpts): Embedder {
  const dim = opts.dim ?? EMBED_DIM_DEFAULT;
  return {
    kind: 'stub',
    dim,
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((t) => {
        const seed = BigInt(Bun.hash(t) as number | bigint);
        const vec = new Array<number>(dim);
        let s = Number(seed & 0xffffffffn);
        let norm = 0;
        for (let i = 0; i < dim; i++) {
          // simple LCG
          s = (s * 1664525 + 1013904223) >>> 0;
          const v = (s / 0xffffffff) * 2 - 1;
          vec[i] = v;
          norm += v * v;
        }
        const n = Math.sqrt(norm) || 1;
        for (let i = 0; i < dim; i++) vec[i]! /= n;
        return vec;
      });
    },
  };
}

export function makeEmbedder(opts: EmbedderOpts = {}): Embedder {
  const kind: EmbedderKind = opts.kind
    ?? (process.env['SEDEON_EMBEDDER'] as EmbedderKind | undefined)
    ?? 'openai';
  if (kind === 'stub') return makeStubEmbedder(opts);
  if (kind === 'openai') return makeOpenAIEmbedder(opts);
  throw new Error(`unknown embedder kind: ${kind}`);
}

export function toVectorLiteral(vec: number[]): string {
  return `[${vec.join(',')}]`;
}
