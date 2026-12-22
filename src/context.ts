import type { DB } from './db.ts';
import { beliefPermsEnabled, factAclEnabled, hidesConfidential, confidentialIds } from './visibility.ts';
import type { Embedder } from './embedder.ts';
import { recall, recallWindow } from './memory.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';
import { extractKeywords, firstKeywordMatch, keywordNeedle } from './keywords.ts';

const WEEKDAYS = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const NUMWORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

/** Reads 'YYYY/MM/DD (Day) HH:MM' and ISO 8601 ('YYYY-MM-DD', with a time and a zone if given). A time without a zone is UTC. */
function parseQuestionDate(s: string): Date | null {
  const iso = /^\s*(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?(Z|[+-]\d{2}:\d{2})?\s*$/.exec(s);
  const m = iso ? null : /(\d{4})\/(\d{2})\/(\d{2})(?:.*?(\d{2}):(\d{2}))?/.exec(s);
  const text = iso ? `${iso[1]}T${iso[2] ?? '00:00'}${iso[3] ?? 'Z'}`
    : m ? `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:00Z` : null;
  const t = text ? Date.parse(text) : NaN;
  return Number.isNaN(t) ? null : new Date(t);
}

function toIso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: Date, days: number): Date {
  const r = new Date(d);
  r.setUTCDate(r.getUTCDate() + days);
  return r;
}

export interface TemporalAnchor {
  expression: string;
  iso: string;
}

export function resolveTemporalAnchors(question: string, questionDate: string | undefined): TemporalAnchor[] {
  if (!questionDate) return [];
  const qd = parseQuestionDate(questionDate);
  if (!qd) return [];
  const q = question.toLowerCase();
  const out: TemporalAnchor[] = [];
  const push = (expr: string, d: Date) => out.push({ expression: expr, iso: toIso(d) });

  const numToken = `(\\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`;
  for (const m of q.matchAll(new RegExp(`${numToken}\\s+(day|week|month|year)s?\\s+ago`, 'g'))) {
    const tok = m[1]!;
    const n = /^\d+$/.test(tok) ? Number(tok) : (NUMWORDS[tok] ?? 0);
    if (!n) continue;
    const unit = m[2]!;
    const d = new Date(qd);
    if (unit === 'day') d.setUTCDate(d.getUTCDate() - n);
    else if (unit === 'week') d.setUTCDate(d.getUTCDate() - n * 7);
    else if (unit === 'month') d.setUTCMonth(d.getUTCMonth() - n);
    else if (unit === 'year') d.setUTCFullYear(d.getUTCFullYear() - n);
    push(m[0], d);
  }

  if (/\byesterday\b/.test(q)) push('yesterday', addDays(qd, -1));
  if (/\btoday\b/.test(q)) push('today', qd);
  if (/\btomorrow\b/.test(q)) push('tomorrow', addDays(qd, 1));

  for (const m of q.matchAll(/\blast\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g)) {
    const target = WEEKDAYS.indexOf(m[1]!);
    const cur = qd.getUTCDay();
    let diff = (cur - target + 7) % 7;
    if (diff === 0) diff = 7;
    push(m[0], addDays(qd, -diff));
  }
  for (const m of q.matchAll(/\bnext\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g)) {
    const target = WEEKDAYS.indexOf(m[1]!);
    const cur = qd.getUTCDay();
    let diff = (target - cur + 7) % 7;
    if (diff === 0) diff = 7;
    push(m[0], addDays(qd, diff));
  }

  if (/\blast week\b/.test(q)) push('last week', addDays(qd, -7));
  if (/\blast month\b/.test(q)) {
    const d = new Date(qd); d.setUTCMonth(d.getUTCMonth() - 1);
    push('last month', d);
  }
  if (/\blast year\b/.test(q)) {
    const d = new Date(qd); d.setUTCFullYear(d.getUTCFullYear() - 1);
    push('last year', d);
  }

  const seen = new Set<string>();
  return out.filter(a => {
    const k = `${a.expression}:${a.iso}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export const AGGREGATION_Q = /\b(how many|how much|in total|altogether|combined|across all|total number|overall|sum of)\b/i;
const NUMERIC_ITEM = /(?:[$€£¥]\s?[\d,]+(?:\.\d+)?)|(?:\b\d[\d,]*(?:\.\d+)?\s*(?:hours?|hrs?|days?|weeks?|months?|years?|times?|dollars?|miles?|km|kg|lbs?|people|guests?|books?|items?)\b)/gi;

export type ContextMode = 'window' | 'raw-full' | 'multi' | 'compressed';

export function sliceForMode(raw: string, query: string, mode: ContextMode): string {
  if (mode === 'compressed') return '';   // no raw text at all (summary only)
  if (mode === 'raw-full') return raw;
  if (mode === 'multi') {
    const budget = Number(process.env['SEDEON_CTX_BUDGET'] ?? '6000');
    const per = Number(process.env['SEDEON_CTX_PER_MATCH'] ?? '900');
    return multiMatchSlice(raw, query, budget, per);
  }
  return relevantSlice(raw, query, Number(process.env['SEDEON_CTX_BUDGET'] ?? '3000'));
}

export function multiMatchSlice(raw: string, query: string, budget = 6000, perMatch = 900): string {
  if (!raw) return '';
  if (raw.length <= budget) return raw;

  const keywords = extractKeywords(query);
  if (keywords.length === 0) return raw.slice(0, budget) + '…';

  const lower = raw.toLowerCase();
  const hits: number[] = [];
  for (const kw of keywords) {
    const needle = keywordNeedle(lower, kw);
    if (!needle) continue;
    let from = 0;
    for (;;) {
      const pos = lower.indexOf(needle, from);
      if (pos < 0) break;
      hits.push(pos);
      from = pos + needle.length;
      if (hits.length > 500) break;          // guard against pathologically common keywords
    }
  }
  // For an aggregate question the numbers themselves also count as match points — keywords cannot find items that are worded differently from the query.
  if (AGGREGATION_Q.test(query)) {
    for (const m of raw.matchAll(NUMERIC_ITEM)) {
      if (m.index != null) hits.push(m.index);
      if (hits.length > 800) break;
    }
  }
  if (hits.length === 0) return relevantSlice(raw, query, budget);

  const half = Math.floor(perMatch / 2);
  hits.sort((a, b) => a - b);
  const spans: Array<{ s: number; e: number; n: number }> = [];
  for (const h of hits) {
    const s = Math.max(0, h - half), e = Math.min(raw.length, h + half);
    const last = spans[spans.length - 1];
    if (last && s <= last.e) { last.e = Math.max(last.e, e); last.n++; }
    else spans.push({ s, e, n: 1 });
  }

  // Over budget, pick the spans with the most matches first and put them back in document order — keeping density order would break the time order.
  let total = spans.reduce((a, sp) => a + (sp.e - sp.s), 0);
  let chosen = spans;
  if (total > budget) {
    const byDensity = [...spans].sort((a, b) => b.n - a.n || (a.e - a.s) - (b.e - b.s));
    const picked: typeof spans = [];
    let used = 0;
    for (const sp of byDensity) {
      const len = sp.e - sp.s;
      if (used + len > budget) continue;
      picked.push(sp); used += len;
    }
    if (picked.length === 0) picked.push(byDensity[0]!);
    chosen = picked.sort((a, b) => a.s - b.s);
    total = used;
  }

  const parts: string[] = [];
  let prevEnd = 0;
  for (const sp of chosen) {
    if (sp.s > prevEnd) parts.push('…');     // hiding the omission makes the model read this as everything
    parts.push(raw.slice(sp.s, sp.e));
    prevEnd = sp.e;
  }
  if (prevEnd < raw.length) parts.push('…');
  return parts.join(' ');
}

/** Also used for the reranker input — cutting only the beginning would cut off the answer, so the slice is taken around the first match. */
export function relevantSlice(raw: string, query: string, windowSize = 3000): string {
  if (!raw) return '';
  if (raw.length <= windowSize) return raw;

  const keywords = extractKeywords(query);
  if (keywords.length === 0) return raw.slice(0, windowSize) + '...';

  const match = firstKeywordMatch(raw.toLowerCase(), keywords);
  if (!match) return raw.slice(0, windowSize) + '...';
  const firstMatch = match.pos;

  const half = Math.floor(windowSize / 2);
  let start = Math.max(0, firstMatch - half);
  let end = Math.min(raw.length, start + windowSize);
  if (end === raw.length) start = Math.max(0, end - windowSize);

  if (start > 0) {
    const ws = raw.indexOf(' ', start);
    if (ws >= 0 && ws < start + 50) start = ws + 1;
  }
  if (end < raw.length) {
    const ws = raw.lastIndexOf(' ', end);
    if (ws >= 0 && ws > end - 50) end = ws;
  }

  const prefix = start > 0 ? '...' : '';
  const suffix = end < raw.length ? '...' : '';
  return prefix + raw.slice(start, end) + suffix;
}

export function formatContext(
  memories: Array<{ topic_summary: string; compiled_truth: string | null; raw_dialogue: string | null; meta_json?: unknown; said_at?: string | null }>,
  includeMeta: boolean,
  query: string,
  contextMode: ContextMode = 'window',
): string {
  return memories.map((m, i) => {
    const lines = [
      `### Memory ${i + 1}`,
    ];
    // The observed label carries said_at (valid_at) — the model reads this string and changing it may change the answer, so it stays as it is.
    if (m.said_at) lines.push(`observed: ${m.said_at}`);
    lines.push(`topic: ${m.topic_summary}`);
    if (m.compiled_truth) lines.push(`compiled_truth: ${m.compiled_truth}`);
    if (m.raw_dialogue) {
      const raw = sliceForMode(m.raw_dialogue, query, contextMode);
      if (raw) lines.push(`raw: ${raw}`);
    }
    if (includeMeta && m.meta_json) lines.push(`meta: ${JSON.stringify(m.meta_json)}`);
    return lines.join('\n');
  }).join('\n\n');
}

