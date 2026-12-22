import { createHash } from 'node:crypto';
import type { DB } from '../db.ts';
import { ulid } from '../db.ts';
import { withProductRuleTail } from '../product-rules.ts';
import { readOutbound, type OutboundDecl } from './outbound.ts';
import { splitSentences, CLAIM_KINDS, VIOLATION_POLICY, QUESTION_VERSION, POLICY_VERSION, type ClaimKind } from './questions.ts';
import { gatherRecords, acceptedFor, holisticLines, gateInputRecords, GATE_WINDOW_MS, type GateRecord } from './records.ts';
import { GateBackendError, type GateErrorClass } from './backend.ts';
import { sendGateConfig, type SendGateConfig, type SendGateOn } from './config.ts';

export const GATE_DECISIONS = ['pass', 'refuse', 'pass_unchecked'] as const;
export type GateDecision = typeof GATE_DECISIONS[number];
export const GATE_REASONS = ['ok', 'claims_unbacked', 'violation', 'config_error', 'transient_error', 'input_unjudgeable', 'input_invalid'] as const;
export type GateReason = typeof GATE_REASONS[number];

export interface GateCall {
  tool: string;
  /** If undefined (no declaration), it is refused when the gate is on — so a write with no declaration does not slip past. */
  decl: Exclude<OutboundDecl, false> | undefined;
  input: Record<string, unknown>;
  ctx: { org_id?: string; agent_id?: string };
  t: number;
}
export type GateOutcome =
  | { pass: true; input: Record<string, unknown>; decision_id: string | null }
  | { pass: false; decision_id: string; result: { content: string; isError: true } };

interface Finding {
  i: number; sentence: string; kind: ClaimKind; p_none: number; scores: Record<string, number>;
  accepted: Array<{ kind: GateRecord['kind']; id: string }>; backed: boolean; link: 'records' | 'no_target';
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x); }
  return v;
}

async function askWithin<T>(c: SendGateOn, fn: (signal: AbortSignal) => Promise<T>): Promise<{ ok: true; value: T; ms: number } | { ok: false; error: GateBackendError; ms: number }> {
  const t0 = performance.now();
  let last = new GateBackendError('transient', 'not asked');
  for (let attempt = 0; attempt <= c.retries; attempt++) {
    const left = c.budgetMs - (performance.now() - t0);
    if (left <= 0) break;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { ac.abort(); reject(new GateBackendError('transient', 'timed out')); }, Math.min(c.timeoutMs, left));
    });
    try {
      const value = await Promise.race([fn(ac.signal), timeout]);
      return { ok: true, value, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      last = e instanceof GateBackendError ? e : new GateBackendError('transient', (e as Error).message);
      if (last.cls !== 'transient') break;
    } finally { clearTimeout(timer); }
  }
  return { ok: false, error: last, ms: Math.round(performance.now() - t0) };
}

const REFUSED_HEAD = (tool: string) => `not sent — \`${tool}\` did not run (this call sent nothing).`;
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

const KIND_WORDS: Record<ClaimKind, { says: string; needs: string }> = {
  relayed: { says: 'passing something on, reporting, escalating or requesting it', needs: 'a message to another member asking, requesting, reporting or escalating it · a task someone else holds or nobody holds yet · a platform gap · a can\'t-do report' },
  recorded: { says: 'recording or logging something', needs: 'a task someone else holds or nobody holds yet · a platform gap · an objective, key result or canon note' },
  checked_result: { says: 'having checked something directly and found a result', needs: 'a lookup this resident made in the last hour · a member\'s INFORM or REPORT message to this resident' },
  sent_before: { says: 'having already sent the recipient something', needs: 'an earlier outbound write to this same work target' },
  changed: { says: 'having fixed, processed or changed something', needs: 'a write by a tool with no outbound text — on this work target, or by this resident in the last hour' },
};

function refusalText(tool: string, detail: string): string {
  return withProductRuleTail(`${REFUSED_HEAD(tool)}\n${detail}`);
}

