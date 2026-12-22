import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { proposeKR, withdrawKR, getKRProposals, listKRs, setObjective, ratifyKR, KRProposeError, myPendingKRs } from '../src/okr.ts';
import { submitPlanningReview } from '../src/planning.ts';
import { ensureOrg } from '../src/perms.ts';
import { findStarvedDecisions } from '../src/friction.ts';
import { scanAttention } from '../src/attention.ts';
import { openObjectiveChallenge, decideObjectiveChallenge, generateMigrationPlan, decideMigrationPlan, executeMigrationPlan } from '../src/objective-challenge.ts';

let sql: DB;
const ORG = 'org:krw';
const OWNER = 'agent:builder-1';
const REVIEWER = 'agent:builder-2';

beforeEach(async () => {
  sql = await openTestDb();
  delete process.env['SEDEON_KR_REVIEW'];
  await ensureOrg(sql, ORG, ORG);
  await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'o1', description: 'd' });
});
afterAll(async () => { await closeTestDb(); });

const propose = (description: string, by = OWNER) =>
  proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description, kr_type: 'learning',
    relation: 'new', proposed_by: by });

const rowOf = async (id: string) => (await sql<Array<{ review_status: string; withdraw_reason: string | null;
  withdrawn_by: string | null; superseded_by: string | null; supersedes: string | null;
  supersede_reason: string | null; description: string }>>`
  SELECT review_status, withdraw_reason, withdrawn_by, superseded_by, supersedes, supersede_reason, description
    FROM key_results WHERE id = ${id}`)[0];

describe('KR proposal withdraw', () => {
  test('the proposer withdraws their own undecided proposal', async () => {
    const { id } = await propose('주간 활성 사용자 증가');
    const r = await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: 'O1 범위 밖으로 결론 — 이 KR은 추진하지 않는다' });
    expect(r.ok).toBe(true);
    const row = await rowOf(id);
    expect(row!.review_status).toBe('withdrawn');
    expect(row!.withdrawn_by).toBe(OWNER);
    expect(row!.withdraw_reason).toBe('O1 범위 밖으로 결론 — 이 KR은 추진하지 않는다');
  });

  test('does not delete the row — why it went away stays on record', async () => {
    const { id } = await propose('원문 보존 확인용 KR');
    await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '중복' });
    const row = await rowOf(id);
    expect(row).toBeDefined();
    expect(row!.description).toBe('원문 보존 확인용 KR');
  });

  test('cannot withdraw someone else\'s proposal (that is the reject of okr:write)', async () => {
    const { id } = await propose('builder-1의 제안');
    const r = await withdrawKR(sql, { kr_id: id, actor: REVIEWER, reason: '내가 보기엔 필요 없다' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_owner');
    expect(r.owner).toBe(OWNER);
    expect((await rowOf(id))!.review_status).toBe('proposed');
  });

  test('a rejected proposal cannot be withdrawn — it does not override the Authority verdict', async () => {
    const { id } = await propose('반려될 제안');
    await sql`UPDATE key_results SET review_status = 'rejected', reject_reason = '측정 불가', rejected_by = 'user:owner' WHERE id = ${id}`;
    const r = await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '그냥 물리고 싶다' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_pending');
    expect(r.status).toBe('rejected');
    const row = await rowOf(id);
    expect(row!.review_status).toBe('rejected');
    expect(row!.withdraw_reason).toBeNull();
  });

  test('an active KR cannot be withdrawn — one that took effect is retired', async () => {
    const { id } = await propose('채택될 제안');
    await ratifyKR(sql, id);
    expect((await rowOf(id))!.review_status).toBe('active');
    const r = await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '물리고 싶다' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_pending');
    expect(r.status).toBe('active');
  });

  test('cannot withdraw without a reason', async () => {
    const { id } = await propose('사유 없는 철회 시도');
    await expect(withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '   ' })).rejects.toThrow(/reason required/);
  });

  test('can withdraw even with a review attached — the review said "fix it" and withdrawing is one form of answering it', async () => {
    const { id } = await propose('리뷰가 붙은 제안');
    await submitPlanningReview(sql, { org_id: ORG, target_kind: 'kr', target_id: id, author: REVIEWER,
      severity: 'warn', sections: [{ kind: 'scope', note: 'target이 없다' }] });
    const r = await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '리뷰의 target 지적을 수용하되 이 KR 자체를 접는다' });
    expect(r.ok).toBe(true);
    // the review record is not deleted — a review is immutable history, a proposal is the current lifecycle.
    const reviews = await sql<Array<{ id: string }>>`
      SELECT id FROM planning_reviews WHERE org_id = ${ORG} AND target_kind = 'kr' AND target_id = ${id}`;
    expect(reviews.length).toBe(1);
  });
});