export type PoolMemory = {
  id: string;
  topic_summary: string;
  compiled_truth: string | null;
  raw_dialogue: string | null;
  meta_json: unknown;
  session_id: string | null;
  /** Comes from memories.valid_at (its meaning differs by writer) — a different axis from observed_at, the time reality was observed. */
  said_at: string | null;
  /** The time reality was observed (memories.observed_at) — carried but not rendered (mostly null). */
  observed_at: string | null;
  pool_rank: number;        // counts from 1 — at 0, 1/log2(rank+1) becomes infinite
};

/** Even when kept down to the minute, the ISO (…THH:MMZ) form is preserved — the anchor boost reads it with Date.parse, and the space-separated form is parsed in the local time zone and comes out shifted. */
export function toIsoDate(ms: number | string | null | undefined): string | null {
  if (ms == null) return null;
  const n = typeof ms === 'string' ? Number(ms) : ms;
  if (!Number.isFinite(n)) return null;
  const iso = new Date(n).toISOString();
  return process.env['SEDEON_CTX_TIME'] === 'minute' ? `${iso.slice(0, 16)}Z` : iso.slice(0, 10);
}
export type SessionGroup = {
  session_id: string | null;
  score: number;
  memories: PoolMemory[];
};

export function ndcgAggregateSessions(
  pool: PoolMemory[],
  topSessions: number,
  anchorIsos?: string[],
): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const m of pool) {
    // A memory without a session is a group of its own — skipping it would drop it from the brief even if it ranks first in recall.
    // The NUL prefix on the key keeps it from colliding with a real session label.
    const key = m.session_id ?? `\u0000memory:${m.id}`;
    const score = 1 / Math.log2(m.pool_rank + 1);
    const cur = groups.get(key) ?? { session_id: m.session_id, score: 0, memories: [] };
    cur.score += score;
    cur.memories.push(m);
    groups.set(key, cur);
  }
  if (anchorIsos && anchorIsos.length > 0) {
    for (const g of groups.values()) {
      const obs = g.memories
        .map(m => m.said_at)
        .filter((d): d is string => !!d)
        .sort()[0];                  // earliest turn = session start
      if (!obs) continue;
      const obsMs = Date.parse(obs);
      const minDays = Math.min(
        ...anchorIsos.map(iso => Math.abs(obsMs - Date.parse(iso)) / 86400000),
      );
      g.score *= anchorProximityFactor(minDays);
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, topSessions);
}

