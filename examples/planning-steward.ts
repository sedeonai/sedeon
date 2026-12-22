// Reference Planning Steward — a service agent that attaches a non-binding advisory review to an Objective proposal.
// Run: set SEDEON_AGENT_TOKEN (capability planning:review) and run `bun examples/planning-steward.ts` (with SEDEON_STEWARD_ONCE=1 it exits after one pass).
// Without an LLM key it runs on a deterministic stub. The Steward only advises and never approves, refuses or endorses.

import { getLLMProvider, listLLMProviders, resolveKeyRef, missingCapabilities, resolveWorkerLLMSpec, type LLMCapability } from '../src/llm-provider.ts';

const API = process.env['SEDEON_API_URL'] ?? 'http://localhost:8787';
const TOKEN = process.env['SEDEON_AGENT_TOKEN'];
const POLL_MS = Number(process.env['STEWARD_POLL_MS'] ?? 7000);
const ONCE = /\b(on|1|true)\b/.test(process.env['SEDEON_STEWARD_ONCE'] ?? '');
if (!TOKEN) { console.error('SEDEON_AGENT_TOKEN required (planning:review cap)'); process.exit(1); }

let PROFILE: Record<string, unknown> = {};
try { PROFILE = process.env['EXPLORATION_PROFILE'] ? JSON.parse(process.env['EXPLORATION_PROFILE']!) : {}; } catch { console.error('EXPLORATION_PROFILE: invalid JSON'); }
function profStr(key: string): string | undefined {
  const v = PROFILE[key];
  return typeof v === 'string' && v.trim() ? v : undefined;
}

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (res.status === 403) { console.error(`403 — token lacks required cap for ${path}`); process.exit(1); }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

import { buildStewardPrompt, parseStewardReview, stewardReviewDue, type StewardSection, type StewardReview, type StewardPrecedents, type StewardProjection, type StewardProposal, type StewardOtherProposal } from '../src/planning-steward-lib.ts';
import { makeEmbedder } from '../src/embedder.ts';

interface ProposalReview { author: string; created_at?: number; reply_to?: string | null }
interface Proposal {
  id: string; objective_ref: string; title: string; description: string | null; quarter: string | null;
  supersedes_objective_id?: string | null; derived_from?: StewardProposal["derived_from"]; mission_rationale?: string | null;
  status?: string; revision?: number; updated_at?: number; reject_reason?: string | null; reviews?: ProposalReview[];
}
type Section = StewardSection;
type Review = StewardReview;
type Existing = Array<{ objective_ref: string; title: string }>;
type Memory = Array<{ title: string; outcome: string; lessons: string[] }>;
interface Reviewer { kind: 'llm' | 'stub'; desc?: string; review(p: Proposal, mission: string | null, existing: Existing, memory: Memory, precedents?: StewardPrecedents, projection?: StewardProjection, others?: StewardOtherProposal[]): Promise<Review> }

// never-endorse is guaranteed by the capability (planning:review is not okr:write), not by the prompt — so the L2 Curator View can be changed freely and stay safe.
function buildPrompt(p: Proposal, mission: string | null, existing: Existing, memory: Memory, precedents?: StewardPrecedents, projection?: StewardProjection, others?: StewardOtherProposal[]): { system: string; user: string } {
  return buildStewardPrompt(p, mission, profStr('system_prompt'), existing, memory, precedents, projection, others ? { otherProposals: others } : undefined);
}

// Hangul gets no ASCII \b word boundary, so match it as a substring; only the English words use \b.
const ACTIVITY = /(구현|작성|배포|만들|추가|정리|조사|실행)|\b(do|build|write|ship|add|implement)\b/i;
const stubReviewer: Reviewer = {
  kind: 'stub', desc: 'deterministic stub',
  async review(p, _mission, _existing, _memory, _precedents, _projection) {
    const sections: Section[] = [{ kind: 'reviewed', note: `Steward reviewed proposal ${p.objective_ref} (stub — no LLM).` }];
    let severity: Review['severity'] = 'info';
    if (ACTIVITY.test(p.title)) { sections.push({ kind: 'goodhart', note: 'Title reads like an activity — an Objective should name an outcome, not a task.' }); severity = 'warn'; }
    if (p.title.trim().length < 6) { sections.push({ kind: 'scope', note: 'Title is very short — scope may be underspecified.' }); }
    return { severity, sections };
  },
};

