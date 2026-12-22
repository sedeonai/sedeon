import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, registerMetric, setMetricValue, defineKR } from '../src/okr.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('Objective Review REST — Role Separation capability enforcement + full flow', () => {
  test('open(okr:write)→author(planning:propose)→validate(okr:ratify) + capability gate + memory consumption', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-rest';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '리텐션 개선' });
    await registerMetric(sql, { org_id: ORG, name: 'm', unit: 'count' });
    await setMetricValue(sql, { org_id: ORG, name: 'm', value: 2 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'kr', metric: 'm', target: 10, baseline: 0, direction: 'increase' });

    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const authority = (await issueToken(sql, { sub: 'node:root', caps: ['okr:write', 'okr:ratify'], org: ORG, privateKey })).token;
      const owner = (await issueToken(sql, { sub: 'agent:owner', caps: ['planning:propose', 'memory:read'], org: ORG, privateKey })).token;
      const H = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

      const openForbidden = await fetch(`${base}/api/objectives/${obj}/reviews`, { method: 'POST', headers: H(owner) });
      expect(openForbidden.status).toBe(403);
      const opened = await fetch(`${base}/api/objectives/${obj}/reviews`, { method: 'POST', headers: H(authority) });
      expect(opened.status).toBe(200);
      const { review } = await opened.json() as { review: { id: string; outcome: string; explanation: string | null } };
      expect(review.outcome).toBe('missed');
      expect(review.explanation).toBeNull();

      const earlyValidate = await fetch(`${base}/api/planning/reviews/${review.id}/validate`, { method: 'POST', headers: H(authority), body: JSON.stringify({ validation: 'needs_replan' }) });
      expect(earlyValidate.status).toBe(409);

      const authored = await fetch(`${base}/api/planning/reviews/${review.id}/author`, { method: 'POST', headers: H(owner), body: JSON.stringify({ explanation: 'KR 미달 — 채널 미확보', lessons: ['유통 채널을 먼저 확보'] }) });
      expect(authored.status).toBe(200);

      const validateForbidden = await fetch(`${base}/api/planning/reviews/${review.id}/validate`, { method: 'POST', headers: H(owner), body: JSON.stringify({ validation: 'needs_replan' }) });
      expect(validateForbidden.status).toBe(403);
      const validated = await fetch(`${base}/api/planning/reviews/${review.id}/validate`, { method: 'POST', headers: H(authority), body: JSON.stringify({ validation: 'needs_replan' }) });
      expect(validated.status).toBe(200);

      const relock = await fetch(`${base}/api/planning/reviews/${review.id}/author`, { method: 'POST', headers: H(owner), body: JSON.stringify({ explanation: '몰래 수정' }) });
      expect(relock.status).toBe(409);

      const list = await fetch(`${base}/api/objectives/${obj}/reviews`, { headers: H(owner) });
      const lj = await list.json() as { reviews: Array<{ validation: string; lessons: string[]; round: number; prior_review_id: string | null }> };
      expect(lj.reviews.length).toBe(2);
      const r1 = lj.reviews.find(r => r.round === 1)!, r2 = lj.reviews.find(r => r.round === 2)!;
      expect(r1.validation).toBe('needs_replan');
      expect(r2.validation).toBe('pending');
      expect(r2.prior_review_id).toBe(review.id);

      const mem = await fetch(`${base}/api/planning/memory`, { headers: H(owner) });
      const mj = await mem.json() as { memory: Array<{ title: string; outcome: string; lessons: string[] }> };
      expect(mj.memory.length).toBe(1);
      expect(mj.memory[0]).toMatchObject({ title: '리텐션 개선', outcome: 'missed', lessons: ['유통 채널을 먼저 확보'] });
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });

  test('invalid validation value → 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-rest2';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'x' });
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const authority = (await issueToken(sql, { sub: 'node:root', caps: ['okr:write', 'okr:ratify'], org: ORG, privateKey })).token;
      const H = { authorization: `Bearer ${authority}`, 'content-type': 'application/json' };
      const opened = await fetch(`${base}/api/objectives/${obj}/reviews`, { method: 'POST', headers: H });
      const { review } = await opened.json() as { review: { id: string } };
      await fetch(`${base}/api/planning/reviews/${review.id}/author`, { method: 'POST', headers: H, body: JSON.stringify({ explanation: 'e' }) });
      const bad = await fetch(`${base}/api/planning/reviews/${review.id}/validate`, { method: 'POST', headers: H, body: JSON.stringify({ validation: 'approved' }) });
      expect(bad.status).toBe(400);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
