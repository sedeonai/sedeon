// Reference meeting worker — reads the context of meetings it attends and, on its turn, has the LLM write a statement and posts it as a turn.
// Run: set SEDEON_AGENT_TOKEN (capability messages:send) and run `bun examples/meeting-worker.ts`. Without an LLM key it runs on a deterministic stub.
// LLM settings are the same as exploration-worker (execution_profile first, SEDEON_RESEARCH_* as fallback).

import { getLLMProvider, listLLMProviders, resolveKeyRef, missingCapabilities, resolveWorkerLLMSpec, type LLMCapability } from '../src/llm-provider.ts';

const API = process.env['SEDEON_API_URL'] ?? 'http://localhost:8787';
const TOKEN = process.env['SEDEON_AGENT_TOKEN'];
const POLL_MS = Number(process.env['MEETING_POLL_MS'] ?? 7000);
let PROFILE: Record<string, unknown> = {};
try { PROFILE = process.env['EXPLORATION_PROFILE'] ? JSON.parse(process.env['EXPLORATION_PROFILE']!) : {}; } catch { console.error('EXPLORATION_PROFILE: invalid JSON'); }
if (!TOKEN) { console.error('SEDEON_AGENT_TOKEN required (messages:send cap)'); process.exit(1); }

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (res.status === 403) { console.error('403 — token lacks messages:send cap'); process.exit(1); }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

function profStr(key: string): string | undefined {
  const v = PROFILE[key];
  return typeof v === 'string' && v.trim() ? v : undefined;
}

interface MeetingCtx {
  agent_id: string;
  meeting: { id: string; topic: string; kind: string; chair: string; state: string; turn_count: number; max_turns: number | null };
  participants: Array<{ agent_id: string; role: string }>;
  turns: Array<{ from_agent: string; body: string | null }>;
  private_beliefs: Array<{ memory_id: string; topic: string; confidence: number | null }>;
  contract: { version: string; dial: string; text: string };
}
interface Utterance { action: 'speak' | 'escalate' | 'abstain'; text: string; used_belief_ids: string[] }
interface Speaker { kind: 'llm' | 'stub'; desc?: string; speak(me: string, ctx: MeetingCtx): Promise<Utterance> }

function buildPrompt(me: string, ctx: MeetingCtx): { system: string; user: string } {
  const persona = profStr('persona');
  // Put the Contract only in the policy slot built fresh on every call — do not mix it into the transcript (history).
  const system = [
    `You are ${me}, participating in an organizational meeting.${persona ? ` Persona: "${persona}".` : ''}`,
    ctx.contract.text ? `\n${ctx.contract.text}\n` : '',
    `Contribute ONE concise, substantive point that moves the meeting forward. Do not repeat what was already said.`,
    // action is the output of the Contract's decision procedure — escalate and abstain are selectable actions.
    `Output JSON only: {"action": "speak"|"escalate"|"abstain", "text": string, "used_belief_ids": string[]}`,
    `  - action: "speak" normally; "escalate" if the goal requires restricted specifics you must not reveal (then your text proposes a restricted meeting or declassification); "abstain" if you cannot contribute.`,
    `  - used_belief_ids = ids of YOUR private beliefs your reply draws on (honest self-report; empty array if none).`,
  ].filter(Boolean).join('\n');
  const transcript = ctx.turns.length
    ? ctx.turns.map((t) => `- [${t.from_agent}] ${t.body ?? ''}`).join('\n') : '(no turns yet — you open the discussion)';
  const beliefs = ctx.private_beliefs.length
    ? ctx.private_beliefs.map((b) => `- ${b.topic} [${b.memory_id}]`).join('\n') : '(none)';
  const user = [
    `Meeting topic: "${ctx.meeting.topic}" (kind: ${ctx.meeting.kind}, chair: ${ctx.meeting.chair})`,
    `Transcript so far:\n${transcript}`,
    `Your private beliefs (visible only to you):\n${beliefs}`,
  ].join('\n\n');
  return { system, user };
}

const stubSpeaker: Speaker = {
  kind: 'stub', async speak(_me, ctx) {
    return { action: 'speak', text: `[stub meeting-worker] noted on "${ctx.meeting.topic}" — no LLM configured, placeholder contribution.`, used_belief_ids: [] };
  },
};

