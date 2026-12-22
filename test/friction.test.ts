import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  findMeetingLoops, findStarvedTasks, findReviewChurn, findStarvedDecisions,
  listDerivedFriction, sweepDerivedFriction,
  MEETING_LOOP_THRESHOLD, TASK_STARVED_MS, REVIEW_CHURN_THRESHOLD,
} from '../src/friction.ts';
import { queryAudit } from '../src/perms.ts';
import { seedOrg as seedOrgWithMembers, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:fric';
const DAY = 24 * 60 * 60 * 1000;
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function seedOrg(sql: SQL) {
  await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
}
async function seedResident(sql: SQL, agent_id: string, caps: string[]) {
  await sql`INSERT INTO agents (agent_id, org_id, kind, status, execution_profile, created_at, updated_at)
            VALUES (${agent_id}, ${ORG}, 'service', 'active', ${sql.json({ caps })}, ${now()}, ${now()})`;
}
async function seedMeetings(sql: SQL, ref: string, n: number, opts: { closed?: number; decided?: number } = {}) {
  const closed = opts.closed ?? n;
  const decided = opts.decided ?? closed;
  for (let i = 0; i < n; i++) {
    const isClosed = i < closed;
    await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, turn_count, spawned_from, created_at)
              VALUES (${`mt-${ref}-${i}`}, ${ORG}, ${'Stalled action: ' + ref}, 'decision', 'agent:c', 'agent:c',
                      ${isClosed ? 'closed' : 'in_session'}, ${isClosed && i < decided ? 'decided' : null},
                      0, ${ref}, ${now() - (n - i) * 1000})`;
  }
}
async function seedAttention(sql: SQL, ref: string, ref_kind: string, type = 'STALE_ACTION') {
  await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, first_seen, last_seen, created_at, updated_at)
            VALUES (${`at-${ref}-${type}`}, ${ORG}, ${type}, ${ref_kind}, ${ref}, 1, 'open', ${now()}, ${now()}, ${now()}, ${now()})`;
}
async function seedTask(sql: SQL, id: string, opts: { ageMs?: number; caps?: string[]; tools?: string[]; status?: string } = {}) {
  const created = now() - (opts.ageMs ?? 2 * DAY);
  await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, label, status, required_caps, required_tools, created_at, updated_at)
            VALUES (${id}, ${ORG}, 'probe', ${'ref-' + id}, ${'task ' + id}, ${opts.status ?? 'pending'},
                    ${opts.caps ?? []}, ${opts.tools ?? []}, ${created}, ${created})`;
}
/** Create the objective first and attach reviews after it — review_churn counts only reviews made since this version. */
async function seedObjective(sql: SQL, id: string, status: string, reviews: number) {
  const born = now() - 60_000;
  await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, revision, created_at, updated_at)
            VALUES (${id}, ${ORG}, ${'O-' + id}, ${'objective ' + id}, ${status}, 0, ${born}, ${born})`;
  for (let i = 0; i < reviews; i++) {
    await sql`INSERT INTO planning_reviews (id, org_id, target_kind, target_id, author, severity, sections, created_at)
              VALUES (${`pr-${id}-${i}`}, ${ORG}, 'objective', ${id}, ${'agent:r' + (i % 2)}, 'info', ${sql.json([])}, ${born + (i + 1) * 100})`;
  }
}

