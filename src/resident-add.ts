export const DEFAULT_RESIDENT_CAPS: readonly string[] = [
  'memory:read', 'memory:write', 'messages:read', 'messages:send', 'planning:propose', 'planning:review', 'task:claim', 'task:create',
];
export const RESIDENT_HARNESS = 'claude-cli';
const RESIDENT_ID = /^agent:[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

export interface ResidentAddInput {
  apiUrl: string;
  token: string;
  agent_id: string;
  display_name?: string;
  purpose?: string;
  system_prompt?: string;
  caps?: string[];
  model?: string;
  credential_kind?: string;
  key_ref?: string;
  directory_role?: string;
  standing?: boolean;
}

export interface ResidentAddStep { step: 'whoami' | 'lookup' | 'register' | 'member' | 'standing'; method: string; path: string; status: number }

export type ResidentAddResult =
  | { ok: true; org: string; agent_id: string; created: boolean; standing: boolean; profile: Record<string, unknown>; steps: ResidentAddStep[] }
  | { ok: false; error: string; exitCode: 1 | 2; steps: ResidentAddStep[] };

export function residentAddInputError(i: Pick<ResidentAddInput, 'agent_id' | 'caps' | 'credential_kind' | 'key_ref'>): string | null {
  if (!RESIDENT_ID.test(i.agent_id)) {
    return `resident id must look like agent:<name> (letters, digits, '_', '.', ':', '-') — got '${i.agent_id}'. Resident checks recognize residents by the 'agent:' prefix`;
  }
  if (i.caps !== undefined && (i.caps.length === 0 || i.caps.some((c) => !/^[a-z][a-z0-9_-]*(?::[a-z0-9_*-]+)+$/.test(c)))) {
    return `--caps needs a comma-separated list like memory:read,messages:send — got '${i.caps.join(',')}'`;
  }
  if (i.credential_kind !== undefined && i.credential_kind !== 'api_key' && i.credential_kind !== 'oauth') {
    return `--credential-kind is api_key or oauth — got '${i.credential_kind}'`;
  }
  if (i.key_ref !== undefined && !i.key_ref.startsWith('infisical:')) {
    return `--key-ref must be a vault reference (infisical:<path>) — the supervisor resolves only vault references for residents; environment and file references are never resolved for them`;
  }
  return null;
}

/** The organization is read from the token (GET /api/me), not taken as an argument — the server enforces permissions and the organization boundary. The token value is not included in the result.
 *  Safe to run again — for a resident of the same organization only the given fields change, and member registration and the standing declaration are idempotent. */
export async function residentAdd(i: ResidentAddInput, fetchImpl: typeof fetch = fetch): Promise<ResidentAddResult> {
  const steps: ResidentAddStep[] = [];
  const bad = residentAddInputError(i);
  if (bad) return { ok: false, error: bad, exitCode: 2, steps };
  const base = i.apiUrl.replace(/\/+$/, '');
  const call = async (step: ResidentAddStep['step'], method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method, headers: { authorization: `Bearer ${i.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      steps.push({ step, method, path, status: 0 });
      throw new ResidentAddError(`cannot reach the server at ${base} (${(e as Error).message}) — is it running? Set SEDEON_API_URL to its address`, 1);
    }
    steps.push({ step, method, path, status: res.status });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { json = { error: text.slice(0, 200) }; }
    return { status: res.status, json };
  };
  const failure = (what: string, r: { status: number; json: Record<string, unknown> }): ResidentAddError => {
    const why = typeof r.json['error'] === 'string' ? r.json['error'] : `HTTP ${r.status}`;
    const hint = r.status === 401 ? ' — the server rejected the token (expired, revoked, or signed by another key)'
      : r.status === 403 ? ' — the token needs admin:write in this organization (init-admin prints such a token)' : '';
    return new ResidentAddError(`${what} failed (${r.status}): ${why}${hint}`, 1);
  };

  try {
    const me = await call('whoami', 'GET', '/api/me');
    if (me.status !== 200) throw failure('GET /api/me', me);
    const org = typeof me.json['org'] === 'string' ? me.json['org'] : null;
    if (!org) throw new ResidentAddError('the token carries no organization — a resident belongs to an organization. Use a token issued for your organization (init-admin prints one)', 2);

    // Do not overwrite a principal that is not a resident (a human or another worker) — registering under the same id would change its kind and profile.
    const list = await call('lookup', 'GET', '/api/service-agents');
    if (list.status !== 200) throw failure('GET /api/service-agents', list);
    const rows = Array.isArray(list.json['rows']) ? list.json['rows'] as Array<Record<string, unknown>> : [];
    const existing = rows.find((r) => r['agent_id'] === i.agent_id);
    const prevProfile = (existing?.['execution_profile'] ?? null) as Record<string, unknown> | null;
    if (existing && (existing['kind'] !== 'service' || prevProfile?.['harness'] !== RESIDENT_HARNESS)) {
      const what = existing['kind'] !== 'service' ? `a ${String(existing['kind'])} principal` : `a worker that is not a resident (harness ${String(prevProfile?.['harness'] ?? 'default')})`;
      throw new ResidentAddError(`${i.agent_id} already exists in '${org}' as ${what} — resident add creates or updates residents only. Pick another id`, 2);
    }

    const given: Record<string, unknown> = {
      ...(i.caps ? { caps: [...new Set(i.caps)] } : {}),
      ...(i.system_prompt !== undefined ? { system_prompt: i.system_prompt } : {}),
      ...(i.model !== undefined ? { model: i.model } : {}),
      ...(i.credential_kind !== undefined ? { credential_kind: i.credential_kind } : {}),
      ...(i.key_ref !== undefined ? { key_ref: i.key_ref } : {}),
    };
    const profile: Record<string, unknown> = existing
      ? { ...(prevProfile ?? {}), ...given, harness: RESIDENT_HARNESS }
      : { harness: RESIDENT_HARNESS, caps: [...DEFAULT_RESIDENT_CAPS], ...given };
    const reg = await call('register', 'POST', '/api/service-agents', {
      agent_id: i.agent_id, kind: 'service', org_id: org, execution_profile: profile,
      ...(i.display_name !== undefined ? { display_name: i.display_name } : existing ? {} : { display_name: i.agent_id.slice('agent:'.length) }),
      ...(i.purpose !== undefined ? { purpose: i.purpose } : {}),
    });
    if (reg.status !== 200) throw failure('registering the resident', reg);

    const mem = await call('member', 'POST', `/api/orgs/${encodeURIComponent(org)}/members`, { agent_id: i.agent_id, ...(i.directory_role ? { directory_role: i.directory_role } : {}) });
    if (mem.status !== 200) throw failure('adding the resident to the organization', mem);

    const standing = i.standing !== false;
    if (standing) {
      const st = await call('standing', 'POST', `/api/service-agents/${encodeURIComponent(i.agent_id)}/standing`, { standing: true, backend: 'docker' });
      if (st.status !== 200) throw failure('declaring the resident standing', st);
    }
    return { ok: true, org, agent_id: i.agent_id, created: !existing, standing, profile, steps };
  } catch (e) {
    if (e instanceof ResidentAddError) {
      const done = steps.filter((s) => s.status >= 200 && s.status < 300 && (s.step === 'register' || s.step === 'member' || s.step === 'standing')).map((s) => s.step);
      return { ok: false, error: e.message + (done.length ? ` (already done: ${done.join(', ')} — running resident add again is safe)` : ''), exitCode: e.exitCode, steps };
    }
    throw e;
  }
}

class ResidentAddError extends Error {
  constructor(message: string, readonly exitCode: 1 | 2) { super(message); }
}

/** The token and the prompt text are not included — only the prompt's length is shown. */
export function formatResidentAdd(r: Extract<ResidentAddResult, { ok: true }>): string {
  const p = r.profile;
  const caps = Array.isArray(p['caps']) ? (p['caps'] as string[]).join(',') : '(none)';
  const own = typeof p['key_ref'] === 'string';
  const lines = [
    `✓ resident ${r.agent_id} ${r.created ? 'added to' : 'updated in'} organization '${r.org}'`,
    `  runtime    ${RESIDENT_HARNESS}${typeof p['model'] === 'string' ? ` · model ${p['model']}` : ' · model: runtime default'}`,
    `  caps       ${caps}`,
    `  prompt     ${typeof p['system_prompt'] === 'string' ? `${(p['system_prompt'] as string).length} characters` : `none — the runner uses "You are ${r.agent_id}."`}`,
    `  credential ${own ? 'its own vault reference (resolved by the supervisor)' : "the operator's shared resident credential (SEDEON_RESIDENT_RUNTIME_CREDENTIAL)"}`,
    `  standing   ${r.standing ? 'declared on the docker backend — the supervisor starts it on its next pass' : 'not declared (--no-standing)'}`,
  ];
  if (!own) {
    lines.push('', `  The supervisor passes the shared credential only to the residents of the operator organization`,
      `  (SEDEON_PLATFORM_ORG, or else the first organization created on the server) and of the organizations`,
      `  listed in SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS. A resident of any other organization needs --key-ref.`);
  }
  if (r.standing) {
    lines.push('', 'Next:', '  - Start the supervisor if it is not running: docker compose --profile residents up -d',
      `  - Write to ${r.agent_id} from the app (/app) — the resident answers in its own turns.`);
  }
  return lines.join('\n');
}
