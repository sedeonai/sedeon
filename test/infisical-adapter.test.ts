import { test, expect, describe, afterEach, beforeEach } from 'bun:test';
import { makeInfisicalResolver, parseInfisicalRef, setInfisicalHttp } from '../src/adapters/infisical.ts';
import { registerSecretResolver, unregisterSecretResolver, resolveKeyRef } from '../src/llm-provider.ts';
import { prepareWorkerSecrets, assertAgentVaultNamespace, agentVaultSlug, createDockerBackend, resolveEmbedderEnv, type DockerRunResult } from '../src/execution-backend.ts';
import { makeEmbedder } from '../src/embedder.ts';

afterEach(() => { setInfisicalHttp(null); unregisterSecretResolver('infisical'); });

const CFG = { url: 'http://vault.local', clientId: 'cid', clientSecret: 'csec', projectId: 'proj-1' };

function mockVault(secrets: Record<string, string>) {
  setInfisicalHttp(async (url, init) => {
    if (url.includes('/auth/universal-auth/login')) {
      expect(JSON.parse(init.body!)).toEqual({ clientId: 'cid', clientSecret: 'csec' });
      return { ok: true, status: 200, async json() { return { accessToken: 'at-1', expiresIn: 300 }; } };
    }
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.split('/').pop()!);
    const key = `${u.searchParams.get('environment')}${u.searchParams.get('secretPath')}/${name}`;
    const v = secrets[key];
    return v !== undefined
      ? { ok: true, status: 200, async json() { return { secret: { secretValue: v } }; } }
      : { ok: false, status: 404, async json() { return {}; } };
  });
}

describe('Infisical adapter', () => {
  test('ref parsing — splits env/path/NAME, malformed gives null', () => {
    expect(parseInfisicalRef('prod/agents/agent-x/KEY')).toEqual({ environment: 'prod', secretPath: '/agents/agent-x', name: 'KEY' });
    expect(parseInfisicalRef('prod/KEY')).toEqual({ environment: 'prod', secretPath: '/', name: 'KEY' });
    expect(parseInfisicalRef('KEY')).toBeNull();
  });

  test('resolve — login to raw secret, null when absent (no key)', async () => {
    mockVault({ 'prod/agents/agent-x/OPENROUTER_API_KEY': 'sk-vault-1' });
    const r = makeInfisicalResolver(CFG);
    expect(await r.resolve('prod/agents/agent-x/OPENROUTER_API_KEY')).toBe('sk-vault-1');
    expect(await r.resolve('prod/agents/agent-x/NOPE')).toBeNull();
  });

  test('through the registry — resolveKeyRef("infisical:...") works', async () => {
    mockVault({ 'prod/agents/agent-x/K': 'v1' });
    registerSecretResolver(makeInfisicalResolver(CFG));
    expect(await resolveKeyRef('infisical:prod/agents/agent-x/K')).toBe('v1');
  });
});

