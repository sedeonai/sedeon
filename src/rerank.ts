import { openaiWaitMs, isRetryableStatus, fallbackBackoffMs, DEFAULT_MAX_RETRIES } from './openai-retry.ts';

export interface RerankItem {
  id: string;
  /** Pass the summary — the reranker only judges whether it answers, so it does not need the full text, and shorter is cheaper. */
  text: string;
}

export interface RerankResult {
  order: string[];
  scores: Map<string, number>;
  /** If false, the original ranking is kept — recall does not stop when the reranker dies, so this value tells whether it actually ran. */
  applied: boolean;
  usage?: { total_tokens?: number };
  error?: string;
}

export type RerankProvider = 'jina' | 'local';

export interface RerankOpts {
  provider?: RerankProvider;
  model?: string;
  apiKey?: string;
  topN?: number;
  timeoutMs?: number;
}

async function jinaRerank(
  query: string, items: RerankItem[], opts: RerankOpts,
): Promise<RerankResult> {
  const apiKey = opts.apiKey ?? process.env['JINA_API_KEY'];
  if (!apiKey) return { order: items.map((i) => i.id), scores: new Map(), applied: false, error: 'no JINA_API_KEY' };
  const model = opts.model ?? process.env['SEDEON_RERANK_MODEL'] ?? 'jina-reranker-v3';
  const topN = opts.topN ?? items.length;

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch('https://api.jina.ai/v1/rerank', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          query,
          documents: items.map((i) => i.text),
          top_n: topN,
          return_documents: false,
        }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      });
    } catch (e) {
      return { order: items.map((i) => i.id), scores: new Map(), applied: false, error: `fetch: ${(e as Error).message}` };
    }
    if (res.ok) {
      const out = await res.json() as {
        results: Array<{ index: number; relevance_score: number }>;
        usage?: { total_tokens?: number };
      };
      const scores = new Map<string, number>();
      const ordered: string[] = [];
      for (const r of out.results ?? []) {
        const it = items[r.index];
        if (!it) continue;
        scores.set(it.id, r.relevance_score);
        ordered.push(it.id);
      }
      // Items outside top_n are appended in their original order (so none are lost).
      const seen = new Set(ordered);
      for (const it of items) if (!seen.has(it.id)) ordered.push(it.id);
      return { order: ordered, scores, applied: ordered.length > 0, usage: out.usage };
    }
    if (!isRetryableStatus(res.status) || attempt >= DEFAULT_MAX_RETRIES) {
      const txt = await res.text();
      return { order: items.map((i) => i.id), scores: new Map(), applied: false, error: `${res.status}: ${txt.slice(0, 150)}` };
    }
    const wait = openaiWaitMs(res);
    await new Promise((r) => setTimeout(r, wait > 0 ? wait : fallbackBackoffMs(attempt)));
  }
}

async function localRerank(
  query: string, items: RerankItem[], opts: RerankOpts,
): Promise<RerankResult> {
  const url = process.env['SEDEON_RERANK_URL'] ?? 'http://127.0.0.1:8791';
  // topN is not sent and the results keep the server's order — kept as the memory system was measured.
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, documents: items.map((i) => i.text) }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
    });
    if (!res.ok) {
      return { order: items.map((i) => i.id), scores: new Map(), applied: false, error: `local ${res.status}` };
    }
    const out = await res.json() as { results: Array<{ index: number; relevance_score: number }> };
    const scores = new Map<string, number>();
    const ordered: string[] = [];
    for (const r of out.results ?? []) {
      const it = items[r.index];
      if (!it) continue;
      scores.set(it.id, r.relevance_score);
      ordered.push(it.id);
    }
    const seen = new Set(ordered);
    for (const it of items) if (!seen.has(it.id)) ordered.push(it.id);
    return { order: ordered, scores, applied: ordered.length > 0 };
  } catch (e) {
    return { order: items.map((i) => i.id), scores: new Map(), applied: false, error: `local: ${(e as Error).message}` };
  }
}

export async function rerank(query: string, items: RerankItem[], opts: RerankOpts = {}): Promise<RerankResult> {
  if (items.length < 2) return { order: items.map((i) => i.id), scores: new Map(), applied: false };
  const provider = opts.provider ?? (process.env['SEDEON_RECALL_RERANK'] as RerankProvider | undefined) ?? 'jina';
  if (provider === 'local') return localRerank(query, items, opts);
  if (provider === 'jina') return jinaRerank(query, items, opts);
  return { order: items.map((i) => i.id), scores: new Map(), applied: false, error: `unknown provider: ${provider}` };
}
