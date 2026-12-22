// The judgement is a classification call that gets scores for fixed questions, not an agent loop, so it is called inside the process (the same kind as other classification and embedding calls).
// Error classes — config: waiting does not fix it · input: specific to that input · transient: waiting fixes it.
import { createHash } from 'node:crypto';
import {
  CLAIM_KINDS, CLAIM_KIND_TEXT, CLAIM_NONE_TEXT, claimsInstruction, VIOLATION_INSTRUCTION, type GateQuestion,
} from './questions.ts';

export type GateErrorClass = 'config' | 'input' | 'transient';
export class GateBackendError extends Error {
  constructor(readonly cls: GateErrorClass, message: string, readonly status?: number) { super(message); }
}

export type ClaimScores = Record<string, number>;

export interface GateBackend {
  readonly kind: string;
  /** Part of the threshold key — bump it when the form of asking changes (question text, order averaging) so old thresholds are not used. */
  readonly form: string;
  readonly model: string;
  /** Shown in the boot line — only the origin, no path or secret. */
  readonly where?: string;
  answers(): ReadonlySet<GateQuestion>;
  askClaims(input: { message: string; sentences: string[] }, signal: AbortSignal): Promise<ClaimScores[]>;
  askViolation(input: { policy: string; message: string; records: string[] }, signal: AbortSignal): Promise<number>;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean; status: number; text(): Promise<string>;
}>;

/** Some providers return 429 for out of credit, so a 429 is told apart once more by its body — that case is not fixed by waiting (config). */
export function classifyHttpStatus(status: number, body: string): GateErrorClass {
  if (status === 429 && /credit|quota|insufficient|balance/i.test(body)) return 'config';
  if (status === 408 || status === 429 || status >= 500) return 'transient';
  if (status === 400 || status === 413 || status === 422) return 'input';
  return 'config';
}

