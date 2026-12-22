import { test, expect, describe, afterAll } from 'bun:test';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { registerAgent } from '../src/principals.ts';
import { residentBackendRefusal, setAgentStanding, superviseStandingAgents, createProcessBackend, registerBackend, unregisterBackend, type StandingAgent } from '../src/execution-backend.ts';
import { directMcpGuard, unverifiedSub } from '../src/mcp-direct-guard.ts';
import { inContainer, residentHostGuard } from '../src/resident-runner/host-guard.ts';
import { pauseFromEnv } from '../src/resident-runner/main.ts';

const ROOT = join(import.meta.dir, '..');
const ORG = 'org:residentguard';
const RESIDENT = { harness: 'claude-cli', tools: [] };
afterAll(async () => { await closeTestDb(); });

const fakeJwt = (sub: string): string => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.x`;

describe('refusal of dangerous resident configurations', () => {
  test('resident runtime is docker (and external) only · irrelevant for a non-resident', () => {
    expect(residentBackendRefusal(RESIDENT, 'docker')).toBeNull();
    expect(residentBackendRefusal(RESIDENT, 'external')).toBeNull();
    expect(residentBackendRefusal(RESIDENT, 'k8s')).toContain('runs only on the docker backend');
    expect(residentBackendRefusal(RESIDENT, 'process')).toContain('without a container');
    expect(residentBackendRefusal({ tools: [] }, 'k8s')).toBeNull();
  });

  test('a standing declaration refuses k8s and sedeon residents · docker is accepted', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:resident-a', kind: 'service', org_id: ORG, execution_profile: RESIDENT, created_by: 'op' });
    await expect(setAgentStanding(sql, { agent_id: 'agent:resident-a', standing: true, backend: 'k8s', actor: 'op' })).rejects.toThrow(/runs only on the docker backend/);
    await expect(setAgentStanding(sql, { agent_id: 'agent:resident-a', standing: true, backend: 'process', actor: 'op' })).rejects.toThrow(/without a container/);
    expect((await sql<Array<{ standing: boolean }>>`SELECT standing FROM agents WHERE agent_id = 'agent:resident-a'`)[0]!.standing).toBe(false);
    expect(await setAgentStanding(sql, { agent_id: 'agent:resident-a', standing: true, backend: 'docker', actor: 'op' })).toBe(true);
  });

  test('a standing declaration without a backend — a resident gets docker · a non-resident service keeps the old default (child process) · external stays external', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:resident-c', kind: 'service', org_id: ORG, execution_profile: RESIDENT, created_by: 'op' });
    await registerAgent(sql, { agent_id: 'agent:worker-c', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
    await registerAgent(sql, { agent_id: 'agent:ext-resident-c', kind: 'external', org_id: ORG, execution_profile: RESIDENT, created_by: 'op' });
    for (const id of ['agent:resident-c', 'agent:worker-c', 'agent:ext-resident-c']) expect(await setAgentStanding(sql, { agent_id: id, standing: true, actor: 'op' })).toBe(true);
    const rows = await sql<Array<{ agent_id: string; backend: string }>>`SELECT agent_id, backend FROM agents WHERE agent_id = ANY(${['agent:resident-c', 'agent:worker-c', 'agent:ext-resident-c']}) ORDER BY agent_id`;
    expect(Object.fromEntries(rows.map((r) => [r.agent_id, r.backend]))).toEqual({ 'agent:resident-c': 'docker', 'agent:worker-c': 'process', 'agent:ext-resident-c': 'external' });
  });

  test('supervision refuses — a row entered before the declaration is not started either, and the reason is recorded', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:resident-b', kind: 'service', org_id: ORG, execution_profile: RESIDENT, created_by: 'op' });
    await sql`UPDATE agents SET standing = TRUE, backend = 'process' WHERE agent_id = 'agent:resident-b'`;
    let spawned = 0;
    const be = createProcessBackend((_a: StandingAgent) => { spawned++; return { pid: 1, kill: () => {}, alive: () => true }; });
    registerBackend(be);
    try {
      const r = await superviseStandingAgents(sql, { org_id: ORG });
      expect(r.started).not.toContain('agent:resident-b');
      expect(r.failed.find((f) => f.agent_id === 'agent:resident-b')?.error).toContain('runs only on the docker backend');
      expect(spawned).toBe(0);
    } finally { unregisterBackend('process'); }
  });

  test('direct MCP — refused for a resident principal · warned with the flag · humans and no token only warn', () => {
    expect(unverifiedSub(fakeJwt('agent:builder-1'))).toBe('agent:builder-1');
    expect(unverifiedSub('not-a-jwt')).toBeNull();
    expect(directMcpGuard(fakeJwt('agent:builder-1'), false)).toMatchObject({ refuse: true });
    expect(directMcpGuard(fakeJwt('agent:builder-1'), false).message).toContain('SEDEON_API_URL');
    expect(directMcpGuard(fakeJwt('agent:builder-1'), true)).toMatchObject({ refuse: false, warn: true });
    expect(directMcpGuard(fakeJwt('user:owner'), false)).toMatchObject({ refuse: false, warn: true });
    expect(directMcpGuard(fakeJwt('mcp-local'), false)).toMatchObject({ refuse: false, warn: true });
    expect(directMcpGuard(null, false)).toMatchObject({ refuse: false, warn: true });
  });

  test('the real entry point — resident token + no server address exits 2 before opening the DB', () => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, SEDEON_AGENT_TOKEN: fakeJwt('agent:builder-1'),
      SEDEON_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/nowhere' };
    delete env['SEDEON_API_URL'];
    const t0 = Date.now();
    const p = Bun.spawnSync(['bun', 'run', 'src/cli.ts', 'mcp'], { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    expect(p.exitCode).toBe(2);
    expect(p.stderr.toString()).toContain('must not hold database credentials');
    expect(p.stdout.toString()).toBe('');
    expect(Date.now() - t0).toBeLessThan(20_000);
  });

  test('container detection · runner detection', () => {
    const probe = (files: string[], cgroup = '0::/') => ({ exists: (p: string) => files.includes(p), read: (p: string) => { if (p === '/proc/1/cgroup') return cgroup; throw new Error('nope'); } });
    expect(inContainer(probe(['/.dockerenv']), {})).toBe(true);
    expect(inContainer(probe(['/run/.containerenv']), {})).toBe(true);
    expect(inContainer(probe([], '12:pids:/kubepods/besteffort/pod1'), {})).toBe(true);
    expect(inContainer(probe([]), { container: 'podman' })).toBe(true);
    expect(inContainer(probe([]), {})).toBe(false);
    expect(residentHostGuard({ allowHost: false, container: true })).toMatchObject({ refuse: false, warn: false });
    expect(residentHostGuard({ allowHost: false, container: false })).toMatchObject({ refuse: true });
    expect(residentHostGuard({ allowHost: true, container: false })).toMatchObject({ refuse: false, warn: true });
  });

  test.skipIf(inContainer())('the real entry point `resident run` — on a host exits 2 before reaching the server', () => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, SEDEON_AGENT_TOKEN: fakeJwt('agent:builder-1'), SEDEON_API_URL: 'http://127.0.0.1:1' };
    const p = Bun.spawnSync(['bun', 'run', 'src/cli.ts', 'resident', 'run'], { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    expect(p.exitCode).toBe(2);
    expect(p.stderr.toString()).toContain('outside a container');
    expect(p.stderr.toString()).not.toContain('GET /api/me failed');
  });

  test('usage pause — default 0.80 · off turns it off · the value that wakes it again', () => {
    expect(pauseFromEnv({})).toEqual({ pauseAtUtilization: 0.8, resumeAtUtilization: 0.5 });
    expect(pauseFromEnv({ SEDEON_RESIDENT_PAUSE_AT: 'off' })).toBeNull();
    expect(pauseFromEnv({ SEDEON_RESIDENT_PAUSE_AT: '0.9', SEDEON_RESIDENT_RESUME_AT: '0.6' })).toEqual({ pauseAtUtilization: 0.9, resumeAtUtilization: 0.6 });
    expect(pauseFromEnv({ SEDEON_RESIDENT_PAUSE_AT: '0.7' })).toEqual({ pauseAtUtilization: 0.7, resumeAtUtilization: expect.closeTo(0.4, 5) });
  });
});
