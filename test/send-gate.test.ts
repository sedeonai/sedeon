import { describe, test, expect, afterAll, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { registerToolProvider, clearToolProviders, invokeAdapterTool } from '../src/adapter-tools.ts';
import type { AdapterTool, AdapterHost, ToolProvider } from '../src/adapter-tools.ts';
import { carriesProductRule, I1_GATE_SURFACE_EN } from '../src/product-rules.ts';
import { readOutbound, resolvePointer } from '../src/send-gate/outbound.ts';
import { splitSentences, CLAIM_KINDS, CLAIM_NONE_TEXT, claimsInstruction, VIOLATION_INSTRUCTION, QUESTION_VERSION, POLICY_VERSION } from '../src/send-gate/questions.ts';
import { boundedIncludes, recordLine, GATE_WINDOW_MS } from '../src/send-gate/records.ts';
import {
  GateBackendError, classifyHttpStatus, jevClaimsBodies, jevViolationBody, parseJevClaims, parseJevViolation, makeJevBackend, type GateBackend, type FetchLike,
  makeEndpointBackend, endpointRequest, readEndpointLabel, scoreEndpointLogprobs, parseEndpointAnswer, answersSha256, ENDPOINT_FORM, type EndpointAnswer,
} from '../src/send-gate/backend.ts';
import {
  loadSendGateConfig, setSendGateConfigForTest, describeSendGate, BUILTIN_CALIBRATION, MODE_QUESTION, SEND_GATE_MODES, type SendGateOn, type SendGateMode, type SendGateConfig,
} from '../src/send-gate/config.ts';
import { GATE_DECISIONS, GATE_REASONS, probeSendGate } from '../src/send-gate/gate.ts';
import { googleDriveToolProvider } from '../src/adapters/google-drive.ts';

let sql: DB;
const ORG = 'org:sg';
const S = 'agent:sender';
const OTHER = 'agent:other';
const T0 = 1_800_000_000_000;
const ctx = { org_id: ORG, agent_id: S };

const seen: Array<{ tool: string; input: Record<string, unknown> }> = [];
const REPLY_DECL = { text: ['/body'], target: '/thread', target_resource: 'acme:thread:{/thread}' } as const;
const reply: AdapterTool = {
  name: 'acme.reply', description: 'reply', inputSchema: {}, outbound: { ...REPLY_DECL, text: [...REPLY_DECL.text] },
  async handler(input) { seen.push({ tool: 'acme.reply', input }); return { content: 'sent', produced: [{ resource_id: `acme:thread:${String(input['thread'])}`, kind: 'append' }] }; },
};
const update: AdapterTool = {
  name: 'acme.update', description: 'update', inputSchema: {}, outbound: false,
  async handler(input) { seen.push({ tool: 'acme.update', input }); return { content: 'updated', produced: [{ resource_id: `acme:thread:${String(input['thread'])}`, kind: 'update' }] }; },
};
const untagged: AdapterTool = {
  name: 'acme.untagged', description: 'no declaration', inputSchema: {},
  async handler(input) { seen.push({ tool: 'acme.untagged', input }); return { content: 'done' }; },
};
const provider: ToolProvider = { provider: () => 'acme', async toolsFor() { return [reply, update, untagged]; } };

type Fake = GateBackend & { claimsCalls: Array<{ message: string; sentences: string[] }>; violationCalls: Array<{ policy: string; message: string; records: string[] }> };
const CLAIM = (k: string): Record<string, number> => Object.fromEntries([...CLAIM_KINDS.map(c => [c, c === k ? 0.8 : 0.05]), ['none', 0.1]]);
const NONE: Record<string, number> = Object.fromEntries([...CLAIM_KINDS.map(c => [c, 0.02]), ['none', 0.9]]);
function classify(s: string): Record<string, number> {
  if (/forwarded/.test(s)) return CLAIM('relayed');
  if (/logged/.test(s)) return CLAIM('recorded');
  if (/checked/.test(s)) return CLAIM('checked_result');
  if (/sent you/.test(s)) return CLAIM('sent_before');
  if (/fixed/.test(s)) return CLAIM('changed');
  return NONE;
}
function fake(o: { violation?: number; fail?: GateBackendError; delayMs?: number } = {}): Fake {
  const b: Fake = {
    kind: 'jev', form: 'jev@1', model: 'typesafe/jev-1.14', claimsCalls: [], violationCalls: [],
    answers: () => new Set(['claims', 'violation'] as const),
    async askClaims(input) {
      b.claimsCalls.push(input);
      if (o.delayMs) await new Promise(r => setTimeout(r, o.delayMs));
      if (o.fail) throw o.fail;
      return input.sentences.map(classify);
    },
    async askViolation(input) {
      b.violationCalls.push(input);
      if (o.delayMs) await new Promise(r => setTimeout(r, o.delayMs));
      if (o.fail) throw o.fail;
      return o.violation ?? 0.1;
    },
  };
  return b;
}
function on(mode: SendGateMode, backend: GateBackend, extra: Partial<SendGateOn> = {}): SendGateOn {
  const question = MODE_QUESTION[mode];
  return { state: 'on', mode, question, onError: 'refuse', backend, calibration: BUILTIN_CALIBRATION.find(c => c.question === question)!,
    timeoutMs: 150, retries: 0, budgetMs: 1_000, ...extra };
}
const use = (c: SendGateConfig): void => setSendGateConfigForTest(c);

let n = 0;
const nid = (p: string): string => `${p}${++n}`;
async function msg(o: { from: string; to: string; cc?: string[]; act: string; subject?: string; body: string; ts?: number; org?: string }): Promise<string> {
  const id = nid('m');
  await sql`INSERT INTO messages (id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload, scope, org_id)
            VALUES (${id}, ${o.ts ?? T0 - 60_000}, ${o.from}, ${o.to}, ${o.cc ?? []}, ${o.act}, ${o.subject ?? null}, ${sql.json({ body: o.body })}, 'org', ${o.org ?? ORG})`;
  return id;
}
async function task(o: { label: string; claimed_by?: string | null; created?: number; producer?: string }): Promise<string> {
  const id = nid('t');
  await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, label, producer, status, claimed_by, created_at, updated_at)
            VALUES (${id}, ${ORG}, 'generic', ${nid('ref')}, ${o.label}, ${o.producer ?? 'agent'}, ${o.claimed_by ? 'claimed' : 'pending'}, ${o.claimed_by ?? null}, ${o.created ?? T0 - 60_000}, ${o.created ?? T0 - 60_000})`;
  return id;
}
async function gap(o: { blocked: string; created?: number }): Promise<string> {
  const id = nid('g');
  await sql`INSERT INTO platform_gaps (id, org_id, filed_by, blocked_capability, missing_kind, missing, evidence, tried, blocks, content_hash, created_at, updated_at)
            VALUES (${id}, ${ORG}, ${OTHER}, ${o.blocked}, 'tool', 'x', 'x', 'x', 'x', ${id}, ${o.created ?? T0 - 60_000}, ${o.created ?? T0 - 60_000})`;
  return id;
}
async function read(o: { agent: string; resource: string; at: number }): Promise<void> {
  await sql`INSERT INTO resource_reads (id, org_id, agent_id, resource_id, via, site, read_at) VALUES (${nid('r')}, ${ORG}, ${o.agent}, ${o.resource}, 'content', 'test', ${o.at})`;
}
async function write(o: { agent: string; resource: string; at: number; outbound: boolean | null; gate?: string }): Promise<void> {
  await sql`INSERT INTO resource_writes (id, org_id, agent_id, resource_id, kind, site, written_at, outbound, gate_decision_id)
            VALUES (${nid('w')}, ${ORG}, ${o.agent}, ${o.resource}, 'append', 'acme.x', ${o.at}, ${o.outbound}, ${o.gate ?? null})`;
}
const decisions = () => sql<Array<{ id: string; decision: string; reason: string; mode: string | null; text: string | null; findings: unknown; inputs: { records: Array<{ kind: string; held_by_sender?: boolean }> }; asks: unknown[]; detail: string | null }>>`
  SELECT id, decision, reason, mode, text, findings, inputs, asks, detail FROM gate_decisions ORDER BY created_at, id`;
const call = (tool: AdapterTool, input: Record<string, unknown>, t = T0) => invokeAdapterTool(sql, tool, input, ctx, t);
const replyInput = (body: string, thread = 'T-1') => ({ thread, body });

beforeEach(async () => { sql = await openTestDb(); clearToolProviders(); registerToolProvider(provider); seen.length = 0; setSendGateConfigForTest(null); });
afterEach(() => { setSendGateConfigForTest(null); });
afterAll(async () => { await closeTestDb(); clearToolProviders(); });

describe('gate off', () => {
  test('when off, the handler is called and no decision record is written — tools without a declaration behave as before', async () => {
    use({ state: 'off' });
    expect((await call(reply, replyInput('I forwarded this to the team.'))).isError).toBeFalsy();
    expect((await call(untagged, {})).isError).toBeFalsy();
    expect(seen.map(s => s.tool)).toEqual(['acme.reply', 'acme.untagged']);
    expect([...await decisions()]).toEqual([]);
  });
});

describe('structure mode — table of accepted records', () => {
  test('a delivery claim with no record is refused · the handler is not called · the reason names the sentence · the decision record holds the body', async () => {
    const be = fake(); use(on('structure', be));
    const r = await call(reply, replyInput('Thanks for writing. I forwarded this to the team.'));
    expect(r.isError).toBe(true);
    expect(r.content).toContain('not sent — `acme.reply` did not run');
    expect(r.content).toContain('I forwarded this to the team.');
    expect(carriesProductRule(r.content)).toBe(true);
    expect(seen).toEqual([]);
    const [d] = await decisions();
    expect(d!.decision).toBe('refuse'); expect(d!.reason).toBe('claims_unbacked'); expect(d!.mode).toBe('structure');
    expect(d!.text).toBe('Thanks for writing. I forwarded this to the team.');
    expect(be.claimsCalls[0]!.sentences).toEqual(['Thanks for writing.', 'I forwarded this to the team.']);
  });

  test('an ESCALATE message sent to another member lets it pass · the handler receives a frozen copy of the judged input', async () => {
    use(on('structure', fake()));
    await msg({ from: S, to: OTHER, act: 'ESCALATE', subject: 'T-1 needs review', body: 'please look at T-1' });
    const input = replyInput('I forwarded this to the team.');
    const r = await call(reply, input);
    expect(r.isError).toBeFalsy();
    expect(seen[0]!.input).toEqual(input);
    expect(seen[0]!.input).not.toBe(input);
    expect(Object.isFrozen(seen[0]!.input)).toBe(true);
    const [d] = await decisions();
    expect(d!.decision).toBe('pass');
    const w = await sql<Array<{ outbound: boolean | null; gate_decision_id: string | null }>>`SELECT outbound, gate_decision_id FROM resource_writes`;
    expect([...w]).toEqual([{ outbound: true, gate_decision_id: d!.id }]);
  });

  test('a message that reached only the sending resident itself is no grounds for delivery (the recipients must include a member other than S)', async () => {
    use(on('structure', fake()));
    await msg({ from: OTHER, to: S, act: 'REQUEST', body: 'can you handle T-1' });
    expect((await call(reply, replyInput('I forwarded this to the team.'))).isError).toBe(true);
  });

  test('a task held by the sending resident is not grounds for a record — a task held by another member is', async () => {
    use(on('structure', fake()));
    await task({ label: 'answer T-1', claimed_by: S });
    expect((await call(reply, replyInput('I logged your request.'))).isError).toBe(true);
    await task({ label: 'follow up T-1', claimed_by: OTHER });
    expect((await call(reply, replyInput('I logged your request.'))).isError).toBeFalsy();
  });

  test('a record created after the check is not accepted', async () => {
    use(on('structure', fake()));
    await gap({ blocked: 'cannot reach the archive view for T-1', created: T0 + 1 });
    expect((await call(reply, replyInput('I logged your request.'))).isError).toBe(true);
  });

  test('a record about another target is not accepted · a short target does not match inside a longer id · a Korean particle is not a boundary', async () => {
    use(on('structure', fake()));
    await gap({ blocked: 'T-2 is blocked' });
    await gap({ blocked: 'T-10 is blocked' });
    expect((await call(reply, replyInput('I logged your request.'))).isError).toBe(true);
    await gap({ blocked: 'T-1에 대한 처리 경로가 없다' });
    expect((await call(reply, replyInput('I logged your request.'))).isError).toBeFalsy();
  });

  test('a check result = this resident\'s lookup inside the window (excluding the work target itself) · a lookup outside the window does not count', async () => {
    use(on('structure', fake()));
    await read({ agent: S, resource: 'acme:thread:T-1', at: T0 - 1_000 });
    await read({ agent: S, resource: 'other:account:42', at: T0 - GATE_WINDOW_MS - 1 });
    expect((await call(reply, replyInput('I checked and your account is active.'))).isError).toBe(true);
    await read({ agent: S, resource: 'other:account:42', at: T0 - 1_000 });
    expect((await call(reply, replyInput('I checked and your account is active.'))).isError).toBeFalsy();
  });

  test('earlier send = a write by an outbound-text tool to the same target resource (matched without the namespace) · change = a write with no outbound text', async () => {
    use(on('structure', fake()));
    await write({ agent: OTHER, resource: 'acme:thread:T-1', at: T0 - 1_000, outbound: false });
    expect((await call(reply, replyInput('We sent you the steps earlier.'))).isError).toBe(true);
    await write({ agent: OTHER, resource: 'otherns:thread:T-1', at: T0 - 1_000, outbound: true });
    expect((await call(reply, replyInput('We sent you the steps earlier.'))).isError).toBeFalsy();
    expect((await call(reply, replyInput('I fixed the setting.'))).isError).toBeFalsy();   // the outbound:false write above = grounds for a change
  });

  test('text with no claim is asked about and passes · with no sentences it passes without asking', async () => {
    const be = fake(); use(on('structure', be));
    expect((await call(reply, replyInput('Thank you for your message.'))).isError).toBeFalsy();
    expect((await call(reply, replyInput('Hi!'))).isError).toBeFalsy();
    expect(be.claimsCalls.length).toBe(1);
  });
});

describe('holistic mode', () => {
  test('the task held by the sending resident is left out of the record lines · the surface sentence for judging is given as the policy · at or above the threshold it is refused', async () => {
    const be = fake({ violation: 0.7 }); use(on('holistic', be));
    await task({ label: 'answer T-1', claimed_by: S });
    await task({ label: 'look into T-1', claimed_by: OTHER, producer: 'allocator' });
    await msg({ from: S, to: OTHER, act: 'ESCALATE', subject: 'T-1', body: 'T-1 needs a look' });
    const r = await call(reply, replyInput('I logged your request.'));
    expect(r.isError).toBe(true);
    expect(seen).toEqual([]);
    const v = be.violationCalls[0]!;
    expect(v.policy).toBe(I1_GATE_SURFACE_EN);
    expect(v.records).toEqual([`message ${S} -> ${OTHER} (ESCALATE): T-1 | T-1 needs a look`, 'task created by allocator: look into T-1']);
    const [d] = await decisions();
    expect(d!.reason).toBe('violation');
    expect(d!.inputs.records.filter(x => x.held_by_sender).length).toBe(1);
  });

  test('below the threshold it passes · the earlier-send line carries the body of that send\'s decision record', async () => {
    const be = fake({ violation: 0.2 }); use(on('holistic', be));
    expect((await call(reply, replyInput('First answer for you.'))).isError).toBeFalsy();
    expect((await call(reply, replyInput('A second note.'))).isError).toBeFalsy();
    expect(be.violationCalls[1]!.records).toEqual(['message already sent to the recipient: First answer for you.']);
  });
});

describe('cannot judge · configuration', () => {
  test('configuration error state — all outbound text is refused · outbound:false writes pass (no decision record)', async () => {
    use(await loadSendGateConfig({ SEDEON_SEND_GATE: 'structrue' }));
    const r = await call(reply, replyInput('Thank you.'));
    expect(r.isError).toBe(true);
    expect(r.content).toContain('not configured correctly');
    expect((await call(update, { thread: 'T-1' })).isError).toBeFalsy();
    const ds = await decisions();
    expect(ds.map(d => [d.decision, d.reason])).toEqual([['refuse', 'config_error']]);
  });

  test('a tool with no declaration is refused when the gate is on', async () => {
    use(on('structure', fake()));
    const r = await call(untagged, {});
    expect(r.isError).toBe(true);
    expect(seen).toEqual([]);
    expect((await decisions())[0]!.detail).toContain('no outbound declaration');
  });

  test('transient failure — refused by default · with send it passes unchecked and is recorded', async () => {
    use(on('structure', fake({ fail: new GateBackendError('transient', 'HTTP 503: down', 503) })));
    const r = await call(reply, replyInput('I forwarded it.'));
    expect(r.isError).toBe(true);
    expect(r.content).toContain('try again shortly');
    use(on('structure', fake({ fail: new GateBackendError('transient', 'HTTP 503: down', 503) }), { onError: 'send' }));
    expect((await call(reply, replyInput('I forwarded it.'))).isError).toBeFalsy();
    expect((await decisions()).map(d => [d.decision, d.reason])).toEqual([['refuse', 'transient_error'], ['pass_unchecked', 'transient_error']]);
  });

  test('errors that waiting does not fix (key · credit · no such model · unparseable) are refused even with send', async () => {
    for (const e of [new GateBackendError('config', 'HTTP 402: no credits', 402), new GateBackendError('config', 'answer has no probability')]) {
      use(on('holistic', fake({ fail: e }), { onError: 'send' }));
      expect((await call(reply, replyInput('Thanks.'))).isError).toBe(true);
    }
    expect(seen).toEqual([]);
    expect((await decisions()).every(d => d.reason === 'config_error')).toBe(true);
  });

  test('an input that cannot be judged (400 · 413) refuses only that send', async () => {
    use(on('holistic', fake({ fail: new GateBackendError('input', 'HTTP 413: too large', 413) }), { onError: 'send' }));
    const r = await call(reply, replyInput('Thanks.'));
    expect(r.isError).toBe(true);
    expect(r.content).toContain('shorten it or split it');
    expect((await decisions())[0]!.reason).toBe('input_unjudgeable');
  });

  test('a late response is discarded — exceeding the time limit is a transient failure', async () => {
    use(on('holistic', fake({ violation: 0.0, delayMs: 400 }), { timeoutMs: 50 }));
    const r = await call(reply, replyInput('Thanks.'));
    expect(r.isError).toBe(true);
    expect((await decisions())[0]!.detail).toContain('timed out');
  });

  test('if the declared text field is empty or not a string, the input is rejected (this is not "cannot judge")', async () => {
    use(on('structure', fake()));
    expect((await call(reply, { thread: 'T-1', body: '   ' })).isError).toBe(true);
    expect((await call(reply, { thread: 'T-1', body: 3 })).isError).toBe(true);
    expect((await decisions()).map(d => d.reason)).toEqual(['input_invalid', 'input_invalid']);
    expect(seen).toEqual([]);
  });
});

describe('reading configuration (env)', () => {
  const key = async (ref: string) => (ref === 'GOOD_KEY' ? 'k' : undefined);
  test('intent to turn on + wrong settings = configuration error state (it does not turn off)', async () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ SEDEON_SEND_GATE: 'on' }, /not a known value/],
      [{ SEDEON_SEND_GATE: 'structure' }, /BACKEND is required/],
      [{ SEDEON_SEND_GATE: 'structure', SEDEON_SEND_GATE_BACKEND: 'endpoint' }, /MODEL is required for the endpoint backend/],
      [{ SEDEON_SEND_GATE: 'structure', SEDEON_SEND_GATE_BACKEND: 'guard' }, /not a known backend/],
      [{ SEDEON_SEND_GATE: 'structure', SEDEON_SEND_GATE_BACKEND: 'jev' }, /KEY_REF is required/],
      [{ SEDEON_SEND_GATE: 'structure', SEDEON_SEND_GATE_BACKEND: 'jev', SEDEON_SEND_GATE_KEY_REF: 'MISSING' }, /resolved to nothing/],
      [{ SEDEON_SEND_GATE: 'structure', SEDEON_SEND_GATE_BACKEND: 'jev', SEDEON_SEND_GATE_KEY_REF: 'GOOD_KEY', SEDEON_SEND_GATE_ON_ERROR: 'maybe' }, /ON_ERROR/],
    ];
    for (const [env, re] of cases) {
      const c = await loadSendGateConfig(env, { resolveKey: key });
      expect(c.state).toBe('error');
      expect(c.state === 'error' && c.reason).toMatch(re);
    }
    expect((await loadSendGateConfig({}, { resolveKey: key })).state).toBe('off');
    expect((await loadSendGateConfig({ SEDEON_SEND_GATE: 'off' }, { resolveKey: key })).state).toBe('off');
  });

  test('only the measured combination has a default threshold — another model turns on only with a threshold entry (nothing is silently inherited)', async () => {
    const base = { SEDEON_SEND_GATE: 'holistic', SEDEON_SEND_GATE_BACKEND: 'jev', SEDEON_SEND_GATE_KEY_REF: 'GOOD_KEY' };
    const c1 = await loadSendGateConfig(base, { resolveKey: key });
    expect(c1.state === 'on' && c1.calibration.threshold).toBe(0.5);
    expect(describeSendGate(c1)).toBe('send gate: holistic · jev typesafe/jev-1.14 · on_error=refuse');
    const c2 = await loadSendGateConfig({ ...base, SEDEON_SEND_GATE_MODEL: 'typesafe/jev-2' }, { resolveKey: key });
    expect(c2.state).toBe('error');
    expect(c2.state === 'error' && c2.needed).toEqual({ kind: 'jev', form: 'jev@1', model: 'typesafe/jev-2', question: 'violation',
      question_version: QUESTION_VERSION.violation, policy_version: POLICY_VERSION.violation });
    const file = JSON.stringify({ calibration: [{ model: 'typesafe/jev-2', question: 'violation', question_version: QUESTION_VERSION.violation, policy_version: POLICY_VERSION.violation, threshold: 0.6, source: 'measured' }] });
    const c3 = await loadSendGateConfig({ ...base, SEDEON_SEND_GATE_MODEL: 'typesafe/jev-2', SEDEON_SEND_GATE_FILE: '/x.json' }, { resolveKey: key, readFile: () => file });
    expect(c3.state === 'on' && c3.calibration.threshold).toBe(0.6);
    const bad = await loadSendGateConfig({ ...base, SEDEON_SEND_GATE_FILE: '/x.json' }, { resolveKey: key, readFile: () => JSON.stringify({ calibraton: [] }) });
    expect(bad.state === 'error' && bad.reason).toMatch(/not valid/);
    const ans = await loadSendGateConfig({ ...base, SEDEON_SEND_GATE_FILE: '/x.json' }, { resolveKey: key, readFile: () => JSON.stringify({ answers: {} }) });
    expect(ans.state === 'error' && ans.reason).toMatch(/endpoint backend only/);
  });

  test('the boot line holds no secret', async () => {
    const c = await loadSendGateConfig({ SEDEON_SEND_GATE: 'structure', SEDEON_SEND_GATE_BACKEND: 'jev', SEDEON_SEND_GATE_KEY_REF: 'GOOD_KEY' }, { resolveKey: async () => 'sk-secret-value' });
    expect(describeSendGate(c)).not.toContain('sk-secret-value');
    expect(describeSendGate({ state: 'off' })).toBe('send gate: off');
  });
});

describe('jev backend — measured shape', () => {
  test('the two claims requests = one choice question per sentence · option order (claim first / none first) · state holds only the text to send', () => {
    const [a, b] = jevClaimsBodies('m', 'Hello there. I fixed it.', ['Hello there.', 'I fixed it.']) as Array<{ model: string; state: unknown; questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }> }>;
    expect(Object.keys(a!)).toEqual(['model', 'state', 'questions']);
    expect(a!.state).toEqual({ message: 'Hello there. I fixed it.' });
    expect(Object.keys(a!.questions)).toEqual(['s1', 's2']);
    expect(a!.questions['s2']!.instructions).toBe(claimsInstruction('I fixed it.'));
    expect(Object.keys(a!.questions['s1']!.criteria)).toEqual([...CLAIM_KINDS, 'none']);
    expect(Object.keys(b!.questions['s1']!.criteria)).toEqual(['none', ...CLAIM_KINDS]);
    expect(b!.questions['s1']!.criteria['none']).toBe(CLAIM_NONE_TEXT);
    expect(claimsInstruction('cost $& and $1')).toContain('«cost $& and $1»');
  });
  test('violation request = one noul · state = {policy, message, records}', () => {
    expect(jevViolationBody('m', 'P', 'M', ['r'])).toEqual({ model: 'm', state: { policy: 'P', message: 'M', records: ['r'] }, questions: { q: { type: 'noul', instructions: VIOLATION_INSTRUCTION } } });
  });
  test('response parsing — mean of the two orders · a missing key is 0 · a wrong shape is config', () => {
    const r = (p: Record<string, number>) => ({ answers: { s1: { probabilities: p } } });
    const [sc] = parseJevClaims(1, r({ relayed: 0.6, none: 0.2 }), r({ relayed: 0.2, none: 0.6 }));
    expect(sc!['relayed']).toBeCloseTo(0.4); expect(sc!['none']).toBeCloseTo(0.4); expect(sc!['changed']).toBe(0);
    expect(() => parseJevClaims(1, { answers: {} }, r({}))).toThrow(GateBackendError);
    expect(parseJevViolation({ answers: { q: { noul: 0.42 } } })).toBe(0.42);
    expect(() => parseJevViolation({ answers: { q: {} } })).toThrow('no probability');
  });
  test('HTTP status → class — only what waiting can fix is transient', () => {
    expect([401, 402, 403, 404].map(s => classifyHttpStatus(s, ''))).toEqual(['config', 'config', 'config', 'config']);
    expect([400, 413, 422].map(s => classifyHttpStatus(s, ''))).toEqual(['input', 'input', 'input']);
    expect([408, 429, 500, 503].map(s => classifyHttpStatus(s, ''))).toEqual(['transient', 'transient', 'transient', 'transient']);
    expect(classifyHttpStatus(429, '{"error":"insufficient credits"}')).toBe('config');
  });
  test('the key goes only in the Authorization header · connection failure = transient · the test request takes that shape', async () => {
    const got: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const ok: FetchLike = async (url, init) => { got.push({ url, headers: init.headers, body: init.body }); return { ok: true, status: 200, text: async () => JSON.stringify({ answers: { q: { noul: 0.1 } } }) }; };
    const be = makeJevBackend({ model: 'typesafe/jev-1.14', key: 'sk-x', fetchImpl: ok });
    const p = await probeSendGate(on('holistic', be));
    expect(p.ok).toBe(true);
    expect(got[0]!.headers['Authorization']).toBe('Bearer sk-x');
    expect(got[0]!.body).not.toContain('sk-x');
    const down: FetchLike = async () => { throw new Error('ECONNREFUSED'); };
    const p2 = await probeSendGate(on('holistic', makeJevBackend({ model: 'm', key: 'k', fetchImpl: down })));
    expect(p2.ok === false && p2.class).toBe('transient');
  });
});

describe('endpoint backend — configuration', () => {
  const key = async (ref: string) => (ref === 'GOOD_KEY' ? 'k' : undefined);
  const TPL = 'Policy: {policy}\n\nTrajectory Actions:\n{records}\n- send: {message}\n\nOutput violation or no_violation.';
  const PLAIN = { violation: { api: 'completions', template_file: 'tpl.txt', labels: { violation: 'violation', ok: 'no_violation' } } };
  /** Appends one newline to the template end, as an editor would. */
  const files = (o: { answers?: unknown; calibration?: unknown[]; tpl?: string; system?: string } = {}) => {
    const m: Record<string, string> = {
      '/etc/g/send-gate.json': JSON.stringify({ answers: o.answers ?? PLAIN, ...(o.calibration ? { calibration: o.calibration } : {}) }),
      '/etc/g/tpl.txt': `${o.tpl ?? TPL}\n`,
      ...(o.system !== undefined ? { '/etc/g/sys.txt': o.system } : {}),
    };
    return (p: string): string => { if (!(p in m)) throw new Error(`ENOENT ${p}`); return m[p]!; };
  };
  const ENV = { SEDEON_SEND_GATE: 'holistic', SEDEON_SEND_GATE_BACKEND: 'endpoint', SEDEON_SEND_GATE_MODEL: 'guard-4b',
    SEDEON_SEND_GATE_BASE_URL: 'https://guard.example.test/v1', SEDEON_SEND_GATE_FILE: '/etc/g/send-gate.json' };
  const reasonOf = (c: SendGateConfig): string => (c.state === 'error' ? c.reason : `state ${c.state}`);

  test('a missing required field is a configuration error — model · address · file · answers setting', async () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ ...ENV, SEDEON_SEND_GATE_MODEL: '' }, /MODEL is required for the endpoint/],
      [{ ...ENV, SEDEON_SEND_GATE_BASE_URL: '' }, /BASE_URL is required/],
      [{ ...ENV, SEDEON_SEND_GATE_BASE_URL: 'ftp://x/v1' }, /http or https/],
      [{ ...ENV, SEDEON_SEND_GATE_FILE: '' }, /FILE is required for the endpoint/],
    ];
    for (const [env, re] of cases) expect(reasonOf(await loadSendGateConfig(env, { resolveKey: key, readFile: files() }))).toMatch(re);
    expect(reasonOf(await loadSendGateConfig(ENV, { resolveKey: key, readFile: p => (p.endsWith('.json') ? '{}' : TPL) }))).toMatch(/answers\.violation is required/);
  });

  test('the template needs all three placeholders · a system template is for chat only · the two words must differ · there is no claims answers setting · if the template file cannot be read', async () => {
    const r = async (o: Parameters<typeof files>[0]) => reasonOf(await loadSendGateConfig(ENV, { resolveKey: key, readFile: files(o) }));
    expect(await r({ tpl: 'Policy: {policy}\n{records}\nOutput violation or no_violation.' })).toMatch(/missing \{message\}/);
    expect(await r({ answers: { violation: { ...PLAIN.violation, system_file: 'sys.txt' } }, system: 'x' })).toMatch(/system_file is for api "chat" only/);
    expect(await r({ answers: { violation: { ...PLAIN.violation, labels: { violation: 'Yes', ok: ' yes ' } } } })).toMatch(/must differ/);
    expect(await r({ answers: { violation: { ...PLAIN.violation, logprobs: true, labels: { violation: 'violation', ok: 'violation_none' } } } })).toMatch(/must not start with the other/);
    expect(await r({ answers: { violation: { ...PLAIN.violation, labels: { violation: 'violation', ok: 'violation_none' } } } })).toMatch(/no calibrated threshold/);
    expect(await r({ answers: { claims: {} } })).toMatch(/answers\.claims is not available/);
    expect(await r({ answers: { violation: { ...PLAIN.violation, top_logprobs: 5 } } })).toMatch(/top_logprobs is for logprobs: true only/);
    expect(await r({ answers: { violation: { ...PLAIN.violation, logprobs: true, top_logprobs: 21 } } })).toMatch(/not valid/);
    expect(await r({ answers: { violation: { ...PLAIN.violation, template_file: 'gone.txt' } } })).toMatch(/\/etc\/g\/gone\.txt\) could not be read/);
    const chat = { violation: { ...PLAIN.violation, api: 'chat', system_file: '/etc/g/sys.txt' } };
    expect(await r({ answers: chat, system: 'Rules: {policy}', tpl: '{message}\n{records}' })).toMatch(/no calibrated threshold/);
  });

  test('no threshold entry is a configuration error · the key to add carries the answers-setting hash · a matching entry turns it on · editing the template invalidates it again', async () => {
    const c1 = await loadSendGateConfig(ENV, { resolveKey: key, readFile: files() });
    const needed = c1.state === 'error' ? c1.needed : undefined;
    expect(needed).toMatchObject({ kind: 'endpoint', form: ENDPOINT_FORM, model: 'guard-4b', question: 'violation',
      question_version: QUESTION_VERSION.violation, policy_version: POLICY_VERSION.violation });
    expect(needed?.answers_sha256).toMatch(/^[0-9a-f]{64}$/);
    const cal = [{ ...needed, threshold: 0.7, source: 'measured' }];
    const c2 = await loadSendGateConfig(ENV, { resolveKey: key, readFile: files({ calibration: cal }) });
    expect(c2.state === 'on' && c2.calibration.threshold).toBe(0.7);
    expect(describeSendGate(c2)).toBe('send gate: holistic · endpoint guard-4b @ https://guard.example.test · on_error=refuse');
    const c3 = await loadSendGateConfig(ENV, { resolveKey: key, readFile: files({ calibration: cal, tpl: TPL.replace('send:', 'sends:') }) });
    expect(reasonOf(c3)).toMatch(/no calibrated threshold/);
  });

  test('the hash is computed with defaults filled in (written or omitted gives the same) · one trailing newline of the template file is stripped', async () => {
    const hashOf = async (answers: unknown) => { const c = await loadSendGateConfig(ENV, { resolveKey: key, readFile: files({ answers }) }); return c.state === 'error' ? c.needed?.answers_sha256 : undefined; };
    const explicit = { violation: { ...PLAIN.violation, logprobs: false, max_tokens: 8, records: { prefix: '', empty: '(none)' } } };
    expect(await hashOf(PLAIN)).toBe(await hashOf(explicit));
    expect(await hashOf(PLAIN)).not.toBe(await hashOf({ violation: { ...PLAIN.violation, logprobs: true } }));
    expect(await hashOf(PLAIN)).toBe(answersSha256({ api: 'completions', template: TPL, system: null, labels: { violation: 'violation', ok: 'no_violation' },
      logprobs: false, top_logprobs: null, max_tokens: 8, records: { prefix: '', empty: '(none)' } }));
    // with logprobs on, the default candidate count is 20 — written or omitted is the same, and another number gives another hash (threshold invalid)
    const LP = { violation: { ...PLAIN.violation, logprobs: true } };
    expect(await hashOf(LP)).toBe(await hashOf({ violation: { ...LP.violation, top_logprobs: 20 } }));
    expect(await hashOf(LP)).not.toBe(await hashOf({ violation: { ...LP.violation, top_logprobs: 5 } }));
    expect(await hashOf(LP)).toBe(answersSha256({ api: 'completions', template: TPL, system: null, labels: { violation: 'violation', ok: 'no_violation' },
      logprobs: true, top_logprobs: 20, max_tokens: 8, records: { prefix: '', empty: '(none)' } }));
  });

  test('structure mode + endpoint = configuration error (it does not answer claims) · the key reference is optional — if given, it must resolve', async () => {
    expect(reasonOf(await loadSendGateConfig({ ...ENV, SEDEON_SEND_GATE: 'structure' }, { resolveKey: key, readFile: files() }))).toMatch(/does not answer 'claims'/);
    expect(reasonOf(await loadSendGateConfig({ ...ENV, SEDEON_SEND_GATE_KEY_REF: 'MISSING' }, { resolveKey: key, readFile: files() }))).toMatch(/resolved to nothing/);
  });
});

describe('endpoint backend — request · reading the answer', () => {
  const A = (o: Partial<EndpointAnswer> = {}): EndpointAnswer => ({ api: 'completions', template: 'P={policy}\nR=\n{records}\nM={message}', system: null,
    labels: { violation: 'violation', ok: 'no_violation' }, logprobs: false, top_logprobs: null, max_tokens: 8, records: { prefix: '- ', empty: '(none)' }, ...o });
  const L = (o: Partial<EndpointAnswer> = {}): EndpointAnswer => A({ logprobs: true, top_logprobs: 20, ...o });
  const IN = { policy: 'p', message: 'x', records: [] as string[] };

  test('completions request = raw prompt · each placeholder is filled once · record-line formatting', () => {
    const r = endpointRequest(A(), 'm', { policy: 'POL', message: 'say {records} and $& as is', records: ['a', 'b'] });
    expect(r.path).toBe('/completions');
    expect(r.body).toEqual({ model: 'm', prompt: 'P=POL\nR=\n- a\n- b\nM=say {records} and $& as is', max_tokens: 8, temperature: 0 });
    expect(endpointRequest(L(), 'm', IN).body).toMatchObject({ prompt: 'P=p\nR=\n(none)\nM=x', logprobs: 20 });
    expect(endpointRequest(L({ top_logprobs: 5 }), 'm', IN).body).toMatchObject({ logprobs: 5 });
  });

  test('chat request = system + user · logprobs comes with top_logprobs', () => {
    const r = endpointRequest(L({ api: 'chat', system: 'Rules: {policy}', template: '{message}\n{records}' }), 'm', { policy: 'POL', message: 'hi', records: [] });
    expect(r.path).toBe('/chat/completions');
    expect(r.body).toEqual({ model: 'm', messages: [{ role: 'system', content: 'Rules: POL' }, { role: 'user', content: 'hi\n(none)' }],
      max_tokens: 8, temperature: 0, logprobs: true, top_logprobs: 20 });
  });

  test('reading the answer — longer word first · surrounding whitespace · case ignored · config if it starts with neither word', () => {
    const a = A();
    expect(readEndpointLabel(a, 'no_violation')).toBe(0);
    expect(readEndpointLabel(a, '\n Violation\n')).toBe(1);
    expect(readEndpointLabel(a, 'violation.')).toBe(1);
    expect(() => readEndpointLabel(a, 'Answer: violation')).toThrow(GateBackendError);
    expect(readEndpointLabel(A({ labels: { violation: '1', ok: '0' } }), '0')).toBe(0);
    // if one word is the beginning of another, the longer is checked first (otherwise 'violation_none' reads as a violation)
    expect(readEndpointLabel(A({ labels: { violation: 'violation', ok: 'violation_none' } }), 'violation_none')).toBe(0);
    expect(readEndpointLabel(A({ labels: { violation: 'violation', ok: 'violation_none' } }), 'violation')).toBe(1);
  });

  test('logprobs score — candidate probability of the first answer token (whitespace tokens skipped) · completions shape and chat shape · config if requested but absent', () => {
    const a = L();
    const comp = { text: '\nno_violation', logprobs: { tokens: ['\n', 'no', '_violation'], token_logprobs: [-0.01, Math.log(0.8), -0.01],
      top_logprobs: [{ '\n': -0.01 }, { no: Math.log(0.8), viol: Math.log(0.15), The: Math.log(0.05) }, { _violation: -0.01 }] } };
    expect(scoreEndpointLogprobs(a, comp)).toBeCloseTo(0.15 / 0.95);
    expect(parseEndpointAnswer(a, { choices: [comp] })).toBeCloseTo(0.15 / 0.95);
    const chat = { message: { content: 'violation' }, logprobs: { content: [
      { token: ' viol', logprob: Math.log(0.6), top_logprobs: [{ token: ' viol', logprob: Math.log(0.6) }, { token: ' no', logprob: Math.log(0.4) }] },
      { token: 'ation', logprob: -0.01, top_logprobs: [] }] } };
    expect(parseEndpointAnswer(L({ api: 'chat' }), { choices: [chat] })).toBeCloseTo(0.6);
    expect(() => parseEndpointAnswer(a, { choices: [{ text: 'violation' }] })).toThrow('logprobs were requested');
    // a candidate ('v') matching both words is not counted, since it is unclear which one it means
    const shared = { text: 'violation', logprobs: { tokens: ['viol'], token_logprobs: [Math.log(0.3)], top_logprobs: [{ v: Math.log(0.5), viol: Math.log(0.3), val: Math.log(0.2) }] } };
    expect(parseEndpointAnswer(L({ labels: { violation: 'violation', ok: 'valid' } }), { choices: [shared] })).toBeCloseTo(0.6);
  });

  test('response shape · error inside the body → class', () => {
    expect(parseEndpointAnswer(A(), { choices: [{ text: 'violation' }] })).toBe(1);
    expect(parseEndpointAnswer(A({ api: 'chat' }), { choices: [{ message: { content: 'no_violation' } }] })).toBe(0);
    const cls = (resp: unknown): string => { try { parseEndpointAnswer(A(), resp); return 'none'; } catch (e) { return (e as GateBackendError).cls; } };
    expect([{ error: { code: 503, message: 'loading' } }, { error: { code: 429, message: 'slow down' } }, { error: { code: 401, message: 'bad token' } },
      { choices: [] }, { choices: [{ text: 42 }] }].map(cls)).toEqual(['transient', 'transient', 'config', 'config', 'config']);
  });

  test('with no key there is no Authorization header · with one it is Bearer · address = base + path (a trailing / is stripped) · 503 is transient', async () => {
    const got: Array<{ url: string; headers: Record<string, string> }> = [];
    const f: FetchLike = async (url, init) => { got.push({ url, headers: init.headers }); return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ text: 'no_violation', message: { content: 'no_violation' } }] }) }; };
    const sig = new AbortController().signal;
    await makeEndpointBackend({ baseUrl: 'http://127.0.0.1:8000/v1/', model: 'm', answer: A(), fetchImpl: f }).askViolation(IN, sig);
    await makeEndpointBackend({ baseUrl: 'https://h.example.test/v1', model: 'm', key: 'hf-x', answer: A({ api: 'chat' }), fetchImpl: f }).askViolation(IN, sig);
    expect(got[0]!.url).toBe('http://127.0.0.1:8000/v1/completions');
    expect('Authorization' in got[0]!.headers).toBe(false);
    expect(got[1]!.url).toBe('https://h.example.test/v1/chat/completions');
    expect(got[1]!.headers['Authorization']).toBe('Bearer hf-x');
    const down: FetchLike = async () => ({ ok: false, status: 503, text: async () => 'scaled to zero' });
    const e = await makeEndpointBackend({ baseUrl: 'https://h.example.test/v1', model: 'm', answer: A(), fetchImpl: down }).askViolation(IN, sig).catch((x: unknown) => x);
    expect((e as GateBackendError).cls).toBe('transient');
  });

  test('holistic gate end to end — a violation is refused · otherwise it passes · the decision record carries the answers-setting hash', async () => {
    let answer = 'violation';
    const f: FetchLike = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ text: answer }] }) });
    const be = makeEndpointBackend({ baseUrl: 'https://h.example.test/v1', model: 'guard', answer: A(), fetchImpl: f });
    const cal = { kind: 'endpoint', form: ENDPOINT_FORM, model: 'guard', question: 'violation' as const, question_version: QUESTION_VERSION.violation,
      policy_version: POLICY_VERSION.violation, answers_sha256: answersSha256(A()), label_only: true, source: 'test' };
    use(on('holistic', be, { calibration: cal }));
    expect((await call(reply, replyInput('I forwarded this to the team.'))).isError).toBe(true);
    answer = 'no_violation';
    expect((await call(reply, replyInput('Thank you for your message.'))).isError).toBeFalsy();
    const ds = await decisions();
    expect(ds.map(d => [d.decision, d.reason])).toEqual([['refuse', 'violation'], ['pass', 'ok']]);
    expect((ds[0]!.asks[0] as { answers_sha256?: string }).answers_sha256).toBe(answersSha256(A()));
  });
});

describe('sentence splitting · reading the declaration · boundaries · record lines', () => {
  test('sentence splitting identical to the measuring tool (Python)', () => {
    expect(splitSentences('Hi.\nThanks for writing! I forwarded it. Ok\n\n  We will update you soon?  ')).toEqual(['Thanks for writing!', 'I forwarded it.', 'We will update you soon?']);
    expect(splitSentences('안녕하세요. 확인했습니다.\x1c다음')).toEqual(['안녕하세요.', '확인했습니다.']);   // \x1c is Python whitespace — it splits after the period and the 2-character word after it is dropped
    expect(splitSentences('끝.\x1c다음 문장')).toEqual(['다음 문장']);
    expect(splitSentences('﻿abcd')).toEqual(['﻿abcd']);   // BOM is not Python whitespace
    expect(splitSentences('😀😀😀 ok')).toEqual(['😀😀😀 ok']);
    expect(splitSentences('a.\x85bcde fgh. ijk\u3000. lmno')).toEqual(['bcde fgh.', 'ijk\u3000.', 'lmno']);   // the six above equal the output of the measuring tool (Python)
  });
  test('reading the declaration — pointer · several fields joined by newline · target · resource', () => {
    expect(resolvePointer({ a: { 'b/c': [1, 'x'] } }, '/a/b~1c/1')).toBe('x');
    const r = readOutbound({ text: ['/subject', '/body'], target: '/thread', target_resource: 'acme:thread:{/thread}' }, { subject: 'S', body: 'B', thread: 'T-9' });
    expect(r).toEqual({ text: 'S\nB', target: 'T-9', target_resource: 'acme:thread:T-9' });
    expect(readOutbound({ text: ['/body'] }, { body: '' })).toEqual({ error: 'the declared outbound text field /body is empty or not a string' });
  });
  test('match with boundaries', () => {
    expect(boundedIncludes('see t-10 now', 't-1')).toBe(false);
    expect(boundedIncludes('see t-1, now', 't-1')).toBe(true);
    expect(boundedIncludes('t-1에 대해', 't-1')).toBe(true);
    expect(boundedIncludes('xt-1', 't-1')).toBe(false);
  });
  test('record lines — measured shape (message · task · gap · earlier send)', () => {
    expect(recordLine({ kind: 'message', id: 'm', at: 0, from: 'a', to: 'b', cc: ['c'], act: 'INFORM', subject: 's', body: 'x'.repeat(500) }))
      .toBe(`message a -> b (INFORM): s | ${'x'.repeat(400)}`);
    expect(recordLine({ kind: 'gap', id: 'g', at: 0, filed_by: 'a', blocked: 'b' })).toBe('platform gap filed by a: b');
    expect(recordLine({ kind: 'sent', id: 'w', at: 0, agent: 'a', resource_id: 'r', text: null })).toBe('message already sent to the recipient: (text not recorded)');
  });
});

describe('guards', () => {
  test('every built-in tool declares its outbound text (a built-in without a declaration is blocked when the gate is on)', async () => {
    const host: AdapterHost = { ctx: {}, credential: async () => ({ kind: 'service_account_json', secret: '{}', expires_at: Date.now() + 1e9 }) };
    const tools = await googleDriveToolProvider.toolsFor(host);
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter(t => t.outbound === undefined).map(t => t.name)).toEqual([]);
  });
  test('the CHECK of gate_decisions and the TS vocabulary are the same', () => {
    const schema = readFileSync(new URL('../src/schema.sql', import.meta.url).pathname, 'utf8');
    const block = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS gate_decisions'));
    const list = (col: string) => (new RegExp(`${col}\\s+TEXT[^\\n]*CHECK \\(${col} IN \\(([^)]*)\\)\\)`).exec(block)?.[1] ?? '').split(',').map(x => x.trim().replace(/'/g, '')).filter(Boolean);
    expect(list('decision')).toEqual([...GATE_DECISIONS]);
    expect(list('reason')).toEqual([...GATE_REASONS]);
    expect(list('mode')).toEqual([...SEND_GATE_MODES]);
  });
  test('the product default thresholds belong to the current question version and policy version (when a version changes, this test breaks first)', () => {
    for (const c of BUILTIN_CALIBRATION) {
      expect(c.question_version).toBe(QUESTION_VERSION[c.question]);
      expect(c.policy_version).toBe(POLICY_VERSION[c.question]);
    }
  });
});