describe('derived friction — meeting_loop (repeats on the same ref while the state does not change)', () => {
  beforeEach(async () => { const sql = await openTestDb(); await seedOrg(sql); });

  test('opened and closed up to the threshold and opened again → flagged', async () => {
    const sql = await openTestDb();
    await seedAttention(sql, 'act-1', 'action');
    await seedMeetings(sql, 'act-1', MEETING_LOOP_THRESHOLD, { decided: 2 });
    const { found } = await findMeetingLoops(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.subject_id).toBe('act-1');
    expect(found[0]!.subject_kind).toBe('action');
    expect(found[0]!.magnitude).toBe(MEETING_LOOP_THRESHOLD);
    expect(found[0]!.detail['decided']).toBe(2);
  });

  test('negative control — below the threshold it is not flagged (a normal reconvening is not called friction)', async () => {
    const sql = await openTestDb();
    await seedAttention(sql, 'act-2', 'action');
    await seedMeetings(sql, 'act-2', MEETING_LOOP_THRESHOLD - 1);
    expect((await findMeetingLoops(sql, ORG)).found.length).toBe(0);
  });

  test('negative control — N meetings open at the same time are not a loop (no evidence of closing)', async () => {
    const sql = await openTestDb();
    await seedAttention(sql, 'act-3', 'action');
    await seedMeetings(sql, 'act-3', MEETING_LOOP_THRESHOLD + 2, { closed: 0 });
    expect((await findMeetingLoops(sql, ORG)).found.length).toBe(0);
  });

  test('an unknown ref_kind is counted as unmapped, not silently dropped', async () => {
    const sql = await openTestDb();
    await seedAttention(sql, 'act-4', 'something_new');
    await seedMeetings(sql, 'act-4', MEETING_LOOP_THRESHOLD);
    const r = await findMeetingLoops(sql, ORG);
    expect(r.found.length).toBe(0);
    expect(r.unmapped).toBe(1);
  });

  test('two attention rows on the same ref do not inflate the meeting count (LATERAL guard)', async () => {
    const sql = await openTestDb();
    // uq_attention_active is on (org,type,ref_id), so rows of different types can coexist on the same ref.
    await seedAttention(sql, 'act-5', 'action', 'STALE_ACTION');
    await seedAttention(sql, 'act-5', 'action', 'WATCHDOG');
    await seedMeetings(sql, 'act-5', MEETING_LOOP_THRESHOLD);
    const { found } = await findMeetingLoops(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.magnitude).toBe(MEETING_LOOP_THRESHOLD);
  });
});

describe('derived friction — task_starved (can be claimed but nobody claims it)', () => {
  beforeEach(async () => { const sql = await openTestDb(); await seedOrg(sql); });

  test('even with empty required_caps it is an opportunity when a resident holds the claim capability → flagged', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim', 'memory:read']);
    await seedTask(sql, 'tk-1');
    const r = await findStarvedTasks(sql, ORG);
    expect(r.found.length).toBe(1);
    expect(r.found[0]!.subject_id).toBe('tk-1');
    expect(r.found[0]!.detail['eligible_residents']).toEqual(['agent:w']);
    expect(r.found[0]!.detail['caps_declared']).toBe(false);
  });

  test('negative control — with only residents lacking the claim capability it is not an opportunity (the misjudgement that everyone can claim it)', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:steward', ['planning:review', 'memory:read']);
    await seedTask(sql, 'tk-2');
    // An empty array makes `{} <@ anything` true, so without filtering residents the steward becomes a candidate.
    expect((await findStarvedTasks(sql, ORG)).found.length).toBe(0);
  });

  test('negative control — not flagged before the threshold time has passed', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim']);
    await seedTask(sql, 'tk-3', { ageMs: TASK_STARVED_MS / 2 });
    expect((await findStarvedTasks(sql, ORG)).found.length).toBe(0);
  });

  test('negative control — with no resident that satisfies required_caps it is not an opportunity', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim']);
    await seedTask(sql, 'tk-4', { caps: ['task:claim', 'canon:promote'] });
    expect((await findStarvedTasks(sql, ORG)).found.length).toBe(0);
  });

  test('a task that requires tools is reported as undecidable, not counted as 0', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim']);
    await seedTask(sql, 'tk-5', { tools: ['drive.read'] });
    const r = await findStarvedTasks(sql, ORG);
    expect(r.found.length).toBe(0);
    expect(r.undecidable).toBe(1);
  });

  test('a resident that reported it cannot do it drops out of the candidates (evidence of reusing the canSee predicate)', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim']);
    await seedTask(sql, 'tk-6');
    expect((await findStarvedTasks(sql, ORG)).found.length).toBe(1);
    await sql`INSERT INTO task_incapable_reports (id, org_id, task_id, agent_id, reason, created_at)
              VALUES ('ic-1', ${ORG}, 'tk-6', 'agent:w', 'no tool', ${now()})`;
    expect((await findStarvedTasks(sql, ORG)).found.length).toBe(0);
  });

  test('negative control — a task that is not pending is not an opportunity', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim']);
    await seedTask(sql, 'tk-7', { status: 'claimed' });
    expect((await findStarvedTasks(sql, ORG)).found.length).toBe(0);
  });
});