describe('prepareWorkerSecrets + namespace', () => {
  test('namespace assertion — own namespace only, slug conversion (colon to hyphen)', () => {
    expect(agentVaultSlug('agent:research-bot')).toBe('agent-research-bot');
    assertAgentVaultNamespace('infisical:prod/agents/agent-research-bot/K', 'agent:research-bot');
    expect(() => assertAgentVaultNamespace('infisical:prod/agents/agent-other/K', 'agent:research-bot'))
      .toThrow(/namespace violation/);
    expect(() => assertAgentVaultNamespace('infisical:prod/server-keys/SEDEON_AUTH_PRIVATE_KEY_PEM', 'agent:research-bot'))
      .toThrow(/namespace violation/);                                    // blocks smuggling out a root secret
    expect(() => assertAgentVaultNamespace('infisical:prod/agents/agent-research-bot', 'agent:research-bot'))
      .toThrow(/namespace violation/);                                    // a path without NAME is rejected too
  });

  test('infisical ref rewrites a profile copy (env ref) plus value env; the registry original is unchanged', async () => {
    mockVault({ 'prod/agents/agent-x/OPENROUTER_API_KEY': 'sk-vault-2' });
    registerSecretResolver(makeInfisicalResolver(CFG));
    const original = { provider: 'openrouter', key_ref: 'infisical:prod/agents/agent-x/OPENROUTER_API_KEY' };
    const sec = await prepareWorkerSecrets({ agent_id: 'agent:x', execution_profile: original });
    expect(sec.profile['key_ref']).toBe('SEDEON_LLM_API_KEY');
    expect(sec.env).toEqual({ SEDEON_LLM_API_KEY: 'sk-vault-2' });
    expect(original.key_ref).toBe('infisical:prod/agents/agent-x/OPENROUTER_API_KEY');
  });

  test("a reference other than the vault is refused — the worker would read it among the supervisor host's secrets", async () => {
    for (const key_ref of ['OPENROUTER_API_KEY', 'SEDEON_KEK', 'env:SEDEON_DATABASE_URL', 'file:/home/op/.sedeon/keys/sedeon-kek.b64']) {
      await expect(prepareWorkerSecrets({ agent_id: 'agent:x', execution_profile: { key_ref } })).rejects.toThrow(/must be a vault reference in the agent's own drawer/);
    }
    // nothing named, nothing refused — the worker takes the key the supervisor gives it
    expect(await prepareWorkerSecrets({ agent_id: 'agent:x', execution_profile: { provider: 'openrouter' } })).toEqual({ profile: { provider: 'openrouter' }, env: {} });
  });

  test('throws when absent from the vault (spawn fails and the resident is isolated as failed, not a silent fall back to a stub)', async () => {
    mockVault({});
    registerSecretResolver(makeInfisicalResolver(CFG));
    await expect(prepareWorkerSecrets({ agent_id: 'agent:x', execution_profile: { key_ref: 'infisical:prod/agents/agent-x/K' } }))
      .rejects.toThrow(/resolved to nothing/);
  });

  test('docker wiring — only the value reaches the container env, not the access credential (INFISICAL_*) or the vault ref', async () => {
    mockVault({ 'prod/agents/agent-x/OPENROUTER_API_KEY': 'sk-vault-3' });
    registerSecretResolver(makeInfisicalResolver(CFG));
    const cmds: string[][] = [];
    const envs: Array<Readonly<Record<string, string>>> = [];
    const fakeDocker = async (args: string[], env?: Readonly<Record<string, string>>): Promise<DockerRunResult> => { cmds.push(args); envs.push(env ?? {}); return { ok: true, stdout: 'cid' }; };
    const be = createDockerBackend({ image: 'sedeon-worker', apiUrl: 'http://h:1', mintToken: async () => 'tok', docker: fakeDocker });
    await be.start({
      agent_id: 'agent:x', org_id: null, kind: 'service', backend: 'docker', standing: true, last_seen_at: null,
      execution_profile: { provider: 'openrouter', key_ref: 'infisical:prod/agents/agent-x/OPENROUTER_API_KEY' },
    });
    const at = cmds.findIndex((c) => c[0] === 'run');
    const run = cmds[at]!, env = envs[at]!;
    expect(run[run.indexOf('SEDEON_LLM_API_KEY') - 1]).toBe('-e');          // the name on the command line, the value in the docker command's env
    expect(env['SEDEON_LLM_API_KEY']).toBe('sk-vault-3');
    expect(run.join(' ')).not.toContain('sk-vault-3');
    expect(JSON.parse(env['EXPLORATION_PROFILE']!).key_ref).toBe('SEDEON_LLM_API_KEY');
    const all = run.join(' ') + JSON.stringify(env);
    expect(all).not.toContain('infisical:');                              // the vault path does not reach the container either
    expect(all).not.toContain('csec');                                    // the access credential is never included
  });
});

describe('supervisor embedder env', () => {
  const KEYS = ['SEDEON_EMBEDDER_KEY_REF', 'SEDEON_EMBEDDER', 'SEDEON_EMBEDDER_BASE_URL', 'SEDEON_EMBEDDING_MODEL',
    'SEDEON_EMBEDDING_DIM', 'SEDEON_EMBEDDER_API_KEY_ENV', 'OPENROUTER_API_KEY'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]!; } });

  test('key_ref — the supervisor resolves it from the vault; the child gets the value plus only the env name pointing to it', async () => {
    mockVault({ 'prod/agents/agent-vault-bot/OPENROUTER_API_KEY': 'sk-emb-1' });
    registerSecretResolver(makeInfisicalResolver(CFG));
    process.env['SEDEON_EMBEDDER_KEY_REF'] = 'infisical:prod/agents/agent-vault-bot/OPENROUTER_API_KEY';
    process.env['SEDEON_EMBEDDER_BASE_URL'] = 'https://openrouter.ai/api/v1';
    process.env['SEDEON_EMBEDDING_MODEL'] = 'openai/text-embedding-3-small';
    const env = await resolveEmbedderEnv();
    expect(env['SEDEON_EMBEDDER_API_KEY']).toBe('sk-emb-1');
    expect(env['SEDEON_EMBEDDER_API_KEY_ENV']).toBe('SEDEON_EMBEDDER_API_KEY');
    expect(env['SEDEON_EMBEDDER']).toBeUndefined();
    expect(makeEmbedder({ apiKey: 'k' }).kind).toBe('openai');   // unset means the real embedder, never the stub
    expect(env['SEDEON_EMBEDDER_BASE_URL']).toBe('https://openrouter.ai/api/v1');
    expect(env['SEDEON_EMBEDDING_MODEL']).toBe('openai/text-embedding-3-small');
    expect(JSON.stringify(env)).not.toContain('infisical:');
  });

  test('without key_ref the shell export path is unchanged — the key env is passed down by name', async () => {
    process.env['SEDEON_EMBEDDER'] = 'openai';
    process.env['SEDEON_EMBEDDER_API_KEY_ENV'] = 'OPENROUTER_API_KEY';
    process.env['OPENROUTER_API_KEY'] = 'sk-shell-1';
    const env = await resolveEmbedderEnv();
    expect(env).toEqual({ SEDEON_EMBEDDER: 'openai', SEDEON_EMBEDDER_API_KEY_ENV: 'OPENROUTER_API_KEY', OPENROUTER_API_KEY: 'sk-shell-1' });
  });

  test('EMB-3: nothing wired → an empty env — no embedding key goes to the child', async () => {
    expect(await resolveEmbedderEnv()).toEqual({});
  });

  test('throws when key_ref is set but the vault lacks it (boot fails instead of silently degrading to a stub)', async () => {
    mockVault({});
    registerSecretResolver(makeInfisicalResolver(CFG));
    process.env['SEDEON_EMBEDDER_KEY_REF'] = 'infisical:prod/agents/agent-vault-bot/NOPE';
    await expect(resolveEmbedderEnv()).rejects.toThrow(/resolved to nothing/);
  });
});