function anchorProximityFactor(days: number): number {
  if (days <= 1) return 3.0;
  if (days <= 3) return 2.5;
  if (days <= 7) return 2.0;
  if (days <= 14) return 1.5;
  if (days <= 30) return 1.2;
  return 1.0;
}

/** A rough guess to match the notation to the language of the records — mixing in notation of another language blurs the answer itself. */
export function detectMetaLang(sample: string): 'en' | 'ko' {
  const letters = sample.replace(/[^\p{L}]/gu, '');
  if (letters.length === 0) return 'en';
  const hangul = (sample.match(/[가-힣]/g) ?? []).length;
  return hangul / letters.length > 0.1 ? 'ko' : 'en';
}

const META_LABEL: Record<'en' | 'ko', { recency: string }> = {
  en: { recency: 'recency' },
  ko: { recency: '최신순' },
};

export function formatContextNdcg(
  groups: SessionGroup[],
  includeMeta: boolean,
  query: string,
  contextMode: ContextMode,
  /** Sessions stay in relevance order and only the recency rank is annotated — reordering by date would lose the relevance signal. */
  recencyRank = false,
  metaLang: 'en' | 'ko' = 'en',
): string {
  const rankByIdx = new Map<number, number>();
  if (recencyRank) {
    const dated = groups
      .map((g, i) => ({ i, d: g.memories.map(m => m.said_at).filter((x): x is string => !!x).sort()[0] ?? null }))
      .filter((x): x is { i: number; d: string } => x.d !== null)
      .sort((a, b) => b.d.localeCompare(a.d));
    dated.forEach((x, k) => rankByIdx.set(x.i, k + 1));
  }
  const datedCount = rankByIdx.size;
  return groups.map((g, gi) => {
    const obs = g.memories
      .map(m => m.said_at)
      .filter((d): d is string => !!d)
      .sort()[0] ?? null;
    const rank = rankByIdx.get(gi);
    // The observed label carries said_at (valid_at) — the model reads this string and changing it may change the answer, so it stays as it is.
    const rankTag = rank ? ` [${META_LABEL[metaLang].recency} ${rank}/${datedCount}]` : '';
    const obsTag = obs ? `observed=${obs}${rankTag}, ` : '';
    const relTag = process.env['SEDEON_CTX_RELEVANCE'] === 'off'
      ? '' : `relevance=${g.score.toFixed(3)}, `;
    const count = `${g.memories.length} memor${g.memories.length === 1 ? 'y' : 'ies'}`;
    const head = g.session_id !== null
      ? `## Session ${gi + 1} (${obsTag}${relTag}${count})`
      : `## Record ${gi + 1} — standalone, not part of a conversation session (${obsTag}${relTag}${count})`;
    const body = g.memories.map((m, mi) => {
      // For a row with no raw or compiled text (a fact), topic_summary is the whole text — emitting it as a topic would make the model read it as a short label.
      const isFact = !m.raw_dialogue && !m.compiled_truth;
      const lines = [
        `### Memory ${gi + 1}.${mi + 1} [pool rank ${m.pool_rank}]`,
        `${isFact ? 'fact' : 'topic'}: ${m.topic_summary}`,
      ];
      if (m.compiled_truth) lines.push(`compiled_truth: ${m.compiled_truth}`);
      if (m.raw_dialogue) {
        const raw = sliceForMode(m.raw_dialogue, query, contextMode);
        if (raw) lines.push(`raw: ${raw}`);
      }
      if (includeMeta && m.meta_json) lines.push(`meta: ${JSON.stringify(m.meta_json)}`);
      return lines.join('\n');
    }).join('\n\n');
    return `${head}\n\n${body}`;
  }).join('\n\n');
}

export interface BuildContextOpts {
  user_id: string;
  query: string;
  org_id?: string;
  as_of?: number;
  /** Reads only the YYYY/MM/DD … HH:MM form (not the ISO form) — if it cannot read it, time expressions are silently left unconverted. */
  question_date?: string;
  mode?: 'sessions' | 'flat';
  detail?: 'summary' | 'full';
  unit?: 'passage' | 'fact';
  /** Recall applies the belief permission and source ACL gates only when this is given — without it both gates are skipped entirely. */
  viewer_agent_id?: string;
  /** Comes from the token capability — if there is a viewer and this is not true, confidential memories are left out. */
  sees_confidential?: boolean;
  pool?: number;
  top_sessions?: number;
  limit?: number;
  include_meta?: boolean;
  resolve_time?: boolean;
  meta_lang?: 'auto' | 'en' | 'ko';
  recency_rank?: boolean;
  max_chars?: number;
  embedder?: Embedder;
  hybrid?: boolean;
  kg?: {
    extractor: NonNullable<Parameters<typeof recall>[1]['kg_extractor']>;
    boost_weight?: number;
    damping?: number;
    use_idf?: boolean;
  };
}

export interface ContextBlock {
  text: string;
  sessions: Array<{ session_id: string | null; rank: number; memory_ids: string[] }>;
  anchors: TemporalAnchor[];
  truncated: boolean;
  stats: { pool: number; sessions: number; chars: number };
  mode: 'sessions' | 'flat';
  window: ListWindow;
  pool_window: ListWindow;
}

/** Kept in one place so both MCP modes produce the same sentence — api mode passes the REST fields straight through. */
export function contextWindowNote(b: Pick<ContextBlock, 'mode' | 'window' | 'pool_window' | 'truncated'>): string {
  const noun = b.mode === 'flat' ? 'memories' : 'sessions';
  const hint = !b.window.more ? undefined
    : b.truncated ? 'the lowest-ranked were dropped to fit max_chars — raise max_chars'
      : b.mode === 'flat' ? 'memory.recall lists more matches (limit up to 50)' : 'raise top_sessions (max 30)';
  const pool = b.pool_window.more
    ? ` · built from the ${b.pool_window.shown} best-matching memories — more matches exist beyond that pool (narrow the query, or use memory.grep to check every stored memory)`
    : '';
  return `[window] ${windowNote(b.window, noun, hint)}${pool}`;
}