describe('derived friction — review_churn (deliberation piles up but no decision is made)', () => {
  beforeEach(async () => { const sql = await openTestDb(); await seedOrg(sql); });

  test('flagged when reviews pile up to the threshold on an undecided objective', async () => {
    const sql = await openTestDb();
    await seedObjective(sql, 'obj-1', 'proposed', REVIEW_CHURN_THRESHOLD);
    const found = await findReviewChurn(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.subject_id).toBe('obj-1');
    expect(found[0]!.magnitude).toBe(REVIEW_CHURN_THRESHOLD);
    expect(found[0]!.detail['distinct_reviewers']).toBe(2);
  });

  test('negative control — with the same number of reviews it is not friction once a decision is made', async () => {
    const sql = await openTestDb();
    await seedObjective(sql, 'obj-2', 'active', REVIEW_CHURN_THRESHOLD + 10);
    await seedObjective(sql, 'obj-3', 'rejected', REVIEW_CHURN_THRESHOLD + 10);
    // A deliberation that reached a conclusion is normal however many reviews it has — count 'no decision', not 'many reviews'.
    expect((await findReviewChurn(sql, ORG)).length).toBe(0);
  });

  test('negative control — below the threshold it is not flagged (normal deliberation)', async () => {
    const sql = await openTestDb();
    await seedObjective(sql, 'obj-4', 'proposed', REVIEW_CHURN_THRESHOLD - 1);
    expect((await findReviewChurn(sql, ORG)).length).toBe(0);
  });

  test('re-proposing resets the review count — reviews of the old version were deliberation about something else', async () => {
    const sql = await openTestDb();
    // After a re-proposal, old reviews on the earlier version are not counted — the new version has 0 reviews so far.
    await seedObjective(sql, 'obj-reproposed', 'proposed', REVIEW_CHURN_THRESHOLD + 16);
    await sql`UPDATE planning_reviews SET created_at = ${now() - 19 * DAY} WHERE target_id = 'obj-reproposed'`;
    await sql`UPDATE objectives SET revision = 1, updated_at = ${now()} WHERE id = 'obj-reproposed'`;
    expect((await findReviewChurn(sql, ORG)).length).toBe(0);

    for (let i = 0; i < REVIEW_CHURN_THRESHOLD; i++) {
      await sql`INSERT INTO planning_reviews (id, org_id, target_kind, target_id, author, severity, sections, created_at)
                VALUES (${'pr-new-' + i}, ${ORG}, 'objective', 'obj-reproposed', ${'agent:r' + (i % 2)}, 'info', ${sql.json([])}, ${now() + 1000})`;
    }
    const found = await findReviewChurn(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.magnitude).toBe(REVIEW_CHURN_THRESHOLD);
    expect(found[0]!.detail['counted_since']).toBe('objective.updated_at');
  });

  test('negative control — reviews piling up on a KR are not flagged (a subject with no decision state)', async () => {
    const sql = await openTestDb();
    await sql`INSERT INTO key_results (id, org_id, objective_ref, description, target, direction, baseline, status, created_at, updated_at)
              VALUES ('kr-1', ${ORG}, 'O1', 'kr', 1, 'increase', 0, 'unresolved', ${now()}, ${now()})`;
    for (let i = 0; i < REVIEW_CHURN_THRESHOLD + 5; i++) {
      await sql`INSERT INTO planning_reviews (id, org_id, target_kind, target_id, author, severity, sections, created_at)
                VALUES (${'pr-kr-' + i}, ${ORG}, 'kr', 'kr-1', 'agent:r', 'info', ${sql.json([])}, ${now()})`;
    }
    expect((await findReviewChurn(sql, ORG)).length).toBe(0);
  });
});

