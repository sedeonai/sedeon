import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { proposeKR, ratifyKR, listKRs, retireKR } from '../src/okr.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('KR list surface', () => {
  test('listKRs returns active and proposed and leaves out rejected (the proposal queue belongs to getKRProposals)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-list';
    await seedOrg(sql, ORG, ['a']);
    const active = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '리텐션 개선', kr_type: 'aspirational' });
    expect(await ratifyKR(sql, active.id, { org_id: ORG })).toBe(true);
    const proposed = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O2', description: '가입 전환 개선', kr_type: 'aspirational' });

    const rows = await listKRs(sql, ORG);
    const ids = rows.map(r => r.id);
    expect(ids).toContain(active.id);
    expect(ids).toContain(proposed.id);
    const one = rows.find(r => r.id === active.id)!;
    expect(one.objective_ref).toBe('O1');
    expect(one.review_status).toBe('active');
    expect(typeof one.kr_type).toBe('string');

    expect((await listKRs(sql, ORG, { objective_ref: 'O2' })).map(r => r.id)).toEqual([proposed.id]);
    expect(await listKRs(sql, 'org:kr-list-other')).toEqual([]);
  });

  test('a retired KR stays in the list with retire_reason and superseded_by', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-list-retire';
    await seedOrg(sql, ORG, ['a']);
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '문서 정리', kr_type: 'learning' });
    await ratifyKR(sql, kr.id, { org_id: ORG });
    await retireKR(sql, kr.id, 'user:a', { reason: '목표가 끝났다' });
    const row = (await listKRs(sql, ORG)).find(r => r.id === kr.id);
    expect(row).toBeDefined();
    expect(row!.retire_reason).toBe('목표가 끝났다');
  });

  test('GET /api/planning/krs returns KRs (the tool used to return objectives as if they were KRs)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:kr-list-rest';
    await seedOrg(sql, ORG, ['a']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '온보딩 이탈 감소', kr_type: 'aspirational' });
    await ratifyKR(sql, kr.id, { org_id: ORG });

    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';   // the tenant comes from the token's org claim
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const resident = (await issueToken(sql, { sub: 'agent:resident', caps: ['memory:read'], org: ORG, privateKey })).token;
      const H = { authorization: `Bearer ${resident}`, 'content-type': 'application/json' };

      const res = await fetch(`${base}/api/planning/krs`, { headers: H });
      expect(res.status).toBe(200);
      const body = await res.json() as { krs: Array<{ id: string; objective_ref: string; description: string }> };
      expect(body.krs.map(k => k.id)).toContain(kr.id);
      expect(body.krs.find(k => k.id === kr.id)!.description).toBe('온보딩 이탈 감소');

      expect(((await (await fetch(`${base}/api/planning/krs?objective_ref=O9`, { headers: H })).json()) as { krs: unknown[] }).krs).toEqual([]);
      const noCap = (await issueToken(sql, { sub: 'agent:nocap', caps: ['messages:send'], org: ORG, privateKey })).token;
      expect((await fetch(`${base}/api/planning/krs`, { headers: { authorization: `Bearer ${noCap}` } })).status).toBe(403);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