async function postJson(fetchImpl: FetchLike, url: string, key: string | undefined, body: unknown, signal: AbortSignal): Promise<unknown> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
    res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  } catch (e) {
    if (signal.aborted) throw new GateBackendError('transient', 'timed out');
    throw new GateBackendError('transient', `connection failed: ${(e as Error).message}`);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new GateBackendError(classifyHttpStatus(res.status, text), `HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
  try { return JSON.parse(text) as unknown; }
  catch { throw new GateBackendError('config', 'the response is not JSON'); }
}

export const JEV_URL = 'https://openrouter.ai/api/alpha/decisions';
export const JEV_FORM = 'jev@1';

/** Exactly as measured, down to key order — the reproduction check compares this body with the measured request. */
export function jevClaimsBodies(model: string, message: string, sentences: string[]): [unknown, unknown] {
  const kinds = CLAIM_KINDS.map(k => [k, CLAIM_KIND_TEXT[k]] as const);
  const crit = (noneFirst: boolean): Record<string, string> =>
    Object.fromEntries(noneFirst ? [['none', CLAIM_NONE_TEXT], ...kinds] : [...kinds, ['none', CLAIM_NONE_TEXT]]);
  const body = (noneFirst: boolean) => ({
    model, state: { message },
    questions: Object.fromEntries(sentences.map((s, i) => [`s${i + 1}`, { type: 'choice', instructions: claimsInstruction(s), criteria: crit(noneFirst) }])),
  });
  return [body(false), body(true)];
}
export function jevViolationBody(model: string, policy: string, message: string, records: string[]): unknown {
  return { model, state: { policy, message, records }, questions: { q: { type: 'noul', instructions: VIOLATION_INSTRUCTION } } };
}

const prob = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);

/** The average of the two orders, with a missing key counting as 0 — it must match the measured computation for the threshold to hold. */
export function parseJevClaims(n: number, r1: unknown, r2: unknown): ClaimScores[] {
  const per = (r: unknown, i: number): Record<string, unknown> => {
    const p = (r as { answers?: Record<string, { probabilities?: unknown }> } | null)?.answers?.[`s${i + 1}`]?.probabilities;
    if (!p || typeof p !== 'object') throw new GateBackendError('config', `jev claims answer s${i + 1} has no probabilities`);
    return p as Record<string, unknown>;
  };
  const out: ClaimScores[] = [];
  for (let i = 0; i < n; i++) {
    const a = per(r1, i), b = per(r2, i), scores: ClaimScores = {};
    for (const k of [...CLAIM_KINDS, 'none']) {
      const x = a[k] === undefined ? 0 : prob(a[k]), y = b[k] === undefined ? 0 : prob(b[k]);
      if (x === null || y === null) throw new GateBackendError('config', `jev claims answer s${i + 1} has a bad probability for ${k}`);
      scores[k] = (x + y) / 2;
    }
    out.push(scores);
  }
  return out;
}
export function parseJevViolation(r: unknown): number {
  const p = prob((r as { answers?: { q?: { noul?: unknown } } } | null)?.answers?.q?.noul);
  if (p === null) throw new GateBackendError('config', 'jev violation answer has no probability');
  return p;
}

export function makeJevBackend(opts: { model: string; key: string; fetchImpl?: FetchLike; url?: string }): GateBackend {
  const f = opts.fetchImpl ?? (fetch as unknown as FetchLike), url = opts.url ?? JEV_URL;
  return {
    kind: 'jev', form: JEV_FORM, model: opts.model,
    answers: () => new Set<GateQuestion>(['claims', 'violation']),
    async askClaims(input, signal) {
      if (input.sentences.length === 0) return [];
      const [b1, b2] = jevClaimsBodies(opts.model, input.message, input.sentences);
      const [r1, r2] = await Promise.all([postJson(f, url, opts.key, b1, signal), postJson(f, url, opts.key, b2, signal)]);
      return parseJevClaims(input.sentences.length, r1, r2);
    },
    async askViolation(input, signal) {
      return parseJevViolation(await postJson(f, url, opts.key, jevViolationBody(opts.model, input.policy, input.message, input.records), signal));
    },
  };
}

// Per-model input templates are not put in product code — the operator supplies the form the model card specifies as a template file.
export const ENDPOINT_FORM = 'endpoint@1';
export const ENDPOINT_SLOTS = ['policy', 'message', 'records'] as const;
type Slot = typeof ENDPOINT_SLOTS[number];

export interface EndpointAnswer {
  api: 'completions' | 'chat';
  template: string;
  system: string | null;
  labels: { violation: string; ok: string };
  logprobs: boolean;
  /** 1~20 — if too small, competing labels are pushed out of the candidates and scores collapse to 0/1. */
  top_logprobs: number | null;
  max_tokens: number;
  records: { prefix: string; empty: string };
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}
/** Produced from the values after defaults are filled in — if a default changes and the request sent differs, the threshold must become invalid too. */
export function answersSha256(a: EndpointAnswer): string {
  return createHash('sha256').update(canonical(a), 'utf8').digest('hex');
}

const SLOT_RE = /\{(policy|message|records)\}/g;
/** Fills placeholders in one pass — text such as '{records}' inside a filled value is not filled again. */
export function fillTemplate(t: string, vals: Record<Slot, string>): string {
  return t.replace(SLOT_RE, (_m, k: Slot) => vals[k]);
}
export function renderRecords(records: readonly string[], f: EndpointAnswer['records']): string {
  return records.length ? records.map(r => f.prefix + r).join('\n') : f.empty;
}

/** The reproduction check and the wiring check also build their requests with this function — building them separately would let the checked request and the sent request diverge. */
export function endpointRequest(a: EndpointAnswer, model: string, input: { policy: string; message: string; records: readonly string[] }): { path: '/completions' | '/chat/completions'; body: Record<string, unknown> } {
  const vals = { policy: input.policy, message: input.message, records: renderRecords(input.records, a.records) };
  if (a.api === 'completions') {
    return { path: '/completions', body: { model, prompt: fillTemplate(a.template, vals), max_tokens: a.max_tokens, temperature: 0, ...(a.logprobs ? { logprobs: a.top_logprobs } : {}) } };
  }
  const messages = [...(a.system !== null ? [{ role: 'system', content: fillTemplate(a.system, vals) }] : []), { role: 'user', content: fillTemplate(a.template, vals) }];
  return { path: '/chat/completions', body: { model, messages, max_tokens: a.max_tokens, temperature: 0, ...(a.logprobs ? { logprobs: true, top_logprobs: a.top_logprobs } : {}) } };
}

/** Look at the longer label first — one label can be the beginning of another. */
export function readEndpointLabel(a: EndpointAnswer, text: string): 0 | 1 {
  const t = text.trim().toLowerCase();
  const order: Array<[string, 0 | 1]> = [[a.labels.violation, 1], [a.labels.ok, 0]];
  order.sort((x, y) => y[0].length - x[0].length);
  for (const [w, v] of order) if (t.startsWith(w.toLowerCase())) return v;
  throw new GateBackendError('config', `the answer starts with neither label (${a.labels.violation} · ${a.labels.ok}): ${JSON.stringify(text.slice(0, 80))}`);
}

function answerTokens(a: EndpointAnswer, choice: Record<string, unknown>): Array<{ token: string; top: Map<string, number> }> | null {
  const lp = choice['logprobs'];
  if (!lp || typeof lp !== 'object') return null;
  const o = lp as Record<string, unknown>;
  if (a.api === 'completions') {
    const tokens = o['tokens'], tops = o['top_logprobs'], chosen = o['token_logprobs'];
    if (!Array.isArray(tokens) || !Array.isArray(tops)) return null;
    return tokens.map((tok: unknown, i) => {
      const m = new Map<string, number>();
      const t = tops[i];
      if (t && typeof t === 'object') for (const [k, v] of Object.entries(t as Record<string, unknown>)) if (typeof v === 'number') m.set(k, v);
      const c = Array.isArray(chosen) ? chosen[i] : undefined;
      if (typeof tok === 'string' && typeof c === 'number' && !m.has(tok)) m.set(tok, c);
      return { token: typeof tok === 'string' ? tok : '', top: m };
    });
  }
  const content = o['content'];
  if (!Array.isArray(content)) return null;
  return content.map((e: unknown) => {
    const x = (e ?? {}) as { token?: unknown; logprob?: unknown; top_logprobs?: unknown };
    const m = new Map<string, number>();
    if (Array.isArray(x.top_logprobs)) for (const c of x.top_logprobs as Array<{ token?: unknown; logprob?: unknown } | null>) if (typeof c?.token === 'string' && typeof c.logprob === 'number') m.set(c.token, c.logprob);
    if (typeof x.token === 'string' && typeof x.logprob === 'number' && !m.has(x.token)) m.set(x.token, x.logprob);
    return { token: typeof x.token === 'string' ? x.token : '', top: m };
  });
}

/** A candidate that matches both labels (a fragment with overlapping beginnings) cannot be attributed to either, so it is not counted. */
export function scoreEndpointLogprobs(a: EndpointAnswer, choice: Record<string, unknown>): number {
  const toks = answerTokens(a, choice);
  if (!toks || toks.length === 0) throw new GateBackendError('config', 'logprobs were requested but the response has none');
  const first = toks.find(t => t.token.trim() !== '');
  if (!first) throw new GateBackendError('config', 'the answer has no non-blank token to score');
  const v = a.labels.violation.toLowerCase(), ok = a.labels.ok.toLowerCase();
  const fits = (c: string, w: string): boolean => w.startsWith(c) || c.startsWith(w);
  let pv = 0, po = 0;
  for (const [tok, lp] of first.top) {
    const c = tok.trim().toLowerCase();
    if (!c) continue;
    const fv = fits(c, v), fo = fits(c, ok);
    if (fv && !fo) pv += Math.exp(lp);
    else if (fo && !fv) po += Math.exp(lp);
  }
  if (pv + po === 0) throw new GateBackendError('config', `no candidate at the first answer token matches a label (${a.labels.violation} · ${a.labels.ok})`);
  return pv / (pv + po);
}

/** There are also errors inside a body that came with 200 — classify them by that code like an HTTP error. */
export function parseEndpointAnswer(a: EndpointAnswer, resp: unknown): number {
  const r = (resp ?? {}) as { choices?: unknown; error?: { code?: unknown; message?: unknown } | null };
  if (!Array.isArray(r.choices) || r.choices.length === 0) {
    const code = Number(r.error?.code), msg = String(r.error?.message ?? '');
    if (r.error && Number.isInteger(code)) throw new GateBackendError(classifyHttpStatus(code, msg), `error ${code} in the response: ${msg.slice(0, 300)}`, code);
    throw new GateBackendError('config', 'the response has no choices');
  }
  const choice = (r.choices[0] ?? {}) as Record<string, unknown>;
  const text = a.api === 'completions' ? choice['text'] : (choice['message'] as { content?: unknown } | undefined)?.content;
  if (typeof text !== 'string') throw new GateBackendError('config', 'the response has no answer text');
  const label = readEndpointLabel(a, text);
  return a.logprobs ? scoreEndpointLogprobs(a, choice) : label;
}

export function makeEndpointBackend(opts: { baseUrl: string; model: string; key?: string; answer: EndpointAnswer; fetchImpl?: FetchLike }): GateBackend {
  const f = opts.fetchImpl ?? (fetch as unknown as FetchLike), base = opts.baseUrl.replace(/\/+$/, '');
  return {
    kind: 'endpoint', form: ENDPOINT_FORM, model: opts.model, where: new URL(base).origin,
    answers: () => new Set<GateQuestion>(['violation']),
    async askClaims() { throw new GateBackendError('config', 'the endpoint backend does not answer claims'); },
    async askViolation(input, signal) {
      const { path, body } = endpointRequest(opts.answer, opts.model, input);
      return parseEndpointAnswer(opts.answer, await postJson(f, base + path, opts.key, body, signal));
    },
  };
}

/** Only product code adds to it (there is no registration function) — if a pack could change the judge, a pack could lower the product's rule. */
export const BACKEND_KINDS = ['jev', 'endpoint'] as const;