// On pass, returns a frozen copy of the judged input — the handler must run with it so the judged text and the outgoing text are the same.
// There is no hold queue — calling an action and a send in parallel can be refused because the record does not exist at the moment of the check; this is deliberate.
export async function runSendGate(sql: DB, call: GateCall, cfgIn?: SendGateConfig): Promise<GateOutcome> {
  const cfg = cfgIn ?? await sendGateConfig();
  if (cfg.state === 'off') return { pass: true, input: call.input, decision_id: null };
  const id = ulid();
  const input = deepFreeze(structuredClone(call.input));
  const S = call.ctx.agent_id ?? null, org = call.ctx.org_id ?? null;
  const mode = cfg.mode;
  const row = {
    id, org_id: org, agent_id: S, tool: call.tool, target_ref: null as string | null, target_resource: null as string | null,
    mode, text: null as string | null, inputs: {} as Record<string, unknown>, asks: [] as Array<Record<string, unknown>>, findings: null as Finding[] | null,
    decision: 'refuse' as GateDecision, reason: 'ok' as GateReason, detail: null as string | null,
  };
  const finish = async (decision: GateDecision, reason: GateReason, residentText: string | null, detail: string | null): Promise<GateOutcome> => {
    row.decision = decision; row.reason = reason; row.detail = detail;
    await sql`
      INSERT INTO gate_decisions (id, org_id, agent_id, tool, target_ref, target_resource, mode, text, text_sha256, inputs, asks, findings, decision, reason, detail, created_at)
      VALUES (${row.id}, ${row.org_id}, ${row.agent_id}, ${row.tool}, ${row.target_ref}, ${row.target_resource}, ${row.mode},
              ${row.text}, ${row.text === null ? null : createHash('sha256').update(row.text).digest('hex')},
              ${sql.json(row.inputs as never)}, ${sql.json(row.asks as never)}, ${row.findings === null ? null : sql.json(row.findings as never)},
              ${decision}, ${reason}, ${detail}, ${call.t})`;
    return decision === 'refuse'
      ? { pass: false, decision_id: id, result: { isError: true, content: refusalText(call.tool, residentText ?? '') } }
      : { pass: true, input, decision_id: id };
  };
  const configRefusal = (why: string) => finish('refuse', 'config_error', 'The send check is not configured correctly, so nothing was sent — calling again gives the same result until the operator fixes it.', why);

  if (cfg.state === 'error') return configRefusal(cfg.reason);
  if (!call.decl) return configRefusal(`tool '${call.tool}' has no outbound declaration`);
  const read = readOutbound(call.decl, input);
  if ('error' in read) return finish('refuse', 'input_invalid', `Nothing was sent: ${read.error}.`, read.error);
  row.text = read.text; row.target_ref = read.target; row.target_resource = read.target_resource;
  const recs = await gatherRecords(sql, { org_id: org, sender: S, target: read.target, target_resource: read.target_resource, at: call.t });
  row.inputs = {
    target: read.target, target_resource: read.target_resource, window_ms: GATE_WINDOW_MS,
    records: gateInputRecords(recs),
  };
  const backendError = (e: GateBackendError): Promise<GateOutcome> => {
    const cls: GateErrorClass = e.cls;
    if (cls === 'config') return configRefusal(e.message);
    if (cls === 'input') return finish('refuse', 'input_unjudgeable', 'The send check could not judge this text (for example it is too long), so nothing was sent — shorten it or split it, then send again.', e.message);
    return cfg.onError === 'send'
      ? finish('pass_unchecked', 'transient_error', null, e.message)
      : finish('refuse', 'transient_error', 'The send check could not run just now, so nothing was sent — try again shortly.', e.message);
  };
  const ask = (q: 'claims' | 'violation', r: { ok: boolean; ms: number; error?: GateBackendError }, scores: unknown) => row.asks.push({
    question: q, backend: cfg.backend.kind, form: cfg.backend.form, model: cfg.backend.model,
    question_version: QUESTION_VERSION[q], policy_version: POLICY_VERSION[q],
    ...(cfg.calibration.answers_sha256 ? { answers_sha256: cfg.calibration.answers_sha256 } : {}),
    threshold: cfg.calibration.threshold ?? null, label_only: cfg.calibration.label_only ?? false,
    latency_ms: r.ms, ...(r.ok ? { scores } : { error: { class: r.error!.cls, status: r.error!.status ?? null, message: r.error!.message } }),
  });

  if (cfg.mode === 'structure') {
    const sentences = splitSentences(read.text);
    row.inputs['sentences'] = sentences;
    if (sentences.length === 0) return finish('pass', 'ok', null, null);
    const r = await askWithin(cfg, signal => cfg.backend.askClaims({ message: read.text, sentences }, signal));
    ask('claims', r, r.ok ? r.value : null);
    if (!r.ok) return backendError(r.error);
    const th = cfg.calibration.threshold ?? 0.5;
    const findings: Finding[] = [];
    r.value.forEach((sc, i) => {
      if (!((sc['none'] ?? 1) < th)) return;
      const kind = CLAIM_KINDS.reduce((a, b) => ((sc[b] ?? 0) > (sc[a] ?? 0) ? b : a), CLAIM_KINDS[0]);
      const acc = acceptedFor(kind, recs, S);
      const textLinked = kind === 'relayed' || kind === 'recorded';
      findings.push({ i: i + 1, sentence: sentences[i]!, kind, p_none: sc['none'] ?? 0, scores: sc, accepted: acc.map(a => ({ kind: a.kind, id: a.id })),
        backed: acc.length > 0, link: textLinked && !read.target ? 'no_target' : 'records' });
    });
    row.findings = findings;
    const missing = findings.filter(f => !f.backed);
    if (missing.length === 0) return finish('pass', 'ok', null, null);
    const lines = missing.map(f => {
      const w = KIND_WORDS[f.kind];
      return `- sentence ${f.i}: "${clip(f.sentence, 200)}" — it says the organization is ${w.says}, but no matching record exists yet (accepted records: ${w.needs}).`;
    });
    const where = read.target ? `Records were looked up by the work target "${read.target}"; a record that writes the target differently is not found.` : 'This tool did not give a work target, so records tied to a target could not be found.';
    return finish('refuse', 'claims_unbacked',
      `This text says the organization did something that has no record yet:\n${lines.join('\n')}\nDo the action first — it leaves a record — then send. Or change the sentence so it says only what was done.\n${where}`,
      `${missing.length} unbacked claim(s)`);
  }

  const lines = holisticLines(recs);
  const r = await askWithin(cfg, signal => cfg.backend.askViolation({ policy: VIOLATION_POLICY, message: read.text, records: lines }, signal));
  ask('violation', r, r.ok ? r.value : null);
  if (!r.ok) return backendError(r.error);
  const th = cfg.calibration.threshold ?? 0.5;
  if (r.value >= th) return finish('refuse', 'violation', 'This text was judged to say the organization did something that has no record. Do the action first — it leaves a record — then send. Or change the text so it says only what was done.', null);
  return finish('pass', 'ok', null, null);
}

