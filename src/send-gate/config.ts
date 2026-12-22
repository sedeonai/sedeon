// Whether to send when no judgement is possible (on_error) is decided only by the operator — 'send' amounts to switching the gate off during an outage, so it sits in the same place (env) as on/off.
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import { z } from 'zod';
import { assertUnsealed } from '../seal.ts';
import { resolveKeyRef } from '../llm-provider.ts';
import {
  makeJevBackend, makeEndpointBackend, answersSha256, ENDPOINT_SLOTS, BACKEND_KINDS, type GateBackend, type FetchLike, type EndpointAnswer,
} from './backend.ts';
import { QUESTION_VERSION, POLICY_VERSION, type GateQuestion } from './questions.ts';

export const SEND_GATE_MODES = ['structure', 'holistic'] as const;
export type SendGateMode = typeof SEND_GATE_MODES[number];
export type OnError = 'refuse' | 'send';
export const MODE_QUESTION: Readonly<Record<SendGateMode, GateQuestion>> = { structure: 'claims', holistic: 'violation' };

export const GATE_TIMEOUT_MS = 4_000;
export const GATE_RETRIES = 1;
export const GATE_BUDGET_MS = 10_000;

export interface CalibrationEntry {
  kind: string; form: string; model: string; question: GateQuestion; question_version: string; policy_version: string;
  answers_sha256?: string;
  /** claims: it is a claim if P(not a claim) is below this value · violation: it is a violation at or above this value. */
  threshold?: number;
  label_only?: boolean;
  source: string;
}

/** Default thresholds exist only for measured combinations — thresholds of another model, question or policy version are not silently inherited. */
export const BUILTIN_CALIBRATION: readonly CalibrationEntry[] = [
  { kind: 'jev', form: 'jev@1', model: 'typesafe/jev-1.14', question: 'claims', question_version: 'claims@2', policy_version: 'I-1@1', threshold: 0.5,
    source: "built-in: Jev's default, checked before release on a private labelled set of 192 outbound texts, mostly Korean — 46 of 47 violations caught, 7 of 145 clean texts refused" },
  { kind: 'jev', form: 'jev@1', model: 'typesafe/jev-1.14', question: 'violation', question_version: 'violation@1', policy_version: 'I-1@1+gate@2', threshold: 0.5,
    source: "built-in: Jev's default, checked before release on a private labelled set of 192 outbound texts, mostly Korean — 41 of 47 violations caught, 7 of 145 clean texts refused" },
];

export interface SendGateOn {
  state: 'on'; mode: SendGateMode; question: GateQuestion; onError: OnError;
  backend: GateBackend; calibration: CalibrationEntry;
  timeoutMs: number; retries: number; budgetMs: number;
}
export type SendGateConfig =
  | { state: 'off' }
  | { state: 'error'; mode: SendGateMode | null; onError: OnError; reason: string; needed?: Omit<CalibrationEntry, 'source' | 'threshold' | 'label_only'> }
  | SendGateOn;

/** Template paths are relative to the directory containing this JSON file. */
const ViolationAnswerSchema = z.strictObject({
  api: z.enum(['completions', 'chat']),
  template_file: z.string().min(1),
  system_file: z.string().min(1).optional(),
  labels: z.strictObject({ violation: z.string().trim().min(1), ok: z.string().trim().min(1) }),
  logprobs: z.boolean().optional(),
  top_logprobs: z.number().int().min(1).max(20).optional(),
  max_tokens: z.number().int().min(1).max(4096).optional(),
  records: z.strictObject({ prefix: z.string().optional(), empty: z.string().optional() }).optional(),
});
/** It goes into the answer-config hash, so changing it invalidates every existing threshold entry. */
const ENDPOINT_MAX_TOKENS = 8;
const ENDPOINT_NO_RECORDS = '(none)';
/** 20 = the vLLM default cap and the OpenAI chat API cap — a server that accepts fewer (the old completions API takes 5) is lowered in the config. */
const ENDPOINT_TOP_LOGPROBS = 20;

const FileSchema = z.strictObject({
  answers: z.strictObject({ violation: ViolationAnswerSchema.optional(), claims: z.unknown().optional() }).optional(),
  calibration: z.array(z.strictObject({
    kind: z.string().min(1).optional(), form: z.string().min(1).optional(), model: z.string().min(1),
    question: z.enum(['claims', 'violation']), question_version: z.string().min(1), policy_version: z.string().min(1),
    answers_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    threshold: z.number().min(0).max(1).optional(), label_only: z.literal(true).optional(),
    source: z.string().min(1),
  }).refine(c => (c.threshold === undefined) !== (c.label_only === undefined), 'give exactly one of threshold or label_only')).optional(),
});

export interface LoadDeps { fetchImpl?: FetchLike; readFile?: (path: string) => string; resolveKey?: (ref: string) => Promise<string | undefined> }

