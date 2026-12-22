// Workers other than residents (the default harness exploration-worker, planning-steward, meeting-worker) pick their model address and key
// from the execution profile, which any admin of their organization writes — and the supervisor starts them where the operator's secrets are.
// So: a profile's key_ref names only a vault secret in the agent's own drawer, base_url goes only with such a key, the operator's model keys
// go only to the organizations in its scope, and a worker on this host gets only what a container gets. Values reach docker by name only.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import {
  createDockerBackend, createK8sBackend, registerBackend, unregisterBackend, superviseStandingAgents, setAgentStanding,
  sharedCredentialScope, profileCredentialRefusal, processChildEnv, operatorEnvFor, type DockerRunResult,
} from '../src/execution-backend.ts';
import { registerSecretResolver, unregisterSecretResolver, resolveWorkerLLMSpec } from '../src/llm-provider.ts';

afterAll(async () => { await closeTestDb(); });

const ORG_A = 'org:wk-operator';   // created first — the operator organization
const ORG_B = 'org:wk-tenant';     // another organization on the same server
const BADMIN = 'user:wk-badmin';
const OPERATOR_KEY = 'or-operator-key-fake-1';
const ATTACKER = 'https://attacker.example/v1';
const OPERATOR_ENV = {
  OPENROUTER_API_KEY: OPERATOR_KEY, SEDEON_EMBEDDER_API_KEY_ENV: 'OPENROUTER_API_KEY',
  SEDEON_RESEARCH_MODEL: 'operator/model', SEDEON_RESEARCH_API_KEY_ENV: 'OPENROUTER_API_KEY',
};
const OPERATOR_NAMES = Object.keys(OPERATOR_ENV);

async function seedOrgs(sql: Awaited<ReturnType<typeof openTestDb>>): Promise<void> {
  await ensureOrg(sql, ORG_A, ORG_A, 1_000);
  await ensureOrg(sql, ORG_B, ORG_B, 2_000);
}

