import { assertUnsealed } from './seal.ts';
import type { DB } from './db.ts';
import type { Embedder } from './embedder.ts';
import { buildContext, grepMemories, resolveTemporalAnchors, unitLayerPopulated } from './context.ts';
import { recall } from './memory.ts';
import { clipWithMarker } from './list-window.ts';
import {
  getLLMProvider, type LLMMessage, type LLMToolSpec, type ProviderConfig, type LLMProvider,
} from './llm-provider.ts';

export interface MemoryAskOpts {
  user_id: string;
  question: string;
  org_id?: string;
  /** If absent, the ACL gates (canAccess · canReadBelief) are skipped entirely. */
  viewer_agent_id?: string;
  /** Confidential-read level from the token capabilities — if there is a viewer and this is not true, confidential items are left out. */
  sees_confidential?: boolean;
  as_of?: number;
  question_date?: string;
  embedder?: Embedder;
  top_sessions?: number;
  max_iters?: number;
  max_chars?: number;
  fact_limit?: number;
  /** Turn off for corpora where the ingestion time is not the conversation time (batch imports etc.) — showing an invented date is worse than showing none. */
  fact_dates?: boolean;
  fact_rerank?: number;
  fact_pool?: number;
  fts_mode?: 'strict' | 'relaxed';
  abstain_slot?: boolean;
  /** Evaluation-only channel — the caller holds the per-question-type instructions (the product path does not pass it). */
  category_hint?: string;
  /** Evaluation-only — replaces the reader system prompt wholesale (the product path does not pass it). */
  system_override?: string;
  fact_grouped?: boolean;
  fact_chunk_chars?: number;
  calc_tools?: boolean;
  unit?: 'passage' | 'fact';
  evidence_check?: boolean;
  seed_sessions?: boolean;
  fact_sessions?: number;
  evidence_research?: boolean;
  evidence_hedge?: boolean;
}

/** The reader registry does not know secrets — the caller resolves apiKey and passes it in config. */
export interface MemoryAskReaderConfig {
  provider: string;
  model: string;
  config: ProviderConfig;
  temperature?: number;
  maxTokens?: number;
  providerRouting?: Record<string, unknown>;
  evidence_model?: string;
  evidence_facts?: number;
  evidence_max_tokens?: number;
}

export interface MemoryAskResult {
  answer: string;
  sources: Array<{ session_id: string | null; rank: number; memory_ids: string[] }>;
  tool_calls: number;
  iterations: number;
  hit_cap: boolean;
  tool_names?: Record<string, number>;
  context_chars?: number;
  served_by?: string;
  evidence?: EvidenceVerdict;
}

export interface EvidenceVerdict {
  verdict: 'yes' | 'partial' | 'no';
  confidence: number;
  missing: string;
  researched: boolean;
  added: number;
}

const READER_SYSTEM = `You answer questions from a user's stored memories.

Rules:
- Answer ONLY from the retrieved memories and what your tools return. Never invent details.
- If the memories do not contain the answer, say so plainly. Do not guess.
- Be direct: 1-3 sentences. State the answer, not your reasoning.
- Preserve exact numbers, amounts, dates and names as they appear.

## Re-read before you answer
- \`grep_memories(pattern)\` — case-insensitive regex over the raw text of the stored memories.
- \`search_memories(query)\` — search again with different wording; returns more sessions in full.

Use them when the question asks for a count, a total, or "all of" something: grep the unit being
counted and the category noun, then grep each item you found by name to catch further mentions.
When you find a date or value, also grep "changed|updated|rescheduled|moved|now" plus the topic.
Before answering, ask yourself whether an item could still be missing.`;

const TOOLS: LLMToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'grep_memories',
      description: 'Search the raw text of the stored memories with a case-insensitive regular expression. '
        + 'Returns matching excerpts. Use for counting, verifying exact figures, and catching what you skimmed.',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string', description: 'regex, e.g. "\\\\d+ ?(hours|hrs)"' } },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_memories',
      description: 'Search all stored memories again with a different natural-language phrasing. '
        + 'Returns the matching sessions in full. Use when what you were given is not enough.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'what you are looking for' } },
        required: ['query'],
      },
    },
  },
];

/** Do not shorten the two trailing 'Also' clauses — they keep a question that asks to apply an instruction, or asks for advice, from being misjudged as 'no grounds'. */
const EVIDENCE_SYSTEM = `You decide whether a set of stored facts contains what is needed to answer a question.

You do NOT answer the question. You only judge the evidence.

Output STRICT JSON only:
{"verdict": "yes" | "partial" | "no", "confidence": 0.0-1.0, "missing": "what is absent, one short phrase or empty"}

- "yes"     = the facts state what the question asks for.
- "partial" = the facts mention the topic but NOT the specific detail asked for.
- "no"      = the facts do not cover this at all.
- Neighbouring or related facts are NOT the asked-for detail. Judge the specific thing asked.
- confidence = how sure you are of that verdict.

Also: some questions ask you to DO something (follow a stated preference, apply a standing
instruction, write in a requested style) rather than to recall a stored detail. For those, the
evidence is the stated preference or instruction itself — if the facts contain it, answer "yes".

Also: some questions ask for a recommendation, suggestion or advice ("where should I …",
"what should I get …", "how can I …"). The stored facts will not contain the recommendation
itself — they contain the user's constraints, preferences and situation. If the facts give you
those constraints, answer "yes". Only answer "no" if the facts say nothing about the user that
bears on the request.`;

export const RICH_CONTEXT = {
  fact_grouped: true, fact_limit: 100, fact_pool: 100, fact_chunk_chars: 24000,
} as const;

/** On failure it returns undefined instead of throwing — an outage of the judge must not become an outage of memory.ask. */
async function judgeEvidence(
  provider: LLMProvider, cfg: MemoryAskReaderConfig, question: string, factBlock: string,
): Promise<Omit<EvidenceVerdict, 'researched' | 'added'> | undefined> {
  try {
    const out = await provider.chat({
      model: cfg.evidence_model ?? cfg.model,
      system: EVIDENCE_SYSTEM,
      user: `## Stored Facts\n${clipWithMarker(factBlock, 24000, 'the rest of the stored facts were not shown to this check')}\n\n## Question\n${question}`,
      // The judgement JSON is short, but a reasoning model spends reasoning tokens first, so with a low limit content comes back empty — re-measure this value when changing the model.
      json: true, temperature: 0, maxTokens: cfg.evidence_max_tokens ?? 1200,
      ...(cfg.providerRouting ? { providerRouting: cfg.providerRouting } : {}),
    }, cfg.config);
    const s = out.content.indexOf('{'), e = out.content.lastIndexOf('}');
    if (s < 0 || e <= s) {
      console.warn(`[evidence] verdict failed — skipping the check (${out.content.length}-char response). `
        + `If the model used up its tokens on reasoning, raise evidence_max_tokens`);
      return undefined;
    }
    const j = JSON.parse(out.content.slice(s, e + 1)) as Record<string, unknown>;
    const v = String(j['verdict'] ?? '');
    if (v !== 'yes' && v !== 'partial' && v !== 'no') return undefined;
    const conf = Number(j['confidence']);
    return {
      verdict: v,
      confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0,
      missing: typeof j['missing'] === 'string' ? j['missing'] : '',
    };
  } catch { return undefined; }
}