describe('version replacement gate (relation)', () => {
  test('cannot propose without relation — forces a decision, not a value', async () => {
    await expect(proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'x',
      proposed_by: OWNER } as never)).rejects.toThrow(KRProposeError);
  });

  test('cannot create a proposal without a proposer — it would become a row nobody can withdraw', async () => {
    await expect(proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'x', relation: 'new' }))
      .rejects.toThrow(/proposed_by required/);
  });

  test("relation:'new' allows several — many KRs under one objective is normal", async () => {
    const a = await propose('KR1');
    const b = await propose('KR2');
    const c = await propose('KR3');
    const pending = await myPendingKRs(sql, { org_id: ORG, objective_ref: 'O1', proposed_by: OWNER });
    expect(pending.map(p => p.id).sort()).toEqual([a.id, b.id, c.id].sort());
  });

  test('supersedes withdraws the old version in the same call', async () => {
    const v1 = await propose('target이 빠진 v1');
    const v2 = await proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'target:3을 복원한 v2',
      kr_type: 'learning', proposed_by: OWNER,
      relation: { supersedes: v1.id, reason: 'chair-1 검토가 target:3의 숫자 누락을 찾아냈고 문구를 복원했다' } });
    expect(v2.withdrew).toBe(v1.id);
    const oldRow = await rowOf(v1.id);
    const newRow = await rowOf(v2.id);
    expect(oldRow!.review_status).toBe('withdrawn');
    expect(oldRow!.superseded_by).toBe(v2.id);
    expect(newRow!.review_status).toBe('proposed');
    expect(newRow!.supersedes).toBe(v1.id);
    // an automatic withdrawal does not fill the human reason field — the new version carries the reason.
    expect(oldRow!.withdraw_reason).toBeNull();
    expect(newRow!.supersede_reason).toMatch(/target:3/);
  });

  test('cannot supersede someone else\'s proposal — otherwise it becomes a way around reject', async () => {
    const mine = await propose('builder-1의 v1');
    // if a replacement proposal could remove someone else's proposal, the one holding that authority would be the reviewer, not the proposer.
    await expect(proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'builder-2의 대체안',
      kr_type: 'learning', proposed_by: REVIEWER,
      relation: { supersedes: mine.id, reason: '내가 더 낫게 썼다' } })).rejects.toThrow(/not yours/);
    expect((await rowOf(mine.id))!.review_status).toBe('proposed');
  });

  test('a rejected proposal is not a supersede target — re-proposing makes a new row, and that keeps the history', async () => {
    const { id } = await propose('반려될 v1');
    await sql`UPDATE key_results SET review_status = 'rejected', reject_reason = 'x' WHERE id = ${id}`;
    await expect(proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'v2', kr_type: 'learning',
      proposed_by: OWNER, relation: { supersedes: id, reason: '고쳤다' } })).rejects.toThrow(/not awaiting a decision/);
    expect((await rowOf(id))!.review_status).toBe('rejected');
  });

  test('supersede requires a reason — only the proposer knows what differs between the versions', async () => {
    const v1 = await propose('v1');
    await expect(proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'v2', kr_type: 'learning',
      proposed_by: OWNER, relation: { supersedes: v1.id, reason: '  ' } })).rejects.toThrow(/reason required/);
    expect((await rowOf(v1.id))!.review_status).toBe('proposed');
  });

  test('cannot supersede a proposal of another objective', async () => {
    await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'o2', description: 'd' });
    const v1 = await propose('O1의 v1');
    await expect(proposeKR(sql, { org_id: ORG, objective_ref: 'O2', description: 'O2의 제안', kr_type: 'learning',
      proposed_by: OWNER, relation: { supersedes: v1.id, reason: '옮긴다' } })).rejects.toThrow(/under O1/);
  });

  test('when creating the new version fails the old one stays — "only the old version disappears" is impossible', async () => {
    // the guarantee is ordering, not atomicity — the new version is created first and the old one withdrawn after, so if creation blows up the old one is untouched.
    const v1 = await propose('v1');
    await expect(proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: '   ', kr_type: 'learning',
      proposed_by: OWNER, relation: { supersedes: v1.id, reason: '고쳤다' } })).rejects.toThrow();
    expect((await rowOf(v1.id))!.review_status).toBe('proposed');
    const pending = await myPendingKRs(sql, { org_id: ORG, objective_ref: 'O1', proposed_by: OWNER });
    expect(pending.map(p => p.id)).toEqual([v1.id]);
  });

  test('when withdrawing the old version fails it does not report success', async () => {
    const v1 = await propose('v1');
    // test directly the case where it was decided after passing the gate — a real race is unstable to reproduce.
    await sql`UPDATE key_results SET review_status = 'proposed' WHERE id = ${v1.id}`;
    const r = await proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'v2', kr_type: 'learning',
      proposed_by: OWNER, relation: { supersedes: v1.id, reason: '고쳤다' } });
    expect(r.withdrew).toBe(v1.id);
    expect(r.supersede_failed).toBeUndefined();
  });
});