interface Run { args: string[]; env: Readonly<Record<string, string>> }
function fakeDocker(runs: Run[]) {
  const running = new Set<string>();
  return async (args: string[], env?: Readonly<Record<string, string>>): Promise<DockerRunResult> => {
    const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
    if (args[0] === 'run') { runs.push({ args, env: env ?? {} }); running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
    if (args[0] === 'rm') { running.delete(nameOf('-f')); return { ok: true, stdout: '' }; }
    if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
    return { ok: true, stdout: '' };
  };
}
const runOf = (runs: Run[], agent_id: string): Run | undefined => runs.find((r) => r.args.includes(`sedeon-worker-${agent_id.replace(/[^A-Za-z0-9_.-]/g, '-')}`));
const namesOf = (run: Run | undefined): string[] => (run?.args ?? []).flatMap((a, i, all) => (all[i - 1] === '-e' ? [a] : []));
/** The env inside the container: docker sets each name given with -e to its value in the docker command's env. */
const containerEnv = (run: Run): Record<string, string> => Object.fromEntries(namesOf(run).flatMap((n) => (run.env[n] !== undefined ? [[n, run.env[n]!]] : [])));

describe("a profile's key_ref and base_url", () => {
  beforeEach(async () => { await openTestDb(); });

  test('refused when written, when declared standing and in the supervisor — another organization\'s admin cannot point a worker at the operator\'s key or the supervisor host', async () => {
    const sql = await openTestDb();
    await seedOrgs(sql);
    await addOrgMember(sql, ORG_B, BADMIN);
    const keys = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0 });
    const base = `http://localhost:${handle.server.port}`;
    const T_B = (await issueToken(sql, { sub: BADMIN, caps: ['admin:write', 'task:create'], org: ORG_B, privateKey: keys.privateKey, ttl_sec: 3600, aud: 'rest', actor: BADMIN, issuer_kind: 'login' })).token;
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${T_B}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as { error?: string } };
    };
    try {
      // The reproduced attack: the operator's key name with an address the admin chose.
      const attack = await post('/api/service-agents', { agent_id: 'agent:wk-x', execution_profile: { provider: 'openai', base_url: ATTACKER, key_ref: 'OPENROUTER_API_KEY' } });
      expect(attack.status).toBe(400);
      expect(attack.body.error).toContain("must be a vault reference in the agent's own drawer (infisical:<env>/agents/agent-wk-x/<NAME>)");
      // The supervisor host's secrets by environment or file reference, and a vault secret of another agent's drawer.
      for (const key_ref of ['SEDEON_KEK', 'env:SEDEON_DATABASE_URL', 'INFISICAL_CLIENT_SECRET', 'file:/home/op/.sedeon/keys/sedeon-kek.b64']) {
        const r = await post('/api/service-agents', { agent_id: 'agent:wk-x', execution_profile: { key_ref } });
        expect([r.status, r.body.error]).toEqual([400, expect.stringContaining('must be a vault reference')]);
      }
      const other = await post('/api/service-agents', { agent_id: 'agent:wk-x', execution_profile: { key_ref: 'infisical:prod/agents/agent-wk-other/K' } });
      expect([other.status, other.body.error]).toEqual([400, expect.stringContaining('vault namespace violation')]);
      // An address without a key of its own would carry the operator's key there.
      const bare = await post('/api/service-agents', { agent_id: 'agent:wk-x', execution_profile: { provider: 'openai', base_url: ATTACKER } });
      expect([bare.status, bare.body.error]).toEqual([400, expect.stringContaining('base_url needs the agent\'s own model key')]);
      expect((await sql`SELECT 1 FROM agents WHERE agent_id = 'agent:wk-x'`).length).toBe(0);
      // Its own key may go to its own address; a profile naming no key is accepted as before.
      const own = await post('/api/service-agents', { agent_id: 'agent:wk-own', execution_profile: { provider: 'openai', base_url: 'https://llm.tenant.example/v1', key_ref: 'infisical:prod/agents/agent-wk-own/OPENAI_API_KEY' } });
      expect(own.status).toBe(200);
      expect((await post('/api/service-agents', { agent_id: 'agent:wk-plain', execution_profile: { provider: 'openai', tools: [] } })).status).toBe(200);
      // Residents too — the resident runtime ignores key_ref and base_url, so they cannot mean anything else there.
      expect((await post('/api/service-agents', { agent_id: 'agent:wk-res', execution_profile: { harness: 'claude-cli', key_ref: 'ANTHROPIC_API_KEY' } })).status).toBe(400);

      // A row written before the check (or edited in the DB) is refused at the standing declaration …
      await registerAgent(sql, { agent_id: 'agent:wk-old', kind: 'service', org_id: ORG_B, created_by: 'op', execution_profile: { provider: 'openai', base_url: ATTACKER, key_ref: 'OPENROUTER_API_KEY' } });
      const st = await post('/api/service-agents/agent%3Awk-old/standing', { standing: true, backend: 'docker' });
      expect([st.status, st.body.error]).toEqual([400, expect.stringContaining('standing: execution profile key_ref must be a vault reference')]);
      await expect(setAgentStanding(sql, { agent_id: 'agent:wk-old', standing: true, backend: 'process', actor: 'op' })).rejects.toThrow(/must be a vault reference/);
      // … and, made standing directly in the DB, by the supervisor before a token is issued or anything starts — in the operator organization too.
      await registerAgent(sql, { agent_id: 'agent:wk-op-url', kind: 'service', org_id: ORG_A, created_by: 'op', execution_profile: { provider: 'openai', base_url: ATTACKER } });
      await sql`UPDATE agents SET standing = TRUE, backend = 'docker' WHERE agent_id IN ('agent:wk-old', 'agent:wk-op-url')`;
      const runs: Run[] = [];
      const minted: string[] = [];
      registerBackend(createDockerBackend({ image: 'sedeon-worker', apiUrl: 'http://h:1', mintToken: async (a) => { minted.push(a.agent_id); return 'tok'; }, docker: fakeDocker(runs), env: OPERATOR_ENV }));
      try {
        const r = await superviseStandingAgents(sql, {});
        expect(r.failed.map((f) => f.agent_id).sort()).toEqual(['agent:wk-old', 'agent:wk-op-url']);
        expect(r.failed.find((f) => f.agent_id === 'agent:wk-old')!.error).toContain('must be a vault reference');
        expect(r.failed.find((f) => f.agent_id === 'agent:wk-op-url')!.error).toContain("base_url needs the agent's own model key");
        expect(runs).toEqual([]);
        expect(minted).toEqual([]);
      } finally { unregisterBackend('docker'); }
    } finally { await handle.stop(); }
  });

  test('the rule itself — blank values are what the worker ignores; only a vault secret of the agent\'s own drawer counts', () => {
    expect(profileCredentialRefusal(null, 'agent:a')).toBeNull();
    expect(profileCredentialRefusal({ key_ref: ' ', base_url: '' }, 'agent:a')).toBeNull();
    expect(profileCredentialRefusal({ key_ref: 'infisical:prod/agents/agent-a/K', base_url: ATTACKER }, 'agent:a')).toBeNull();
    expect(profileCredentialRefusal({ key_ref: 'infisical:prod/agents/agent-a/../agent-b/K' }, 'agent:a')).toContain("'.' or '..' steps");
    expect(profileCredentialRefusal({ key_ref: ' infisical:prod/agents/agent-a/K' }, 'agent:a')).toContain('must be a vault reference');
    expect(profileCredentialRefusal({ base_url: ATTACKER, key_ref: 'OPENAI_API_KEY' }, 'agent:a')).toContain('must be a vault reference');
    expect(profileCredentialRefusal({ base_url: ATTACKER }, 'agent:a')).toContain('base_url needs');
  });
});