export function factContextDefaultsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  fact_grouped?: boolean; fact_limit?: number; fact_pool?: number; fact_chunk_chars?: number;
  calc_tools?: boolean; evidence_check?: boolean; seed_sessions?: boolean; fact_sessions?: number;
} {
  // Turned off only when exactly 'compact' is written — a typo stays rich (a cost visible on the bill is better than a silent quality loss).
  const preset = env[MEMORY_ASK_ENV.context] === 'compact' ? {} : { ...RICH_CONTEXT };
  const num = (v: string | undefined): number | undefined => {
    const n = Number(v);
    return v !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  };
  const grouped = env[MEMORY_ASK_ENV.factGrouped];
  return {
    ...preset,
    ...(grouped !== undefined ? { fact_grouped: grouped === 'on' } : {}),
    ...(num(env[MEMORY_ASK_ENV.factLimit]) !== undefined ? { fact_limit: num(env[MEMORY_ASK_ENV.factLimit])! } : {}),
    ...(num(env[MEMORY_ASK_ENV.factPool]) !== undefined ? { fact_pool: num(env[MEMORY_ASK_ENV.factPool])! } : {}),
    ...(num(env[MEMORY_ASK_ENV.factChunkChars]) !== undefined ? { fact_chunk_chars: num(env[MEMORY_ASK_ENV.factChunkChars])! } : {}),
    ...(env[MEMORY_ASK_ENV.calcTools] !== undefined ? { calc_tools: env[MEMORY_ASK_ENV.calcTools] === 'on' } : {}),
    // The grounds check and the session layer are not in the preset — each is turned on and off separately, a different cost axis.
    ...(env[MEMORY_ASK_ENV.evidenceCheck] !== undefined ? { evidence_check: env[MEMORY_ASK_ENV.evidenceCheck] === 'on' } : {}),
    ...(env[MEMORY_ASK_ENV.seedSessions] !== undefined ? { seed_sessions: env[MEMORY_ASK_ENV.seedSessions] === 'on' } : {}),
    ...(num(env[MEMORY_ASK_ENV.sessions]) !== undefined ? { fact_sessions: num(env[MEMORY_ASK_ENV.sessions])! } : {}),
  };
}

async function agenticRead(
  sql: DB, opts: MemoryAskOpts, reader: MemoryAskReaderConfig,
): Promise<MemoryAskResult> {
  const provider = getLLMProvider(reader.provider);
  if (!provider) throw new Error(`memory.ask: unknown provider "${reader.provider}"`);
  if (!provider.capabilities.includes('tool_calling')) {
    // Without tools the 'look again' step disappears and it becomes the same as a one-shot read — do not degrade silently.
    throw new Error(`memory.ask: provider "${reader.provider}" lacks tool_calling capability`);
  }

  const ctxOf = async (query: string) => buildContext(sql, {
    user_id: opts.user_id,
    org_id: opts.org_id,
    viewer_agent_id: opts.viewer_agent_id,
    sees_confidential: opts.sees_confidential,
    as_of: opts.as_of,
    question_date: opts.question_date,
    query,
    top_sessions: opts.top_sessions ?? 10,
    ...(opts.unit ? { unit: opts.unit } : {}),
    ...(opts.max_chars !== undefined ? { max_chars: opts.max_chars } : {}),
    ...(opts.embedder ? { embedder: opts.embedder } : {}),
  });

  const first = await ctxOf(opts.question);
  // Sources accumulate — a session pulled in by search_memories is also grounds, so the agent must see it.
  const sources = new Map<string, MemoryAskResult['sources'][number]>();
  const addSources = (b: Awaited<ReturnType<typeof ctxOf>>) => {
    for (const s of b.sessions) {
      const k = s.session_id ?? s.memory_ids.join(',');
      if (!sources.has(k)) sources.set(k, s);
    }
  };
  addSources(first);

  const msgs: LLMMessage[] = [
    { role: 'system', content: READER_SYSTEM },
    { role: 'user', content: `## Retrieved Memories\n${first.text}\n\n## Question\n${opts.question}\n\n## Your Answer` },
  ];

  const maxIters = opts.max_iters ?? 5;
  let toolCalls = 0;
  let iterations = 0;
  let servedBy: string | undefined;

  const chat = (messages: LLMMessage[], tools: LLMToolSpec[] | undefined) => provider.chat({
    model: reader.model,
    system: READER_SYSTEM,
    user: '',
    messages,
    ...(tools ? { tools } : {}),
    ...(reader.temperature !== undefined ? { temperature: reader.temperature } : {}),
    ...(reader.maxTokens !== undefined ? { maxTokens: reader.maxTokens } : {}),
    ...(reader.providerRouting ? { providerRouting: reader.providerRouting } : {}),
  }, reader.config);

  for (; iterations < maxIters; iterations++) {
    const out = await chat(msgs, TOOLS);
    if (out.servedBy) servedBy = out.servedBy;
    const calls = out.toolCalls ?? [];
    if (calls.length === 0) {
      return {
        answer: out.content, sources: [...sources.values()], tool_calls: toolCalls, iterations, hit_cap: false,
        ...(servedBy ? { served_by: servedBy } : {}),
      };
    }
    msgs.push({ role: 'assistant', content: out.content || null, tool_calls: calls });
    for (const call of calls) {
      toolCalls++;
      let text: string;
      try {
        const args = JSON.parse(call.function.arguments || '{}') as { pattern?: string; query?: string };
        if (call.function.name === 'search_memories') {
          if (!args.query) text = 'error: query required';
          else {
            const b = await ctxOf(args.query);
            addSources(b);
            text = b.text || `No memories matched "${args.query}".`;
          }
        } else if (args.pattern) {
          const ids = [...sources.values()].flatMap(s => s.memory_ids);
          const g = await grepMemories(sql, {
            user_id: opts.user_id,
            ...(opts.org_id !== undefined ? { org_id: opts.org_id } : {}),
            ...(opts.viewer_agent_id !== undefined ? { viewer_agent_id: opts.viewer_agent_id } : {}),
            ...(opts.sees_confidential !== undefined ? { sees_confidential: opts.sees_confidential } : {}),
            pattern: args.pattern,
            ...(ids.length > 0 ? { memory_ids: ids } : {}),
          });
          text = g.text;
        } else {
          text = 'error: pattern required';
        }
      } catch (e) {
        // A tool failure does not break the loop — the model must be able to try another way.
        text = `error: ${(e as Error).message.slice(0, 160)}`;
      }
      msgs.push({ role: 'tool', tool_call_id: call.id, content: text });
    }
  }

  // When the limit is reached, ask once more without tools to force a wrap-up — otherwise text from mid-deliberation ('Let me also check…') goes out as the answer.
  msgs.push({
    role: 'user',
    content: 'You have used all your tool calls. Answer the question now, using only what you found. '
      + 'Give the final answer directly (1-3 sentences), not your reasoning.',
  });
  const final = await chat(msgs, undefined);
  return {
    answer: final.content,
    sources: [...sources.values()],
    tool_calls: toolCalls,
    iterations,
    hit_cap: true,
    ...(final.servedBy ?? servedBy ? { served_by: final.servedBy ?? servedBy } : {}),
  };
}