export async function buildContext(sql: DB, opts: BuildContextOpts): Promise<ContextBlock> {
  const mode = opts.mode ?? 'sessions';
  // The default is the full raw text — excerpts (summary) lost a lot of accuracy, and dropping trailing groups through max_chars loses less to control the length.
  const detail = opts.detail ?? 'full';
  const contextMode = detail === 'full' ? 'raw-full' : 'window';
  const poolSize = opts.pool ?? 20;
  const topSessions = opts.top_sessions ?? 10;
  const includeMeta = opts.include_meta ?? false;
  const recencyRank = opts.recency_rank ?? true;
  const metaLangOpt = opts.meta_lang ?? 'auto';

  const recallLimit = mode === 'sessions' ? poolSize : (opts.limit ?? 10);
  const { rows: hits, window: poolWindow } = await recallWindow(sql, {
    user_id: opts.user_id,
    ...(opts.org_id ? { org_id: opts.org_id } : {}),
    ...(opts.viewer_agent_id ? { viewer_agent_id: opts.viewer_agent_id } : {}),
    ...(opts.sees_confidential != null ? { sees_confidential: opts.sees_confidential } : {}),
    query: opts.query,
    limit: recallLimit,
    ...(opts.unit ? { unit: opts.unit } : {}),
    ...(opts.as_of != null ? { as_of: opts.as_of } : {}),
    ...(opts.hybrid != null ? { hybrid: opts.hybrid } : {}),
    ...(opts.embedder ? { embedder: opts.embedder } : {}),
    ...(opts.kg ? {
      fk_pagerank: true,
      kg_extractor: opts.kg.extractor,
      fk_boost_weight: opts.kg.boost_weight ?? 0.3,
      fk_damping: opts.kg.damping ?? 0.5,
      fk_use_idf: opts.kg.use_idf ?? false,
      fk_top_k_expand: Math.max(recallLimit * 2, 20),
    } : {}),
  });

  const anchors = (opts.resolve_time ?? true)
    ? resolveTemporalAnchors(opts.query, opts.question_date)
    : [];

  const showLimit = mode === 'sessions' ? topSessions : recallLimit;
  const windowOrder = 'most relevant first';
  if (hits.length === 0) {
    return {
      text: '', sessions: [], anchors, truncated: false, stats: { pool: 0, sessions: 0, chars: 0 },
      mode, window: countedWindow(0, 0, showLimit, windowOrder), pool_window: poolWindow,
    };
  }

  const ids = hits.map((h) => h.id);
  type RowInfo = { id: string; context: string | null; meta_json: unknown; valid_at: string | number | null; observed_at: string | number | null };
  const rows = await sql<RowInfo[]>`
    SELECT id, context, meta_json, valid_at, observed_at FROM memories WHERE id = ANY(${ids})
  `;
  const rowMap = new Map<string, RowInfo>(rows.map((r) => [r.id, r]));
  const pool: PoolMemory[] = hits.map((h, idx) => ({
    id: h.id,
    topic_summary: h.topic_summary,
    compiled_truth: h.compiled_truth,
    raw_dialogue: h.raw_dialogue,
    meta_json: rowMap.get(h.id)?.meta_json ?? null,
    session_id: rowMap.get(h.id)?.context ?? null,
    said_at: toIsoDate(rowMap.get(h.id)?.valid_at),
    observed_at: toIsoDate(rowMap.get(h.id)?.observed_at),
    pool_rank: idx + 1,
  }));

  const metaLang: 'en' | 'ko' = metaLangOpt === 'auto'
    ? detectMetaLang(pool.map(p => `${p.topic_summary} ${p.compiled_truth ?? ''}`).join(' ').slice(0, 4000))
    : metaLangOpt;

  let text: string;
  let sessions: ContextBlock['sessions'];
  let truncated = false;
  let formed: number;

  if (mode === 'sessions') {
    const anchorIsos = anchors.length > 0 ? anchors.map((a) => a.iso) : undefined;
    // Cut after all groups are built — to count how many groups were dropped (the leading part is sorted the same way, so the result is identical).
    const allGroups = ndcgAggregateSessions(pool, Number.POSITIVE_INFINITY, anchorIsos);
    formed = allGroups.length;
    let groups = allGroups.slice(0, topSessions);
    // max_chars: drops sessions from the back (the least relevant) first. Cutting the front would lose the most relevant grounds.
    if (opts.max_chars != null) {
      while (groups.length > 1 && formatContextNdcg(groups, includeMeta, opts.query, contextMode, recencyRank, metaLang).length > opts.max_chars) {
        groups = groups.slice(0, -1);
        truncated = true;
      }
    }
    text = formatContextNdcg(groups, includeMeta, opts.query, contextMode, recencyRank, metaLang);
    sessions = groups.map((g, i) => ({
      session_id: g.session_id,
      rank: i + 1,
      memory_ids: g.memories.map((m) => m.id),
    }));
  } else {
    let flat = pool;
    formed = pool.length;
    if (opts.max_chars != null) {
      while (flat.length > 1 && formatContext(flat, includeMeta, opts.query, contextMode).length > opts.max_chars) {
        flat = flat.slice(0, -1);
        truncated = true;
      }
    }
    text = formatContext(flat, includeMeta, opts.query, contextMode);
    sessions = flat.map((m, i) => ({ session_id: m.session_id, rank: i + 1, memory_ids: [m.id] }));
  }

  if (anchors.length > 0) {
    text += '\n\n## Resolved Temporal Anchors\n'
      + anchors.map((a) => `- "${a.expression}" → ${a.iso}`).join('\n');
  }

  return {
    text,
    sessions,
    anchors,
    truncated,
    stats: { pool: pool.length, sessions: sessions.length, chars: text.length },
    mode,
    window: countedWindow(sessions.length, formed, showLimit, windowOrder),
    pool_window: poolWindow,
  };
}