async function makeReviewer(): Promise<Reviewer> {
  if (process.env['SEDEON_STEWARD_LLM'] === 'stub') return stubReviewer;
  const { keyRef, model, providerName, baseUrl } = resolveWorkerLLMSpec(profStr);
  const apiKey = await resolveKeyRef(keyRef);
  if (!apiKey) { console.error(`key_ref "${keyRef}" resolved to nothing — stub reviewer`); return stubReviewer; }
  const provider = getLLMProvider(providerName);
  if (!provider) { console.error(`unknown provider "${providerName}" (registered: ${listLLMProviders().join(', ')}) — stub`); return stubReviewer; }
  const required: LLMCapability[] = ['chat', 'json'];
  const missing = missingCapabilities(required, provider.capabilities);
  if (missing.length) { console.error(`capability mismatch: "${providerName}" lacks [${missing.join(', ')}] — stub`); return stubReviewer; }

  return { kind: 'llm', desc: `${providerName}/${model}`, async review(p, mission, existing, memory, precedents, projection, others) {
    const { system, user } = buildPrompt(p, mission, existing, memory, precedents, projection, others);
    const { content } = await provider.chat({ model, system, user, json: true, temperature: 0.3 }, { apiKey, ...(baseUrl ? { baseUrl } : {}) });
    // Pass only the disposition ids actually given — a footnote pointing at a disposition that does not exist only pretends to be traceable.
    const ids = (projection?.patterns ?? []).map(x => x.id).filter((x): x is string => !!x);
    return parseStewardReview(content, ids);
  } };
}

const me = (await api<{ sub: string }>('GET', '/api/me')).sub;
const reviewer = await makeReviewer();
// If there is no embedder or it fails, fall back to the 5 most recent memories.
let embedder: ReturnType<typeof makeEmbedder> | null = null;
try { embedder = makeEmbedder(); } catch (e) { console.error(`[steward] no embedder → falling back to the latest 5 memories: ${(e as Error).message}`); }
console.log(`[steward] ${me} reviewer=${reviewer.kind}(${reviewer.desc ?? ''}) embedder=${embedder?.kind ?? 'none'} once=${ONCE}`);

// A failure stops only that proposal (exponential backoff, up to 30 minutes) — cutting the whole pass would block on the oldest proposal and later ones would never be reviewed.
const failures = new Map<string, { n: number; until: number }>();
const BACKOFF_MAX_MS = 30 * 60_000;

