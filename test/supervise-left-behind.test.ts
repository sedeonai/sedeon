import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { registerAgent } from '../src/principals.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import {
  createDockerBackend, registerBackend, unregisterBackend, superviseStandingAgents, setAgentStanding, runtimeName, type DockerRunResult,
} from '../src/execution-backend.ts';

// A worker container that an earlier supervisor process started is running, but this process holds neither its token's expiry nor its place in
// the managed set. The supervisor starts it again once — with a token it holds and rotates, after the refusals it applies at start.

const ORG = 'org:left-behind';
const AGENT = 'agent:left-behind';
const NAME = 'sedeon-worker-' + runtimeName(AGENT);

afterAll(async () => { await closeTestDb(); });

describe('supervisor started again', () => {
  test('a running worker it did not start is started again once, then left alone', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, ORG, ORG);
    await registerAgent(sql, { agent_id: AGENT, kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
    await addOrgMember(sql, ORG, AGENT);
    await setAgentStanding(sql, { agent_id: AGENT, standing: true, backend: 'docker', actor: 'op' });

    const running = new Set<string>([NAME]);   // left running by the earlier process
    const calls: string[] = [];
    const fakeDocker = async (args: string[]): Promise<DockerRunResult> => {
      const nameOf = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[0] !== 'inspect') calls.push(args[0]!);
      if (args[0] === 'run') { running.add(nameOf('--name')); return { ok: true, stdout: 'cid\n' }; }
      if (args[0] === 'rm') { running.delete(nameOf('-f')); return { ok: true, stdout: '' }; }
      if (args[0] === 'inspect') { const n = args[args.length - 1] ?? ''; return { ok: running.has(n), stdout: running.has(n) ? 'true\n' : '' }; }
      return { ok: true, stdout: '' };
    };
    let minted = 0;
    const be = createDockerBackend({ image: 'sedeon-worker', apiUrl: 'http://host.docker.internal:8787', mintToken: async () => `tok-${++minted}`, docker: fakeDocker });
    registerBackend(be);
    try {
      const far = Date.now() + 86_400_000;
      const first = await superviseStandingAgents(sql, { org_id: ORG, tokenExpiresAt: () => far });
      expect(first).toMatchObject({ started: [], rotated: [AGENT], stopped: [], failed: [] });
      expect(calls).toEqual(['stop', 'rm', 'rm', 'run']);   // stop with grace, remove, the start's own leftover removal, run
      expect(minted).toBe(1);
      expect(be.managed()).toEqual([AGENT]);

      calls.length = 0;
      const second = await superviseStandingAgents(sql, { org_id: ORG, tokenExpiresAt: () => far });
      expect(second).toMatchObject({ started: [], rotated: [], stopped: [], failed: [] });
      expect(calls).toEqual([]);
      expect(minted).toBe(1);
    } finally {
      unregisterBackend('docker');
    }
  });
});