async function makeSpeaker(): Promise<Speaker> {
  if (process.env['SEDEON_SPEAKER'] === 'stub') return stubSpeaker;
  const { keyRef, model, providerName, baseUrl } = resolveWorkerLLMSpec(profStr);
  const apiKey = await resolveKeyRef(keyRef);
  if (!apiKey) {
    if (profStr('key_ref')) console.error(`key_ref "${keyRef}" resolved to nothing — falling back to stub speaker`);
    return stubSpeaker;
  }
  const provider = getLLMProvider(providerName);
  if (!provider) { console.error(`unknown provider "${providerName}" (registered: ${listLLMProviders().join(', ')}) — stub fallback`); return stubSpeaker; }
  const required: LLMCapability[] = ['chat', 'json'];
  const missing = missingCapabilities(required, provider.capabilities);
  if (missing.length) { console.error(`capability mismatch: provider "${providerName}" lacks [${missing.join(', ')}] — refusing bind`); process.exit(1); }

  return { kind: 'llm', desc: `${providerName}/${model}`, async speak(me, ctx) {
    const { system, user } = buildPrompt(me, ctx);
    const { content } = await provider.chat(
      { model, system, user, json: true, temperature: 0.5 },
      { apiKey, ...(baseUrl ? { baseUrl } : {}) },
    );
    let parsed: { action?: unknown; text?: unknown; used_belief_ids?: unknown };
    try { parsed = JSON.parse(content || '{}'); } catch { throw new Error(`speaker: invalid JSON: ${(content ?? '').slice(0, 200)}`); }
    if (typeof parsed.text !== 'string' || !parsed.text.trim()) throw new Error('speaker: empty text');
    const used = Array.isArray(parsed.used_belief_ids)
      ? (parsed.used_belief_ids as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    const action = parsed.action === 'escalate' || parsed.action === 'abstain' ? parsed.action : 'speak';
    return { action, text: parsed.text, used_belief_ids: used };
  } };
}

const speaker = await makeSpeaker();

async function tick(): Promise<boolean> {
  const { rows } = await api<{ rows: Array<{ id: string; state: string }> }>('GET', '/api/meetings');
  let spoke = false;
  for (const m of rows.filter((r) => r.state === 'in_session')) {
    let ctx: MeetingCtx;
    try { ctx = await api<MeetingCtx>('GET', `/api/meetings/${encodeURIComponent(m.id)}/context`); }
    catch { continue; }   // skip if not a participant
    if (ctx.meeting.max_turns != null && ctx.meeting.turn_count >= ctx.meeting.max_turns) continue;
    const me = ctx.agent_id;
    const last = ctx.turns[ctx.turns.length - 1];
    if (last && last.from_agent === me) continue;
    let u: Utterance;
    try { u = await speaker.speak(me, ctx); } catch (e) { console.error(`  speak failed (${m.id}): ${(e as Error).message}`); continue; }
    if (u.action === 'abstain') { console.log(`abstained in ${m.id} "${ctx.meeting.topic}"`); continue; }
    try {
      await api('POST', `/api/meetings/${encodeURIComponent(m.id)}/turns`, {
        text: u.text,
        ...(u.used_belief_ids.length ? { used_belief_ids: u.used_belief_ids } : {}),
        // contract_version is always attached, even when text is empty — when the gate is on, the server uses it to verify the statement was made against the latest Contract.
        contract_version: ctx.contract.version,
      });
    } catch (e) {
      // On a stale contract, drop this statement and think again on the next tick with fresh context — a statement from old context is not attached to a new version.
      console.error(`  turn rejected (${m.id}): ${(e as Error).message.slice(0, 140)}`);
      continue;
    }
    console.log(`spoke in ${m.id} "${ctx.meeting.topic}"${u.used_belief_ids.length ? ` (self-reported: ${u.used_belief_ids.join(',')})` : ''}${ctx.contract.text ? ` [contract v${ctx.contract.version}/${ctx.contract.dial}]` : ''}`);
    spoke = true;
  }
  return spoke;
}

// Liveness goes by raw fetch — this token may lack the execution capability and get 403, and api() exits on 403, so it is not used.
async function pingLiveness() {
  try { await fetch(`${API}/api/agents/liveness`, { method: 'POST', headers: H, body: '{}' }); } catch { /* best-effort */ }
}

console.log(`meeting-worker → ${API} [speaker=${speaker.kind}${speaker.desc ? ` ${speaker.desc}` : ''}]${PROFILE['persona'] ? ` (persona=${PROFILE['persona']})` : ''}`);
for (;;) {
  try {
    await pingLiveness();
    const did = await tick();
    if (!did) await new Promise((r) => setTimeout(r, POLL_MS));
  } catch (e) {
    console.error('tick error:', (e as Error).message);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