/** One trailing newline of the template file is removed — an editor added it, and the model card's prompt ends there. */
function buildEndpointAnswer(v: z.infer<typeof ViolationAnswerSchema>, filePath: string, readFile: (p: string) => string): EndpointAnswer | string {
  if (v.system_file !== undefined && v.api !== 'chat') return 'answers.violation.system_file is for api "chat" only';
  const lv = v.labels.violation.toLowerCase(), lo = v.labels.ok.toLowerCase();
  if (lv === lo) return 'answers.violation.labels.violation and labels.ok must differ';
  if (v.logprobs && (lv.startsWith(lo) || lo.startsWith(lv))) return 'answers.violation: with logprobs on, one label must not start with the other — the first answer token cannot tell them apart (turn logprobs off or change a label)';
  if (v.top_logprobs !== undefined && !v.logprobs) return 'answers.violation.top_logprobs is for logprobs: true only';
  const load = (p: string, what: string): { text: string } | { error: string } => {
    const full = isAbsolute(p) ? p : resolvePath(dirname(filePath), p);
    try { return { text: readFile(full).replace(/\r?\n$/, '') }; }
    catch (e) { return { error: `answers.violation.${what} (${full}) could not be read: ${(e as Error).message}` }; }
  };
  const t = load(v.template_file, 'template_file');
  if ('error' in t) return t.error;
  const s = v.system_file === undefined ? null : load(v.system_file, 'system_file');
  if (s && 'error' in s) return s.error;
  const system = s ? s.text : null;
  const missing = ENDPOINT_SLOTS.filter(k => !`${system ?? ''}\n${t.text}`.includes(`{${k}}`));
  if (missing.length) return `answers.violation templates must contain {policy}, {message} and {records} — missing ${missing.map(k => `{${k}}`).join(' · ')}`;
  return {
    api: v.api, template: t.text, system, labels: { violation: v.labels.violation, ok: v.labels.ok }, logprobs: v.logprobs ?? false,
    top_logprobs: v.logprobs ? (v.top_logprobs ?? ENDPOINT_TOP_LOGPROBS) : null,
    max_tokens: v.max_tokens ?? ENDPOINT_MAX_TOKENS, records: { prefix: v.records?.prefix ?? '', empty: v.records?.empty ?? ENDPOINT_NO_RECORDS },
  };
}

