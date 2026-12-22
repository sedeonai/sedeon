import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { proposeObjective, setObjective, getObjectives } from '../src/okr.ts';
import { getOrCreateAuthorityRoot, endorseObjective } from '../src/org-node.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('Planning Governance Slice 1 — propose → endorse → active', () => {
  test('propose = status=proposed, not shown in preamble/active list', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-propose';
    await seedOrg(sql, ORG, ['a']);
    const r = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '탐색 커버리지 확대', proposed_by: 'agent:a' });
    expect(r.created).toBe(true);
    expect(r.status).toBe('proposed');
    const active = await getObjectives(sql, ORG, { activeOnly: true });
    expect(active.find(o => o.objective_ref === 'O1')).toBeUndefined();
    const all = await getObjectives(sql, ORG, { activeOnly: false });
    const o1 = all.find(o => o.objective_ref === 'O1');
    expect(o1?.status).toBe('proposed');
  });

  test('endorse(Authority) = proposed → active', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-endorse';
    await seedOrg(sql, ORG, ['a']);
    const r = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '수렴 회의 품질', proposed_by: 'agent:a' });
    const root = await getOrCreateAuthorityRoot(sql, ORG, { label: ORG });
    await endorseObjective(sql, root, r.id);
    const active = await getObjectives(sql, ORG, { activeOnly: true });
    expect(active.find(o => o.objective_ref === 'O1')?.status).toBe('active');
  });

  test('endorsing an already active objective is a no-op (zero regression), re-propose does not downgrade', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-noop';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '직접 생성' });
    const root = await getOrCreateAuthorityRoot(sql, ORG, { label: ORG });
    const objId = (await getObjectives(sql, ORG, { activeOnly: false })).find(o => o.objective_ref === 'O1')!.id;
    await endorseObjective(sql, root, objId);
    expect((await getObjectives(sql, ORG, { activeOnly: true })).find(o => o.objective_ref === 'O1')?.status).toBe('active');
    const re = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '재제안' });
    expect(re.created).toBe(false);
    expect(re.status).toBe('active');
  });

  test('REST capability gating — passes with planning:propose, 403 without', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-rest';
    await seedOrg(sql, ORG, ['a']);
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';   // Without it the server runs in dev mode (anonymous = admin:*) and the capability check is meaningless.
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const proposer = (await issueToken(sql, { sub: 'agent:proposer', caps: ['planning:propose'], org: ORG, privateKey })).token;
      const reader = (await issueToken(sql, { sub: 'agent:reader', caps: ['memory:read'], org: ORG, privateKey })).token;

      const forbidden = await fetch(`${base}/api/planning/objectives/propose`, {
        method: 'POST', headers: { authorization: `Bearer ${reader}`, 'content-type': 'application/json' },
        body: JSON.stringify({ objective_ref: 'O9', title: 'x' }),
      });
      expect(forbidden.status).toBe(403);

      const ok = await fetch(`${base}/api/planning/objectives/propose`, {
        method: 'POST', headers: { authorization: `Bearer ${proposer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ objective_ref: 'O9', title: '자율 제안 목표' }),
      });
      expect(ok.status).toBe(200);
      const body = await ok.json() as { status: string; created: boolean };
      expect(body.status).toBe('proposed');
      expect(body.created).toBe(true);

      const all = await getObjectives(sql, ORG, { activeOnly: false });
      expect(all.find(o => o.objective_ref === 'O9')?.status).toBe('proposed');
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });

  test('rejection → re-proposal with the same objective_ref = back to proposed + round incremented + reviews kept', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-repropose';
    await seedOrg(sql, ORG, ['a']);
    const { submitPlanningReview, getObjectiveProposals } = await import('../src/planning.ts');
    const { setObjectiveStatus } = await import('../src/okr.ts');

    const first = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '최초 제안', proposed_by: 'agent:a' });
    expect(first.revision).toBe(0);
    await submitPlanningReview(sql, { org_id: ORG, target_id: first.id, author: 'agent:steward',
      severity: 'warn', sections: [{ kind: 'missing_kr', note: 'KR을 붙여 다시 내라' }] });
    await setObjectiveStatus(sql, ORG, 'O1', 'rejected', undefined, { reason: 'KR이 없다', actor: 'user:owner' });
    expect((await getObjectiveProposals(sql, ORG)).find(p => p.objective_ref === 'O1')!.reject_reason).toBe('KR이 없다');

    const again = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '지적 반영한 제안', proposed_by: 'agent:a' });
    expect(again.id).toBe(first.id);
    expect(again.status).toBe('proposed');
    expect(again.revised).toBe(true);
    expect(again.revision).toBe(1);
    expect(again.previous_status).toBe('rejected');
    expect(again.previous_title).toBe('최초 제안');

    const props = await getObjectiveProposals(sql, ORG);
    const o1 = props.find(p => p.objective_ref === 'O1')!;
    expect(o1.title).toBe('지적 반영한 제안');
    expect(o1.revision).toBe(1);
    expect(o1.reviews.length).toBe(1);
    expect(o1.revisions.length).toBe(1);
    expect(o1.revisions[0]!.revision).toBe(0);
    expect(o1.revisions[0]!.title).toBe('최초 제안');
    expect(o1.revisions[0]!.status).toBe('rejected');
    expect(o1.reject_reason).toBeNull();
    const { decidePlanningGov } = await import('../src/planning.ts');
    expect(decidePlanningGov({ latestSeverity: 'warn', latestReviewedAt: o1.reviews[0]!.created_at,
      objectiveUpdatedAt: o1.updated_at }).needsReview).toBe(true);
  });

  test('returning twice stacks history per round, and each version carries its reason at the time', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-rounds';
    await seedOrg(sql, ORG, ['a']);
    const { setObjectiveStatus } = await import('../src/okr.ts');
    const { getObjectiveProposals } = await import('../src/planning.ts');
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'v0', proposed_by: 'agent:a' });
    await setObjectiveStatus(sql, ORG, 'O1', 'rejected', undefined, { reason: '사유A', actor: 'user:owner' });
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'v1', proposed_by: 'agent:a' });
    await setObjectiveStatus(sql, ORG, 'O1', 'rejected', undefined, { reason: '사유B', actor: 'user:owner' });
    const r2 = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'v2', proposed_by: 'agent:a' });
    expect(r2.revision).toBe(2);
    const o1 = (await getObjectiveProposals(sql, ORG)).find(p => p.objective_ref === 'O1')!;
    expect(o1.revisions.map(v => [v.revision, v.title, v.reject_reason])).toEqual([
      [0, 'v0', '사유A'],
      [1, 'v1', '사유B'],
    ]);
  });

  test('active/closed are not downgraded by re-proposal (round stays as is)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-nodown';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '활성 목표' });
    const re = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '덮어쓰기 시도' });
    expect(re.status).toBe('active');
    expect(re.revised).toBe(false);
    expect(re.previous_status).toBeNull();
    expect((await getObjectives(sql, ORG, { activeOnly: false })).find(o => o.objective_ref === 'O1')?.title).toBe('활성 목표');
  });
});
