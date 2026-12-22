import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { proposeObjective, getObjectives } from '../src/okr.ts';
import { submitPlanningReview, getPlanningReviews, getObjectiveProposals, reviewConversation, getReviewConversation } from '../src/planning.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('Planning governance — Steward advisory (non-binding)', () => {
  test('submit → read (append-only, newest first)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pr-rw';
    await seedOrg(sql, ORG, ['a']);
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '탐색 확대' });
    await submitPlanningReview(sql, { org_id: ORG, target_id: objId, author: 'agent:steward', severity: 'warn',
      sections: [{ kind: 'scope', note: '범위가 너무 넓음' }, { kind: 'suggested_rewrite', note: 'O1a/O1b로 분할 제안' }] });
    const reviews = await getPlanningReviews(sql, { org_id: ORG, target_id: objId });
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.severity).toBe('warn');
    expect(reviews[0]!.sections.length).toBe(2);
    expect(reviews[0]!.sections[0]!.kind).toBe('scope');
    expect(reviews[0]!.author).toBe('agent:steward');
  });

  test('review does not change objective state (non-binding invariant)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pr-nonbinding';
    await seedOrg(sql, ORG, ['a']);
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '수렴 품질' });
    await submitPlanningReview(sql, { org_id: ORG, target_id: objId, author: 'agent:steward', severity: 'critical',
      sections: [{ kind: 'goodhart', note: 'metric이 self-referential' }] });
    const all = await getObjectives(sql, ORG, { activeOnly: false });
    expect(all.find(o => o.id === objId)?.status).toBe('proposed');
    const proposals = await getObjectiveProposals(sql, ORG);
    expect(proposals.find(p => p.id === objId)).toBeDefined();
  });

  test('proposals list = proposed only (active/draft excluded)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pr-list';
    await seedOrg(sql, ORG, ['a']);
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'proposed 하나' });
    const { setObjective } = await import('../src/okr.ts');
    await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'active 하나' });
    const proposals = await getObjectiveProposals(sql, ORG);
    expect(proposals.length).toBe(1);
    expect(proposals[0]!.objective_ref).toBe('O1');
  });

  test('REST capability gating — submit passes with planning:review, 403 without', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pr-rest';
    await seedOrg(sql, ORG, ['a']);
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '리뷰 대상' });
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const steward = (await issueToken(sql, { sub: 'agent:steward', caps: ['planning:review'], org: ORG, privateKey })).token;
      const plain = (await issueToken(sql, { sub: 'agent:plain', caps: ['memory:read'], org: ORG, privateKey })).token;
      const body = JSON.stringify({ target_id: objId, severity: 'warn', sections: [{ kind: 'scope', note: '넓음' }] });

      const forbidden = await fetch(`${base}/api/planning/reviews`, { method: 'POST', headers: { authorization: `Bearer ${plain}`, 'content-type': 'application/json' }, body });
      expect(forbidden.status).toBe(403);

      const ok = await fetch(`${base}/api/planning/reviews`, { method: 'POST', headers: { authorization: `Bearer ${steward}`, 'content-type': 'application/json' }, body });
      expect(ok.status).toBe(200);

      const read = await fetch(`${base}/api/planning/objectives/${objId}/reviews`, { headers: { authorization: `Bearer ${plain}` } });
      expect(read.status).toBe(200);
      const rj = await read.json() as { reviews: unknown[] };
      expect(rj.reviews.length).toBe(1);

      expect((await getObjectives(sql, ORG, { activeOnly: false })).find(o => o.id === objId)?.status).toBe('proposed');
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});