/** "The layer is empty" is not mixed into the result text — a resident would read it as content and copy it into canon, so the calling surface reports it as a refusal (error). */
export async function unitLayerPopulated(
  sql: DB, opts: { user_id: string; org_id?: string; unit: 'passage' | 'fact' },
): Promise<boolean> {
  const rows = await sql<Array<{ present: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM memories
       WHERE user_id = ${opts.user_id} ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
         AND unit = ${opts.unit} AND invalid_at IS NULL
    ) AS present`;
  return rows[0]?.present === true;
}

/** It must state the status, that this is no evidence of absence, and where to look next — without the second, a resident reads 0 as "there is no record" and writes that into canon. */
export function emptyFactLayerNotice(surface: string): string {
  return `${surface}: this organization's fact layer holds 0 rows, so there was nothing to search. `
    + '★This is NOT evidence that the information is absent — it means atomic fact extraction has not run '
    + '(it needs SEDEON_FACT_EXTRACT and an LLM credential at compress time), so nothing was ever written to that layer. '
    + "Do not record \"no such record exists\" from this. "
    + "Re-ask with unit='passage' (whole conversation slices — that layer is populated). "
    + 'Turning the fact layer on is a decision outside the organization.';
}

// Must match the search_script and idx_mem_body_trgm expressions in schema.sql character for character — only an identical expression uses the index (a test compares them).
// search_bigrams holds a wider text (the label and the summary as well as the raw text), so its pieces still include every piece of this body.
// A summary row scans label and body together — concat_ws is STABLE and cannot be used in an index expression, so they are joined with || (topic_summary is NOT NULL).
export const GREP_BODY_SQL = "COALESCE(raw_dialogue, topic_summary || COALESCE(E'\\n' || compiled_truth, ''))";

const bigramCoverage = new WeakMap<object, Promise<boolean>>();
function bigramsCoverBody(sql: DB): Promise<boolean> {
  let p = bigramCoverage.get(sql);
  if (!p) {
    p = sql<Array<{ expr: string | null }>>`
      SELECT generation_expression AS expr FROM information_schema.columns
       WHERE table_name = 'memories' AND column_name = 'search_bigrams'`
      .then(r => (r[0]?.expr ?? '').includes('compiled_truth'), () => false);
    bigramCoverage.set(sql, p);
  }
  return p;
}

/** The reason an id cannot be seen is not leaked — it is counted in the same bucket (not_visible) as an id that does not exist. */
export interface GrepRequestedScope {
  requested: number;
  scanned: number;
  not_scanned: {
    unit: number;
    kind: number;
    not_current: number;
    not_visible: number;
  };
}

// Same rule as recall — fixing only one side would make grep a way around it (row order is left as it is).
// cleared holds the resources of the rows that passed the restricted-source check — the read record is left by the caller, only for matched rows.
async function gateGrepRows<T extends { id: string; kind: string }>(
  sql: DB, rows: T[], o: { user_id: string; viewer_agent_id?: string | undefined; sees_confidential?: boolean | undefined },
): Promise<{ visible: T[]; cleared: Map<string, string[]> }> {
  const cleared = new Map<string, string[]>();
  let visible = [...rows];
  if (visible.length === 0) return { visible, cleared };
  if (hidesConfidential(o)) {
    const conf = await confidentialIds(sql, visible.map(r => r.id));
    if (conf.size > 0) visible = visible.filter(r => !conf.has(r.id));
  }
  if (o.viewer_agent_id && beliefPermsEnabled()) {
    const beliefRows = visible.filter(r => r.kind === 'belief');
    if (beliefRows.length > 0) {
      const { canReadBelief } = await import('./perms.ts');
      const allowed = new Set<string>();
      await Promise.all(beliefRows.map(async (r) => {
        const acc = await canReadBelief(sql, { belief_memory_id: r.id, viewer_agent_id: o.viewer_agent_id!, viewer_user_id: o.user_id });
        if (acc.allowed) allowed.add(r.id);
      }));
      visible = visible.filter(r => r.kind !== 'belief' || allowed.has(r.id));
    }
  }
  // A memory without a memory_perms row passes unrestricted — beliefs go through here too (a belief must pass both gates).
  if (o.viewer_agent_id && factAclEnabled() && visible.length > 0) {
    const guarded = await sql<Array<{ memory_id: string }>>`
      SELECT memory_id FROM memory_perms WHERE memory_id = ANY(${visible.map(r => r.id)})`;
    const guardedSet = new Set(guarded.map(g => g.memory_id));
    if (guardedSet.size > 0) {
      const { canAccess } = await import('./perms.ts');
      const pass = await Promise.all(visible.map(async (r): Promise<boolean> => {
        if (!guardedSet.has(r.id)) return true;
        const acc = await canAccess(sql, { memory_id: r.id, user_id: o.user_id, agent_id: o.viewer_agent_id! });
        if (acc.allowed && acc.cleared?.length) cleared.set(r.id, acc.cleared);
        return acc.allowed;
      }));
      visible = visible.filter((_, i) => pass[i]);
    }
  }
  return { visible, cleared };
}

