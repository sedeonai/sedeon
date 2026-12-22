import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { retrievePlanningCases, retrievePrecedentsByVector } from '../src/planning-cases.ts';
import { buildStewardPrompt, stewardReviewDue, type PlanningPrecedent } from '../src/planning-steward-lib.ts';
import { collectProjectionCases, getProjection, saveProjection, buildProjectionPrompt } from '../src/org-projection.ts';
import { routingHealth, UNASSIGNED_MAX_LIMIT } from '../src/routing-health.ts';
import { toVectorLiteral } from '../src/embedder.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-11-01T12:00:00Z');
const DAY = 86_400_000;
type SQL = Awaited<ReturnType<typeof openTestDb>>;

function basis(i: number): number[] { const v = new Array<number>(384).fill(0); v[i] = 1; return v; }
function mix(a: number): number[] { const b = Math.sqrt(1 - a * a); const v = new Array<number>(384).fill(0); v[0] = a; v[1] = b; return v; }

async function insertCase(sql: SQL, org: string, ref: string, outcome: string, emb: number[] | null, lessons: string[] = ['교훈'], opts: { objective_id?: string; ts?: number } = {}): Promise<string> {
  const objective_id = opts.objective_id ?? ulid(T);
  const ts = opts.ts ?? T;
  await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
            VALUES (${ulid(ts)}, ${org}, ${objective_id}, ${ref}, ${`목표 ${ref}`}, ${outcome}, ${sql.json(lessons as never)}, 0, ${'x'},
                    ${emb ? sql`${toVectorLiteral(emb)}::vector` : null}, ${ts}, ${ts})`;
  return objective_id;
}

describe('precedent buckets and precedents that could not be searched', () => {
  test('an unmeasured precedent goes into the third bucket · the per-bucket gate pass count and the window are given', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-pc-unm';
    await seedOrg(sql, ORG, ['a']);
    await insertCase(sql, ORG, 'O_WIN', 'achieved', mix(0.95));
    await insertCase(sql, ORG, 'O_FAIL', 'missed', mix(0.9));
    await insertCase(sql, ORG, 'O_UNM1', 'unmeasured', mix(0.93), ['측정 못 했지만 배운 것']);
    await insertCase(sql, ORG, 'O_UNM2', 'unmeasured', mix(0.92));
    await insertCase(sql, ORG, 'O_FAR', 'unmeasured', basis(1));
    const r = await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.3, k: 1 });
    expect(r.positive.map(c => c.objective_ref)).toEqual(['O_WIN']);
    expect(r.negative.map(c => c.objective_ref)).toEqual(['O_FAIL']);
    expect(r.unmeasured.map(c => c.objective_ref)).toEqual(['O_UNM1']);
    expect(r.matched).toEqual({ positive: 1, negative: 1, unmeasured: 2, total: 4 });
    expect(r.windows.unmeasured).toMatchObject({ shown: 1, total: 2, omitted: 1, more: true, limit: 1 });
    expect(r.unindexed).toBe(0);
  });

  test('a direct precedent whose outcome could not be computed is pinned at the front of the unmeasured bucket, not the failure bucket', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-pc-pin';
    await seedOrg(sql, ORG, ['a']);
    const pred = await insertCase(sql, ORG, 'O_PRED', 'unmeasured', basis(1), ['접었다']);   // unrelated by vector
    const r = await retrievePrecedentsByVector(sql, ORG, basis(0), { minSimilarity: 0.45, supersedesObjectiveId: pred });
    expect(r.searched).toBe(true);
    expect(r.unmeasured.map(c => c.objective_id)).toEqual([pred]);
    expect(r.negative).toEqual([]);
    expect(r.matched.unmeasured).toBe(1);
  });

  test('a precedent without an embedding cannot be found by search — the count is returned (excluding itself)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-pc-unidx';
    await seedOrg(sql, ORG, ['a']);
    await insertCase(sql, ORG, 'O_NEW', 'achieved', null);
    const self = await insertCase(sql, ORG, 'O_SELF', 'missed', null);
    const r = await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.3 });
    expect(r.matched.total).toBe(0);
    expect(r.unindexed).toBe(2);
    expect((await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.3, excludeObjectiveId: self })).unindexed).toBe(1);
  });
});

describe('Steward prompt — precedent block', () => {
  const P = { objective_ref: 'O9', title: '새 목표' };
  const pc = (title: string, outcome: string, lessons: string[], extra: Partial<PlanningPrecedent> = {}): PlanningPrecedent => ({ title, outcome, lessons, ...extra });

  test('a precedent without lessons is also included (filtering it made "no precedent")', () => {
    const { user } = buildStewardPrompt(P, 'm', undefined, [], undefined,
      { positive: [pc('비슷한 성공', 'achieved', [], { rationale: '먼저 채널' })], negative: [], searched: true });
    expect(user).toContain('Similar SUCCESSES');
    expect(user).toContain('비슷한 성공: (no lessons recorded — decision rationale: 먼저 채널)');
    expect(user).not.toContain('novel territory');
  });

  test('the unmeasured bucket is stated not to be a failure, and "n of N" when truncated', () => {
    const { user } = buildStewardPrompt(P, 'm', undefined, [], undefined, {
      positive: [], negative: [pc('f1', 'missed', ['l1']), pc('f2', 'partial', ['l2'])],
      unmeasured: [pc('u1', 'unmeasured', ['lu'])], searched: true,
      matched: { positive: 0, negative: 5, unmeasured: 1, total: 6 },
    });
    expect(user).toContain('Similar FAILURES (showing 2 of 5 — most similar first)');
    expect(user).toContain('outcome could not be computed');
    expect(user).toContain('NOT a failure');
    expect(user).toContain('[unmeasured] u1: lu');
  });

  test('does not say "novel territory" when there are precedents that could not be searched', () => {
    const empty = { positive: [], negative: [], unmeasured: [], searched: true, matched: { positive: 0, negative: 0, unmeasured: 0, total: 0 } };
    const unidx = buildStewardPrompt(P, 'm', undefined, [], undefined, { ...empty, unindexed: 3 }).user;
    expect(unidx).toContain('3 past decision cases are not indexed yet');
    expect(unidx).not.toContain('treat this as novel territory');
    const none = buildStewardPrompt(P, 'm', undefined, [], undefined, { ...empty, unindexed: 0 }).user;
    expect(none).toContain('treat this as novel territory');
    const shown = buildStewardPrompt(P, 'm', undefined, [], undefined, { ...empty, positive: [pc('s', 'achieved', ['l'])], unindexed: 1 }).user;
    expect(shown).toContain('1 past decision case is not indexed yet');
  });

  test('other proposals that were not adopted are listed separately · no false "first" is written', () => {
    const others = [
      { objective_ref: 'O9', title: '자기 자신(빠져야 한다)', status: 'proposed' },
      { objective_ref: 'O1', title: '먼저 낸 같은 결과', status: 'rejected', reject_reason: '측정 방법이 없다' },
      { objective_ref: 'O2', title: '동시에 대기 중인 같은 결과', status: 'proposed' },
    ];
    const withOthers = buildStewardPrompt(P, 'm', undefined, [], undefined, undefined, undefined, { otherProposals: others }).user;
    expect(withOthers).toContain('Other proposals not adopted yet');
    expect(withOthers).toContain('O2: 동시에 대기 중인 같은 결과 [proposed]');
    expect(withOthers).toContain('O1: 먼저 낸 같은 결과 [rejected] — sent back because: 측정 방법이 없다');
    expect(withOthers.indexOf('O2:')).toBeLessThan(withOthers.indexOf('O1:'));
    expect(withOthers).not.toContain('자기 자신');
    expect(withOthers).not.toContain('this would be the first');
    const unknown = buildStewardPrompt(P, 'm', undefined, []).user;
    expect(unknown).not.toContain('this would be the first');
    expect(unknown).toContain('only active objectives were provided');
    expect(buildStewardPrompt(P, 'm', undefined, [], undefined, undefined, undefined, { otherProposals: [] }).user).toContain('this would be the first');
  });

  test('when the organization tendency is a sample, "newest n of N"', () => {
    const projection = { patterns: [{ kind: 'repeated_failure', statement: 's', support: ['O1', 'O2'], counter: [] }], case_count: 40, window_days: 365, case_total: 57 };
    expect(buildStewardPrompt(P, 'm', undefined, [], [], undefined, projection).user).toContain('an INDUCTIVE reading of the newest 40 of 57 decision cases');
    expect(buildStewardPrompt(P, 'm', undefined, [], [], undefined, { ...projection, case_total: 40 }).user).toContain('an INDUCTIVE reading of 40 decision cases');
  });
});

describe('a proposal changed after my review is reviewed again', () => {
  test('stewardReviewDue — first · changed · unchanged · not up for review', () => {
    const me = 'agent:steward';
    const mine = { author: me, created_at: 1_000 };
    expect(stewardReviewDue({ status: 'proposed', updated_at: 500 }, [], me)).toBe('first');
    expect(stewardReviewDue({ status: 'proposed', updated_at: 500 }, [{ author: 'agent:other', created_at: 900 }], me)).toBe('first');
    expect(stewardReviewDue({ status: 'proposed', updated_at: 2_000 }, [mine], me)).toBe('changed');
    expect(stewardReviewDue({ status: 'proposed', updated_at: 800 }, [mine], me)).toBeNull();
    expect(stewardReviewDue({ status: 'proposed', updated_at: 2_000 }, [mine, { author: me, created_at: 3_000 }], me)).toBeNull();
    expect(stewardReviewDue({ status: 'proposed', updated_at: 5_000 }, [mine, { author: me, created_at: 6_000, reply_to: 'r1' }], me)).toBe('changed');
    expect(stewardReviewDue({ status: 'rejected', updated_at: 2_000 }, [mine], me)).toBeNull();
    expect(stewardReviewDue({ status: 'proposed' }, [mine], me)).toBeNull();
  });
});

describe('organization tendency sample and floor', () => {
  test('counts the total in the window — says it is a sample when over the cap', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-proj-total';
    await seedOrg(sql, ORG, ['a']);
    for (let i = 0; i < 5; i++) await insertCase(sql, ORG, `O${i}`, 'missed', null, ['l'], { ts: T - (i + 1) * DAY });
    const snap = await collectProjectionCases(sql, ORG, { now: T, max_cases: 3 });
    expect(snap.cases.length).toBe(3);
    expect(snap.case_total_in_window).toBe(5);
    expect(snap.cases.map(c => c.ref)).toEqual(['O0', 'O1', 'O2']);
    const read = await getProjection(sql, ORG, { now: T, max_cases: 3 });
    expect(read.case_count).toBe(3);
    expect(read.case_total_in_window).toBe(5);
    expect(buildProjectionPrompt(snap.cases, 365, snap.case_total_in_window).user).toContain('n=3 of 5 in that window');
  });

  test('when precedents fall below the floor the cache is not handed out as a current read (and not called stale either — it cannot be rebuilt)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-proj-floor';
    await seedOrg(sql, ORG, ['a']);
    for (let i = 0; i < 3; i++) await insertCase(sql, ORG, `O${i}`, 'missed', null, ['l'], { ts: T - 10 * DAY });
    const snap = await collectProjectionCases(sql, ORG, { now: T });
    await saveProjection(sql, ORG, { patterns: [{ kind: 'repeated_failure', statement: 's', support: ['O0', 'O1'], counter: [] }],
      source_hash: snap.source_hash, case_count: 3, window_days: 365, window_from: T, window_to: T, model: null }, T);
    expect((await getProjection(sql, ORG, { now: T })).projection).not.toBeNull();
    const later = await getProjection(sql, ORG, { now: T + 400 * DAY });
    expect(later.projection).toBeNull();
    expect(later.stale).toBe(false);
    expect(later.reason).toBe('insufficient_cases');
    expect(later.withheld).toMatchObject({ case_count: 3, window_days: 365, built_at: T });
  });
});

describe('measurement of what awaits a verdict', () => {
  async function attention(sql: SQL, org: string, ref: string, state: string, consumer: string | null, firstSeen: number): Promise<void> {
    await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, meta_json, created_at, updated_at)
              VALUES (${ulid(firstSeen)}, ${org}, 'CAPABILITY_GAP', 'execution_task', ${ref}, 1.5, ${state}, ${consumer}, ${firstSeen}, ${firstSeen}, ${sql.json({})}, ${firstSeen}, ${firstSeen})`;
  }

  test('the unassigned count is a COUNT with the same condition · paging in oldest-first order · kinds is one line per surface', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-route';
    await seedOrg(sql, ORG, ['a']);
    await attention(sql, ORG, 'u1', 'triaged', 'unassigned', T - 3000);
    await attention(sql, ORG, 'u2', 'open', 'unassigned', T - 2000);
    await attention(sql, ORG, 'u3', 'triaged', 'unassigned', T - 1000);
    await attention(sql, ORG, 'u4', 'consumed', 'unassigned', T - 500);
    await attention(sql, ORG, 'u5', 'closed', 'unassigned', T - 400);

    const p1 = await routingHealth(sql, ORG, T, { unassigned_limit: 2 });
    expect(p1.unassigned.map(u => u.ref_id)).toEqual(['u1', 'u2']);
    expect(p1.unassigned_total).toBe(3);
    expect(p1.unassigned_window).toMatchObject({ shown: 2, total: 3, omitted: 1, more: true, limit: 2 });
    expect(p1.unassigned_next_cursor).not.toBeNull();
    const p2 = await routingHealth(sql, ORG, T, { unassigned_limit: 2, unassigned_cursor: p1.unassigned_next_cursor! });
    expect(p2.unassigned.map(u => u.ref_id)).toEqual(['u3']);
    expect(p2.unassigned_next_cursor).toBeNull();

    const un = p1.kinds.filter(k => k.kind === 'attention:unassigned');
    expect(un.length).toBe(1);
    expect(un[0]).toMatchObject({ open_count: 3, unassigned_count: 3, by_state: { triaged: 2, open: 1 } });

    const capped = await routingHealth(sql, ORG, T, { unassigned_limit: 10_000 });
    expect(capped.unassigned_window.limit).toBe(UNASSIGNED_MAX_LIMIT);
    expect((await routingHealth(sql, ORG, T)).unassigned_window.more).toBe(false);
  });

  test('a reopened gap also counts in the open count and the oldest age — the stage goes in by_state', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-gaps';
    await seedOrg(sql, ORG, ['a']);
    const gap = async (state: string, created: number) => sql`
      INSERT INTO platform_gaps (id, org_id, filed_by, blocked_capability, missing_kind, missing, evidence, tried, blocks, content_hash, state, created_at, updated_at)
      VALUES (${ulid(created)}, ${ORG}, 'agent:a', 'cap', 'tool', 'x', 'e', 't', 'b', ${ulid(created)}, ${state}, ${created}, ${created})`;
    await gap('reopened', T - 20 * DAY);
    await gap('open', T - DAY);
    await gap('resolved', T - 30 * DAY);
    const h = await routingHealth(sql, ORG, T);
    const g = h.kinds.find(k => k.kind === 'platform_gap_triage')!;
    expect(g.open_count).toBe(2);
    expect(g.oldest_open_age_ms).toBe(20 * DAY);
    expect(g.by_state).toEqual({ reopened: 1, open: 1 });
  });
});
