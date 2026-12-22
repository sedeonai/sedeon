import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { setObjective, getKRProposals } from '../src/okr.ts';
import { submitPlanningReview } from '../src/planning.ts';
import { inbox } from '../src/messages.ts';
import { seedOrg, startTestServer, makeKeys, mintToken, type Keys } from './adversarial/_helpers.ts';

let sql: DB;
let keys: Keys;
let base: string;
let stop: () => void;
const ORG = 'org:krwrest';
const OWNER = 'agent:builder-1';
const REVIEWER = 'agent:builder-2';
const AUTHORITY = 'user:owner';

beforeEach(async () => {
  sql = await openTestDb();
  delete process.env['SEDEON_KR_REVIEW'];
  await seedOrg(sql, ORG, [OWNER, REVIEWER, AUTHORITY]);
  await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'o1', description: 'd' });
  keys = await makeKeys();
  const s = await startTestServer(sql, keys.publicKey);
  base = s.base;
  stop = () => s.handle.server.stop(true);
});
afterAll(async () => { await closeTestDb(); });

async function post(path: string, token: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

const rowOf = async (id: string) => (await sql<Array<{ review_status: string; superseded_by: string | null;
  withdraw_reason: string | null; supersedes: string | null }>>`
  SELECT review_status, superseded_by, withdraw_reason, supersedes FROM key_results WHERE id = ${id}`)[0];

describe('REST — KR withdraw / version replacement', () => {
  test('proposing without relation gives 400 plus my own list of undecided proposals', async () => {
    const tok = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const first = await post('/api/planning/krs/propose', tok,
      { objective_ref: 'O1', description: '이미 올려둔 제안', kr_type: 'learning', relation: 'new' });
    expect(first.status).toBe(200);

    const bad = await post('/api/planning/krs/propose', tok,
      { objective_ref: 'O1', description: '관계를 안 밝힌 제안', kr_type: 'learning' });
    expect(bad.status).toBe(400);
    expect(String(bad.json['error'])).toMatch(/relation required/);
    const pending = bad.json['your_pending'] as Array<{ id: string }>;
    expect(pending.map(p => p.id)).toEqual([first.json['id'] as string]);
    stop();
  });

  test('supersedes withdraws the old version and notifies the reviewer', async () => {
    const tok = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const v1 = await post('/api/planning/krs/propose', tok,
      { objective_ref: 'O1', description: 'target이 빠진 v1', kr_type: 'learning', relation: 'new' });
    const v1id = String(v1.json['id']);
    await submitPlanningReview(sql, { org_id: ORG, target_kind: 'kr', target_id: v1id, author: REVIEWER,
      severity: 'warn', sections: [{ kind: 'scope', note: 'target 숫자가 빠졌다' }] });

    const v2 = await post('/api/planning/krs/propose', tok, { objective_ref: 'O1',
      description: 'target:3을 복원한 v2', kr_type: 'learning',
      relation: 'supersedes', supersedes: v1id, supersede_reason: 'target:3 숫자 누락을 복원했다' });
    expect(v2.status).toBe(200);
    expect(v2.json['withdrew']).toBe(v1id);

    const old = await rowOf(v1id);
    expect(old!.review_status).toBe('withdrawn');
    expect(old!.superseded_by).toBe(v2.json['id'] as string);
    expect(old!.withdraw_reason).toBeNull();          // the server does not fill the human reason field
    expect((await rowOf(String(v2.json['id'])))!.supersedes).toBe(v1id);

    // without the notification the reviewer keeps reviewing a proposal that is already gone.
    const msgs = await inbox(sql, { agent_id: REVIEWER });
    const note = msgs.find(m => (m.payload as { kind?: string } | null)?.kind === 'kr_withdrawn');
    expect(note).toBeTruthy();
    expect((note!.payload as { superseded_by?: string }).superseded_by).toBe(v2.json['id'] as string);
    stop();
  });

  test('superseding someone else\'s proposal gives 400 — closes the way around reject', async () => {
    const owner = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const other = await mintToken(sql, keys, { sub: REVIEWER, caps: ['planning:propose'], org: ORG });
    const v1 = await post('/api/planning/krs/propose', owner,
      { objective_ref: 'O1', description: 'builder-1의 v1', kr_type: 'learning', relation: 'new' });
    const v1id = String(v1.json['id']);
    const bad = await post('/api/planning/krs/propose', other, { objective_ref: 'O1', description: 'builder-2의 대체안',
      kr_type: 'learning', relation: 'supersedes', supersedes: v1id, supersede_reason: '내가 더 낫게 썼다' });
    expect(bad.status).toBe(400);
    expect(bad.json['reason']).toBe('supersede_not_owner');
    expect((await rowOf(v1id))!.review_status).toBe('proposed');
    stop();
  });

  test('withdraw route — the proposer may, others may not', async () => {
    const owner = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const other = await mintToken(sql, keys, { sub: REVIEWER, caps: ['planning:propose'], org: ORG });
    const v1 = await post('/api/planning/krs/propose', owner,
      { objective_ref: 'O1', description: '철회될 제안', kr_type: 'learning', relation: 'new' });
    const id = String(v1.json['id']);

    const noReason = await post(`/api/planning/krs/${id}/withdraw`, owner, {});
    expect(noReason.status).toBe(400);

    const byOther = await post(`/api/planning/krs/${id}/withdraw`, other, { reason: '내가 치운다' });
    expect(byOther.status).toBe(409);
    expect(byOther.json['reason']).toBe('not_owner');
    expect((await rowOf(id))!.review_status).toBe('proposed');

    const ok = await post(`/api/planning/krs/${id}/withdraw`, owner, { reason: '범위 밖으로 결론' });
    expect(ok.status).toBe(200);
    expect((await rowOf(id))!.review_status).toBe('withdrawn');
    expect((await rowOf(id))!.withdraw_reason).toBe('범위 밖으로 결론');
    stop();
  });

  test('regression — reject writes `superseded_by` onto the row', async () => {
    const owner = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const authority = await mintToken(sql, keys, { sub: AUTHORITY, caps: ['okr:write'], org: ORG });
    const v1 = await post('/api/planning/krs/propose', owner,
      { objective_ref: 'O1', description: '반려될 v1', kr_type: 'learning', relation: 'new' });
    const v2 = await post('/api/planning/krs/propose', owner,
      { objective_ref: 'O1', description: '유효안 v2', kr_type: 'learning', relation: 'new' });
    const v1id = String(v1.json['id']), v2id = String(v2.json['id']);

    const rej = await post(`/api/planning/krs/${v1id}/reject`, authority,
      { reason: '계보상 구판 — 유효안은 v2다', superseded_by: v2id });
    expect(rej.status).toBe(200);
    expect((await rowOf(v1id))!.superseded_by).toBe(v2id);
    expect((await rowOf(v1id))!.review_status).toBe('rejected');
    stop();
  });

  test('a rejected KR cannot be overridden by withdraw (409) — the Authority verdict stays', async () => {
    const owner = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const authority = await mintToken(sql, keys, { sub: AUTHORITY, caps: ['okr:write'], org: ORG });
    const v1 = await post('/api/planning/krs/propose', owner,
      { objective_ref: 'O1', description: '반려될 제안', kr_type: 'learning', relation: 'new' });
    const id = String(v1.json['id']);
    await post(`/api/planning/krs/${id}/reject`, authority, { reason: '측정 불가' });

    const w = await post(`/api/planning/krs/${id}/withdraw`, owner, { reason: '그냥 물리고 싶다' });
    expect(w.status).toBe(409);
    expect(w.json['reason']).toBe('not_pending');
    const row = await rowOf(id);
    expect(row!.review_status).toBe('rejected');
    expect(row!.withdraw_reason).toBeNull();
    stop();
  });

  test('when the notification cannot be delivered the response says so (it is not swallowed silently)', async () => {
    // best-effort means the withdrawal is not rolled back, not that a failure is hidden — the recipient that was not reached goes into the response.
    const owner = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const v1 = await post('/api/planning/krs/propose', owner,
      { objective_ref: 'O1', description: '외부 리뷰어가 본 제안', kr_type: 'learning', relation: 'new' });
    const id = String(v1.json['id']);
    // a reviewer who is not an org member — sendMessage refuses it as cross_org.
    await submitPlanningReview(sql, { org_id: ORG, target_kind: 'kr', target_id: id, author: 'agent:outsider',
      severity: 'warn', sections: [{ kind: 'scope', note: '밖에서 본 지적' }] });

    const w = await post(`/api/planning/krs/${id}/withdraw`, owner, { reason: '접는다' });
    expect(w.status).toBe(200);
    expect((await rowOf(id))!.review_status).toBe('withdrawn');
    const unreached = w.json['unreached'] as Array<{ agent: string; why: string }> | undefined;
    expect(unreached).toBeDefined();
    expect(unreached!.map(u => u.agent)).toEqual(['agent:outsider']);
    expect(unreached![0]!.why).toMatch(/cross_org|not a member/);
    stop();
  });

  test('the proposer can read their own withdrawal record', async () => {
    const owner = await mintToken(sql, keys, { sub: OWNER, caps: ['planning:propose'], org: ORG });
    const v1 = await post('/api/planning/krs/propose', owner,
      { objective_ref: 'O1', description: '철회 후 확인', kr_type: 'learning', relation: 'new' });
    const id = String(v1.json['id']);
    await post(`/api/planning/krs/${id}/withdraw`, owner, { reason: '접는다' });
    const seen = (await getKRProposals(sql, ORG)).find(k => k.id === id);
    expect(seen!.review_status).toBe('withdrawn');
    expect(seen!.withdraw_reason).toBe('접는다');
    stop();
  });
});