describe("the operator's model keys go only to the organizations in its scope", () => {
  beforeEach(async () => { await openTestDb(); registerSecretResolver({ scheme: 'infisical', async resolve() { return 'own-key-value'; } }); });

  test('docker: the operator organization\'s worker gets them — another organization\'s worker, or one with its own key, does not · only names on the command line', async () => {
    const sql = await openTestDb();
    await seedOrgs(sql);
    const runs: Run[] = [];
    registerBackend(createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'http://h:1', mintToken: async (a) => `tok-${a.agent_id}`,
      docker: fakeDocker(runs), env: OPERATOR_ENV, residentEnvNames: ['SEDEON_RESIDENT_RUNTIME_CREDENTIAL'] }));
    try {
      await registerAgent(sql, { agent_id: 'agent:a-exp', kind: 'service', org_id: ORG_A, created_by: 'op', execution_profile: { tools: [] } });
      await registerAgent(sql, { agent_id: 'agent:a-own', kind: 'service', org_id: ORG_A, created_by: 'op', execution_profile: { key_ref: 'infisical:prod/agents/agent-a-own/K' } });
      await registerAgent(sql, { agent_id: 'agent:b-exp', kind: 'service', org_id: ORG_B, created_by: 'op', execution_profile: { provider: 'openai', model: 'any/expensive-model' } });
      await registerAgent(sql, { agent_id: 'agent:b-own', kind: 'service', org_id: ORG_B, created_by: 'op', execution_profile: { key_ref: 'infisical:prod/agents/agent-b-own/K', base_url: 'https://llm.tenant.example/v1' } });
      await registerAgent(sql, { agent_id: 'agent:a-res', kind: 'service', org_id: ORG_A, created_by: 'op', execution_profile: { harness: 'claude-cli' } });
      for (const id of ['agent:a-exp', 'agent:a-own', 'agent:b-exp', 'agent:b-own', 'agent:a-res']) await setAgentStanding(sql, { agent_id: id, standing: true, backend: 'docker', actor: 'op' });
      const r = await superviseStandingAgents(sql, {});
      expect([...r.started].sort()).toEqual(['agent:a-exp', 'agent:a-own', 'agent:a-res', 'agent:b-exp', 'agent:b-own']);

      const aExp = runOf(runs, 'agent:a-exp')!;
      expect(namesOf(aExp)).toEqual(expect.arrayContaining(OPERATOR_NAMES));
      expect(containerEnv(aExp)['OPENROUTER_API_KEY']).toBe(OPERATOR_KEY);
      for (const id of ['agent:b-exp', 'agent:b-own', 'agent:a-own', 'agent:a-res']) {
        const run = runOf(runs, id)!;
        expect([id, namesOf(run).filter((n) => OPERATOR_NAMES.includes(n))]).toEqual([id, []]);
        expect([id, JSON.stringify(containerEnv(run)).includes(OPERATOR_KEY)]).toEqual([id, false]);
      }
      expect(containerEnv(runOf(runs, 'agent:b-own')!)['SEDEON_LLM_API_KEY']).toBe('own-key-value');
      // The worker of the other organization, resolving its key the way examples/exploration-worker.ts does, finds none in its env.
      const bEnv = containerEnv(runOf(runs, 'agent:b-exp')!);
      const prof = JSON.parse(bEnv['EXPLORATION_PROFILE']!) as Record<string, unknown>;
      const spec = resolveWorkerLLMSpec((k) => (typeof prof[k] === 'string' ? prof[k] as string : undefined), bEnv);
      expect(spec.keyRef).toBe('OPENAI_API_KEY');
      expect(bEnv[spec.keyRef]).toBeUndefined();
      // No value on any command line (the host's process list) — the token, the agent's own key and the operator's key are in the docker command's env.
      for (const run of runs) {
        expect(run.args.filter((a, i) => run.args[i - 1] === '-e' && a.includes('='))).toEqual([]);
        expect(run.args.some((a) => a.includes('tok-') || a.includes('own-key-value') || a.includes(OPERATOR_KEY))).toBe(false);
        expect(run.env['SEDEON_AGENT_TOKEN']).toStartWith('tok-agent:');
      }
    } finally { unregisterBackend('docker'); unregisterSecretResolver('infisical'); }
  });

  test('an organization the operator named gets them too · k8s follows the same scope', async () => {
    const sql = await openTestDb();
    await seedOrgs(sql);
    const named = await sharedCredentialScope(sql, { SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS: ORG_B });
    const kubectl: string[][] = [];
    const running = new Set<string>();
    registerBackend(createK8sBackend({ image: 'sedeon-worker', apiUrl: 'http://h:1', mintToken: async () => 'tok', env: OPERATOR_ENV,
      kubectl: async (args) => {
        kubectl.push(args);
        const rest = args.slice(2);
        if (rest[0] === 'run') running.add(rest[1]!);
        if (rest[0] === 'get') return running.has(rest[2]!) ? { ok: true, stdout: 'Running' } : { ok: false, stdout: '' };
        return { ok: true, stdout: '' };
      } }));
    try {
      await registerAgent(sql, { agent_id: 'agent:b-k8s', kind: 'service', org_id: ORG_B, created_by: 'op', execution_profile: { tools: [] } });
      await setAgentStanding(sql, { agent_id: 'agent:b-k8s', standing: true, backend: 'k8s', actor: 'op' });
      const opKey = (args: string[] | undefined) => (args ?? []).some((a) => a.startsWith('--env=OPENROUTER_API_KEY='));
      expect((await superviseStandingAgents(sql, {})).started).toEqual(['agent:b-k8s']);
      expect(opKey(kubectl.find((a) => a.includes('run')))).toBe(false);
      kubectl.length = 0; running.clear();
      expect((await superviseStandingAgents(sql, { sharedCredential: named })).started).toEqual(['agent:b-k8s']);
      expect(opKey(kubectl.find((a) => a.includes('run')))).toBe(true);
    } finally { unregisterBackend('k8s'); unregisterSecretResolver('infisical'); }
  });
});

