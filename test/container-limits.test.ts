import { test, expect, describe, afterAll } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { registerAgent } from '../src/principals.ts';
import { generateTestKeyPair } from '../src/auth.ts';
import {
  createDockerBackend, containerLimitsFromEnv, containerLimitArgs, DEFAULT_CONTAINER_LIMITS, setAgentStanding,
  type DockerRunResult, type StandingAgent,
} from '../src/execution-backend.ts';

// Every container the supervisor starts has limits, so a resident that a text talks into a fork bomb, a memory leak or a
// busy loop stops at its own container instead of taking down the database and the server that every organization uses.

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:limits';
const agent = (agent_id: string, execution_profile: Record<string, unknown>): StandingAgent =>
  ({ agent_id, org_id: ORG, kind: 'service', backend: 'docker', standing: true, last_seen_at: null, execution_profile });
/** The value after a docker run option, if the option comes before the image (the last argument). */
const optionOf = (run: readonly string[], flag: string): string | undefined => {
  const i = run.indexOf(flag);
  return i > 0 && i + 1 < run.length - 1 ? run[i + 1] : undefined;
};

describe('container limits', () => {
  test('every container the supervisor starts — resident or not — gets memory without swap, CPUs, processes and no privileges', async () => {
    const runs: string[][] = [];
    const docker = async (args: string[]): Promise<DockerRunResult> => { if (args[0] === 'run') runs.push(args); return { ok: true, stdout: '' }; };
    const be = createDockerBackend({ image: 'sedeon-worker', images: { 'claude-cli': 'sedeon-resident-runner' },
      apiUrl: 'http://host.docker.internal:8787', mintToken: async () => 'tok', docker });
    await be.start(agent('agent:lim-resident', { harness: 'claude-cli' }));
    await be.start(agent('agent:lim-worker', { tools: [] }));
    expect(runs.map((r) => r[r.length - 1])).toEqual(['sedeon-resident-runner', 'sedeon-worker']);
    for (const r of runs) {
      expect(optionOf(r, '--memory')).toBe('4g');
      expect(optionOf(r, '--memory-swap')).toBe('4g');
      expect(optionOf(r, '--cpu-period')).toBe('100000');
      expect(optionOf(r, '--cpu-quota')).toBe('200000');
      expect(optionOf(r, '--pids-limit')).toBe('1024');
      expect(optionOf(r, '--cap-drop')).toBe('ALL');
      expect(optionOf(r, '--security-opt')).toBe('no-new-privileges');
      // docker refuses --cpus above the host's CPU count, so a small host would fail every container.
      expect(r).not.toContain('--cpus');
    }
  });

  test('settings: unset or empty keeps the default, a limit takes docker\'s own syntax, off lifts it', () => {
    expect(containerLimitsFromEnv({})).toEqual({ memory: '4g', cpus: 2, pids: 1024, dropPrivileges: true });
    expect(containerLimitsFromEnv({ SEDEON_WORKER_MEMORY: '', SEDEON_WORKER_CPUS: ' ', SEDEON_WORKER_PIDS_LIMIT: '', SEDEON_WORKER_DROP_PRIVILEGES: '' }))
      .toEqual({ ...DEFAULT_CONTAINER_LIMITS });
    const custom = containerLimitsFromEnv({ SEDEON_WORKER_MEMORY: '512 MiB', SEDEON_WORKER_CPUS: '1.5', SEDEON_WORKER_PIDS_LIMIT: '4096', SEDEON_WORKER_DROP_PRIVILEGES: 'on' });
    expect(custom).toEqual({ memory: '512MiB', cpus: 1.5, pids: 4096, dropPrivileges: true });
    expect(containerLimitArgs(custom)).toEqual(['--memory', '512MiB', '--memory-swap', '512MiB', '--cpu-period', '100000', '--cpu-quota', '150000',
      '--pids-limit', '4096', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']);
    const lifted = containerLimitsFromEnv({ SEDEON_WORKER_MEMORY: 'off', SEDEON_WORKER_CPUS: 'OFF', SEDEON_WORKER_PIDS_LIMIT: 'off', SEDEON_WORKER_DROP_PRIVILEGES: 'Off' });
    expect(lifted).toEqual({ memory: null, cpus: null, pids: null, dropPrivileges: false });
    expect(containerLimitArgs(lifted)).toEqual([]);
    expect(containerLimitArgs(containerLimitsFromEnv({ SEDEON_WORKER_CPUS: '0.01' }))).toContain('1000');
  });

  test.each([
    ['SEDEON_WORKER_MEMORY', 'lots'], ['SEDEON_WORKER_MEMORY', '4x'], ['SEDEON_WORKER_MEMORY', '-1'], ['SEDEON_WORKER_MEMORY', '1k'],
    ['SEDEON_WORKER_CPUS', 'two'], ['SEDEON_WORKER_CPUS', '0'], ['SEDEON_WORKER_CPUS', '0.001'], ['SEDEON_WORKER_CPUS', '-2'],
    ['SEDEON_WORKER_PIDS_LIMIT', '0'], ['SEDEON_WORKER_PIDS_LIMIT', '-1'], ['SEDEON_WORKER_PIDS_LIMIT', '1.5'],
    ['SEDEON_WORKER_DROP_PRIVILEGES', 'no'],
  ])('a value docker would refuse is refused by name: %s=%s', (name, value) => {
    expect(() => containerLimitsFromEnv({ [name]: value })).toThrow(name);
  });

  test('the supervisor passes the configured limits to docker, and stops at its start on a value docker would refuse', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:lim-cli', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
    await setAgentStanding(sql, { agent_id: 'agent:lim-cli', standing: true, backend: 'docker', actor: 'op' });
    const dir = mkdtempSync(join(tmpdir(), 'sedeon-limits-'));
    const log = join(dir, 'docker.log');
    // A docker that records its arguments: every container starts and stays running.
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\necho '--end--' >> '${log}'\n`
      + `case "$1" in run) echo cid ;; inspect) echo true ;; esac\nexit 0\n`);
    chmodSync(join(dir, 'docker'), 0o755);
    const kp = await generateTestKeyPair();
    const started: Array<{ kill(): void }> = [];
    const supervisor = (extra: Record<string, string>) => {
      const env: Record<string, string | undefined> = { ...process.env, PATH: `${dir}:${process.env['PATH'] ?? ''}`,
        SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem, ...extra };
      for (const k of ['SEDEON_RESIDENT_RUNTIME_CREDENTIAL', 'SEDEON_HARNESS_IMAGES']) delete env[k];
      const p = Bun.spawn(['bun', 'run', 'src/cli.ts', 'run-workers', '--interval', '1'], { cwd: process.cwd(), env, stdout: 'pipe', stderr: 'pipe' });
      started.push(p);
      return p;
    };
    const dockerRuns = (): string[][] => !existsSync(log) ? [] : readFileSync(log, 'utf8').split('--end--\n')
      .map((c) => c.split('\n').filter(Boolean)).filter((c) => c[0] === 'run');
    try {
      const refused = supervisor({ SEDEON_WORKER_MEMORY: 'lots' });
      // A supervisor that went on would never exit — end it after a while, so the test fails instead of waiting.
      const giveUp = setTimeout(() => refused.kill(), 15_000);
      const refusedErr = await new Response(refused.stderr).text();
      const refusedCode = await refused.exited;
      clearTimeout(giveUp);
      expect(refusedCode).toBe(2);
      expect(refusedErr).toContain('SEDEON_WORKER_MEMORY: "lots"');
      expect(existsSync(log)).toBe(false);   // nothing started

      const p = supervisor({ SEDEON_WORKER_MEMORY: '3g', SEDEON_WORKER_CPUS: '0.5', SEDEON_WORKER_PIDS_LIMIT: '300', SEDEON_WORKER_DROP_PRIVILEGES: 'off' });
      const stderr = new Response(p.stderr).text();
      for (let i = 0; i < 200 && dockerRuns().length === 0; i++) await Bun.sleep(100);
      p.kill();
      await p.exited;
      const runs = dockerRuns();
      expect(runs.length, await stderr).toBeGreaterThanOrEqual(1);
      const run = runs[0]!;
      expect(run[run.length - 1]).toBe('sedeon-worker');
      expect(optionOf(run, '--memory')).toBe('3g');
      expect(optionOf(run, '--memory-swap')).toBe('3g');
      expect(optionOf(run, '--cpu-quota')).toBe('50000');
      expect(optionOf(run, '--pids-limit')).toBe('300');
      expect(run).not.toContain('--cap-drop');
      expect(run).not.toContain('--security-opt');
      expect(await stderr).toContain('docker containers: memory 3g without swap · 0.5 CPUs · 300 processes · docker\'s default capabilities');
    } finally {
      for (const p of started) p.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