describe('derived friction — decision_starved (nobody has come to decide)', () => {
  beforeEach(async () => { const sql = await openTestDb(); await seedOrg(sql); });

  async function seedProposedKR(sql: SQL, id: string, ageMs: number, review_status = 'proposed') {
    const t = now() - ageMs;
    await sql`INSERT INTO key_results (id, org_id, objective_ref, description, target, direction, baseline,
                                       status, review_status, kr_type, proposed_by, created_at, updated_at)
              VALUES (${id}, ${ORG}, 'O9', ${'KR ' + id}, 3, 'increase', 0,
                      'unresolved', ${review_status}, 'committed', 'agent:builder-1', ${t}, ${t})`;
  }

  test('a KR proposed for over 2 days is awaiting a decision → flagged', async () => {
    const sql = await openTestDb();
    await seedProposedKR(sql, 'kr-wait', 5 * DAY);
    const found = await findStarvedDecisions(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.subject_kind).toBe('kr');
    expect(found[0]!.detail['proposal_kind']).toBe('key_result');
    // Record the required capabilities but do not guess the holders — capabilities live in the token, not in the DB.
    expect(found[0]!.detail['requires_cap']).toEqual(['okr:write', 'okr:ratify']);
    expect(found[0]!.detail).not.toHaveProperty('decided_by');
  });

  test('negative control — a KR with a decision is not flagged however old it is', async () => {
    const sql = await openTestDb();
    for (const st of ['active', 'rejected', 'retired']) await seedProposedKR(sql, 'kr-' + st, 30 * DAY, st);
    // The decision was made and only time has passed — count 'no decision', not 'old'.
    expect((await findStarvedDecisions(sql, ORG)).length).toBe(0);
  });

  test('negative control — below the threshold it is not flagged (a normal decision comes well within the threshold)', async () => {
    const sql = await openTestDb();
    await seedProposedKR(sql, 'kr-fresh', DAY);
    expect((await findStarvedDecisions(sql, ORG)).length).toBe(0);
  });

  test('an undecided objective is judged by the same rule', async () => {
    const sql = await openTestDb();
    await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, revision, created_at, updated_at)
              VALUES ('obj-wait', ${ORG}, 'O9', 'waiting', 'proposed', 0, ${now() - 9 * DAY}, ${now() - 9 * DAY})`;
    const found = await findStarvedDecisions(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.subject_kind).toBe('objective');
    expect(Math.round(found[0]!.magnitude / DAY)).toBe(9);
  });

  test('revising resets the waiting clock (deliberation starts over)', async () => {
    const sql = await openTestDb();
    // Submitted 9 days ago but **revised yesterday** — the decider has not had time to look yet.
    await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, revision, created_at, updated_at)
              VALUES ('obj-revised', ${ORG}, 'O9', 'revised', 'proposed', 1, ${now() - 9 * DAY}, ${now() - DAY})`;
    expect((await findStarvedDecisions(sql, ORG)).length).toBe(0);
  });

  test('a metric proposal waits at the same gate — the same rule covers it', async () => {
    const sql = await openTestDb();
    const t = now() - 6 * DAY;
    await sql`INSERT INTO metrics (id, org_id, name, unit, status, created_at, updated_at)
              VALUES ('mt-wait', ${ORG}, 'cross_agent_completion', 'count', 'proposed', ${t}, ${t})`;
    const found = await findStarvedDecisions(sql, ORG);
    expect(found.length).toBe(1);
    expect(found[0]!.subject_kind).toBe('metric');
    expect(found[0]!.detail['proposal_kind']).toBe('metric');
    expect(found[0]!.detail['has_source']).toBe(false);
  });

  test('waiting persists even when an observation arrives and updated_at is refreshed (metric uses created_at)', async () => {
    const sql = await openTestDb();
    // recordObservation refreshes updated_at on every observation — using that as the waiting clock would never flag a metric that keeps receiving values.
    await sql`INSERT INTO metrics (id, org_id, name, unit, status, current_value, observed_at, created_at, updated_at)
              VALUES ('mt-observed', ${ORG}, 'm', 'count', 'proposed', 7, ${now()}, ${now() - 6 * DAY}, ${now()})`;
    expect((await findStarvedDecisions(sql, ORG)).length).toBe(1);
  });

  test('negative control — an active metric is not flagged (already ratified)', async () => {
    const sql = await openTestDb();
    const t = now() - 30 * DAY;
    await sql`INSERT INTO metrics (id, org_id, name, unit, status, created_at, updated_at)
              VALUES ('mt-live', ${ORG}, 'm2', 'count', 'active', ${t}, ${t})`;
    expect((await findStarvedDecisions(sql, ORG)).length).toBe(0);
  });

  test('four request queues awaiting a decision — each is flagged with its own decision capability', async () => {
    const sql = await openTestDb();
    const t = now() - 3 * DAY;
    await sql`INSERT INTO objective_review_requests (id, org_id, objective_id, requested_by, reason, state, created_at, updated_at)
              VALUES ('rq-1', ${ORG}, 'obj-x', 'agent:b1', '회고가 필요하다', 'pending', ${t}, ${t})`;
    await sql`INSERT INTO objective_challenges (id, org_id, objective_id, argument, opened_by, decision, impact, created_at, updated_at)
              VALUES ('ch-1', ${ORG}, 'obj-x', '유지할 가치가 있나', 'agent:b2', 'pending', '{}'::jsonb, ${t}, ${t})`;
    await sql`INSERT INTO declassify_requests (id, org_id, belief_memory_id, to_resources, requested_by, reason, state, req_key, created_at, updated_at)
              VALUES ('dq-1', ${ORG}, 'mem-x', '[]'::jsonb, 'agent:b1', '읽어야 한다', 'pending', 'k1', ${t}, ${t})`;
    await sql`INSERT INTO agent_suspension_requests (id, org_id, agent_id, requested_by, reason, state, created_at, updated_at)
              VALUES ('sq-1', ${ORG}, 'agent:b3', 'agent:b1', '비용 폭주', 'pending', ${t}, ${t})`;
    const found = await findStarvedDecisions(sql, ORG);
    const by = Object.fromEntries(found.map(f => [f.subject_id, f]));
    expect(Object.keys(by).sort()).toEqual(['ch-1', 'dq-1', 'rq-1', 'sq-1']);
    expect(by['rq-1']!.subject_kind).toBe('review_request');
    expect(by['rq-1']!.detail['requires_cap']).toEqual(['okr:write']);
    expect(by['ch-1']!.subject_kind).toBe('objective_challenge');
    expect(by['ch-1']!.detail['objective_id']).toBe('obj-x');
    expect(by['dq-1']!.detail['requires_cap']).toEqual(['belief:declassify']);
    expect(by['sq-1']!.detail['requires_cap']).toEqual(['agent:suspend']);
    expect(Math.round(by['sq-1']!.magnitude / DAY)).toBe(3);
  });

  test('negative control — a decided request and a request below the threshold are not flagged', async () => {
    const sql = await openTestDb();
    const old = now() - 30 * DAY, fresh = now() - DAY;
    await sql`INSERT INTO objective_review_requests (id, org_id, objective_id, requested_by, reason, state, created_at, updated_at)
              VALUES ('rq-done', ${ORG}, 'o', 'a', 'r', 'accepted', ${old}, ${old}), ('rq-fresh', ${ORG}, 'o', 'a', 'r', 'pending', ${fresh}, ${fresh})`;
    await sql`INSERT INTO objective_challenges (id, org_id, objective_id, argument, opened_by, decision, impact, created_at, updated_at)
              VALUES ('ch-kept', ${ORG}, 'o', 'x', 'a', 'keep', '{}'::jsonb, ${old}, ${old})`;
    await sql`INSERT INTO agent_suspension_requests (id, org_id, agent_id, requested_by, reason, state, created_at, updated_at)
              VALUES ('sq-gone', ${ORG}, 'agent:z', 'a', 'r', 'withdrawn', ${old}, ${old})`;
    expect((await findStarvedDecisions(sql, ORG)).length).toBe(0);
  });

  test('shows up **together with** review_churn — a different fact, not a duplicate', async () => {
    const sql = await openTestDb();
    await seedObjective(sql, 'obj-both', 'proposed', REVIEW_CHURN_THRESHOLD);
    await sql`UPDATE objectives SET created_at = ${now() - 9 * DAY}, updated_at = ${now() - 9 * DAY} WHERE id = 'obj-both'`;
    const scan = await listDerivedFriction(sql, ORG);
    const rules = scan.found.filter(f => f.subject_id === 'obj-both').map(f => f.rule).sort();
    expect(rules).toEqual(['decision_starved', 'review_churn']);
  });
});

