import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { registerAgent, getAgent } from '../src/principals.ts';
import { resolveHarnessExecutable, DEFAULT_HARNESS } from '../src/execution-backend.ts';
import { proposeObjective, getObjectives } from '../src/okr.ts';
import { getPlanningReviews } from '../src/planning.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const STEWARD_PROFILE = {
  harness: 'planning-steward', caps: ['planning:review', 'memory:read'],
  provider: 'openrouter', model: 'openai/gpt-4o-mini',
};
const HARNESS_MAP: Record<string, string> = { [DEFAULT_HARNESS]: 'examples/exploration-worker.ts', 'planning-steward': 'examples/planning-steward.ts' };
const DEFAULT_WORKER_CAPS = ['exploration:respond', 'memory:read', 'task:claim', 'planning:propose'];
const mintCaps = (profile: Record<string, unknown> | null): string[] => {
  const pc = profile?.['caps'];
  return Array.isArray(pc) && pc.every(c => typeof c === 'string') && pc.length > 0 ? pc as string[] : DEFAULT_WORKER_CAPS;
};

describe('Planning Steward real deployment path e2e', () => {
  test('registry → harness resolve → mint (profile.caps=planning:review, no okr:write)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:steward-e2e-mint';
    await seedOrg(sql, ORG, ['agent:planning-steward']);
    await registerAgent(sql, { agent_id: 'agent:planning-steward', kind: 'service', display_name: 'Planning Steward', execution_profile: STEWARD_PROFILE, org_id: ORG, created_by: 'system:seed' });
    const agent = await getAgent(sql, 'agent:planning-steward');

    expect(resolveHarnessExecutable(agent!.execution_profile, HARNESS_MAP)).toBe('examples/planning-steward.ts');

    // mint follows profile.caps and has no okr:write — the Steward cannot endorse (guaranteed by capability).
    const caps = mintCaps(agent!.execution_profile);
    expect(caps).toContain('planning:review');
    expect(caps).not.toContain('okr:write');
    expect(caps).not.toContain('planning:propose');

    const { privateKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:planning-steward', caps, org: ORG, privateKey })).token;
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64').toString()) as { caps: string[] };
    expect(payload.caps).toEqual(['planning:review', 'memory:read']);
  });

  test('the real worker (planning-steward.ts) reviews a proposal over REST with the minted token', async () => {
    const sql = await openTestDb();
    const ORG = 'org:steward-e2e-run';
    await seedOrg(sql, ORG, ['agent:planning-steward']);
    await registerAgent(sql, { agent_id: 'agent:planning-steward', kind: 'service', display_name: 'Planning Steward', execution_profile: STEWARD_PROFILE, org_id: ORG, created_by: 'system:seed' });
    const agent = await getAgent(sql, 'agent:planning-steward');
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '조사 작업 실행' });

    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const token = (await issueToken(sql, { sub: 'agent:planning-steward', caps: mintCaps(agent!.execution_profile), org: ORG, privateKey })).token;
      const proc = Bun.spawn(['bun', resolveHarnessExecutable(agent!.execution_profile, HARNESS_MAP)], {
        env: { ...process.env, SEDEON_API_URL: base, SEDEON_AGENT_TOKEN: token, SEDEON_STEWARD_ONCE: '1', SEDEON_STEWARD_LLM: 'stub', EXPLORATION_PROFILE: JSON.stringify(agent!.execution_profile) },
        stdout: 'pipe', stderr: 'pipe',
      });
      await proc.exited;

      const reviews = await getPlanningReviews(sql, { org_id: ORG, target_id: objId });
      expect(reviews.length).toBe(1);
      expect(reviews[0]!.author).toBe('agent:planning-steward');
      expect((await getObjectives(sql, ORG, { activeOnly: false })).find(o => o.id === objId)?.status).toBe('proposed');
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