export type MemoryReaderCapability =
  | 'tools'
  | 'sources'
  | 'no_llm';

export interface MemoryReader {
  kind: string;
  capabilities: readonly MemoryReaderCapability[];
  requiresLLM: boolean;
  read(sql: DB, opts: MemoryAskOpts, config: MemoryAskReaderConfig): Promise<MemoryAskResult>;
}

const READERS = new Map<string, MemoryReader>();
export function registerMemoryReader(r: MemoryReader): void { assertUnsealed('registerMemoryReader'); READERS.set(r.kind, r); }
export function unregisterMemoryReader(kind: string): boolean { assertUnsealed('unregisterMemoryReader'); return READERS.delete(kind); }
export function getMemoryReader(kind: string): MemoryReader | undefined { return READERS.get(kind); }
export function listMemoryReaderKinds(): string[] { return [...READERS.keys()]; }

/** Throw on an unknown reader instead of falling back to the default reader — falling back would record a different condition under the same name. */
export async function memoryAsk(
  sql: DB, opts: MemoryAskOpts & { reader_kind?: string }, config: MemoryAskReaderConfig,
): Promise<MemoryAskResult> {
  const kind = opts.reader_kind ?? DEFAULT_READER_KIND;
  const reader = getMemoryReader(kind);
  if (!reader) {
    throw new Error(`memory.ask: unknown reader "${kind}" (registered: [${listMemoryReaderKinds().join(', ')}])`);
  }
  return reader.read(sql, opts, config);
}

export const DEFAULT_READER_KIND = 'agentic';

export const agenticReader: MemoryReader = {
  kind: 'agentic',
  capabilities: ['tools', 'sources'],
  requiresLLM: true,
  read: agenticRead,
};

export const singleShotReader: MemoryReader = {
  kind: 'single-shot',
  capabilities: ['sources'],
  requiresLLM: true,
  async read(sql, opts, cfg) {
    const provider = getLLMProvider(cfg.provider);
    if (!provider) throw new Error(`memory.ask: unknown provider "${cfg.provider}"`);
    const block = await buildContext(sql, {
      user_id: opts.user_id,
      org_id: opts.org_id,
      viewer_agent_id: opts.viewer_agent_id,
      sees_confidential: opts.sees_confidential,
      as_of: opts.as_of,
      question_date: opts.question_date,
      query: opts.question,
      top_sessions: opts.top_sessions ?? 10,
      ...(opts.max_chars !== undefined ? { max_chars: opts.max_chars } : {}),
      ...(opts.unit ? { unit: opts.unit } : {}),
      ...(opts.embedder ? { embedder: opts.embedder } : {}),
    });
    const out = await provider.chat({
      model: cfg.model,
      system: SINGLE_SHOT_SYSTEM,
      user: `## Retrieved Memories\n${block.text}\n\n## Question\n${opts.question}\n\n## Your Answer`,
      ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
      ...(cfg.maxTokens !== undefined ? { maxTokens: cfg.maxTokens } : {}),
      ...(cfg.providerRouting ? { providerRouting: cfg.providerRouting } : {}),
    }, cfg.config);
    return { answer: out.content, sources: block.sessions, tool_calls: 0, iterations: 1, hit_cap: false };
  },
};