describe('derived friction — sweep (surfaced only once, quiet = normal)', () => {
  beforeEach(async () => { const sql = await openTestDb(); await seedOrg(sql); });

  test('surfaces a finding in the audit log — one op + meta.rule', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim']);
    await seedAttention(sql, 'act-s', 'action');
    await seedMeetings(sql, 'act-s', MEETING_LOOP_THRESHOLD);
    await seedTask(sql, 'tk-s');
    await seedObjective(sql, 'obj-s', 'proposed', REVIEW_CHURN_THRESHOLD);

    const r = await sweepDerivedFriction(sql, ORG);
    expect(r.found).toBe(3);
    expect(r.emitted).toBe(3);
    const rows = await queryAudit(sql, { op: 'FRICTION_DERIVED' });
    expect(rows.length).toBe(3);
    expect(new Set(rows.map((a) => (a.meta_json as { rule?: string }).rule)))
      .toEqual(new Set(['meeting_loop', 'task_starved', 'review_churn']));
    expect(rows.every((a) => a.actor === 'system:friction')).toBe(true);
  });

  test('the same friction is not recorded twice (a persisting state does not become an event on every beat)', async () => {
    const sql = await openTestDb();
    await seedAttention(sql, 'act-t', 'action');
    await seedMeetings(sql, 'act-t', MEETING_LOOP_THRESHOLD);
    expect((await sweepDerivedFriction(sql, ORG)).emitted).toBe(1);
    const second = await sweepDerivedFriction(sql, ORG);
    expect(second.found).toBe(1);
    expect(second.emitted).toBe(0);
    expect((await queryAudit(sql, { op: 'FRICTION_DERIVED' })).length).toBe(1);
  });

  test('negative control — with no friction no audit record is left', async () => {
    const sql = await openTestDb();
    await seedResident(sql, 'agent:w', ['task:claim']);
    await seedAttention(sql, 'act-u', 'action');
    await seedMeetings(sql, 'act-u', MEETING_LOOP_THRESHOLD - 1);
    await seedTask(sql, 'tk-u', { ageMs: 60_000 });
    await seedObjective(sql, 'obj-u', 'proposed', REVIEW_CHURN_THRESHOLD - 1);
    const r = await sweepDerivedFriction(sql, ORG);
    expect(r.found).toBe(0);
    expect((await queryAudit(sql, { op: 'FRICTION_DERIVED' })).length).toBe(0);
  });

  test('org boundary — friction of another org is not counted', async () => {
    const sql = await openTestDb();
    await sql`INSERT INTO orgs (id, name, created_at) VALUES ('org:other', 'other', ${now()}) ON CONFLICT DO NOTHING`;
    await seedAttention(sql, 'act-v', 'action');
    await seedMeetings(sql, 'act-v', MEETING_LOOP_THRESHOLD);
    const scan = await listDerivedFriction(sql, 'org:other');
    expect(scan.found.length).toBe(0);
  });
});

