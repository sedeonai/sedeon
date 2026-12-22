import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { registerAgent } from '../src/principals.ts';
import {
  setAgentStanding, recordAgentLiveness, listStandingAgents, runtimeDebt, surfaceRuntimeDebt,
  defaultBackendForKind, LIVENESS_STALE_MS, createProcessBackend, createDockerBackend, createK8sBackend, registerBackend, unregisterBackend,
  superviseStandingAgents, profileHarness, resolveHarnessExecutable, DEFAULT_HARNESS, RESIDENT_STOP_GRACE_SEC,
  residentEnvNamesFromEnv, residentRunnerEnv, sharedCredentialScope, ownResidentCredential, sharedCredentialRefusal,
  workerApiTarget, type StandingAgent, type DockerRunResult,
} from '../src/execution-backend.ts';
import { SHUTDOWN_SETTLE_MS, SHUTDOWN_EXIT_MS } from '../src/resident-runner/runner.ts';
import { queryAudit, ensureOrg } from '../src/perms.ts';
import { registerSecretResolver, unregisterSecretResolver } from '../src/llm-provider.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:eb';

async function seedWorker(sql: any, agent_id: string, hasProfile = true) {
  await registerAgent(sql, { agent_id, kind: 'service', org_id: ORG, ...(hasProfile ? { execution_profile: { tools: ['web_search'] } } : {}), created_by: 'op' });
}

