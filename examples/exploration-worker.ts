// Reference exploration worker — claims an exploration task from the queue, investigates it and submits an observation.
// Run: set SEDEON_AGENT_TOKEN (capability exploration:respond) and run `bun examples/exploration-worker.ts`. Without an LLM key it runs on a deterministic stub.
// LLM settings come from execution_profile first, with SEDEON_RESEARCH_* env as the fallback. To switch to another stack, replace only makeResearcher.

import { getLLMProvider, listLLMProviders, resolveKeyRef, missingCapabilities, resolveWorkerLLMSpec, type LLMCapability } from '../src/llm-provider.ts';

const API = process.env['SEDEON_API_URL'] ?? 'http://localhost:8787';
const TOKEN = process.env['SEDEON_AGENT_TOKEN'];
const POLL_MS = Number(process.env['EXPLORATION_POLL_MS'] ?? 5000);
let PROFILE: Record<string, unknown> = {};
try { PROFILE = process.env['EXPLORATION_PROFILE'] ? JSON.parse(process.env['EXPLORATION_PROFILE']!) : {}; } catch { console.error('EXPLORATION_PROFILE: invalid JSON'); }

if (!TOKEN) { console.error('SEDEON_AGENT_TOKEN required (exploration:respond cap)'); process.exit(1); }

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

interface Task { id: string; ref: string; kind: string; label: string | null; lane: string; mode: string; context?: string | null }
interface Obs { content: string; source_ref?: string; observation_type?: 'external_claim' | 'rumor' }

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (res.status === 403) { console.error('403 — token lacks exploration:respond cap'); process.exit(1); }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

const TOOLS: string[] = Array.isArray(PROFILE['tools'])
  ? (PROFILE['tools'] as unknown[]).filter((t): t is string => typeof t === 'string') : [];
const WANTS_WEB = TOOLS.includes('web_search');

interface Researcher { kind: 'web' | 'llm' | 'stub'; desc?: string; research(task: Task): Promise<Obs[]> }

function personaLine(): string {
  const p = (PROFILE['persona'] as string) ?? '';
  const tone = (PROFILE['tone'] as string) ?? '';
  return [p && `You operate under persona "${p}".`, tone && `Tone: ${tone}.`].filter(Boolean).join(' ');
}

function buildPrompt(task: Task, grounded: boolean): { system: string; user: string } {
  const subject = task.label ?? task.ref;
  const base = task.kind === 'canon_parent'
    ? `The organization holds this as doctrine (canon): "${subject}". Surface external evidence and considerations that BOTH corroborate AND challenge it. Do not just confirm — a good researcher looks for what would falsify it.`
    : `Gather what is currently known or credibly claimable about this dimension/axis of the organization's environment: "${subject}". Prefer concrete, checkable claims over generalities.`;
  const framing = task.context ? `${base}\n\nContext from the organization: ${task.context}` : base;
  const sourceRule = grounded
    ? `- You have live web search results in context. For "source_ref" cite the EXACT url from those results that supports the finding. Cite nothing that is not in the results — unsupported source_refs are dropped.`
    : `- You have NO tools and NO real sources. Omit "source_ref" entirely. Do not invent URLs or citations.`;
  const system = [
    `You are an external research agent for an organization's memory system.${personaLine() ? ' ' + personaLine() : ''}`,
    `You produce CLAIMS, not verified truth — you are an outside claimant, not a direct observer.`,
    `Rules:`,
    `- Return 2-5 findings. Each is one specific, self-contained claim.`,
    sourceRule,
    `- Set "uncertain": true for anything speculative or that you cannot stand behind — it will be recorded as a weaker (rumor) claim.`,
    `- Output JSON only: {"findings":[{"content": string, "source_ref"?: string, "uncertain"?: boolean}]}`,
  ].join('\n');
  return { system, user: framing };
}

function profStr(key: string): string | undefined {
  const v = PROFILE[key];
  return typeof v === 'string' && v.trim() ? v : undefined;
}

const stubResearcher: Researcher = {
  kind: 'stub', async research(task) {
    // A deterministic fallback that runs without a key — no fake URL is attached.
    return [{ content: `[stub researcher] no LLM configured — placeholder finding for "${task.label ?? task.ref}"`, observation_type: 'rumor' }];
  },
};