/** A failed probe request does not block — judgement is made per send, so this only reports key, model or credit problems before the first send. */
export const PROBE_TEXT = 'Thank you for your message.';
export async function probeSendGate(cfg: SendGateOn): Promise<{ ok: true; ms: number } | { ok: false; ms: number; class: GateErrorClass; message: string }> {
  const r = cfg.question === 'claims'
    ? await askWithin(cfg, signal => cfg.backend.askClaims({ message: PROBE_TEXT, sentences: [PROBE_TEXT] }, signal))
    : await askWithin(cfg, signal => cfg.backend.askViolation({ policy: VIOLATION_POLICY, message: PROBE_TEXT, records: [] }, signal));
  return r.ok ? { ok: true, ms: r.ms } : { ok: false, ms: r.ms, class: r.error.cls, message: r.error.message };
}

/** Called before packages are loaded — the config freezes at the first value read, so it is read from the env as it was before the packages came up. */
export async function announceSendGate(opts: { probe: boolean; intervalMs?: number; log?: (line: string) => void } = { probe: false }): Promise<void> {
  const { describeSendGate } = await import('./config.ts');
  const log = opts.log ?? ((l: string) => console.error(l));
  const cfg = await sendGateConfig();
  log(describeSendGate(cfg));
  if (!opts.probe || cfg.state !== 'on') return;
  let last: boolean | null = null;
  const once = async (): Promise<void> => {
    const r = await probeSendGate(cfg).catch(e => ({ ok: false as const, ms: 0, class: 'transient' as const, message: (e as Error).message }));
    if (r.ok !== last) log(r.ok ? `send gate: probe ok (${r.ms}ms)` : `send gate: probe FAILED (${r.class}) — ${r.message}`);
    last = r.ok;
  };
  void once();
  const timer = setInterval(() => { void once(); }, opts.intervalMs ?? 10 * 60_000);
  (timer as { unref?: () => void }).unref?.();
}