describe('review conversation — reply_to · question · effect of the review', () => {
  test('a reply inherits its target from the parent (it cannot attach to an unrelated proposal)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:conv-inherit';
    await seedOrg(sql, ORG, ['a']);
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '목표', proposed_by: 'agent:a' });
    const { id: other } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O2', title: '다른 목표', proposed_by: 'agent:a' });
    const root = await submitPlanningReview(sql, { org_id: ORG, target_id: objId, author: 'agent:steward',
      severity: 'warn', sections: [{ kind: 'question', note: 'KR을 무엇으로 잴 건가?' }] });
    const reply = await submitPlanningReview(sql, { org_id: ORG, target_id: other, author: 'agent:a',
      reply_to: root, sections: [{ kind: 'answer', note: 'job_success_rate로 잰다' }] });
    const onObj = await getPlanningReviews(sql, { org_id: ORG, target_id: objId });
    expect(onObj.map(r => r.id).sort()).toEqual([root, reply].sort());
    expect((await getPlanningReviews(sql, { org_id: ORG, target_id: other })).length).toBe(0);
    expect(onObj.find(r => r.id === reply)!.reply_to).toBe(root);
  });

  test('replying to a nonexistent review is refused (it does not vanish silently)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:conv-orphan';
    await seedOrg(sql, ORG, ['a']);
    let err: Error | null = null;
    try {
      await submitPlanningReview(sql, { org_id: ORG, author: 'agent:a', reply_to: 'no-such-review',
        sections: [{ kind: 'answer', note: 'x' }] });
    } catch (e) { err = e as Error; }
    expect(err?.message).toContain('not found');
  });

  test('pure assembly — folds replies under the root and distinguishes question/raise from answer', () => {
    const mk = (id: string, author: string, created_at: number, kind: string, reply_to: string | null = null,
      severity: 'info' | 'warn' | 'critical' = 'info') => ({
      id, org_id: 'o', target_kind: 'objective' as const, target_id: 't', author, severity,
      sections: [{ kind, note: 'n' }], self_review: null, reply_to, created_at,
    });
    const conv = reviewConversation([
      mk('r1', 'agent:steward', 100, 'question', null, 'warn'),
      mk('r2', 'agent:a', 200, 'answer', 'r1'),
      mk('r3', 'agent:a', 250, 'answer', 'r2'),
      mk('r4', 'agent:other', 300, 'scope'),
    ], { proposer: 'agent:a', targetUpdatedAt: 400 });
    expect(conv.threads.length).toBe(2);
    const t1 = conv.threads.find(t => t.root.id === 'r1')!;
    expect(t1.replies.map(r => r.id)).toEqual(['r2', 'r3']);
    expect(t1.asks).toBe(true);
    expect(t1.raised).toBe(true);
    expect(t1.answered_by_proposer).toBe(true);
    expect(t1.answered_at).toBe(250);
    expect(conv.asked).toBe(1);
    expect(conv.answered).toBe(1);
    expect(conv.answered_and_changed).toBe(true);
  });

  // A revision counts even if it comes before the answer — both orders show participation after the remark and a change.
  test('a revision counts even before the answer · without an answer it does not count', () => {
    const base = { org_id: 'o', target_kind: 'objective' as const, target_id: 't', self_review: null,
      sections: [{ kind: 'question', note: 'n' }] };
    const root = { ...base, id: 'r1', author: 'agent:steward', severity: 'warn' as const, reply_to: null, created_at: 100 };
    const first = reviewConversation([root, { ...base, id: 'r2', author: 'agent:a', severity: 'info' as const, reply_to: 'r1', created_at: 300 }],
      { proposer: 'agent:a', targetUpdatedAt: 200 });
    expect(first.answered_and_changed).toBe(true);
    const noReply = reviewConversation([root], { proposer: 'agent:a', targetUpdatedAt: 200 });
    expect(noReply.changed_after_review).toBe(true);
    expect(noReply.answered_and_changed).toBe(false);
    const before = reviewConversation([root, { ...base, id: 'r2', author: 'agent:a', severity: 'info' as const, reply_to: 'r1', created_at: 300 }],
      { proposer: 'agent:a', targetUpdatedAt: 50 });
    expect(before.answered_and_changed).toBe(false);
  });

  test('re-proposal continues the conversation — remark → answer → resubmission under the same ref reads as one record', async () => {
    const sql = await openTestDb();
    const ORG = 'org:conv-e2e';
    await seedOrg(sql, ORG, ['a']);
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '초안', proposed_by: 'agent:a' });
    const root = await submitPlanningReview(sql, { org_id: ORG, target_id: objId, author: 'agent:steward',
      severity: 'warn', sections: [{ kind: 'question', note: '무엇으로 측정하나?' }] });
    await submitPlanningReview(sql, { org_id: ORG, author: 'agent:a', reply_to: root,
      sections: [{ kind: 'answer', note: 'metric을 붙여 다시 냅니다' }] });
    const before = await getReviewConversation(sql, { org_id: ORG, target_id: objId });
    expect(before.answered).toBe(1);
    expect(before.answered_and_changed).toBe(false);
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '측정 가능한 목표', proposed_by: 'agent:a' });
    const after = await getReviewConversation(sql, { org_id: ORG, target_id: objId });
    expect(after.answered_and_changed).toBe(true);
    expect(after.threads[0]!.replies.length).toBe(1);
  });

  test('REST — replying works with planning:propose, and the read includes the conversation', async () => {
    const sql = await openTestDb();
    const ORG = 'org:conv-rest';
    await seedOrg(sql, ORG, ['a']);
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '초안', proposed_by: 'agent:a' });
    const root = await submitPlanningReview(sql, { org_id: ORG, target_id: objId, author: 'agent:steward',
      severity: 'warn', sections: [{ kind: 'question', note: '무엇으로 측정하나?' }] });
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      // The proposer has only planning:propose — requiring review permission to reply would mix the two roles.
      const proposer = (await issueToken(sql, { sub: 'agent:a', caps: ['planning:propose'], org: ORG, privateKey })).token;
      const outsider = (await issueToken(sql, { sub: 'agent:z', caps: ['memory:read'], org: ORG, privateKey })).token;
      const reply = (token: string, body: unknown) => fetch(`${base}/api/planning/reviews/${root}/reply`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect((await reply(outsider, { note: 'x' })).status).toBe(403);
      expect((await reply(proposer, {})).status).toBe(400);
      expect((await reply(proposer, { note: 'metric을 붙입니다' })).status).toBe(200);
      const orphan = await fetch(`${base}/api/planning/reviews/nope/reply`, {
        method: 'POST', headers: { authorization: `Bearer ${proposer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'x' }),
      });
      expect(orphan.status).toBe(400);

      const read = await fetch(`${base}/api/planning/objectives/${objId}/reviews`, { headers: { authorization: `Bearer ${proposer}` } });
      const body = await read.json() as { reviews: Array<{ id: string; reply_to: string | null }>; conversation: { asked: number; answered: number } };
      expect(body.reviews.length).toBe(2);
      expect(body.reviews.find(r => r.reply_to === root)).toBeDefined();
      expect(body.conversation.asked).toBe(1);
      expect(body.conversation.answered).toBe(1);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });

  test('review stays non-binding even as a conversation — a reply does not change objective state', async () => {
    const sql = await openTestDb();
    const ORG = 'org:conv-nonbinding';
    await seedOrg(sql, ORG, ['a']);
    const { id: objId } = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '초안', proposed_by: 'agent:a' });
    const root = await submitPlanningReview(sql, { org_id: ORG, target_id: objId, author: 'agent:steward',
      severity: 'critical', sections: [{ kind: 'question', note: '이걸 왜 하나?' }] });
    await submitPlanningReview(sql, { org_id: ORG, author: 'agent:a', reply_to: root,
      sections: [{ kind: 'answer', note: '설명합니다' }] });
    const all = await getObjectives(sql, ORG, { activeOnly: false });
    expect(all.find(o => o.objective_ref === 'O1')?.status).toBe('proposed');
  });
});