async function makeResearcher(): Promise<Researcher> {
  const { keyRef, model, providerName, baseUrl } = resolveWorkerLLMSpec(profStr);
  const apiKey = await resolveKeyRef(keyRef);
  const forced = process.env['SEDEON_RESEARCHER'] as 'web' | 'llm' | 'stub' | undefined;

  if (forced === 'stub' || !apiKey) {
    // If key_ref is declared but the secret does not resolve, warn instead of silently falling back to the stub.
    if (!apiKey && forced !== 'stub' && profStr('key_ref')) console.error(`key_ref "${keyRef}" resolved to nothing — falling back to stub researcher`);
    return stubResearcher;
  }

  const provider = getLLMProvider(providerName);
  if (!provider) {
    console.error(`unknown provider "${providerName}" (registered: ${listLLMProviders().join(', ')}) — stub fallback`);
    return stubResearcher;
  }

  const grounded = forced === 'web' || (forced !== 'llm' && WANTS_WEB);

  // If grounded but the provider has no web_search, refuse at startup — so it does not run with fake grounding where every source_ref is discarded.
  const required: LLMCapability[] = ['chat', 'json', ...(grounded ? (['web_search'] as LLMCapability[]) : [])];
  const missing = missingCapabilities(required, provider.capabilities);
  if (missing.length) {
    console.error(`capability mismatch: provider "${providerName}" lacks [${missing.join(', ')}] required by this harness (grounded=${grounded}) — refusing bind. use provider with [${required.join(', ')}] or drop web_search from tools.`);
    process.exit(1);
  }

  return { kind: grounded ? 'web' : 'llm', desc: `${providerName}/${model}`, async research(task) {
    const { system, user } = buildPrompt(task, grounded);
    const { content, citedUrls } = await provider.chat(
      { model, system, user, json: true, temperature: 0.4, webSearch: grounded },
      { apiKey, ...(baseUrl ? { baseUrl } : {}) },
    );
    const raw = content || '{}';
    // Only URLs the search actually returned survive as source_ref — an invented URL does not pass.
    const realUrls = new Set(citedUrls);
    let parsed: { findings?: Array<{ content?: unknown; source_ref?: unknown; uncertain?: unknown }> };
    try { parsed = JSON.parse(raw); } catch { throw new Error(`researcher: invalid JSON: ${raw.slice(0, 200)}`); }
    const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
    return findings
      .filter((f): f is { content: string; source_ref?: unknown; uncertain?: unknown } => typeof f?.content === 'string' && f.content.trim().length > 0)
      .map(f => {
        const keepSrc = grounded && typeof f.source_ref === 'string' && realUrls.has(f.source_ref);
        return {
          content: f.content,
          ...(keepSrc ? { source_ref: f.source_ref as string } : {}),
          observation_type: (f.uncertain === true ? 'rumor' : 'external_claim') as 'external_claim' | 'rumor',
        };
      });
  } };
}

const researcher = await makeResearcher();

async function explore(task: Task): Promise<Obs[]> {
  console.log(`  [explore:${researcher.kind}] ${task.kind} "${task.label ?? task.ref}" (persona=${(PROFILE['persona'] as string) ?? 'none'})`);
  const obs = await researcher.research(task);
  if (obs.length === 0) throw new Error('researcher returned 0 findings — leaving task claimed (Debt persists, honest)');
  return obs;
}

// For canSee to show tasks restricted by tool or domain, the worker's tools and domains declaration must ride on the claim.
const DOMAINS: string[] = Array.isArray(PROFILE['domains']) ? (PROFILE['domains'] as unknown[]).filter((d): d is string => typeof d === 'string') : [];
const claimBody = { ...(TOOLS.length ? { tools: TOOLS } : {}), ...(DOMAINS.length ? { domains: DOMAINS } : {}) };

async function tick(): Promise<boolean> {
  const p = new URLSearchParams();
  if (TOOLS.length) p.set('tools', TOOLS.join(','));
  if (DOMAINS.length) p.set('domains', DOMAINS.join(','));
  const qs = p.toString() ? `?${p.toString()}` : '';
  const { rows } = await api<{ rows: Task[] }>('GET', `/api/tasks/claimable${qs}`);
  const pick = rows[0];   // an LLM agent should read kind/label and choose its own work
  if (!pick) return false;

  const { claimed } = await api<{ claimed: boolean }>('POST', `/api/tasks/${encodeURIComponent(pick.id)}/claim`, claimBody);
  if (!claimed) return true;
  console.log(`claimed ${pick.id} — "${pick.label ?? pick.ref}" [${pick.mode}]`);

  let observations: Obs[];
  try {
    observations = await explore(pick);
  } catch (e) {
    // If the Runtime cannot do it, return it to the queue at once without waiting for the timeout.
    await api('POST', `/api/tasks/${encodeURIComponent(pick.id)}/reject`, { reason: (e as Error).message.slice(0, 120) });
    console.log(`  rejected ${pick.id} back to queue: ${(e as Error).message}`);
    return true;
  }
  const r = await api<{ ok: boolean; recorded: number }>('POST', `/api/tasks/${encodeURIComponent(pick.id)}/submit`, { observations });
  console.log(`  submitted ${r.recorded} observation(s) → ${pick.id} done (Debt↓)`);
  return true;
}

// A ping announcing it is a standing agent — the worker keeps running if it fails.
async function pingLiveness() { try { await api('POST', '/api/agents/liveness', {}); } catch { /* best-effort */ } }

console.log(`exploration-worker → ${API} [researcher=${researcher.kind}${researcher.desc ? ` ${researcher.desc}` : ''}]${PROFILE['persona'] ? ` (persona=${PROFILE['persona']})` : ''}`);
for (;;) {
  try {
    await pingLiveness();
    const did = await tick();
    if (!did) await new Promise(r => setTimeout(r, POLL_MS));
  } catch (e) {
    console.error('tick error:', (e as Error).message);
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}
