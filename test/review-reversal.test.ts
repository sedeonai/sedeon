import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { setObjective } from '../src/okr.ts';
import {
  openObjectiveReview, authorObjectiveReview, validateObjectiveReview, reverseValidatedReview,
  getObjectiveReviews, getPlanningMemoryItems, findObjectivesNeedingReview,
} from '../src/objective-review.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

async function validatedReview(org: string) {
  const sql = await openTestDb();
  await seedOrg(sql, org, ['user:auth']);
  const T = now() - 30 * 86_400_000;
  const obj = await setObjective(sql, { org_id: org, objective_ref: 'O4', title: '반복 실증', status: 'active', end_date: '2026-01-01', ts: T });
  const rev = await openObjectiveReview(sql, { org_id: org, objective_id: obj, ts: T });
  await authorObjectiveReview(sql, { review_id: rev.id, explanation: 'KR3 충족', lessons: ['반복은 실증됐다'], authored_by: 'agent:b1', ts: T });
  expect(await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'user:auth', ts: T })).toBe(true);
  return { sql, obj, rev: rev.id };
}

describe('reversing a confirmed review', () => {
  test('reversing — the original verdict stays, a new round opens, and debt, lessons and precedents change accordingly', async () => {
    const ORG = `org:rev-${Date.now()}`;
    const { sql, obj, rev } = await validatedReview(ORG);
    expect((await findObjectivesNeedingReview(sql, ORG, now())).map(o => o.objective_id)).not.toContain(obj);
    expect((await getPlanningMemoryItems(sql, { org_id: ORG })).flatMap(m => m.lessons)).toContain('반복은 실증됐다');
    expect((await sql`SELECT count(*)::int AS c FROM planning_cases WHERE org_id = ${ORG} AND objective_id = ${obj}`)[0]!.c).toBe(1);

    await expect(reverseValidatedReview(sql, { review_id: rev, reversed_by: 'user:auth', reason: ' ' })).rejects.toThrow(/reason/);
    const r = await reverseValidatedReview(sql, { review_id: rev, reversed_by: 'user:auth', reason: 'KR3 근거가 틀렸다 — 동일 task 를 두 번 셌다' });
    expect(r.reversed).toBe(true);

    const reviews = await getObjectiveReviews(sql, { org_id: ORG, objective_id: obj });
    const old = reviews.find(x => x.id === rev)!;
    expect(old.validation).toBe('validated');
    expect(old.reversal).toMatchObject({ by: 'user:auth', reason: 'KR3 근거가 틀렸다 — 동일 task 를 두 번 셌다' });
    const fresh = reviews.find(x => x.id === r.new_review_id)!;
    expect(fresh).toMatchObject({ validation: 'pending', round: 2, prior_review_id: rev });

    expect((await findObjectivesNeedingReview(sql, ORG, now())).map(o => o.objective_id)).toContain(obj);
    expect((await getPlanningMemoryItems(sql, { org_id: ORG })).flatMap(m => m.lessons)).not.toContain('반복은 실증됐다');
    expect((await sql`SELECT count(*)::int AS c FROM planning_cases WHERE org_id = ${ORG} AND objective_id = ${obj}`)[0]!.c).toBe(0);
    expect((await reverseValidatedReview(sql, { review_id: rev, reversed_by: 'user:auth', reason: 'again' })).reversed).toBe(false);
  });

  test('pending and needs_replan are not subject to reversal (that belongs to validate)', async () => {
    const sql = await openTestDb();
    const ORG = `org:rev2-${Date.now()}`;
    await seedOrg(sql, ORG, ['user:auth']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 't' });
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    expect((await reverseValidatedReview(sql, { review_id: rev.id, reversed_by: 'user:auth', reason: 'x' })).reversed).toBe(false);
  });

  test('REST — Authority only · reason required · the second is 409', async () => {
    const ORG = `org:rev3-${Date.now()}`;
    const { sql, rev } = await validatedReview(ORG);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const auth = (await issueToken(sql, { sub: 'user:auth', caps: ['okr:write'], org: ORG, privateKey })).token;
      const resident = (await issueToken(sql, { sub: 'agent:b1', caps: ['planning:propose', 'memory:read'], org: ORG, privateKey })).token;
      const post = (tok: string, body: unknown) => fetch(`${base}/api/planning/reviews/${rev}/reverse`, { method: 'POST',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await post(resident, { reason: 'x' })).status).toBe(403);
      expect((await post(auth, {})).status).toBe(400);
      expect((await post(auth, { reason: '틀렸다' })).status).toBe(200);
      expect((await post(auth, { reason: '또' })).status).toBe(409);
      const [a] = await sql<Array<{ org_id: string | null; reason: string | null }>>`SELECT org_id, reason FROM audit_log WHERE target_kind = 'objective_review' AND target_id = ${rev}`;
      expect(a).toMatchObject({ org_id: ORG, reason: '틀렸다' });
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