describe('ExecutionBackend — standing declaration + Runtime Debt', () => {
  beforeEach(async () => { await openTestDb(); });

  test('defaultBackendForKind — only service/external get a backend, system/human none', () => {
    expect(defaultBackendForKind('external')).toBe('external');
    expect(defaultBackendForKind('service')).toBe('process');
    expect(defaultBackendForKind('system')).toBeNull();
    expect(defaultBackendForKind('human')).toBeNull();
  });

  test('setAgentStanding — standing requires an execution_profile + audit', async () => {
    const sql = await openTestDb();
    await seedWorker(sql, 'agent:rb');
    expect(await setAgentStanding(sql, { agent_id: 'agent:rb', standing: true, actor: 'op' })).toBe(true);
    const [row] = await sql`SELECT standing, backend FROM agents WHERE agent_id='agent:rb'`;
    expect(row!.standing).toBe(true);
    expect(row!.backend).toBe('process');
    expect((await queryAudit(sql, { op: 'AGENT_STANDING_SET' })).length).toBeGreaterThanOrEqual(1);
    expect(await setAgentStanding(sql, { agent_id: 'nope', standing: true, actor: 'op' })).toBe(false);
  });

  test('an agent without an execution_profile cannot be standing (deterministic actor)', async () => {
    const sql = await openTestDb();
    await seedWorker(sql, 'agent:det', false);
    await expect(setAgentStanding(sql, { agent_id: 'agent:det', standing: true, actor: 'op' })).rejects.toThrow(/no execution_profile/);
  });

  test('Runtime Debt — standing with no liveness = stalled / a recent ping = running', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedWorker(sql, 'agent:rb');
    await setAgentStanding(sql, { agent_id: 'agent:rb', standing: true, actor: 'op' });
    let d = await runtimeDebt(sql, ORG, { nowTs: t });
    expect(d.standing).toBe(1);
    expect(d.debt).toBe(1);
    expect(d.stalled_agents).toContain('agent:rb');
    await recordAgentLiveness(sql, 'agent:rb', t);
    d = await runtimeDebt(sql, ORG, { nowTs: t });
    expect(d.running).toBe(1);
    expect(d.debt).toBe(0);
    d = await runtimeDebt(sql, ORG, { nowTs: t + LIVENESS_STALE_MS + 1000 });
    expect(d.debt).toBe(1);
  });

  test('surfaceRuntimeDebt — RUNTIME_DEBT_HIGH audit when over the threshold', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedWorker(sql, 'agent:rb');
    await setAgentStanding(sql, { agent_id: 'agent:rb', standing: true, actor: 'op' });
    const r = await surfaceRuntimeDebt(sql, ORG, { nowTs: t });
    expect(r.surfaced).toBe(true);
    expect((await queryAudit(sql, { op: 'RUNTIME_DEBT_HIGH' })).filter(a => a.target_id === ORG).length).toBe(1);
  });

  test('turning standing off removes it from the list', async () => {
    const sql = await openTestDb();
    await seedWorker(sql, 'agent:rb');
    await setAgentStanding(sql, { agent_id: 'agent:rb', standing: true, actor: 'op' });
    expect((await listStandingAgents(sql, { org_id: ORG })).length).toBe(1);
    await setAgentStanding(sql, { agent_id: 'agent:rb', standing: false, actor: 'op' });
    expect((await listStandingAgents(sql, { org_id: ORG })).length).toBe(0);
  });

  test('superviseStandingAgents — converges spawn/no-op/respawn/stop', async () => {
    const sql = await openTestDb();
    const live = new Map<string, { dead: boolean }>();
    const be = createProcessBackend((a: StandingAgent) => {
      const s = { dead: false }; live.set(a.agent_id, s);
      return { pid: 1, kill: () => { s.dead = true; }, alive: () => !s.dead };
    });
    registerBackend(be);
    try {
      await seedWorker(sql, 'agent:rb');
      await setAgentStanding(sql, { agent_id: 'agent:rb', standing: true, actor: 'op' });

      expect((await superviseStandingAgents(sql, { org_id: ORG })).started).toContain('agent:rb');
      expect(be.managed()).toContain('agent:rb');
      expect((await runtimeDebt(sql, ORG)).debt).toBe(0);

      expect((await superviseStandingAgents(sql, { org_id: ORG })).started).toHaveLength(0);

      live.get('agent:rb')!.dead = true;
      expect((await runtimeDebt(sql, ORG)).debt).toBe(1);
      expect((await superviseStandingAgents(sql, { org_id: ORG })).started).toContain('agent:rb');
      expect((await runtimeDebt(sql, ORG)).debt).toBe(0);

      await setAgentStanding(sql, { agent_id: 'agent:rb', standing: false, actor: 'op' });
      expect((await superviseStandingAgents(sql, { org_id: ORG })).stopped).toContain('agent:rb');
      expect(be.managed()).not.toContain('agent:rb');
    } finally {
      unregisterBackend('process');   // avoid leaking the global registration
    }
  });

  // An incompatible combination is not spawned at all (prevents a crash loop) — what does not run stays as Runtime Debt.
  test('supervise pre-flight — no spawn when the provider cannot meet the harness requirement (incompatible)', async () => {
    const sql = await openTestDb();
    const be = createProcessBackend(() => ({ pid: 1, kill: () => {}, alive: () => true }));
    registerBackend(be);
    try {
      // openai has no web_search capability → incompatible with a profile declaring tools=web_search
      await registerAgent(sql, { agent_id: 'agent:bad', kind: 'service', org_id: ORG, execution_profile: { provider: 'openai', tools: ['web_search'] }, created_by: 'op' });
      await setAgentStanding(sql, { agent_id: 'agent:bad', standing: true, actor: 'op' });
      const r = await superviseStandingAgents(sql, { org_id: ORG });
      expect(r.started).toHaveLength(0);
      expect(be.managed()).not.toContain('agent:bad');
      expect(r.incompatible).toEqual([{ agent_id: 'agent:bad', provider: 'openai', registered: true, missing: ['web_search'] }]);
      expect((await runtimeDebt(sql, ORG)).stalled_agents).toContain('agent:bad');

      await registerAgent(sql, { agent_id: 'agent:bad', kind: 'service', org_id: ORG, execution_profile: { provider: 'openrouter', tools: ['web_search'] }, created_by: 'op' });
      const r2 = await superviseStandingAgents(sql, { org_id: ORG });
      expect(r2.incompatible).toHaveLength(0);
      expect(r2.started).toContain('agent:bad');
    } finally {
      unregisterBackend('process');
    }
  });

  // A harness is the name of a profile and the name→executable map is defined by the deployment — this blocks spawning an arbitrary path.
  test('profileHarness/resolveHarnessExecutable — resolves name→map, unknown throws', () => {
    expect(profileHarness(null)).toBe(DEFAULT_HARNESS);
    expect(profileHarness({ tools: ['web_search'] })).toBe(DEFAULT_HARNESS);
    expect(profileHarness({ harness: 'meeting-worker' })).toBe('meeting-worker');
    const map = { [DEFAULT_HARNESS]: 'examples/exploration-worker.ts', 'meeting-worker': 'examples/meeting-worker.ts' };
    expect(resolveHarnessExecutable(null, map)).toBe('examples/exploration-worker.ts');
    expect(resolveHarnessExecutable({ harness: 'meeting-worker' }, map)).toBe('examples/meeting-worker.ts');
    expect(() => resolveHarnessExecutable({ harness: 'nope' }, map)).toThrow(/unknown harness "nope"/);
  });

  test('supervise per-agent isolation — an unknown harness is skipped as failed, the rest keep spawning', async () => {
    const sql = await openTestDb();
    const be = createProcessBackend((a: StandingAgent) => {
      resolveHarnessExecutable(a.execution_profile, { [DEFAULT_HARNESS]: 'examples/exploration-worker.ts' });
      return { pid: 1, kill: () => {}, alive: () => true };
    });
    registerBackend(be);
    try {
      await registerAgent(sql, { agent_id: 'agent:ghost', kind: 'service', org_id: ORG, execution_profile: { harness: 'no-such-worker' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:ok', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
      await setAgentStanding(sql, { agent_id: 'agent:ghost', standing: true, actor: 'op' });
      await setAgentStanding(sql, { agent_id: 'agent:ok', standing: true, actor: 'op' });
      const r = await superviseStandingAgents(sql, { org_id: ORG });
      expect(r.failed).toEqual([{ agent_id: 'agent:ghost', error: expect.stringMatching(/unknown harness "no-such-worker"/) }]);
      expect(r.started).toContain('agent:ok');
      expect(be.managed()).not.toContain('agent:ghost');
      expect((await runtimeDebt(sql, ORG)).stalled_agents).toContain('agent:ghost');
    } finally {
      unregisterBackend('process');
    }
  });

  test('docker harness routing — picks the image from the images map, the default harness falls back to image, an unmapped one throws', async () => {
    const sql = await openTestDb();
    const runImages: string[] = [];
    const running = new Set<string>();
    const fakeDocker = async (args: string[]): Promise<DockerRunResult> => {
      const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[0] === 'run') { runImages.push(args[args.length - 1] ?? ''); running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
      if (args[0] === 'rm') { running.delete(nameOf('-f')); return { ok: true, stdout: '' }; }
      if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
      return { ok: true, stdout: '' };
    };
    const be = createDockerBackend({
      image: 'sedeon-worker', images: { 'meeting-worker': 'sedeon-meeting-worker' },
      apiUrl: 'http://host.docker.internal:8787', mintToken: async () => 'tok', docker: fakeDocker,
    });
    registerBackend(be);
    try {
      await registerAgent(sql, { agent_id: 'agent:mtg', kind: 'service', org_id: ORG, execution_profile: { harness: 'meeting-worker' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:exp', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:unmapped', kind: 'service', org_id: ORG, execution_profile: { harness: 'gpu-worker' }, created_by: 'op' });
      for (const id of ['agent:mtg', 'agent:exp', 'agent:unmapped']) await setAgentStanding(sql, { agent_id: id, standing: true, backend: 'docker', actor: 'op' });
      const r = await superviseStandingAgents(sql, { org_id: ORG });
      expect(r.started).toEqual(expect.arrayContaining(['agent:mtg', 'agent:exp']));
      expect(runImages.sort()).toEqual(['sedeon-meeting-worker', 'sedeon-worker']);
      expect(r.failed).toEqual([{ agent_id: 'agent:unmapped', error: expect.stringMatching(/no image for harness "gpu-worker"/) }]);
    } finally {
      unregisterBackend('docker');
    }
  });

  test('k8s backend — backend=k8s spawns as a Pod (kubectl run/get/delete), RFC1123 pod name', async () => {
    const sql = await openTestDb();
    const cmds: string[][] = [];
    const running = new Set<string>();
    const fakeKubectl = async (args: string[]): Promise<DockerRunResult> => {
      cmds.push(args);
      const rest = args.slice(2);                       // ['-n','default', ...verb]
      if (rest[0] === 'run') { running.add(rest[1]!); return { ok: true, stdout: `pod/${rest[1]} created\n` }; }
      if (rest[0] === 'delete') { running.delete(rest[2]!); return { ok: true, stdout: '' }; }
      if (rest[0] === 'get') { const n = rest[2]!; return running.has(n) ? { ok: true, stdout: 'Running' } : { ok: false, stdout: '' }; }
      return { ok: true, stdout: '' };
    };
    const be = createK8sBackend({ image: 'sedeon-worker', apiUrl: 'http://host.docker.internal:8787', mintToken: async () => 'tok', kubectl: fakeKubectl });
    registerBackend(be);
    try {
      await registerAgent(sql, { agent_id: 'agent:K8s_Bot', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
      await setAgentStanding(sql, { agent_id: 'agent:K8s_Bot', standing: true, backend: 'k8s', actor: 'op' });
      expect((await superviseStandingAgents(sql, { org_id: ORG })).started).toContain('agent:K8s_Bot');
      const run = cmds.find((c) => c.includes('run'))!;
      expect(run[3]).toBe('sedeon-worker-agent-k8s-bot');
      expect(run.some((a) => a === '--image=sedeon-worker')).toBe(true);
      expect(run.some((a) => a.startsWith('--env=SEDEON_AGENT_TOKEN=tok'))).toBe(true);
      expect(run.some((a) => a === '--image-pull-policy=Never')).toBe(true);
      expect((await runtimeDebt(sql, ORG)).debt).toBe(0);
      expect((await superviseStandingAgents(sql, { org_id: ORG })).started).toHaveLength(0);
      await setAgentStanding(sql, { agent_id: 'agent:K8s_Bot', standing: false, actor: 'op' });
      expect((await superviseStandingAgents(sql, { org_id: ORG })).stopped).toContain('agent:K8s_Bot');
      expect(cmds.filter((c) => c.includes('delete')).length).toBeGreaterThanOrEqual(2);  // pre-cleanup + stop
      expect(be.managed()).not.toContain('agent:K8s_Bot');
    } finally {
      unregisterBackend('k8s');
    }
  });

  test('docker backend — per-agent backend=docker spawns as a container (docker run/inspect/rm)', async () => {
    const sql = await openTestDb();
    const cmds: string[][] = [];
    const envs: Array<Readonly<Record<string, string>> | undefined> = [];
    const running = new Set<string>();
    const fakeDocker = async (args: string[], env?: Readonly<Record<string, string>>): Promise<DockerRunResult> => {
      cmds.push(args); envs.push(env);
      const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[0] === 'run') { running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
      if (args[0] === 'rm') { running.delete(nameOf('-f')); return { ok: true, stdout: '' }; }
      if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
      return { ok: true, stdout: '' };
    };
    const be = createDockerBackend({ image: 'sedeon-worker', apiUrl: 'http://host.docker.internal:8787', mintToken: async () => 'tok-box-1', docker: fakeDocker });
    registerBackend(be);
    try {
      await seedWorker(sql, 'agent:box');
      await setAgentStanding(sql, { agent_id: 'agent:box', standing: true, backend: 'docker', actor: 'op' });
      expect((await superviseStandingAgents(sql, { org_id: ORG })).started).toContain('agent:box');
      const runAt = cmds.findIndex(c => c[0] === 'run' && c.includes('sedeon-worker'));
      expect(cmds[runAt]![cmds[runAt]!.indexOf('SEDEON_AGENT_TOKEN') - 1]).toBe('-e');   // the name on the command line, the value in the docker command's env
      expect(envs[runAt]?.['SEDEON_AGENT_TOKEN']).toBe('tok-box-1');
      expect(cmds[runAt]!.some(a => a.includes('tok-box-1'))).toBe(false);
      expect(be.managed()).toContain('agent:box');
      expect((await runtimeDebt(sql, ORG)).debt).toBe(0);
      expect((await superviseStandingAgents(sql, { org_id: ORG })).started).toHaveLength(0);
      await setAgentStanding(sql, { agent_id: 'agent:box', standing: false, actor: 'op' });
      expect((await superviseStandingAgents(sql, { org_id: ORG })).stopped).toContain('agent:box');
      expect(cmds.some(c => c[0] === 'rm')).toBe(true);
      expect(be.managed()).not.toContain('agent:box');
    } finally {
      unregisterBackend('docker');
    }
  });

  // Docker Engine on Linux has no host.docker.internal — it must be bound to the host gateway for the server to be found at the default apiUrl.
  test('docker backend — resident and other loops are both started with host.docker.internal bound to the host gateway', async () => {
    const runs: string[][] = [];
    const fakeDocker = async (args: string[]): Promise<DockerRunResult> => { if (args[0] === 'run') runs.push(args); return { ok: true, stdout: '' }; };
    const be = createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'http://host.docker.internal:8787', mintToken: async () => 'tok', docker: fakeDocker });
    const agent = (agent_id: string, execution_profile: Record<string, unknown>): StandingAgent =>
      ({ agent_id, org_id: ORG, kind: 'service', backend: 'docker', standing: true, last_seen_at: null, execution_profile });
    await be.start(agent('agent:hostgw-resident', { harness: 'claude-cli' }));
    await be.start(agent('agent:hostgw-worker', { tools: [] }));
    expect(runs.map((r) => r[r.length - 1])).toEqual(['sedeon-resident-runner', 'sedeon-worker']);
    for (const r of runs) {
      const i = r.indexOf('--add-host');
      expect(i).toBeGreaterThan(0);
      expect(r[i + 1]).toBe('host.docker.internal:host-gateway');
      expect(i + 1).toBeLessThan(r.length - 1);   // before the image name (the options position of docker run)
      expect(r.filter((a) => a === '--add-host')).toHaveLength(1);
      expect(r.includes('NODE_EXTRA_CA_CERTS')).toBe(false);
    }
  });

  test("docker backend — behind the HTTPS proxy every container maps the proxy's domain to this host and trusts the proxy's own CA", async () => {
    const runs: string[][] = [];
    const runEnvs: Array<Readonly<Record<string, string>>> = [];
    const fakeDocker = async (args: string[], env?: Readonly<Record<string, string>>): Promise<DockerRunResult> => { if (args[0] === 'run') { runs.push(args); runEnvs.push(env ?? {}); } return { ok: true, stdout: '' }; };
    const be = createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'https://sedeon.test:8443',
      mintToken: async () => 'tok', docker: fakeDocker, caVolume: 'sedeon_ca', hostAliases: ['sedeon.test'] });
    const agent = (agent_id: string, execution_profile: Record<string, unknown>): StandingAgent =>
      ({ agent_id, org_id: ORG, kind: 'service', backend: 'docker', standing: true, last_seen_at: null, execution_profile });
    await be.start(agent('agent:https-resident', { harness: 'claude-cli' }));
    await be.start(agent('agent:https-worker', { tools: [] }));
    expect(runs).toHaveLength(2);
    for (const [n, r] of runs.entries()) {
      const image = r.length - 1;
      expect(r.flatMap((a, i) => (a === '--add-host' && i < image ? [r[i + 1]] : []))).toEqual(['host.docker.internal:host-gateway', 'sedeon.test:host-gateway']);
      const v = r.indexOf('sedeon_ca:/sedeon-ca:ro');
      expect(v).toBeGreaterThan(0);
      expect(r[v - 1]).toBe('-v');
      expect(r[r.indexOf('NODE_EXTRA_CA_CERTS') - 1]).toBe('-e');
      expect(runEnvs[n]!['NODE_EXTRA_CA_CERTS']).toBe('/sedeon-ca/root.crt');
      expect(runEnvs[n]!['SEDEON_API_URL']).toBe('https://sedeon.test:8443');
    }
  });

  test('where docker residents reach the server — the port on this host, or the HTTPS proxy of this deployment', () => {
    expect(workerApiTarget({})).toEqual({ apiUrl: 'http://host.docker.internal:8787', caVolume: null, hostAliases: [] });
    expect(workerApiTarget({ SEDEON_PUBLIC_URL: 'http://localhost:8787' }).apiUrl).toBe('http://host.docker.internal:8787');
    const proxied = { SEDEON_PUBLIC_URL: 'https://sedeon.test:8443/', SEDEON_DOMAIN: 'sedeon.test' };
    expect(workerApiTarget(proxied)).toEqual({ apiUrl: 'https://sedeon.test:8443', caVolume: 'sedeon_ca', hostAliases: ['sedeon.test'] });
    // A public certificate (Let's Encrypt) — nothing extra to trust.
    expect(workerApiTarget({ ...proxied, SEDEON_TLS: 'ops@example.org' })).toEqual({ apiUrl: 'https://sedeon.test:8443', caVolume: null, hostAliases: ['sedeon.test'] });
    expect(workerApiTarget({ ...proxied, SEDEON_WORKER_CA_VOLUME: 'second_ca' }).caVolume).toBe('second_ca');
    // An address of your own is used as written: no name mapping, and a CA volume only when one is named.
    expect(workerApiTarget({ ...proxied, SEDEON_WORKER_API_URL: 'https://api.example.org' })).toEqual({ apiUrl: 'https://api.example.org', caVolume: null, hostAliases: [] });
    expect(workerApiTarget({ SEDEON_WORKER_API_URL: 'https://api.example.org', SEDEON_WORKER_CA_VOLUME: 'mine_ca' }).caVolume).toBe('mine_ca');
    // A domain that is not the public address's host is not mapped (the proxy refuses to start like that).
    expect(workerApiTarget({ SEDEON_PUBLIC_URL: 'https://a.example.org', SEDEON_DOMAIN: 'b.example.org' }).hostAliases).toEqual([]);
    // An IP address as the domain: docker maps only names, and the container reaches the address as it is.
    expect(workerApiTarget({ SEDEON_PUBLIC_URL: 'https://192.0.2.10', SEDEON_DOMAIN: '192.0.2.10' })).toEqual({ apiUrl: 'https://192.0.2.10', caVolume: 'sedeon_ca', hostAliases: [] });
  });
});

