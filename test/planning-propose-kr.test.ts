import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { proposeKR, ratifyKR, getKRProposals, getKRsWithProgress, registerMetric, bindMetricSource, setObjective } from '../src/okr.ts';
import { submitPlanningReview } from '../src/planning.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('Planning Governance Slice 3 — KR propose → ratify', () => {
  test('propose = proposed (even with env gate OFF), not shown in the active list', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-propose';
    await seedOrg(sql, ORG, ['a']);
    delete process.env['SEDEON_KR_REVIEW'];
    const r = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '주간 활성 사용자 증가', kr_type: 'committed' });
    expect(r.review_status).toBe('proposed');
    const active = await getKRsWithProgress(sql, ORG);
    expect(active.find(k => k.id === r.id)).toBeUndefined();
    expect((await getKRProposals(sql, ORG)).find(k => k.id === r.id)).toBeDefined();
  });

  test('static reject — committed KR bound to self-referential metric(Producer==Verifier)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-reject';
    await seedOrg(sql, ORG, ['a']);
    await registerMetric(sql, { org_id: ORG, name: 'canon', unit: ' canon' });
    await bindMetricSource(sql, { org_id: ORG, name: 'canon', source_kind: 'canon_count' });
    const r = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: 'canon 축적 ≥ 5', metric: 'canon', target: 5, kr_type: 'committed' });
    expect(r.review_status).toBe('rejected');
    expect(r.review.verdict).toBe('reject');
    expect(r.review.rejects.length).toBeGreaterThan(0);
    expect(await ratifyKR(sql, r.id, { org_id: ORG })).toBe(false);
  });

  test('ratify(Authority) = proposed → active', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-ratify';
    await seedOrg(sql, ORG, ['a']);
    const r = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '리텐션 개선', kr_type: 'aspirational' });
    expect(r.review_status).toBe('proposed');
    expect(await ratifyKR(sql, r.id, { org_id: ORG })).toBe(true);
    expect((await getKRsWithProgress(sql, ORG)).find(k => k.id === r.id)).toBeDefined();
    expect((await getKRProposals(sql, ORG)).find(k => k.id === r.id)).toBeUndefined();
  });

  test('Steward reviews a KR proposal (target_kind=kr) — advisory (state unchanged)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-steward';
    await seedOrg(sql, ORG, ['a']);
    const r = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '작업 100건 완료', kr_type: 'committed' });
    await submitPlanningReview(sql, { org_id: ORG, target_kind: 'kr', target_id: r.id, author: 'agent:steward', severity: 'warn',
      sections: [{ kind: 'goodhart', note: 'activity(작업 완료)지 outcome이 아님' }] });
    expect((await getKRProposals(sql, ORG)).find(k => k.id === r.id)?.review_status).toBe('proposed');
  });

  test('REST cap gating — propose=planning:propose, ratify=okr:write', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-rest';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'obj' });
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const proposer = (await issueToken(sql, { sub: 'agent:proposer', caps: ['planning:propose'], org: ORG, privateKey })).token;
      const authority = (await issueToken(sql, { sub: 'agent:auth', caps: ['okr:write'], org: ORG, privateKey })).token;
      // relation is required — keeps unresolved old versions from piling up silently.
      const body = JSON.stringify({ objective_ref: 'O1', description: 'NPS 개선', kr_type: 'aspirational', relation: 'new' });

      const prop = await fetch(`${base}/api/planning/krs/propose`, { method: 'POST', headers: { authorization: `Bearer ${proposer}`, 'content-type': 'application/json' }, body });
      expect(prop.status).toBe(200);
      const pj = await prop.json() as { id: string; review_status: string };
      expect(pj.review_status).toBe('proposed');

      const badRatify = await fetch(`${base}/api/planning/krs/${pj.id}/ratify`, { method: 'POST', headers: { authorization: `Bearer ${proposer}`, 'content-type': 'application/json' }, body: '{}' });
      expect(badRatify.status).toBe(403);

      const ratify = await fetch(`${base}/api/planning/krs/${pj.id}/ratify`, { method: 'POST', headers: { authorization: `Bearer ${authority}`, 'content-type': 'application/json' }, body: '{}' });
      expect(ratify.status).toBe(200);
      expect((await ratify.json() as { active: boolean }).active).toBe(true);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
  test('a rejected KR stays in the list with its reason — "give material to fix when refusing" used to exist on one surface only', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:kr-reject-read';
    await setObjective(sql, { org_id: ORG2, objective_ref: 'O1', title: 'O1' });
    const r = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG2, objective_ref: 'O1', description: '무엇으로 잴지 없는 KR', kr_type: 'learning' });
    await sql`UPDATE key_results SET review_status = 'rejected', reject_reason = ${'committed로, metric을 붙여 다시'},
                     rejected_at = ${Date.now()}, rejected_by = 'user:owner' WHERE id = ${r.id}`;
    const found = (await getKRProposals(sql, ORG2)).find(k => k.id === r.id);
    expect(found).toBeDefined();
    expect(found!.review_status).toBe('rejected');
    expect(found!.reject_reason).toBe('committed로, metric을 붙여 다시');
  });
  test('an automatic gate refusal also leaves its reason on the row — if the proposer sees it only once at the tick, the material to fix is lost', async () => {
    const sql = await openTestDb();
    const ORG3 = 'org:kr-gate-reason';
    await seedOrg(sql, ORG3, ['a']);
    await setObjective(sql, { org_id: ORG3, objective_ref: 'O1', title: 'O1' });
    // The metric (canon_count) measures what the organization itself writes, so the static gate refuses it under Rule 1.
    await registerMetric(sql, { org_id: ORG3, name: 'canon', unit: ' canon' });
    await bindMetricSource(sql, { org_id: ORG3, name: 'canon', source_kind: 'canon_count' });
    const r = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG3, objective_ref: 'O1', description: 'canon 축적 ≥ 5', metric: 'canon', target: 5, kr_type: 'committed' });
    expect(r.review_status).toBe('rejected');
    expect(r.review.rejects.length).toBeGreaterThan(0);

    const [row] = await sql<Array<{ reject_reason: string | null; rejected_by: string | null }>>`
      SELECT reject_reason, rejected_by FROM key_results WHERE id = ${r.id}`;
    expect(row!.reject_reason).toContain('automatic gate');
    expect(row!.reject_reason).toContain(r.review.rejects[0]!.slice(0, 20));
    expect(row!.rejected_by).toBe('system:kr_review');

    const found = (await getKRProposals(sql, ORG3)).find(k => k.id === r.id);
    expect(found?.reject_reason).toContain('automatic gate');
  });
});
