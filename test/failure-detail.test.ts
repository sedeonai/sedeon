import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { proposeKR, ratifyKR, ratifyKRDetailed, defineKR, ensureObjective, renderOkrProgress } from '../src/okr.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('a ratify failure tells its causes apart', () => {
  test('a missing KR = not_found (it is not reported as failing adjudication)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ratify-detail';
    await seedOrg(sql, ORG, ['a']);
    const r = await ratifyKRDetailed(sql, 'kr-that-does-not-exist', { org_id: ORG });
    expect(r.active).toBe(false);
    expect(r.reason).toBe('not_found');
    expect(r.detail).toContain('not found');
    expect(r.detail).not.toContain('rejected');
  });

  test('adjudication refusal = review_rejected + a reason is attached', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ratify-detail2';
    await seedOrg(sql, ORG, ['a']);
    // A committed KR without a metric is refused at ratify time.
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '매출 성장', kr_type: 'committed' });
    const r = await ratifyKRDetailed(sql, kr.id, { org_id: ORG });
    expect(r.active).toBe(false);
    expect(r.reason).toBe('review_rejected');
    expect(r.detail.length).toBeGreaterThan(20);
  });

  test('the success path and the boolean wrapper are unchanged (no regression)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ratify-detail3';
    await seedOrg(sql, ORG, ['a']);
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '리텐션 개선', kr_type: 'aspirational' });
    expect((await ratifyKRDetailed(sql, kr.id, { org_id: ORG })).reason).toBe('active');
    const kr2 = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '온보딩 개선', kr_type: 'aspirational' });
    expect(await ratifyKR(sql, kr2.id, { org_id: ORG })).toBe(true);
    expect(await ratifyKR(sql, 'nope', { org_id: ORG })).toBe(false);
  });
});

describe('preamble — an adopted objective with no active KR is also shown', () => {
  test('an objective with 0 KRs does not disappear when other objectives have KRs', async () => {
    const sql = await openTestDb();
    const ORG = 'org:preamble-empty';
    await seedOrg(sql, ORG, ['a']);
    await ensureObjective(sql, ORG, 'O_WITH');
    await ensureObjective(sql, ORG, 'O_EMPTY');
    await defineKR(sql, { org_id: ORG, objective_ref: 'O_WITH', description: 'HAS_KR_MARKER' });

    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('HAS_KR_MARKER');
    expect(out).toContain('O_EMPTY');
    expect(out).toContain('no active KR');
  });

  test('the same sentence is produced when every objective has 0 KRs (the two paths do not diverge)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:preamble-allempty';
    await seedOrg(sql, ORG, ['a']);
    await ensureObjective(sql, ORG, 'O_ONLY');
    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('O_ONLY');
    expect(out).toContain('no active KR');
  });
});

describe('inbox — a message that was Cc-ed is also shown', () => {
  test('it appears in the inbox of a recipient listed in cc_agents (it used to look at to_agent only)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:inbox-cc';
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:c']);
    const { sendMessage, inbox } = await import('../src/messages.ts');
    const id = await sendMessage(sql, {
      from_agent: 'agent:a', to_agent: 'agent:b', cc_agents: ['agent:c'],
      speech_act: 'INFORM', scope: 'work', org_id: ORG, subject: '공지',
    });
    expect((await inbox(sql, { agent_id: 'agent:b' })).map(m => m.id)).toContain(id);
    expect((await inbox(sql, { agent_id: 'agent:c' })).map(m => m.id)).toContain(id);
    expect((await inbox(sql, { agent_id: 'agent:a' })).map(m => m.id)).not.toContain(id);
  });
});