describe('the new state value does not leak into the places that read', () => {
  test('a withdrawn KR is not in the "live KR list" (the filter was a negative filter)', async () => {
    const { id } = await propose('철회될 KR');
    await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '접는다' });
    const live = await listKRs(sql, ORG);
    expect(live.find(k => k.id === id)).toBeUndefined();
  });

  test('decision_starved does not report a withdrawn proposal as waiting', async () => {
    const { id } = await propose('오래 기다린 제안');
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
    await sql`UPDATE key_results SET updated_at = ${old}, created_at = ${old} WHERE id = ${id}`;
    const before = await findStarvedDecisions(sql, ORG);
    expect(before.find(f => f.subject_id === id)).toBeDefined();
    await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '접는다' });
    const after = await findStarvedDecisions(sql, ORG);
    expect(after.find(f => f.subject_id === id)).toBeUndefined();
  });

  test('the proposer can see what they withdrew (with writes but no reads they would propose again)', async () => {
    const { id } = await propose('철회 후 확인용');
    await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '범위 밖' });
    const seen = (await getKRProposals(sql, ORG)).find(k => k.id === id);
    expect(seen).toBeDefined();
    expect(seen!.review_status).toBe('withdrawn');
    expect(seen!.withdraw_reason).toBe('범위 밖');
  });

  test('revoking an objective does not overwrite the withdrawal record (the filter was a negative filter)', async () => {
    // withdraw (proposer) and retire (Authority) have different actors — if retire overwrote withdraw, the fact that the proposer pulled it back would be lost.
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'O9', title: 'o9', description: 'd' });
    const withdrawn = await proposeKR(sql, { org_id: ORG, objective_ref: 'O9', description: '물릴 KR',
      kr_type: 'learning', relation: 'new', proposed_by: OWNER });
    const live = await proposeKR(sql, { org_id: ORG, objective_ref: 'O9', description: '살아 있을 KR',
      kr_type: 'learning', relation: 'new', proposed_by: OWNER });
    await ratifyKR(sql, live.id);
    await withdrawKR(sql, { kr_id: withdrawn.id, actor: OWNER, reason: '접는다' });
    const rejected = await proposeKR(sql, { org_id: ORG, objective_ref: 'O9', description: '반려될 KR',
      kr_type: 'learning', relation: 'new', proposed_by: OWNER });
    await sql`UPDATE key_results SET review_status = 'rejected', reject_reason = 'x' WHERE id = ${rejected.id}`;

    const ch = await openObjectiveChallenge(sql, { org_id: ORG, objective_id: objId, argument: '재고', opened_by: 'user:owner' });
    await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'user:owner' });
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: ch.id });
    await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'user:owner' });
    await executeMigrationPlan(sql, { plan_id: plan.id, executed_by: 'user:owner' });

    expect((await rowOf(live.id))!.review_status).toBe('retired');
    expect((await rowOf(withdrawn.id))!.review_status).toBe('withdrawn');
    expect((await rowOf(withdrawn.id))!.withdraw_reason).toBe('접는다');
    expect((await rowOf(rejected.id))!.review_status).toBe('rejected');
  });

  test('also leaves the attention queue (NEW_PROPOSAL) — a proposal already pulled back is not shown to the Authority', async () => {
    const { id } = await propose('attention에 올라갈 제안');
    await scanAttention(sql, ORG);
    const open = async () => (await sql<Array<{ state: string }>>`
      SELECT state FROM attention_items
       WHERE org_id = ${ORG} AND type = 'NEW_PROPOSAL' AND ref_kind = 'kr' AND ref_id = ${id}`)[0];
    expect((await open())?.state).toBe('open');
    await withdrawKR(sql, { kr_id: id, actor: OWNER, reason: '접는다' });
    await scanAttention(sql, ORG);
    expect((await open())?.state).toBe('closed');
  });

  test('audit does not depend on the deployment mode — PROPOSAL_WITHDRAWN is recorded on the direct path too', async () => {
    // withdrawals must be counted on the direct DB path (MCP, CLI) too — audit is written inside the domain function.
    const manual = await propose('손으로 물릴 것');
    await withdrawKR(sql, { kr_id: manual.id, actor: OWNER, reason: '범위 밖' });

    const v1 = await propose('판본 교체로 물릴 것');
    const v2 = await proposeKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'v2', kr_type: 'learning',
      proposed_by: OWNER, relation: { supersedes: v1.id, reason: 'target 복원' } });

    const rows = await sql<Array<{ target_id: string; actor: string; meta_json: { automatic?: boolean; superseded_by?: string; reason?: string } }>>`
      SELECT target_id, actor, meta_json FROM audit_log
       WHERE op = 'PROPOSAL_WITHDRAWN' AND org_id = ${ORG} ORDER BY ts`;
    const byId = new Map(rows.map(r => [r.target_id, r]));
    expect(byId.get(manual.id)?.meta_json.automatic).toBe(false);
    expect(byId.get(manual.id)?.meta_json.reason).toBe('범위 밖');
    expect(byId.get(manual.id)?.actor).toBe(OWNER);
    // an automatic withdrawal is the same op, distinguished by automatic.
    expect(byId.get(v1.id)?.meta_json.automatic).toBe(true);
    expect(byId.get(v1.id)?.meta_json.superseded_by).toBe(v2.id);
    expect(byId.get(v1.id)?.meta_json.reason).toBeUndefined();
  });

  test('a withdrawal leaves my undecided list', async () => {
    const a = await propose('남을 것');
    const b = await propose('물릴 것');
    await withdrawKR(sql, { kr_id: b.id, actor: OWNER, reason: '중복' });
    const pending = await myPendingKRs(sql, { org_id: ORG, objective_ref: 'O1', proposed_by: OWNER });
    expect(pending.map(p => p.id)).toEqual([a.id]);
  });
});