describe('derived friction — read surface (GET /api/org/friction)', () => {
  test('reads the status with admin:read — 403 without the capability', async () => {
    const sql = await openTestDb();
    await seedOrgWithMembers(sql, ORG, ['ops']);
    await seedAttention(sql, 'act-r', 'action');
    await seedMeetings(sql, 'act-r', MEETING_LOOP_THRESHOLD);

    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const admin = (await issueToken(sql, { sub: 'ops', caps: ['admin:read'], org: ORG, privateKey })).token;
      const resident = (await issueToken(sql, { sub: 'w', caps: ['task:claim', 'memory:read'], org: ORG, privateKey })).token;
      const H = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

      // It does not open with a resident-grade token — a boundary so that it does not create behavioural pressure.
      expect((await fetch(`${base}/api/org/friction`, { headers: H(resident) })).status).toBe(403);

      const res = await fetch(`${base}/api/org/friction`, { headers: H(admin) });
      expect(res.status).toBe(200);
      const body = await res.json() as { count: number; friction: Array<{ rule: string; subject_id: string }>; blind: unknown };
      expect(body.count).toBe(1);
      expect(body.friction[0]!.rule).toBe('meeting_loop');
      expect(body.friction[0]!.subject_id).toBe('act-r');
      expect(body.blind).toEqual({ meeting_unmapped_ref: 0, task_undecidable: 0 });
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