export const factsReader: MemoryReader = {
  kind: 'facts',
  capabilities: ['tools', 'sources'],
  requiresLLM: true,
  async read(sql, opts, cfg) {
    const provider = getLLMProvider(cfg.provider);
    if (!provider) throw new Error(`memory.ask: unknown provider "${cfg.provider}"`);
    if (!provider.capabilities.includes('tool_calling')) {
      throw new Error(`memory.ask: provider "${cfg.provider}" lacks tool_calling capability`);
    }
    // Explicit opts > env > built-in default — env is read on every call (fixing it at module load would ignore a value changed at runtime).
    const envd = factContextDefaultsFromEnv();
    const limit = opts.fact_limit ?? envd.fact_limit ?? 40;
    const pool = opts.fact_pool ?? envd.fact_pool;
    const grouped = opts.fact_grouped ?? envd.fact_grouped ?? false;

    const gateOpts = { user_id: opts.user_id, viewer_agent_id: opts.viewer_agent_id, sees_confidential: opts.sees_confidential };
    const factsFor = async (query: string) => {
      const rows = await recall(sql, {
        user_id: opts.user_id,
        ...(opts.org_id !== undefined ? { org_id: opts.org_id } : {}),
        ...(opts.viewer_agent_id !== undefined ? { viewer_agent_id: opts.viewer_agent_id } : {}),
            ...(opts.sees_confidential !== undefined ? { sees_confidential: opts.sees_confidential } : {}),
        ...(opts.as_of !== undefined ? { as_of: opts.as_of } : {}),
        query, limit, unit: 'fact',
        ...(opts.embedder ? { embedder: opts.embedder } : {}),
        // To widen the pool, raise fts_k · vector_k · recall_pool together — the pool's upper bound is set by the k of the two branches, so raising only one silently stays narrow.
        ...(opts.fts_mode ? { fts_mode: opts.fts_mode } : {}),
        ...(opts.fact_rerank
          ? {
            fts_k: opts.fact_rerank, vector_k: opts.fact_rerank,
            recall_pool: opts.fact_rerank, rerank_candidates: opts.fact_rerank,
            rerank: { provider: 'local' as const },
          }
          : pool
            ? { fts_k: pool, vector_k: pool, recall_pool: pool }
            : {}),
      });
      return rows;
    };

    const refOf = new Map<string, string>();      // fact id → f1, f2 …
    const parentOf = new Map<string, string>();   // ref → parent(passage) id
    const originOf = new Map<string, string>();   // fact id → parent(passage) id — grouping key
    const labelOf = new Map<string, string>();    // parent(passage) id → context label
    const refFacts = async (rows: Awaited<ReturnType<typeof factsFor>>) => {
      const ids = rows.map(r => r.id).filter(id => !refOf.has(id));
      if (ids.length === 0) return;
      const ps = await sql<Array<{ id: string; parent_id: string | null }>>`
        SELECT id, parent_id FROM memories WHERE id = ANY(${ids})`;
      const byId = new Map(ps.map(p => [p.id, p.parent_id]));
      for (const id of ids) {
        const ref = `f${refOf.size + 1}`;
        refOf.set(id, ref);
        const pid = byId.get(id);
        if (pid) { parentOf.set(ref, pid); originOf.set(id, pid); }
      }
      const pids = [...new Set([...byId.values()].filter((x): x is string => !!x))]
        .filter(pid => !labelOf.has(pid));
      if (pids.length) {
        const ls = await sql<Array<{ id: string; context: string | null }>>`
          SELECT id, context FROM memories WHERE id = ANY(${pids})`;
        for (const l of ls) if (l.context) labelOf.set(l.id, l.context);
      }
    };

    const fmt = (rows: Awaited<ReturnType<typeof factsFor>>, query: string) => {
      if (rows.length === 0) return `No stored facts matched "${query}".`;
      // The same fact comes from several fragments — in an aggregate question a duplicate makes the same item be counted twice.
      // The key is Unicode letters and digits (reducing to a-z0-9 would collapse Korean · CJK facts to an empty key) — if the key is empty, use the id.
      const seen = new Set<string>();
      const uniq = rows.filter(r => {
        const k = r.topic_summary.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || `id:${r.id}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const folded = rows.length - uniq.length;
      const foldedNote = folded > 0 ? ` (${folded} duplicate${folded === 1 ? '' : 's'} folded)` : '';
      // Sort by the time it occurred (occurred), and if absent by the time it was said (valid_at) — a question about order asks for the order of events, not of utterances.
      const at = (r: { occurred_start?: number | null; valid_at?: number | null }): number =>
        Number(r.occurred_start ?? r.valid_at ?? 0);
      const sorted = [...uniq].sort((a, b) => at(a) - at(b));
      const showDates = opts.fact_dates ?? true;
      const day = (t: number | null | undefined): string => (t ? new Date(Number(t)).toISOString().slice(0, 10) : '');
      const lines = sorted.map(r => {
        const ref = refOf.get(r.id);
        let when = '';
        if (showDates) {
          const occ = day(r.occurred_start);
          const said = day(r.valid_at);
          if (occ) when = r.occurred_end && day(r.occurred_end) !== occ
            ? `  (happened ${occ}–${day(r.occurred_end)})`
            : `  (happened ${occ})`;
          else if (said) when = `  (said ${said})`;
        }
        return `- ${ref ? `[${ref}] ` : ''}${r.topic_summary}${when}`;
      });
      if (!grouped) {
        return `${sorted.length} stored fact(s) for "${query}"${foldedNote}, oldest first:\n${lines.join('\n')}`;
      }
      // Facts of unknown source are not dropped but gathered into one group — no silent loss.
      const groups = new Map<string, typeof sorted>();
      for (const r of sorted) {
        const g = originOf.get(r.id) ?? '(unknown)';
        (groups.get(g) ?? groups.set(g, []).get(g)!).push(r);
      }
      const lineOf = new Map(sorted.map((r, i) => [r.id, lines[i]!]));
      // Group order follows the time said (valid_at) — an excerpt is one moment of the conversation, and the event time remains in the sort within the group and in each line's (happened …) mark.
      const said = (rs: typeof sorted): number => Math.min(...rs.map(r => Number(r.valid_at ?? 0)));
      const ordered = [...groups.entries()].sort((a, b) => said(a[1]) - said(b[1]));
      const blocks = ordered.map(([, rs], gi) => {
        const t = said(rs);
        const lab = labelOf.get(originOf.get(rs[0]!.id) ?? '');
        const head = `### excerpt ${gi + 1}${lab ? ` · ${lab}` : ''}`
          + `${showDates && t ? ` · said ${day(t)}` : ''} · ${rs.length} fact(s)`;
        return `${head}\n${rs.map(r => lineOf.get(r.id)!).join('\n')}`;
      });
      return `${sorted.length} stored fact(s) for "${query}"${foldedNote}, grouped by the conversation excerpt they came from, `
        + `oldest first. The excerpt labels (s<session>-c<chunk>) run in that same order, so a higher label `
        + `means it was said later — even when two excerpts show the same date.\n\n`
        + blocks.join('\n\n');
    };

    const first = await factsFor(opts.question);
    const sources = new Map<string, MemoryAskResult['sources'][number]>();
    await refFacts(first);
    // The source points to the original passage (parent_id), not the fact — so the agent can descend to the raw text.
    const addSources = async (rows: Awaited<ReturnType<typeof factsFor>>) => {
      const ids = rows.map(r => r.id);
      if (ids.length === 0) return;
      const ps = await sql<Array<{ parent_id: string | null; context: string | null }>>`
        SELECT parent_id, context FROM memories WHERE id = ANY(${ids})`;
      for (const p of ps) {
        if (!p.parent_id) continue;
        const k = p.parent_id;
        if (!sources.has(k)) sources.set(k, { session_id: p.context, rank: sources.size + 1, memory_ids: [p.parent_id] });
      }
    };
    await addSources(first);

    const calcOn = opts.calc_tools ?? envd.calc_tools ?? false;
    const toolsForRun = calcOn ? [...FACTS_TOOLS, ...CALC_TOOLS] : FACTS_TOOLS;
    const seedOn = opts.seed_sessions ?? envd.seed_sessions ?? false;
    const sessionsN = opts.fact_sessions ?? envd.fact_sessions ?? opts.top_sessions ?? 3;
    let seedBlock = '';
    if (seedOn) {
      const b = await buildContext(sql, {
        user_id: opts.user_id, org_id: opts.org_id, viewer_agent_id: opts.viewer_agent_id, sees_confidential: opts.sees_confidential,
        as_of: opts.as_of, query: opts.question, top_sessions: sessionsN,
        ...(opts.question_date ? { question_date: opts.question_date } : {}),
        ...(opts.max_chars !== undefined ? { max_chars: opts.max_chars } : {}),
        ...(opts.embedder ? { embedder: opts.embedder } : {}),
      });
      for (const s of b.sessions) {
        const k = s.session_id ?? s.memory_ids.join(',');
        if (!sources.has(k)) sources.set(k, s);
      }
      if (b.text) seedBlock = `\n\n## Original Sessions\n${b.text}`;
    }

    const datedFor = async (query: string, n = 15) => {
      const rows = await factsFor(query);
      await refFacts(rows);
      await addSources(rows);
      const dated = rows
        .filter(r => r.occurred_start != null)
        .sort((a, b) => Number(a.occurred_start) - Number(b.occurred_start) || a.id.localeCompare(b.id));
      return { rows: dated.slice(0, n), total: dated.length, scanned: rows.length };
    };
    const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10);
    const line = (r: { id: string; topic_summary: string; occurred_start: number | null }): string =>
      `${dayOf(Number(r.occurred_start))} — [${refOf.get(r.id) ?? '?'}] ${r.topic_summary}`;

    const chunkBudget = opts.fact_chunk_chars ?? envd.fact_chunk_chars ?? 0;
    const showDatesChunk = opts.fact_dates ?? true;
    const chunkBlock = async (rows: Awaited<ReturnType<typeof factsFor>>): Promise<string> => {
      if (chunkBudget <= 0 || rows.length === 0) return '';
      const order: string[] = [];                       // parent id — in fact rank order
      for (const r of rows) {
        const pid = originOf.get(r.id);
        if (pid && !order.includes(pid)) order.push(pid);
      }
      if (order.length === 0) return '';
      // The fact's parent raw text is read directly by id and does not pass through recall's gate — the same gate is applied here.
      const { filterVisibleRows } = await import('./memory-get.ts');
      const ps = await filterVisibleRows(sql, await sql<Array<{ id: string; user_id: string; kind: string; meta_json: Record<string, unknown> | null; raw_dialogue: string | null; context: string | null; valid_at: number }>>`
        SELECT id, user_id, kind, meta_json, raw_dialogue, context, valid_at FROM memories WHERE id = ANY(${order})`, gateOpts, 'ask');
      const byId = new Map(ps.map(p => [p.id, p]));
      // An excerpt that does not fit the budget is skipped, not cut — the reader is told to trust the raw text, so truncated raw text is worse than none.
      const out: string[] = [];
      let used = 0, shown = 0, skipped = 0;
      for (const pid of order) {
        const p = byId.get(pid);
        if (!p?.raw_dialogue) continue;
        const text = p.raw_dialogue;
        if (used + text.length > chunkBudget) { skipped++; continue; }
        used += text.length; shown++;
        // fact_dates is applied to both the fact line and the excerpt header — applied to only one, turning it off still makes the ingestion date look like the conversation date.
        const day2 = showDatesChunk && p.valid_at ? new Date(Number(p.valid_at)).toISOString().slice(0, 10) : '';
        out.push(`### source ${shown}${day2 ? ` · said ${day2}` : ''}\n${text}`);
      }
      void skipped;
      if (out.length === 0) return '';
      return `\n\n## Original sources (${shown} of ${order.length}, highest-ranked first)\n\n${out.join('\n\n')}`;
    };

    let rows = first;
    let ctx = rows.length === 0
      ? (await unitLayerPopulated(sql, { user_id: opts.user_id, ...(opts.org_id !== undefined ? { org_id: opts.org_id } : {}), unit: 'fact' }))
        ? 'No stored facts matched this question. Facts do exist for this user — try search_facts with other wording, or search_memories to read the original sessions.'
        : 'No facts have been extracted for this user yet. Use search_memories to read the original sessions.'
      : fmt(rows, opts.question) + await chunkBlock(rows);

    // The judgement does not block the answer and is only reported in result.evidence — put the judge on the answer path and its error rate becomes the no-answer rate as is.
    let evidence: EvidenceVerdict | undefined;
    const evidenceCtx = (): string =>
      cfg.evidence_facts ? fmt(rows.slice(0, cfg.evidence_facts), opts.question) : ctx;
    if ((opts.evidence_check ?? envd.evidence_check ?? false) && rows.length > 0) {
      const v0 = await judgeEvidence(provider, cfg, opts.question, evidenceCtx());
      if (v0) {
        evidence = { ...v0, researched: false, added: 0 };
        // Re-search is off by default and is not turned on — pulling in more surrounding facts for a question with no answer makes the judge flip to 'grounds exist'.
        if ((opts.evidence_research ?? false) && v0.verdict === 'no' && v0.missing.trim().length > 0) {
          const extra = await factsFor(v0.missing);
          const seen = new Set(rows.map(r => r.id));
          const fresh = extra.filter(r => !seen.has(r.id));
          if (fresh.length > 0) {
            await refFacts(fresh);
            await addSources(fresh);
            rows = [...rows, ...fresh];
            ctx = fmt(rows, opts.question) + await chunkBlock(rows);
            const v1 = await judgeEvidence(provider, cfg, opts.question, evidenceCtx());
            evidence = { ...(v1 ?? v0), researched: true, added: fresh.length };
          } else {
            evidence = { ...v0, researched: true, added: 0 };
          }
        }
      }
    }

    // This path, which calls recall directly, does the relative-time conversion that buildContext does — so the model does not compute '2 weeks ago' itself.
    const qdate = opts.question_date ? `\n\n## Current Date\n${opts.question_date}` : '';
    const anchors = opts.question_date ? resolveTemporalAnchors(opts.question, opts.question_date) : [];
    const anchorBlock = anchors.length > 0
      ? '\n\n## Resolved Temporal Anchors\n' + anchors.map(a => `- "${a.expression}" → ${a.iso}`).join('\n')
      : '';

    // For the system prompt, messages[0] is what is actually sent — if messages is passed, the system field of provider.chat is ignored.
    // If tools are given, the prompt says to use them — if it does not, the reader does not call them.
    const CALC_HINT = `

## Counting and dates
You have \`interval\` and \`timeline\`. When the question asks **how many days/weeks between** two
events, or **in what order** things happened, call them instead of doing the arithmetic yourself —
they compute from the dates stored on the facts. They show you which facts they used: if one is not
the event you meant, ignore the result and read the facts yourself.`;
    const sys = (opts.system_override ?? FACTS_SYSTEM) + (calcOn ? CALC_HINT : '') + (opts.abstain_slot ? ABSTAIN_RULE : '') + (opts.category_hint ?? '');
    const msgs: LLMMessage[] = [
      { role: 'system', content: sys },
      { role: 'user', content: `## Stored Facts\n${ctx}${seedBlock}${qdate}${anchorBlock}\n\n## Question\n${opts.question}\n\n## Your Answer` },
    ];

    if (process.env['SEDEON_MEMORY_ASK_DEBUG_CONTEXT'] === '1') {
      const body = msgs[1]!.content ?? '';
      const factLines = body.split('\n').filter(l => l.startsWith('- [')).length;
      const factGroups = (body.match(/^### excerpt /gm) ?? []).length;
      const exBlocks = (body.match(/^### source /gm) ?? []).length;
      const truncated = (body.match(/truncated/g) ?? []).length;
      console.error(
        `\n───── memory.ask settings (reader=facts) ─────\n`
        + `facts ${factLines} lines (${factGroups} groups) · source excerpts ${exBlocks} (${truncated} cut) · user message ${body.length.toLocaleString('en-US')} chars (≈${Math.round(body.length / 4).toLocaleString('en-US')} tokens)\n`
        + `abstain_slot=${!!opts.abstain_slot} · grouped=${grouped} · chunk_chars=${chunkBudget} · facts=${limit} · pool=${pool ?? 'default'} · calc_tools=${calcOn} · dates=${opts.fact_dates ?? true}\n`
        + `${truncated > 0 ? 'Some excerpts were cut — check the budget or the cutting rules\n' : ''}`
        + `[system]\n${sys}\n\n[user]\n${body}\n─────────────────────────────────────────────\n`);
    }

    const hedgeOn = (opts.evidence_hedge ?? false) && evidence?.verdict === 'no';
    const hedge = (text: string): string => hedgeOn
      ? `I could not find supporting evidence for this in the stored record, so treat the following as uncertain.\n\n${text}`
      : text;

    const contextChars = (msgs[1]!.content ?? '').length;
    const toolNames: Record<string, number> = {};
    const maxIters = opts.max_iters ?? 5;
    let toolCalls = 0, iterations = 0;
    let servedBy: string | undefined;
    const chat = (m: LLMMessage[], tools: LLMToolSpec[] | undefined) => provider.chat({
      model: cfg.model, system: sys, user: '', messages: m,
      ...(tools ? { tools } : {}),
      ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
      ...(cfg.maxTokens !== undefined ? { maxTokens: cfg.maxTokens } : {}),
      ...(cfg.providerRouting ? { providerRouting: cfg.providerRouting } : {}),
    }, cfg.config);

    for (; iterations < maxIters; iterations++) {
      const out = await chat(msgs, toolsForRun);
      if (out.servedBy) servedBy = out.servedBy;
      const calls = out.toolCalls ?? [];
      if (calls.length === 0) {
        return {
          answer: hedge(opts.abstain_slot ? normalizeAbstention(out.content) : out.content),
          sources: [...sources.values()], tool_calls: toolCalls, iterations, hit_cap: false,
          context_chars: contextChars, tool_names: toolNames,
          ...(servedBy ? { served_by: servedBy } : {}),
          ...(evidence ? { evidence } : {}),
        };
      }
      msgs.push({ role: 'assistant', content: out.content || null, tool_calls: calls });
      for (const call of calls) {
        toolCalls++;
        toolNames[call.function.name] = (toolNames[call.function.name] ?? 0) + 1;
        let text: string;
        try {
          const args = JSON.parse(call.function.arguments || '{}') as {
            query?: string; ref?: string; before?: number; after?: number;
            event_a?: string; event_b?: string; limit?: number;
          };
          if (call.function.name === 'interval') {
            const [ra] = (await datedFor(args.event_a ?? '', 1)).rows;
            const [rb] = (await datedFor(args.event_b ?? '', 1)).rows;
            if (!ra || !rb) {
              text = `No dated fact found for ${!ra ? `"${args.event_a}"` : `"${args.event_b}"`}. `
                + 'The stored facts may mention the event without a date — check them yourself.';
            } else {
              const days = Math.round(Math.abs(Number(ra.occurred_start) - Number(rb.occurred_start)) / 86_400_000);
              text = `A: ${line(ra)}\nB: ${line(rb)}\n→ ${days} days (${(days / 7).toFixed(1)} weeks)\n`
                + '★If either fact above is not the event you meant, ignore this number and check the facts.';
            }
          } else if (call.function.name === 'timeline') {
            const n = Math.min(Math.max(args.limit ?? 15, 1), 40);
            const d = await datedFor(args.query ?? '', n);
            const head = d.total > d.rows.length
              ? `earliest ${d.rows.length} of ${d.total} dated fact(s) for "${args.query}" — ${d.total - d.rows.length} later one(s) not shown`
                + (n < 40 ? '; raise limit (max 40) to see them' : '; narrow the query to see them')
              : `${d.rows.length} dated fact(s) for "${args.query}", earliest first`;
            text = d.rows.length === 0
              ? `No dated facts matched "${args.query}". Dates may be in the fact text without being stored as a date.`
              : `${head} (taken from the ${d.scanned} best-matching facts):\n${d.rows.map(line).join('\n')}`;
          } else if (call.function.name === 'expand_context') {
            text = await expandAround(sql, {
              user_id: opts.user_id, ...(opts.org_id !== undefined ? { org_id: opts.org_id } : {}), gate: gateOpts,
              parent_id: args.ref ? parentOf.get(args.ref.replace(/^\[|\]$/g, '')) : undefined,
              before: args.before, after: args.after,
            });
          } else if (!args.query) text = 'error: query required';
          else if (call.function.name === 'search_facts') {
            const rows = await factsFor(args.query);
            await refFacts(rows);
            await addSources(rows);
            text = fmt(rows, args.query);
          } else {
            const b = await buildContext(sql, {
              user_id: opts.user_id, org_id: opts.org_id, viewer_agent_id: opts.viewer_agent_id, sees_confidential: opts.sees_confidential,
              as_of: opts.as_of, query: args.query, top_sessions: sessionsN,
              ...(opts.embedder ? { embedder: opts.embedder } : {}),
            });
            for (const s of b.sessions) {
              const k = s.session_id ?? s.memory_ids.join(',');
              if (!sources.has(k)) sources.set(k, s);
            }
            text = b.text || `No sessions matched "${args.query}".`;
          }
        } catch (e) {
          text = `error: ${(e as Error).message.slice(0, 160)}`;
        }
        msgs.push({ role: 'tool', tool_call_id: call.id, content: text });
      }
    }
    msgs.push({ role: 'user', content:
      'You have used all your tool calls. Answer the question now, using only what you found. '
      + 'Give the final answer directly (1-3 sentences), not your reasoning.' });
    const final = await chat(msgs, undefined);
    return {
      answer: hedge(opts.abstain_slot ? normalizeAbstention(final.content) : final.content),
      sources: [...sources.values()], tool_calls: toolCalls, iterations, hit_cap: true,
      context_chars: contextChars, tool_names: toolNames,
      ...(final.servedBy ?? servedBy ? { served_by: final.servedBy ?? servedBy } : {}),
      ...(evidence ? { evidence } : {}),
    };
  },
};

const FACTS_SYSTEM = `You answer questions from short facts extracted from a user's stored conversations.

Rules:
- Answer ONLY from the facts and what your tools return. Never invent details.
- Be direct: 1-3 sentences. Preserve exact numbers, amounts, dates and names.

## Tools
- \`search_facts(query)\` — more facts on a different phrasing. Cheap; try more than one wording
  before concluding that something did not happen.
- \`expand_context(ref)\` — the original passage a fact came from, plus the ones just before and after.
  Each fact is labelled \`[fN]\`; pass that id. Use it when a fact is missing the qualifier that tells
  it apart from similar ones, or when the question is about what happened around that moment.
- \`search_memories(query)\` — the FULL original sessions. Long but authoritative. Use it when you
  need exact wording that neither the facts nor the surrounding passages give.

Order: read the facts → \`expand_context\` on the facts that matter → \`search_facts\` with other
wordings → \`search_memories\` last. When a fact and an original passage disagree, trust the passage.`;

// The model declares absence with the token NOT_IN_MEMORY and code (normalizeAbstention) turns it into a sentence — if the token changes, change both together.
// assembling (allowed) is separated from supplying (forbidden) so as not to block answers that weave several facts together.
const ABSTAIN_RULE = `

## When the memories do not contain the answer
A question can presuppose a detail that was never recorded. Facts about the same *topic* are NOT the
answer to a question about a specific *detail* of it — if you were asked which rules, which criteria,
or how X influenced Y, related-but-general facts do not answer it.

Two things look alike and are not. Keep them apart:
- ALLOWED — **assembling**: several facts each state a part, and together they answer the question.
  Spanning sessions, adding up a total, following how something changed: that is reading, not guessing.
  Do it. Most real questions need it.
- NOT ALLOWED — **supplying**: no fact states the thing asked for, and you would be filling the gap
  with what is plausible given the neighbouring facts.

The test is not "did I combine facts?" — it is **"is every part of my answer stated somewhere?"**
If a part is stated nowhere, that part is missing, however reasonable it sounds.

When the thing asked for is missing, reply with exactly this and nothing else:
NOT_IN_MEMORY: <the specific thing that is missing>

Do not soften it into a partial answer. Cite \`[fN]\` only for what that fact actually says.
If you have part of it, give that part and mark the rest missing in the same NOT_IN_MEMORY line.`;

export function normalizeAbstention(answer: string): string {
  const m = /^\s*NOT_IN_MEMORY:\s*(.*)$/ims.exec(answer);
  if (!m) return answer;
  const what = (m[1] ?? '').trim().replace(/\s+/g, ' ');
  return what
    ? `Based on the stored conversations, there is no information about ${what}`
    : 'Based on the stored conversations, there is no information about that.';
}

async function expandAround(
  sql: DB, o: {
    user_id: string; org_id?: string; parent_id?: string | undefined; before?: number | undefined; after?: number | undefined;
    gate: { user_id?: string | undefined; viewer_agent_id?: string | undefined; sees_confidential?: boolean | undefined };
  },
): Promise<string> {
  if (!o.parent_id) return 'error: unknown ref — cite a fact id shown in the list, e.g. expand_context(ref="f3")';
  const before = Math.min(Math.max(o.before ?? 1, 0), 3);
  const after = Math.min(Math.max(o.after ?? 1, 0), 3);
  // It reads raw text directly, so the same gate as recall is applied — a reference raw text that cannot be seen gets the same answer as 'does not exist'.
  // Fetch neighbours generously and pick from those that pass the gate — so hidden ones do not leave the neighbours empty.
  const { filterVisibleRows } = await import('./memory-get.ts');
  const orgFilter = o.org_id ? sql`AND org_id = ${o.org_id}` : sql``;
  type P = { id: string; user_id: string; kind: string; meta_json: Record<string, unknown> | null; valid_at: string | number; context: string | null; raw_dialogue: string | null };
  // Neighbours are found by valid_at (conversation time) — created_at is the compression processing order and gets shuffled under parallel compression.
  const [anchor] = await filterVisibleRows(sql, await sql<P[]>`
    SELECT id, user_id, kind, meta_json, valid_at, context, raw_dialogue FROM memories
     WHERE id = ${o.parent_id} AND user_id = ${o.user_id} ${orgFilter}`, o.gate, 'ask');
  if (!anchor) return 'error: source passage not found';
  const at = Number(anchor.valid_at);
  const prev = (await filterVisibleRows(sql, await sql<P[]>`
    SELECT id, user_id, kind, meta_json, valid_at, context, raw_dialogue FROM memories
     WHERE user_id = ${o.user_id} ${orgFilter} AND coalesce(unit,'passage') = 'passage' AND valid_at < ${at}
     ORDER BY valid_at DESC LIMIT ${before * 4 + 4}`, o.gate, 'ask')).slice(0, before);
  const next = (await filterVisibleRows(sql, await sql<P[]>`
    SELECT id, user_id, kind, meta_json, valid_at, context, raw_dialogue FROM memories
     WHERE user_id = ${o.user_id} ${orgFilter} AND coalesce(unit,'passage') = 'passage' AND valid_at > ${at}
     ORDER BY valid_at ASC LIMIT ${after * 4 + 4}`, o.gate, 'ask')).slice(0, after);
  const cut = (s: string | null): string => clipWithMarker(s ?? '', 4000, 'the passage continues; search_memories returns whole sessions');
  const part = (label: string, r: { raw_dialogue: string | null; context: string | null }): string =>
    `--- ${label}${r.context ? ` (${r.context})` : ''} ---\n${cut(r.raw_dialogue)}`;
  return [
    ...[...prev].reverse().map((r, i) => part(`before ${prev.length - i}`, r)),
    part('THE PASSAGE THIS FACT CAME FROM', anchor),
    ...next.map((r, i) => part(`after ${i + 1}`, r)),
  ].join('\n\n');
}

const FACTS_TOOLS: LLMToolSpec[] = [
  { type: 'function', function: {
    name: 'expand_context',
    description: 'Read the original passage a fact came from, plus the passages immediately before and '
      + 'after it. Use when a fact is missing the qualifier that tells it apart from similar ones, or '
      + 'when you need what was said around it. Cite the [fN] id shown next to the fact.',
    parameters: { type: 'object', properties: {
      ref: { type: 'string', description: 'the fact id, e.g. "f3"' },
      before: { type: 'number', description: 'passages before (0-3, default 1)' },
      after: { type: 'number', description: 'passages after (0-3, default 1)' },
    }, required: ['ref'] } } },
  { type: 'function', function: {
    name: 'search_facts',
    description: 'Search the short extracted facts again with different wording. Compact; use freely.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: {
    name: 'search_memories',
    description: 'Read the FULL original sessions. Use when the facts lack an exact figure or a '
      + 'distinguishing qualifier.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
];

/** The calculation tool always shows the operands (facts) it used — so a wrong fact chosen by the reader can be caught. */
const CALC_TOOLS: LLMToolSpec[] = [
  { type: 'function', function: {
    name: 'interval',
    description: 'Compute the number of days between two events, from the dates stored on the facts. '
      + 'Describe each event in a few words. Returns the two facts it used and their dates — '
      + 'check them: if either is not the event you meant, ignore the number and look yourself.',
    parameters: { type: 'object', properties: {
      event_a: { type: 'string', description: 'first event, e.g. "transaction management completed"' },
      event_b: { type: 'string', description: 'second event, e.g. "final deployment deadline"' },
    }, required: ['event_a', 'event_b'] } } },
  { type: 'function', function: {
    name: 'timeline',
    description: 'List the facts that carry a date for a topic, ordered by when the event happened (earliest first). '
      + 'Use for "in what order …" and "what happened between X and Y". It says how many later dated facts it did not show.',
    parameters: { type: 'object', properties: {
      query: { type: 'string', description: 'the topic, e.g. "sprint deadlines"' },
      limit: { type: 'number', description: 'how many (default 15, max 40)' },
    }, required: ['query'] } } },
];

const SINGLE_SHOT_SYSTEM = `You answer questions from a user's stored memories.
Answer ONLY from the retrieved memories. Never invent details. If they do not contain the answer,
say so plainly. Be direct: 1-3 sentences. Preserve exact numbers, amounts, dates and names.`;

registerMemoryReader(agenticReader);
registerMemoryReader(singleShotReader);
registerMemoryReader(factsReader);

export const MEMORY_ASK_ENV = {
  enabled: 'SEDEON_MEMORY_ASK',
  provider: 'SEDEON_MEMORY_ASK_PROVIDER',
  model: 'SEDEON_MEMORY_ASK_MODEL',
  keyEnv: 'SEDEON_MEMORY_ASK_API_KEY_ENV',
  keyRef: 'SEDEON_MEMORY_ASK_KEY_REF',
  baseUrl: 'SEDEON_MEMORY_ASK_BASE_URL',
  maxIters: 'SEDEON_MEMORY_ASK_MAX_ITERS',
  reader: 'SEDEON_MEMORY_ASK_READER',
  // In context assembly the operator chooses only one thing, context (rich | compact) — the knobs below it are for experiments.
  context: 'SEDEON_MEMORY_ASK_CONTEXT',
  factGrouped: 'SEDEON_MEMORY_ASK_FACT_GROUPED',
  factLimit: 'SEDEON_MEMORY_ASK_FACT_LIMIT',
  factPool: 'SEDEON_MEMORY_ASK_FACT_POOL',
  factChunkChars: 'SEDEON_MEMORY_ASK_FACT_CHUNK_CHARS',
  calcTools: 'SEDEON_MEMORY_ASK_CALC_TOOLS',
  evidenceCheck: 'SEDEON_MEMORY_ASK_EVIDENCE_CHECK',
  seedSessions: 'SEDEON_MEMORY_ASK_SEED_SESSIONS',
  sessions: 'SEDEON_MEMORY_ASK_SESSIONS',
} as const;

export function memoryAskEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[MEMORY_ASK_ENV.enabled] === 'on';
}

export function readerSpecFromEnv(env: NodeJS.ProcessEnv = process.env): {
  reader: string; provider: string; model: string;
  baseUrl?: string; keyEnv?: string; keyRef?: string; maxIters?: number;
} {
  const provider = env[MEMORY_ASK_ENV.provider] ?? 'openrouter';
  // The default is a cheap model with reasoning (thinking) off — a stronger model was not better in this read loop, and reasoning only added tool calls.
  const model = env[MEMORY_ASK_ENV.model] ?? 'deepseek/deepseek-v4-flash';
  const iters = Number(env[MEMORY_ASK_ENV.maxIters] ?? '');
  return {
    reader: env[MEMORY_ASK_ENV.reader] ?? DEFAULT_READER_KIND,
    provider,
    model,
    ...(env[MEMORY_ASK_ENV.baseUrl] ? { baseUrl: env[MEMORY_ASK_ENV.baseUrl]! } : {}),
    ...(env[MEMORY_ASK_ENV.keyEnv] ? { keyEnv: env[MEMORY_ASK_ENV.keyEnv]! } : {}),
    ...(env[MEMORY_ASK_ENV.keyRef] ? { keyRef: env[MEMORY_ASK_ENV.keyRef]! } : {}),
    ...(Number.isFinite(iters) && iters > 0 ? { maxIters: iters } : {}),
  };
}

/** The MCP direct path and the via-server path use this one function — so the same tool gives the same answer even when the resident does not reach the DB directly. */
export async function askForViewer(
  sql: DB, o: Omit<Parameters<typeof memoryAsk>[1], 'max_iters' | 'reader_kind'>, env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: true; result: MemoryAskResult; reader: { kind: string; provider: string; model: string } } | { ok: false; error: string }> {
  const spec = readerSpecFromEnv(env);
  const { resolveFeatureKey, llmKeyAdvice } = await import('./llm-provider.ts');
  const apiKey = await resolveFeatureKey(spec, env);
  if (!apiKey) return { ok: false, error: `memory.ask: no reader credentials — ${llmKeyAdvice(spec.provider, MEMORY_ASK_ENV, env)}` };
  const result = await memoryAsk(sql, {
    ...o,
    ...(spec.maxIters ? { max_iters: spec.maxIters } : {}),
    reader_kind: spec.reader,
  }, {
    provider: spec.provider,
    model: spec.model,
    config: { apiKey, ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}) },
    temperature: 0,
  });
  return { ok: true, result, reader: { kind: spec.reader, provider: spec.provider, model: spec.model } };
}

export function formatAskAnswer(
  r: Pick<MemoryAskResult, 'answer' | 'sources' | 'tool_calls' | 'hit_cap' | 'evidence'>,
  reader: { kind: string; provider: string; model: string },
): string {
  // Give the sources (memory_ids) along with the answer, not the answer alone — without sources the agent stops checking raw text.
  const src = r.sources.map(s => `- ${s.session_id ?? '(no session)'} [${s.memory_ids.join(' ')}]`).join('\n');
  const cap = r.hit_cap ? '\n\n[note] tool budget exhausted — this answer may be incomplete; verify with memory.grep.' : '';
  // Notify only when the verdict is 'no' — notifying on partial too would dilute the weight of 'no' with a weak signal.
  const ev = r.evidence?.verdict === 'no'
    ? `\n\n[note] an independent check found no supporting evidence for this question`
      + `${r.evidence.missing ? ` (missing: ${r.evidence.missing})` : ''}.`
      + ` **Answers flagged this way are wrong far more often than others.**`
      + ` Do not assert this as fact — say the record does not cover it, or ask the user.`
    : '';
  return `${r.answer}\n\n[sources] (verify with memory.grep memory_ids)\n${src || '- none'}`
    + `\n[reader] ${reader.kind} · ${reader.provider}/${reader.model} · ${r.tool_calls} tool calls${cap}${ev}`;
}