export async function grepMemories(
  sql: DB,
  opts: {
    user_id: string; org_id?: string; viewer_agent_id?: string;
    sees_confidential?: boolean;
    pattern: string; memory_ids?: string[];
    max_hits?: number; ctx_chars?: number; scan_limit?: number;
    unit?: 'passage' | 'fact' | 'both';
    kind?: 'fact' | 'belief' | 'both';
    scan_timeout_ms?: number;
  },
): Promise<{
  text: string; scanned: number; hits: number;
  truncated?: { hits: boolean; scan: boolean };
  /** Zero hits are evidence of absence only when this is true — if false, only part was scanned. */
  exhaustive?: boolean;
  requested?: GrepRequestedScope;
}> {
  const maxHits = opts.max_hits ?? 30;
  const ctx = opts.ctx_chars ?? 110;
  const scanLimit = opts.scan_limit ?? 200;
  const scoped = (opts.memory_ids?.length ?? 0) > 0;
  // With a scope, the default unit and kind filters are not applied — if the defaults overlapped, every id passed in would be dropped.
  const unit = opts.unit ?? (scoped ? 'both' : 'passage');
  const kind = opts.kind ?? (scoped ? 'both' : 'fact');
  // Cap on matched rows — a different axis from the snippet cap (max_hits), and since the DB filters them it can be generous.
  const matchLimit = 2000;
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  // The layer is chosen by the same unit column as recall — choosing by whether raw_dialogue exists would drop rows without raw text (beliefs, directly inserted facts).
  const layerFilter = unit === 'fact' ? sql`AND unit = 'fact'`
    : unit === 'both' ? sql``
      : sql`AND unit = 'passage'`;
  // Beliefs are opt-in (the same default as recall) — absence of a record and absence of a belief are different answers, so they are not mixed.
  const kindFilter = kind === 'belief' ? sql`AND kind = 'belief'`
    : kind === 'both' ? sql``
      : sql`AND kind = 'fact'`;
  // Same judgement as the later gate (confidentialIds) — change the definition of confidential in both together.
  const confFilter = hidesConfidential(opts) ? sql`AND COALESCE(meta_json->>'confidential', '') <> 'true'` : sql``;
  // Attaching it with unsafe is fine because GREP_BODY_SQL is a constant — no input is mixed in.
  const textExpr = sql.unsafe(GREP_BODY_SQL);

  let requested: GrepRequestedScope | undefined;
  let scopeIds: string[] = [];
  const preCleared = new Map<string, string[]>();
  if (scoped) {
    const ids = [...new Set(opts.memory_ids!)];
    const found = await sql<Array<{ id: string; kind: string; unit: string; invalid_at: string | number | null }>>`
      SELECT id, kind, unit, invalid_at FROM memories
       WHERE id = ANY(${ids}) AND user_id = ${opts.user_id} ${orgFilter} ${confFilter}`;
    const g = await gateGrepRows(sql, found, opts);
    for (const [k, v] of g.cleared) preCleared.set(k, v);
    const visibleById = new Map(g.visible.map(r => [r.id, r]));
    const ns = { unit: 0, kind: 0, not_current: 0, not_visible: 0 };
    for (const id of ids) {
      const r = visibleById.get(id);
      if (!r) { ns.not_visible++; continue; }
      if (r.invalid_at != null) { ns.not_current++; continue; }
      if (opts.unit && opts.unit !== 'both' && r.unit !== opts.unit) { ns.unit++; continue; }
      if (opts.kind && opts.kind !== 'both' && r.kind !== opts.kind) { ns.kind++; continue; }
      scopeIds.push(id);
    }
    requested = { requested: ids.length, scanned: scopeIds.length, not_scanned: ns };
  }
  const idFilter = scoped ? sql`AND id = ANY(${scopeIds})` : sql``;

  // Two-character words (CJK etc.) cannot use the trigram index, so candidates are narrowed with two-character pieces (bigrams) — this is only a necessary condition; correctness is guaranteed by the ~* that follows.
  // So pieces are taken only from contiguous literals without metacharacters.
  const bigramFilter = (() => {
    if (/[|]/.test(opts.pattern)) return null;              // alternation → not a necessary condition
    const runs: string[] = [];
    let cur = '';
    for (let i = 0; i < opts.pattern.length; i++) {
      const ch = opts.pattern[i]!;
      if (ch === '\\') { i++; cur = ''; continue; }          // an escape conservatively breaks the run
      const next = opts.pattern[i + 1];
      if (/[.*+?()\[\]{}^$]/.test(ch) || (next && '*?{'.includes(next))) {
        if (cur.length >= 2) runs.push(cur);
        cur = ''; continue;
      }
      if (/\s/.test(ch)) { if (cur.length >= 2) runs.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur.length >= 2) runs.push(cur);
    if (runs.length === 0) return null;
    const run = runs.sort((a, b) => b.length - a.length)[0]!.toLowerCase();
    const grams = [...new Set(Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)))];
    return grams.length ? grams : null;
  })();
  // In a DB from before the schema move, search_bigrams does not cover the summary text — filtering summary-only rows by two-character pieces then would miss them, so they are left out.
  const bigramClause = !bigramFilter ? sql``
    : (await bigramsCoverBody(sql)) ? sql`AND search_bigrams @> ${bigramFilter}`
      : sql`AND (search_bigrams @> ${bigramFilter} OR (raw_dialogue IS NULL AND compiled_truth IS NOT NULL))`;

  type Row = { id: string; context: string | null; body: string | null; kind: string };
  let rows: Row[] = [];
  let scanTruncated = false;
  let exhaustive = false;

  // The regex must be applied in the DB so that only matching rows come back; only then is zero hits an exhaustive check.
  // Ties on valid_at are broken by id — so the same rows are kept each time the cap is hit.
  if (!scoped || scopeIds.length > 0) {
    try {
      rows = await sql<Row[]>`
        SELECT id, context, kind, ${textExpr} AS body FROM memories
         WHERE user_id = ${opts.user_id} AND invalid_at IS NULL
           ${layerFilter} ${kindFilter} ${orgFilter} ${idFilter} ${confFilter}
           ${bigramClause}
           AND ${textExpr} ~* ${opts.pattern}
         ORDER BY valid_at DESC, id DESC
         LIMIT ${matchLimit + 1}
      `;
      exhaustive = true;
      if (rows.length > matchLimit) { rows.length = matchLimit; scanTruncated = true; exhaustive = false; }
      // With zero hits, scan again in JS — Postgres POSIX regexes read some JS syntax (lookbehind etc.) differently without an error and can return zero hits.
      if (rows.length === 0) {
        const all = await sql<Row[]>`
          SELECT id, context, kind, ${textExpr} AS body FROM memories
           WHERE user_id = ${opts.user_id} AND invalid_at IS NULL
             ${layerFilter} ${kindFilter} ${orgFilter} ${idFilter} ${confFilter}
           ORDER BY valid_at DESC, id DESC
           LIMIT ${matchLimit + 1}
        `;
        if (all.length > matchLimit) { all.length = matchLimit; scanTruncated = true; exhaustive = false; }
        rows = all;
      }
    } catch {
      // If Postgres rejects the pattern, only the latest scan_limit rows are scanned in JS — it is not exhaustive, so exhaustive is not set.
      rows = await sql<Row[]>`
        SELECT id, context, kind, ${textExpr} AS body FROM memories
         WHERE user_id = ${opts.user_id} AND invalid_at IS NULL
           ${layerFilter} ${kindFilter} ${orgFilter} ${idFilter} ${confFilter}
         ORDER BY valid_at DESC, id DESC
         LIMIT ${scanLimit + 1}
      `;
      if (rows.length > scanLimit) { rows.length = scanLimit; scanTruncated = true; }
    }
  }
  // The scoped path passed the gate before scanning — it is not applied again.
  const gate = scoped ? { visible: rows, cleared: preCleared } : await gateGrepRows(sql, rows, opts);
  const visible = gate.visible;
  if (opts.viewer_agent_id) {
    const reads: Array<{ resource_id: string; via: 'memory'; memory_id: string }> = [];
    for (const r of visible) for (const rid of gate.cleared.get(r.id) ?? []) reads.push({ resource_id: rid, via: 'memory', memory_id: r.id });
    if (reads.length > 0) {
      const { recordResourceReads } = await import('./resource-reads.ts');
      await recordResourceReads(sql, { agent_id: opts.viewer_agent_id, org_id: opts.user_id, entries: reads, site: 'briefing' });
    }
  }
  // A JS regex treats a leading inline flag ((?i) etc.) as a syntax error — the search already runs with i, so it is stripped.
  const jsPattern = opts.pattern.replace(/^\(\?[ims]+\)/, '');
  let re: RegExp;
  // If it is not a valid JS regex, search it as a literal but clear exhaustive so zero hits cannot be used as evidence of absence.
  let patternInvalid = false;
  try { re = new RegExp(jsPattern, 'gi'); }
  catch {
    patternInvalid = true;
    exhaustive = false;
    re = new RegExp(jsPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  }
  // Scan in a Worker with a time cap so that a regex supplied by a resident cannot stall the shared server's event loop.
  const { scanSnippetsBounded } = await import('./grep-scan.ts');
  const scan = await scanSnippetsBounded(visible, re.source, re.flags, ctx, opts.scan_timeout_ms);
  if (!('snips' in scan)) {
    const why = 'timedOut' in scan
      ? `the pattern took longer than ${((opts.scan_timeout_ms ?? 3000) / 1000).toFixed(1)}s to evaluate on ${visible.length} stored item(s) and was stopped `
        + `(this usually means catastrophic backtracking — nested repeats such as (a+)+ or (\\w+\\s?)+)`
      : `the pattern could not be evaluated (${scan.error.slice(0, 200)})`;
    return {
      text: `grep stopped: ${why}. Nothing is concluded — neither presence nor absence. `
        + `Simplify the pattern (fixed words, fewer nested repeats) and run it again.`,
      scanned: visible.length, hits: 0, exhaustive: false,
      ...(requested ? { requested } : {}),
    };
  }
  const snipsByRow = scan.snips;
  const matchedRows = snipsByRow.length;
  // If there are more rows than the cap, pick at even intervals (both ends included) — picking from the front would bias toward the latest N and lose older grounds.
  const pickedRows = matchedRows <= maxHits || maxHits < 2
    ? snipsByRow
    : Array.from(new Set(
        Array.from({ length: maxHits }, (_, k) => Math.round((k * (matchedRows - 1)) / (maxHits - 1))),
      )).map(i => snipsByRow[i]!);
  const lines: string[] = [];
  // Fill by going through the rows round-robin — filling from the first row would let the latest rows use up the whole cap.
  // Shown rows are counted by row number, not by label — rows of the same session share a label.
  const shown = new Set<number>();
  for (let round = 0; lines.length < maxHits; round++) {
    let addedThisRound = false;
    for (const [ri, rowSnips] of pickedRows.entries()) {
      if (lines.length >= maxHits) break;
      const snip = rowSnips[round];
      if (snip === undefined) continue;
      lines.push(snip);
      shown.add(ri);
      addedThisRound = true;
    }
    if (!addedThisRound) break;
  }
  const shownRows = shown.size;
  const unitLabel = unit === 'fact' ? 'extracted facts' : unit === 'both' ? 'facts and original passages' : 'original passages';
  const layerLabel = kind === 'belief' ? `recorded beliefs (${unitLabel})`
    : kind === 'both' ? `the record and recorded beliefs (${unitLabel})`
      : unitLabel;
  const scopeLabel = !requested ? ''
    : requested.scanned === requested.requested
      ? `all ${requested.requested} requested memor${requested.requested === 1 ? 'y' : 'ies'}`
      : `the ${requested.scanned} of the ${requested.requested} requested memories that could be scanned`;
  const notScannedNote = requested && requested.scanned < requested.requested
    ? `\n★${requested.requested - requested.scanned} of the ${requested.requested} requested memory ids were not scanned: ${notScannedBreakdown(requested)}. `
      + 'They were not tested against the pattern — no conclusion about them.'
    : '';
  const longestLiteral = (() => {
    let best = 0, cur = 0;
    for (let i = 0; i < opts.pattern.length; i++) {
      const ch = opts.pattern[i]!;
      if (ch === '\\') { i++; cur = 0; continue; }          // an escape is not counted as a literal (conservative)
      if (/[A-Za-z0-9_ ]/.test(ch)) {
        // if a quantifier follows, that character is not fixed
        const next = opts.pattern[i + 1];
        if (next && '*?{'.includes(next)) { cur = 0; continue; }
        cur++; if (cur > best) best = cur;
      } else cur = 0;
    }
    return best;
  })();
  // The pattern is not rewritten automatically, only flagged — adding a space makes it use the index but changes the meaning.
  // The scoped path scans only a few rows, so no note is given.
  const slowNote = longestLiteral < 3 && !scoped
    ? `\nNote: this pattern cannot use the trigram index (its longest fixed run is ${longestLiteral} chars < 3) — a full scan, so it is slow. `
      + `The result is exact. If you are looking for a word, add a space before or after it, like \`/ ${opts.pattern}/\` or `
      + `\`/${opts.pattern} /\`, so it uses the index and runs hundreds of times faster (the fixed run becomes 3 chars). `
      + `If you need matches inside words, this pattern is right as it is.`
    : '';
  const invalidNote = patternInvalid
    ? `\nNote: the pattern is not a valid regular expression, so it was searched as literal text — this result is not evidence of absence. `
      + `Rewrite it in JS regular-expression syntax (inline flags like \`(?i)\` and lookbehind are not supported; the search already ignores case).`
    : '';
  const scanNote = (exhaustive ? ''
    : scanTruncated
      ? `\nNote: the search was cut short — this is not evidence of absence. Narrow the pattern or limit the range with memory_ids.`
      : '') + invalidNote + slowNote;
  if (lines.length === 0) {
    // With zero rows scanned, absence is not asserted — say the layer is empty and give where to look next (regardless of unit).
    if (visible.length === 0) {
      if (requested) {
        return {
          text: `Nothing to search: none of the ${requested.requested} requested memory ids could be scanned — ${notScannedBreakdown(requested)}. `
            + `★This is NOT evidence of absence — /${opts.pattern}/i was never tested against anything. `
            + `Do not record "no such record exists" from this result. ${scopedHint(requested)}`,
          scanned: 0, hits: 0,
          truncated: { hits: false, scan: scanTruncated }, exhaustive: false, requested,
        };
      }
      const other = unit === 'fact' ? "unit='passage'" : unit === 'passage' ? "unit='fact'" : 'another layer';
      return {
        text: `Nothing to search: this organization has 0 ${layerLabel}. `
          + `★This is NOT evidence of absence — /${opts.pattern}/i was never tested against anything. `
          + `Do not record "no such record exists" from this result. `
          + `Try ${other}, or check whether that layer is populated at all.`,
        scanned: 0, hits: 0,
        truncated: { hits: false, scan: scanTruncated }, exhaustive: false,
      };
    }
    // A writing system is not a language (zh and ja both use Han characters) — no claim is made that it is another language; only the distribution is shown.
    let scriptNote = '';
    try {
      const dist = await sql<Array<{ search_script: string | null; n: number }>>`
        SELECT search_script, count(*)::int AS n FROM memories
         WHERE user_id = ${opts.user_id} AND invalid_at IS NULL
           ${layerFilter} ${kindFilter} ${orgFilter} ${idFilter} ${confFilter}
         GROUP BY 1 ORDER BY 2 DESC`;
      const parts = dist.filter(d => d.search_script && d.n > 0).map(d => `${d.search_script} ${d.n}`);
      const patternScript = /[぀-ヿ]/.test(opts.pattern) ? 'kana'
        : /[가-힣]/.test(opts.pattern) ? 'hangul'
          : /[一-鿿]/.test(opts.pattern) ? 'han'
            : /[A-Za-z]/.test(opts.pattern) ? 'latin' : null;
      if (parts.length > 1) {
        scriptNote = `\nNote: writing systems in the searched range: ${parts.join(' · ')}`
          + (patternScript ? ` — your pattern is written in ${patternScript}. ` : ' — ')
          + `This pattern does not reach records written in other scripts. Before saying "there is none", `
          + `check that you also searched in those scripts (memory.recall searches across writing systems).`;
      }
    } catch { /* the distribution is extra information — a failure must not block the result */ }
    return {
      text: exhaustive
        ? requested
          ? `No match for /${opts.pattern}/i — searched ${scopeLabel}. `
            + `This is evidence of absence within those memories only — not across the store.${notScannedNote}${scriptNote}`
          : `No match for /${opts.pattern}/i — searched **every** stored memory (${layerLabel}). This is evidence of absence.${slowNote}${scriptNote}`
        : `No match for /${opts.pattern}/i in ${visible.length} ${requested ? `of the ${requested.requested} requested memories` : layerLabel} (${patternInvalid ? 'literal-text search' : 'partial search'}).${scanNote}${notScannedNote}${scriptNote}`,
      scanned: visible.length, hits: 0,
      truncated: { hits: false, scan: scanTruncated }, exhaustive,
      ...(requested ? { requested } : {}),
    };
  }
  const capped = lines.length >= maxHits
    ? `\nNote: cut at the limit of ${maxHits} — only ${shownRows} of ${matchedRows} matching places are shown. `
      + `(They are sampled evenly across the matches — not just the newest.) `
      + `To see more, raise max_hits or narrow the pattern.`
    : '';
  const scope = requested
    ? exhaustive
      ? `in ${visible.length} matching memor${visible.length === 1 ? 'y' : 'ies'} (searched ${scopeLabel})`
      : `across ${visible.length} of the ${requested.requested} requested memories (partial search)`
    : exhaustive
      ? `in ${visible.length} matching ${layerLabel} (all memories searched)`
      : `across ${visible.length} ${layerLabel} (partial search)`;
  return {
    text: `${lines.length} match(es) for /${opts.pattern}/i ${scope}:\n${lines.join('\n')}${capped}${scanNote}${notScannedNote}`,
    scanned: visible.length, hits: lines.length,
    truncated: { hits: lines.length >= maxHits, scan: scanTruncated }, exhaustive,
    ...(requested ? { requested } : {}),
  };
}

function notScannedBreakdown(r: GrepRequestedScope): string {
  const n = r.not_scanned;
  const parts = [
    ...(n.unit > 0 ? [`${n.unit} of another storage unit (you passed unit — omit it to scan every unit)`] : []),
    ...(n.kind > 0 ? [`${n.kind} of another kind (you passed kind — omit it to scan facts and beliefs)`] : []),
    ...(n.not_current > 0 ? [`${n.not_current} not current (memory.get still reads them)`] : []),
    ...(n.not_visible > 0 ? [`${n.not_visible} not found or not visible to you`] : []),
  ];
  return parts.join(', ') || 'none';
}

function scopedHint(r: GrepRequestedScope): string {
  const n = r.not_scanned;
  const hints: string[] = [];
  if (n.unit > 0 || n.kind > 0) hints.push('Drop unit/kind — with memory_ids, every unit and kind is scanned unless you pass one.');
  if (n.not_visible > 0) hints.push('memory_ids take the memory= values from memory.grep or the memories= values from memory.brief [sources] — session= is a session label, not a memory id.');
  if (n.not_current > 0) hints.push('Read a memory that is not current with memory.get {id}.');
  hints.push('Omit memory_ids to search every current memory.');
  return hints.join(' ');
}