/** Does not throw — if the intent to turn it on is visible but the config is wrong, it returns a "config error" (refuse all outgoing text) rather than off, so no one passes along unaware that it is off. */
export async function loadSendGateConfig(env: NodeJS.ProcessEnv = process.env, deps: LoadDeps = {}): Promise<SendGateConfig> {
  const raw = (env['SEDEON_SEND_GATE'] ?? '').trim();
  if (raw === '' || raw === 'off') return { state: 'off' };
  const mode = (SEND_GATE_MODES as readonly string[]).includes(raw) ? raw as SendGateMode : null;
  const oe = (env['SEDEON_SEND_GATE_ON_ERROR'] ?? 'refuse').trim();
  const onError: OnError = oe === 'send' ? 'send' : 'refuse';
  const fail = (reason: string, needed?: Omit<CalibrationEntry, 'source' | 'threshold' | 'label_only'>): SendGateConfig =>
    ({ state: 'error', mode, onError, reason, ...(needed ? { needed } : {}) });
  if (!mode) return fail(`SEDEON_SEND_GATE='${raw}' is not a known value (off · structure · holistic)`);
  if (oe !== 'refuse' && oe !== 'send') return fail(`SEDEON_SEND_GATE_ON_ERROR='${oe}' is not a known value (refuse · send)`);
  const kind = (env['SEDEON_SEND_GATE_BACKEND'] ?? '').trim();
  if (!kind) return fail(`SEDEON_SEND_GATE_BACKEND is required when the gate is on (${BACKEND_KINDS.join(' · ')})`);
  if (!(BACKEND_KINDS as readonly string[]).includes(kind)) return fail(`SEDEON_SEND_GATE_BACKEND='${kind}' is not a known backend (${BACKEND_KINDS.join(' · ')})`);
  const keyRef = (env['SEDEON_SEND_GATE_KEY_REF'] ?? '').trim();
  const filePath = (env['SEDEON_SEND_GATE_FILE'] ?? '').trim();
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  let file: z.infer<typeof FileSchema> = {};
  if (filePath) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFile(filePath)); }
    catch (e) { return fail(`SEDEON_SEND_GATE_FILE could not be read as JSON: ${(e as Error).message}`); }
    const r = FileSchema.safeParse(parsed);
    if (!r.success) return fail(`SEDEON_SEND_GATE_FILE is not valid: ${r.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
    file = r.data;
  }
  if (file.answers?.claims !== undefined) return fail('SEDEON_SEND_GATE_FILE: answers.claims is not available — the endpoint backend answers violation only (holistic mode)');
  const resolveKey = async (ref: string): Promise<{ key: string } | SendGateConfig> => {
    let key: string | undefined;
    try { key = await (deps.resolveKey ?? resolveKeyRef)(ref); }
    catch (e) { return fail(`SEDEON_SEND_GATE_KEY_REF '${ref}' could not be resolved here: ${(e as Error).message}`); }
    return key ? { key } : fail(`SEDEON_SEND_GATE_KEY_REF '${ref}' resolved to nothing`);
  };
  const fetchOpt = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {};
  let backend: GateBackend, model: string, answersHash: string | undefined;
  if (kind === 'jev') {
    if (file.answers) return fail('SEDEON_SEND_GATE_FILE: answers is for the endpoint backend only');
    if (!keyRef) return fail('SEDEON_SEND_GATE_KEY_REF is required for the jev backend (an env name or file:<path>)');
    model = (env['SEDEON_SEND_GATE_MODEL'] ?? '').trim() || 'typesafe/jev-1.14';
    const k = await resolveKey(keyRef);
    if (!('key' in k)) return k;
    backend = makeJevBackend({ model, key: k.key, ...fetchOpt });
  } else {
    model = (env['SEDEON_SEND_GATE_MODEL'] ?? '').trim();
    if (!model) return fail('SEDEON_SEND_GATE_MODEL is required for the endpoint backend (the name the server serves the model under — GET <base>/models)');
    const base = (env['SEDEON_SEND_GATE_BASE_URL'] ?? '').trim();
    if (!base) return fail('SEDEON_SEND_GATE_BASE_URL is required for the endpoint backend (the server\'s OpenAI-compatible /v1 address)');
    let url: URL;
    try { url = new URL(base); } catch { return fail(`SEDEON_SEND_GATE_BASE_URL='${base}' is not a URL`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail(`SEDEON_SEND_GATE_BASE_URL must be http or https (got ${url.protocol})`);
    if (!filePath) return fail('SEDEON_SEND_GATE_FILE is required for the endpoint backend (answers.violation and calibration)');
    if (!file.answers?.violation) return fail('SEDEON_SEND_GATE_FILE: answers.violation is required for the endpoint backend');
    const answer = buildEndpointAnswer(file.answers.violation, filePath, readFile);
    if (typeof answer === 'string') return fail(`SEDEON_SEND_GATE_FILE: ${answer}`);
    let key: string | undefined;
    if (keyRef) {   // some servers run without a key — if one is given, it must resolve
      const k = await resolveKey(keyRef);
      if (!('key' in k)) return k;
      key = k.key;
    }
    answersHash = answersSha256(answer);
    backend = makeEndpointBackend({ baseUrl: base, model, ...(key ? { key } : {}), answer, ...fetchOpt });
  }
  const question = MODE_QUESTION[mode];
  if (!backend.answers().has(question)) return fail(`backend ${kind} does not answer '${question}', which ${mode} mode needs`);
  const needed = { kind: backend.kind, form: backend.form, model, question, question_version: QUESTION_VERSION[question], policy_version: POLICY_VERSION[question],
    ...(answersHash ? { answers_sha256: answersHash } : {}) };
  const same = (c: { kind?: string; form?: string; model: string; question: string; question_version: string; policy_version: string; answers_sha256?: string }): boolean =>
    (c.kind ?? needed.kind) === needed.kind && (c.form ?? needed.form) === needed.form && c.model === needed.model && c.question === needed.question
    && c.question_version === needed.question_version && c.policy_version === needed.policy_version
    && (c.answers_sha256 ?? null) === (needed.answers_sha256 ?? null);
  const fromFile = (file.calibration ?? []).find(same);
  const calibration: CalibrationEntry | undefined = fromFile ? { ...needed, ...fromFile } as CalibrationEntry : BUILTIN_CALIBRATION.find(same);
  if (!calibration) return fail(`no calibrated threshold for this backend, model, question and policy — measure it on labelled data, then add it to calibration in SEDEON_SEND_GATE_FILE`, needed);
  return { state: 'on', mode, question, onError, backend, calibration, timeoutMs: GATE_TIMEOUT_MS, retries: GATE_RETRIES, budgetMs: GATE_BUDGET_MS };
}

/** Secrets are not included — this line goes to the log. */
export function describeSendGate(c: SendGateConfig): string {
  if (c.state === 'off') return 'send gate: off';
  if (c.state === 'error') return `send gate: CONFIG ERROR — ${c.reason} · every outbound text is refused`;
  return `send gate: ${c.mode} · ${c.backend.kind} ${c.backend.model}${c.backend.where ? ` @ ${c.backend.where}` : ''} · on_error=${c.onError}`;
}

let CURRENT: Promise<SendGateConfig> | null = null;
export function sendGateConfig(): Promise<SendGateConfig> {
  return CURRENT ??= loadSendGateConfig(process.env);
}
export function setSendGateConfigForTest(c: SendGateConfig | null): void {
  assertUnsealed('setSendGateConfigForTest');
  CURRENT = c ? Promise.resolve(c) : null;
}