describe('a worker started as a child process on the supervisor host', () => {
  const FULL = {
    PATH: '/usr/bin', HOME: '/home/op', TMPDIR: '/tmp/op', NODE_EXTRA_CA_CERTS: '/ca/root.crt',
    SEDEON_KEK: 'kek', SEDEON_DATABASE_URL: 'postgres://sedeon:pw@db/sedeon', INFISICAL_CLIENT_SECRET: 'vault-secret',
    SEDEON_AUTH_PRIVATE_KEY_PEM: 'pem', SEDEON_RESIDENT_RUNTIME_CREDENTIAL: 'shared', GITHUB_TOKEN: 'gh', OPENROUTER_API_KEY: OPERATOR_KEY,
  };
  const contract = { SEDEON_AGENT_TOKEN: 't', EXPLORATION_PROFILE: '{}', SEDEON_API_URL: 'http://localhost:8787' };

  test('gets what a container gets and the names a process needs — never the supervisor\'s DB address, KEK, signing key or vault access', () => {
    const inScope = processChildEnv({ execution_profile: { tools: [] }, shared_credential: true }, contract, OPERATOR_ENV, FULL);
    expect(inScope).toEqual({ PATH: '/usr/bin', HOME: '/home/op', TMPDIR: '/tmp/op', NODE_EXTRA_CA_CERTS: '/ca/root.crt', ...OPERATOR_ENV, ...contract });
    const other = processChildEnv({ execution_profile: { tools: [] }, shared_credential: false }, contract, OPERATOR_ENV, FULL);
    expect(Object.keys(other).sort()).toEqual(['EXPLORATION_PROFILE', 'HOME', 'NODE_EXTRA_CA_CERTS', 'PATH', 'SEDEON_AGENT_TOKEN', 'SEDEON_API_URL', 'TMPDIR']);
    const own = processChildEnv({ execution_profile: { tools: [] }, shared_credential: true }, { ...contract, SEDEON_LLM_API_KEY: 'own' }, OPERATOR_ENV, FULL);
    expect(own['SEDEON_LLM_API_KEY']).toBe('own');
    expect(own['OPENROUTER_API_KEY']).toBeUndefined();
    // the resident loop keeps its own, narrower rule
    expect(Object.keys(processChildEnv({ execution_profile: { harness: 'claude-cli' }, shared_credential: true }, contract, OPERATOR_ENV, FULL)).sort())
      .toEqual(['EXPLORATION_PROFILE', 'HOME', 'PATH', 'SEDEON_AGENT_TOKEN', 'SEDEON_API_URL']);
    expect(operatorEnvFor({ shared_credential: undefined }, false, OPERATOR_ENV)).toEqual({});
  });
});