async function pass(): Promise<{ reviewed: number; failed: string[]; backingOff: number }> {
  const { proposals } = await api<{ proposals: Proposal[] }>('GET', '/api/planning/objectives/proposals');
  const ctx = await api<{ mission: { content: string } | null }>('GET', '/api/org/context');
  const mission = ctx.mission?.content ?? null;
  const { objectives } = await api<{ objectives: Array<{ objective_ref: string; title: string }> }>('GET', '/api/objectives');
  const { memory } = await api<{ memory: Memory }>('GET', '/api/planning/memory?limit=5');
  // The projection is a per-org cache, so read it once per pass; if it is missing or fails, the review is not blocked.
  let projection: StewardProjection | undefined;
  try {
    const r = await api<{ projection: { patterns: StewardProjection['patterns']; case_count: number; window_days: number } | null; stale: boolean; case_total_in_window?: number }>('GET', '/api/planning/projection');
    if (r.projection && r.projection.patterns.length > 0) {
      projection = { patterns: r.projection.patterns, case_count: r.projection.case_count, window_days: r.projection.window_days, stale: r.stale,
        ...(typeof r.case_total_in_window === 'number' ? { case_total: r.case_total_in_window } : {}) };
    }
  } catch (e) { console.error(`[steward] projection fetch failed → skipped: ${(e as Error).message}`); }
  // /api/objectives returns only active ones, so pending and rejected proposals aiming at the same result must be loaded separately for the duplicate check to work.
  const others: StewardOtherProposal[] = proposals.map(o => ({ objective_ref: o.objective_ref, title: o.title,
    ...(o.status ? { status: o.status } : {}), ...(o.reject_reason ? { reject_reason: o.reject_reason } : {}) }));
  let reviewed = 0, backingOff = 0;
  const failed: string[] = [];
  for (const p of proposals) {
    if (p.status && p.status !== 'proposed') continue;
    const f = failures.get(p.id);
    if (f && f.until > Date.now()) { backingOff++; continue; }
    try {
      // If the proposal changed after my last review (updated_at), review it again — otherwise the revised version reaches the Authority without a review.
      const reviews = p.reviews ?? (await api<{ reviews: ProposalReview[] }>('GET', `/api/planning/objectives/${p.id}/reviews`)).reviews;
      const due = stewardReviewDue(p, reviews, me);
      if (!due) continue;
      let precedents: StewardPrecedents | undefined;
      if (embedder) {
        try {
          const text = [p.title, p.description ?? ''].filter(Boolean).join('\n');
          const [vec] = await embedder.embed([text]);
          precedents = await api<StewardPrecedents>('POST', '/api/planning/precedents', {
            query_vec: vec, query_text: text, objective_ref: p.objective_ref,
            ...(p.supersedes_objective_id ? { supersedes_objective_id: p.supersedes_objective_id } : {}),
          });
        } catch (e) { console.error(`[steward] precedents fetch failed (${p.objective_ref}) → falling back to memory: ${(e as Error).message}`); }
      }
      const r = await reviewer.review(p, mission, objectives, memory, precedents, projection, others.filter(o => o.objective_ref !== p.objective_ref));
      const { id } = await api<{ id: string }>('POST', '/api/planning/reviews', { target_id: p.id, severity: r.severity, sections: r.sections });
      const refs = r.sections.filter(s => s.pattern_ref).length;
      if (refs) console.log(`[steward]   ↳ ${refs} tendency reference(s) (declared): ${r.sections.filter(s => s.pattern_ref).map(s => s.pattern_ref).join(', ')}`);
      console.log(`[steward] reviewed ${p.objective_ref} rev ${p.revision ?? 0}${due === 'changed' ? ' (re-review — changed since my last review)' : ''} → ${r.severity} (${r.sections.length} sections) [${id}]`);
      reviewed++;
      failures.delete(p.id);
    } catch (e) {
      const msg = (e as Error).message;
      const nFail = (failures.get(p.id)?.n ?? 0) + 1;
      failures.set(p.id, { n: nFail, until: Date.now() + Math.min(POLL_MS * 2 ** nFail, BACKOFF_MAX_MS) });
      failed.push(p.objective_ref);
      console.error(`[steward] review failed ${p.objective_ref} (${nFail}× — backing off, the rest of the pass continues): ${msg}`);
    }
  }
  if (reviewed || failed.length || backingOff) {
    console.log(`[steward] pass: reviewed ${reviewed}, failed ${failed.length}${failed.length ? ` (${failed.join(', ')})` : ''}${backingOff ? `, backing off ${backingOff}` : ''}`);
  }
  return { reviewed, failed, backingOff };
}

if (ONCE) {
  const r = await pass();
  console.log(`[steward] one pass done — ${r.reviewed} reviews submitted, ${r.failed.length} failed`);
} else {
  for (;;) {
    try { await pass(); } catch (e) { console.error('[steward] pass error:', (e as Error).message); }
    await new Promise(f => setTimeout(f, POLL_MS));
  }
}
