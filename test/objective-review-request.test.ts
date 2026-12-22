import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective } from '../src/okr.ts';
import {
  requestObjectiveReview, listObjectiveReviewRequests,
  acceptObjectiveReviewRequest, rejectObjectiveReviewRequest, openObjectiveReview,
} from '../src/objective-review.ts';
import { scanAttention, triageAttention } from '../src/attention.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('review request', () => {
  test('a request requires a reason — without one the Authority has nothing to judge', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-1';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    let err: Error | null = null;
    try { await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: '  ' }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/reason required/);
  });

  test('the request persists as state — accepting opens a review and the request points to it', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-2';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const req = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a',
      reason: 'KR이 target에 도달했고 더 할 일이 없다', evidence: [{ kind: 'kr', note: 'progress 100%' }] });
    expect(req.state).toBe('pending');
    expect(req.review_id).toBeNull();

    const listed = await listObjectiveReviewRequests(sql, { org_id: ORG, state: 'pending' });
    expect(listed.map(r => r.id)).toEqual([req.id]);
    expect(listed[0]!.objective_ref).toBe('O1');

    const out = await acceptObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:owner' });
    expect(out.request.state).toBe('accepted');
    expect(out.request.review_id).toBe(out.review.id);
    expect(out.request.decided_by).toBe('user:owner');
    expect((await listObjectiveReviewRequests(sql, { org_id: ORG, state: 'pending' })).length).toBe(0);
  });

  test('reject requires a reason — a refusal gives the requester something to fix', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-3';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const req = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: '지금이다' });
    let err: Error | null = null;
    try { await rejectObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:owner', reason: '' }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/reason required/);

    const r = await rejectObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:owner',
      reason: 'KR 하나가 아직 진행 중이다 — 그게 끝나면 다시 요청하라' });
    expect(r.state).toBe('rejected');
    expect(r.reject_reason).toContain('아직 진행 중');
    expect((await listObjectiveReviewRequests(sql, { org_id: ORG })).find(x => x.id === req.id)?.reject_reason).toBeTruthy();
  });

  test('duplicates are blocked by lifecycle, not by capability — one pending request, refused while a review is open', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-4';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const first = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: '첫 요청' });
    const again = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:b', reason: '두 번째' });
    expect(again.id).toBe(first.id);
    expect((await listObjectiveReviewRequests(sql, { org_id: ORG })).length).toBe(1);

    await acceptObjectiveReviewRequest(sql, { org_id: ORG, request_id: first.id, actor: 'user:owner' });
    let err: Error | null = null;
    try { await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: '또' }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/is already open/);
  });

  test('a pending request ages in the attention queue — as state alone it would go unseen', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-5';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const req = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: '지금 회고할 시점이다' });
    await scanAttention(sql, ORG);
    await triageAttention(sql, ORG);
    const [item] = await sql<Array<{ ref_kind: string; consumer: string | null; state: string }>>`
      SELECT ref_kind, consumer, state FROM attention_items
       WHERE org_id = ${ORG} AND type = 'NEW_PROPOSAL' AND ref_id = ${req.id}`;
    expect(item!.ref_kind).toBe('review_request');
    expect(item!.consumer).toBe('planning');

    await rejectObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:owner', reason: '아직 이르다' });
    await scanAttention(sql, ORG);
    const still = await sql`SELECT 1 FROM attention_items WHERE org_id = ${ORG} AND ref_id = ${req.id} AND state <> 'closed'`;
    expect(still.length).toBe(0);
  });

  test('a request cannot be made for a nonexistent objective', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-6';
    await seedOrg(sql, ORG, ['a']);
    let err: Error | null = null;
    try { await requestObjectiveReview(sql, { org_id: ORG, objective_id: 'nope', requested_by: 'agent:a', reason: 'x' }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/not found/);
    expect(openObjectiveReview).toBeDefined();
  });

  test('B6-a: two accepts at once open one retrospective — the second finds the request decided', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-b6a';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const req = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: 'done' });
    const r = await Promise.allSettled([1, 2].map(() => acceptObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:owner' })));
    expect(r.filter(x => x.status === 'fulfilled').length).toBe(1);
    expect(String((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason)).toContain('not pending');
    expect((await sql`SELECT id FROM objective_reviews WHERE objective_id = ${obj}`).length).toBe(1);
  });

  test('B6-b: an accept and a reject at once — one decision stands and matches the row', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-b6b';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const req = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: 'done' });
    const [acc, rej] = await Promise.allSettled([
      acceptObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:owner' }),
      rejectObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:other', reason: 'too early' }),
    ]);
    expect([acc.status, rej.status].filter(s => s === 'fulfilled').length).toBe(1);
    const [row] = await sql<Array<{ state: string; review_id: string | null }>>`SELECT state, review_id FROM objective_review_requests WHERE id = ${req.id}`;
    const reviews = await sql`SELECT id FROM objective_reviews WHERE objective_id = ${obj}`;
    if (acc.status === 'fulfilled') { expect(row!.state).toBe('accepted'); expect(reviews.length).toBe(1); }
    else { expect(row!.state).toBe('rejected'); expect(row!.review_id).toBeNull(); expect(reviews.length).toBe(0); }
  });

  test('B6-c: accept refuses while a retrospective of the objective is already open, as the request does', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-b6c';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const req = await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: 'done' });
    const open = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    await expect(acceptObjectiveReviewRequest(sql, { org_id: ORG, request_id: req.id, actor: 'user:owner' })).rejects.toThrow(open.id);
    const [row] = await sql<Array<{ state: string }>>`SELECT state FROM objective_review_requests WHERE id = ${req.id}`;
    expect(row!.state).toBe('pending');
    expect((await sql`SELECT id FROM objective_reviews WHERE objective_id = ${obj}`).length).toBe(1);
  });
});