describe('resident loop (claude-cli) — resident runner', () => {
  test('docker: the resident loop does not receive LLM · embedder keys and receives a conversation-transcript volume · other loops are unchanged', async () => {
    const sql = await openTestDb();
    const runs: string[][] = [];
    const runEnvs: Array<Readonly<Record<string, string>>> = [];
    const running = new Set<string>();
    const fakeDocker = async (args: string[], env?: Readonly<Record<string, string>>): Promise<DockerRunResult> => {
      const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[0] === 'run') { runs.push(args); runEnvs.push(env ?? {}); running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
      if (args[0] === 'rm') { running.delete(nameOf('-f')); return { ok: true, stdout: '' }; }
      if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
      return { ok: true, stdout: '' };
    };
    const be = createDockerBackend({
      image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'http://host.docker.internal:8787', mintToken: async () => 'tok', docker: fakeDocker,
      env: { OPENROUTER_API_KEY: 'or-secret', SEDEON_EMBEDDER_API_KEY_ENV: 'OPENROUTER_API_KEY', SEDEON_RESIDENT_PAUSE_AT: '0.8' },
    });
    registerBackend(be);
    try {
      await ensureOrg(sql, ORG);   // the server's first organization — within the scope of the shared credential
      await registerAgent(sql, { agent_id: 'agent:resident1', kind: 'service', org_id: ORG, execution_profile: { harness: 'claude-cli' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:explorer1', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
      for (const id of ['agent:resident1', 'agent:explorer1']) await setAgentStanding(sql, { agent_id: id, standing: true, backend: 'docker', actor: 'op' });
      await superviseStandingAgents(sql, { org_id: ORG });
      const residentRun = runs.find((a) => a.includes('sedeon-resident-runner'))!;
      const envs = residentRun.flatMap((a, i) => (residentRun[i - 1] === '-e' ? [a.split('=')[0]!] : []));
      expect(envs).not.toContain('OPENROUTER_API_KEY');
      expect(envs).not.toContain('SEDEON_EMBEDDER_API_KEY_ENV');
      expect(envs).toEqual(expect.arrayContaining(['SEDEON_AGENT_TOKEN', 'SEDEON_API_URL', 'EXPLORATION_PROFILE', 'SEDEON_RESIDENT_STATE_DIR', 'SEDEON_RESIDENT_PAUSE_AT']));
      expect(residentRun).toContain('sedeon-resident-agent-resident1:/state');
      // the worker of the operator organization gets the operator's key — by name; the value is in the docker command's env, not on its command line
      const expAt = runs.findIndex((a) => a.includes('sedeon-worker'));
      expect(runs[expAt]![runs[expAt]!.indexOf('OPENROUTER_API_KEY') - 1]).toBe('-e');
      expect(runEnvs[expAt]!['OPENROUTER_API_KEY']).toBe('or-secret');
      expect(runs.flat().some((a) => a.includes('or-secret'))).toBe(false);
    } finally { unregisterBackend('docker'); }
  });

  test('child process (process backend): the resident loop env is only the allowed names + SEDEON_RESIDENT_*', async () => {
    const { residentRunnerEnv, isResidentHarness } = await import('../src/execution-backend.ts');
    const env = residentRunnerEnv({ PATH: '/bin', HOME: '/h', SEDEON_AGENT_TOKEN: 't', SEDEON_API_URL: 'u', EXPLORATION_PROFILE: '{}', SEDEON_LLM_API_KEY: 'k',
      SEDEON_DATABASE_URL: 'postgres://x', SEDEON_KEK: 'kek', SEDEON_AUTH_PRIVATE_KEY_PEM: 'pem', OPENROUTER_API_KEY: 'or', SEDEON_RESIDENT_TICK_MS: '500' });
    expect(Object.keys(env).sort()).toEqual(['EXPLORATION_PROFILE', 'HOME', 'PATH', 'SEDEON_AGENT_TOKEN', 'SEDEON_API_URL', 'SEDEON_LLM_API_KEY', 'SEDEON_RESIDENT_TICK_MS']);
    expect(isResidentHarness({ harness: 'claude-cli' })).toBe(true);
    expect(isResidentHarness({ harness: 'meeting-worker' })).toBe(false);
  });
});

describe('resident loop — operator shared credential · transcript host directory', () => {
  test('passed by name only (the value is not on the command line) and only to the resident loop · with a host directory, one slot per resident', async () => {
    const sql = await openTestDb();
    const runs: string[][] = [];
    const running = new Set<string>();
    const fakeDocker = async (args: string[]): Promise<DockerRunResult> => {
      const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[0] === 'run') { runs.push(args); running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
      if (args[0] === 'rm') { running.delete(nameOf('-f')); return { ok: true, stdout: '' }; }
      if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
      return { ok: true, stdout: '' };
    };
    const { mkdtempSync, existsSync: ex } = await import('node:fs');
    const { join: j } = await import('node:path');
    const { tmpdir: td } = await import('node:os');
    const host = mkdtempSync(j(td(), 'resident-state-'));
    const be = createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'http://h:1', mintToken: async () => 'tok', docker: fakeDocker,
      residentEnvNames: ['SEDEON_RESIDENT_RUNTIME_CREDENTIAL'], residentStateHostDir: host });
    registerBackend(be);
    try {
      await ensureOrg(sql, ORG);   // the server's first organization — only that resident receives the shared credential
      await registerAgent(sql, { agent_id: 'agent:resident2', kind: 'service', org_id: ORG, execution_profile: { harness: 'claude-cli' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:explorer2', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
      for (const id of ['agent:resident2', 'agent:explorer2']) await setAgentStanding(sql, { agent_id: id, standing: true, backend: 'docker', actor: 'op' });
      await superviseStandingAgents(sql, { org_id: ORG });
      const residentRun = runs.find((a) => a.includes('sedeon-resident-runner'))!;
      const i = residentRun.indexOf('SEDEON_RESIDENT_RUNTIME_CREDENTIAL');
      expect(residentRun[i - 1]).toBe('-e');                                                       // name only — the value comes from the supervisor env via docker
      expect(residentRun.some((a) => a.startsWith('SEDEON_RESIDENT_RUNTIME_CREDENTIAL='))).toBe(false);
      expect(residentRun).toContain(`${j(host, 'sedeon-resident-agent-resident2')}:/state`);
      expect(ex(j(host, 'sedeon-resident-agent-resident2'))).toBe(true);
      const expRun = runs.find((a) => a.includes('sedeon-worker'))!;
      expect(expRun).not.toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL');
    } finally { unregisterBackend('docker'); }
  });

  test('runner credentials — per resident (value resolved by the supervisor) > operator shared > runtime name · kind: declaration > source · value', async () => {
    const { resolveCredential } = await import('../src/resident-runner/main.ts');
    expect(resolveCredential({ SEDEON_LLM_API_KEY: 'sk-ant-api-1', SEDEON_RESIDENT_RUNTIME_CREDENTIAL: 'sk-ant-oat-2' }, {})).toEqual({ value: 'sk-ant-api-1', kind: 'api_key' });
    expect(resolveCredential({ SEDEON_RESIDENT_RUNTIME_CREDENTIAL: 'sk-ant-oat-2' }, {})).toEqual({ value: 'sk-ant-oat-2', kind: 'oauth' });
    expect(resolveCredential({ SEDEON_RESIDENT_RUNTIME_CREDENTIAL: 'x' }, { credential_kind: 'oauth' })).toEqual({ value: 'x', kind: 'oauth' });
    expect(resolveCredential({ CLAUDE_CODE_OAUTH_TOKEN: 'y' }, {})).toEqual({ value: 'y', kind: 'oauth' });
    expect(resolveCredential({}, {})).toBeNull();
    // The shared credential's kind does not describe the resident's own key, or a key named for its kind.
    expect(resolveCredential({ SEDEON_LLM_API_KEY: 'sk-ant-api-1', SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND: 'oauth' }, {})).toEqual({ value: 'sk-ant-api-1', kind: 'api_key' });
    expect(resolveCredential({ ANTHROPIC_API_KEY: 'k', SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND: 'oauth' }, {})).toEqual({ value: 'k', kind: 'api_key' });
    expect(resolveCredential({ SEDEON_RESIDENT_RUNTIME_CREDENTIAL: 'x', SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND: 'oauth' }, {})).toEqual({ value: 'x', kind: 'oauth' });
  });
});

describe('scope of the operator shared credential — first organization · organization the operator named · own credential', () => {
  const ORG_A = 'org:eb-first', ORG_B = 'org:eb-second';
  const fakeDockerFor = (runs: string[][]) => {
    const running = new Set<string>();
    return async (args: string[]): Promise<DockerRunResult> => {
      const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[0] === 'run') { runs.push(args); running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
      if (args[0] === 'rm') { running.delete(nameOf('-f')); return { ok: true, stdout: '' }; }
      if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
      return { ok: true, stdout: '' };
    };
  };
  const envNamesOf = (run: string[] | undefined): string[] => (run ?? []).flatMap((a, i, all) => (all[i - 1] === '-e' ? [a.split('=')[0]!] : []));
  const runOf = (runs: string[][], id: string): string[] | undefined => runs.find((r) => r.includes(`sedeon-worker-${id.replace(/[^a-zA-Z0-9_.-]/g, '-')}`));
  const RESIDENT_NAMES = ['SEDEON_RESIDENT_RUNTIME_CREDENTIAL', 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND', 'SEDEON_RESIDENT_PAUSE_AT'];

  test('only residents of the first organization receive the shared credential · a resident of another organization without its own credential does not start and leaves a reason', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, ORG_A, ORG_A, 1_000);
    await ensureOrg(sql, ORG_B, ORG_B, 2_000);
    registerSecretResolver({ scheme: 'infisical', async resolve() { return 'own-key-value'; } });
    const runs: string[][] = [];
    // a slot only the supervisor reads does not go to the resident even if it is mixed into the name list
    const be = createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'http://h:1', mintToken: async () => 'tok',
      docker: fakeDockerFor(runs), residentEnvNames: [...RESIDENT_NAMES, 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS', 'SEDEON_RESIDENT_STATE_HOST_DIR', 'SEDEON_RESIDENT_STATE_DIR'] });
    registerBackend(be);
    try {
      await registerAgent(sql, { agent_id: 'agent:a-resident', kind: 'service', org_id: ORG_A, execution_profile: { harness: 'claude-cli' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:a-own', kind: 'service', org_id: ORG_A,
        execution_profile: { harness: 'claude-cli', key_ref: 'infisical:prod/agents/agent-a-own/ANTHROPIC_API_KEY' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:b-resident', kind: 'service', org_id: ORG_B, execution_profile: { harness: 'claude-cli' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:b-own', kind: 'service', org_id: ORG_B,
        execution_profile: { harness: 'claude-cli', key_ref: 'infisical:prod/agents/agent-b-own/ANTHROPIC_API_KEY' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:b-explorer', kind: 'service', org_id: ORG_B, execution_profile: { tools: [] }, created_by: 'op' });
      for (const id of ['agent:a-resident', 'agent:a-own', 'agent:b-resident', 'agent:b-own', 'agent:b-explorer']) await setAgentStanding(sql, { agent_id: id, standing: true, backend: 'docker', actor: 'op' });
      const r = await superviseStandingAgents(sql, {});
      expect([...r.started].sort()).toEqual(['agent:a-own', 'agent:a-resident', 'agent:b-explorer', 'agent:b-own']);
      const why = r.failed.find((f) => f.agent_id === 'agent:b-resident')?.error ?? '';
      expect(why).toContain(`organization '${ORG_B}' is not this server's operator organization`);
      expect(why).toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS');
      expect(runOf(runs, 'agent:b-resident')).toBeUndefined();
      const a = envNamesOf(runOf(runs, 'agent:a-resident'));
      expect(a).toEqual(expect.arrayContaining(RESIDENT_NAMES));
      expect(a).not.toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS');
      expect(a).not.toContain('SEDEON_RESIDENT_STATE_HOST_DIR');
      expect(a.filter((n) => n === 'SEDEON_RESIDENT_STATE_DIR')).toHaveLength(1);
      const aOwn = envNamesOf(runOf(runs, 'agent:a-own'));                                     // even in the first organization, a resident with its own credential is not given the shared one
      expect(aOwn).toContain('SEDEON_LLM_API_KEY');
      expect(aOwn).not.toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL');
      expect(aOwn).not.toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND');
      const own = envNamesOf(runOf(runs, 'agent:b-own'));
      expect(own).toEqual(expect.arrayContaining(['SEDEON_LLM_API_KEY', 'SEDEON_RESIDENT_PAUSE_AT']));
      expect(own).not.toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL');
      expect(own).not.toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND');
      expect(envNamesOf(runOf(runs, 'agent:b-explorer'))).not.toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL');
      // same on the next round — a refused resident keeps leaving a reason, and one already started is not started again
      const again = await superviseStandingAgents(sql, {});
      expect(again.started).toEqual([]);
      expect(again.failed.map((f) => f.agent_id)).toEqual(['agent:b-resident']);
    } finally { unregisterBackend('docker'); unregisterSecretResolver('infisical'); }
  });

  test('residents of an organization the operator named also receive it · with no organization there is no first organization either', async () => {
    const sql = await openTestDb();
    expect((await sharedCredentialScope(sql, {})).operator).toBeNull();
    await ensureOrg(sql, ORG_A, ORG_A, 1_000);
    await ensureOrg(sql, ORG_B, ORG_B, 2_000);
    const scope = await sharedCredentialScope(sql, { SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS: ` ${ORG_B} , ,${ORG_B}` });
    expect(scope).toMatchObject({ operator: ORG_A, operatorFrom: 'first_org', named: [ORG_B] });
    expect([...scope.orgs].sort()).toEqual([ORG_A, ORG_B]);
    // If a platform organization setting exists, it is the operator organization (the same slot as the organization that handles server-level extensions) — the first organization does not receive it automatically
    const pinned = await sharedCredentialScope(sql, { SEDEON_PLATFORM_ORG: ` ${ORG_B} ` });
    expect(pinned).toMatchObject({ operator: ORG_B, operatorFrom: 'SEDEON_PLATFORM_ORG', named: [] });
    expect([...pinned.orgs]).toEqual([ORG_B]);
    const runs: string[][] = [];
    registerBackend(createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'http://h:1', mintToken: async () => 'tok',
      docker: fakeDockerFor(runs), residentEnvNames: RESIDENT_NAMES }));
    try {
      await registerAgent(sql, { agent_id: 'agent:b-resident', kind: 'service', org_id: ORG_B, execution_profile: { harness: 'claude-cli' }, created_by: 'op' });
      await setAgentStanding(sql, { agent_id: 'agent:b-resident', standing: true, backend: 'docker', actor: 'op' });
      const r = await superviseStandingAgents(sql, { sharedCredential: scope });
      expect(r.started).toEqual(['agent:b-resident']);
      expect(envNamesOf(runOf(runs, 'agent:b-resident'))).toEqual(expect.arrayContaining(RESIDENT_NAMES));
      // If the operator removes that organization from the list, a running resident comes down on the next round and a reason is left (it does not keep running holding the shared credential)
      const narrowed = await sharedCredentialScope(sql, {});
      const after = await superviseStandingAgents(sql, { sharedCredential: narrowed });
      expect(after.stopped).toEqual(['agent:b-resident']);
      expect(after.failed.map((f) => f.agent_id)).toEqual(['agent:b-resident']);
    } finally { unregisterBackend('docker'); }
  });

  test('names passed to a resident — drop slots only the supervisor reads · shared credential only when allowed · own credential only as a vault reference', () => {
    expect(residentEnvNamesFromEnv({ SEDEON_RESIDENT_PAUSE_AT: '0.8', SEDEON_RESIDENT_RUNTIME_CREDENTIAL: 'x', SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND: 'oauth',
      SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS: 'org:b', SEDEON_RESIDENT_STATE_DIR: '/s', SEDEON_RESIDENT_STATE_HOST_DIR: '/h', OTHER: '1' }).sort())
      .toEqual(['SEDEON_RESIDENT_PAUSE_AT', 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL', 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND']);
    const full = { PATH: '/bin', SEDEON_RESIDENT_TICK_MS: '5', SEDEON_RESIDENT_RUNTIME_CREDENTIAL: 'x', SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND: 'oauth', SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS: 'org:b' };
    expect(Object.keys(residentRunnerEnv(full)).sort()).toEqual(['PATH', 'SEDEON_RESIDENT_TICK_MS']);
    expect(Object.keys(residentRunnerEnv(full, { sharedCredential: true })).sort())
      .toEqual(['PATH', 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL', 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND', 'SEDEON_RESIDENT_TICK_MS']);
    expect(ownResidentCredential({ key_ref: 'infisical:prod/agents/a/K' })).toBe(true);
    expect(ownResidentCredential({ key_ref: 'ANTHROPIC_API_KEY' })).toBe(false);   // env references are not resolved by the supervisor on its behalf
    expect(ownResidentCredential({ key_ref: 'file:/run/k' })).toBe(false);
    expect(ownResidentCredential(null)).toBe(false);
    const none = { orgs: new Set<string>(), operator: null, operatorFrom: null, named: [] };
    expect(sharedCredentialRefusal({ org_id: 'org:z', execution_profile: { tools: [] } }, none)).toBeNull();
    expect(sharedCredentialRefusal({ org_id: 'org:z', execution_profile: { harness: 'claude-cli', key_ref: 'infisical:prod/agents/z/K' } }, none)).toBeNull();
    expect(sharedCredentialRefusal({ org_id: 'org:z', execution_profile: { harness: 'claude-cli' } }, none)).toContain("organization 'org:z'");
  });
});

describe('taking down the resident loop — a stop with grace', () => {
  test('token replacement is docker stop -t <runner safe-shutdown cap + margin> → rm → start anew · not a forced kill (rm -f alone) · other loops use the docker default of 10 s', async () => {
    const sql = await openTestDb();
    const cmds: string[][] = [];
    const running = new Set<string>();
    const fakeDocker = async (args: string[]): Promise<DockerRunResult> => {
      cmds.push(args);
      const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[0] === 'run') { running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
      if (args[0] === 'stop' || args[0] === 'rm') { running.delete(args[args.length - 1] ?? ''); return { ok: true, stdout: '' }; }
      if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
      return { ok: true, stdout: '' };
    };
    const be = createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' }, apiUrl: 'http://host.docker.internal:8787', mintToken: async () => 'tok', docker: fakeDocker });
    registerBackend(be);
    try {
      await ensureOrg(sql, ORG);
      await registerAgent(sql, { agent_id: 'agent:resident3', kind: 'service', org_id: ORG, execution_profile: { harness: 'claude-cli' }, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:explorer3', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
      for (const id of ['agent:resident3', 'agent:explorer3']) await setAgentStanding(sql, { agent_id: id, standing: true, backend: 'docker', actor: 'op' });
      await superviseStandingAgents(sql, { org_id: ORG });
      cmds.length = 0;
      const r = await superviseStandingAgents(sql, { org_id: ORG, tokenExpiresAt: () => now() + 60_000 });
      expect([...r.rotated].sort()).toEqual(['agent:explorer3', 'agent:resident3']);
      const resident = 'sedeon-worker-agent-resident3', other = 'sedeon-worker-agent-explorer3';
      const at = (pred: (c: string[]) => boolean): number => cmds.findIndex(pred);
      const stopAt = at((c) => c[0] === 'stop' && c[c.length - 1] === resident);
      expect(cmds[stopAt]).toEqual(['stop', '-t', String(RESIDENT_STOP_GRACE_SEC), resident]);
      expect(RESIDENT_STOP_GRACE_SEC).toBeGreaterThan((SHUTDOWN_SETTLE_MS + SHUTDOWN_EXIT_MS) / 1000);   // time for the runner's safe shutdown (abort request · closing input · releasing the hold) to finish
      expect(at((c) => c[0] === 'rm' && c[c.length - 1] === resident)).toBeGreaterThan(stopAt);
      expect(at((c) => c[0] === 'run' && c.includes(resident))).toBeGreaterThan(stopAt);
      expect(cmds.find((c) => c[0] === 'stop' && c[c.length - 1] === other)).toEqual(['stop', '-t', '10', other]);
    } finally { unregisterBackend('docker'); }
  });
});
