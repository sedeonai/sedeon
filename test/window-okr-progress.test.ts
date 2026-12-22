import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  registerMetric, setMetricValue, defineKR, updateKR, setObjective,
  getMetricHistory, getMetricHistoryWindow, getMetricValuesAt, renderOkrProgress,
  proposeKR, ratifyKR, ratifyKRDetailed, retireKR, claimKROutcome, listOpenKRClaims,
  countKRsByReviewStatus, parseEndDate, normalizeEndDate,
} from '../src/okr.ts';
import { isReviewOverdue, findObjectivesWithUnreadableEndDate } from '../src/objective-review.ts';
import { createOrgNode, addNodeMember, endorseObjective } from '../src/org-node.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T0 = Date.parse('2026-10-01T00:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function series(sql: SQL, org: string, name: string, values: number[], start = T0): Promise<string> {
  const id = await registerMetric(sql, { org_id: org, name });
  for (let i = 0; i < values.length; i++) await setMetricValue(sql, { org_id: org, name, value: values[i]!, ts: start + i * 1000 });
  return id;
}

describe('metric history keeps the recent rows, and a goalpost is judged by the value at the time of the change', () => {
  test('getMetricHistory returns the latest limit rows (oldest first) · says the window has more', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-hist';
    await seedOrg(sql, ORG, ['a']);
    const mid = await series(sql, ORG, 'm', Array.from({ length: 105 }, (_, i) => i));
    const hist = await getMetricHistory(sql, mid);
    expect(hist.length).toBe(100);
    expect(hist[0]!.value).toBe(5);
    expect(hist[99]!.value).toBe(104);
    const w = await getMetricHistoryWindow(sql, mid, 100);
    expect(w.window).toMatchObject({ shown: 100, more: true, total: null, limit: 100 });
    const all = await getMetricHistoryWindow(sql, mid, 200);
    expect(all.rows.length).toBe(105);
    expect(all.window.more).toBe(false);
  });

  test('getMetricValuesAt — the one observation that was valid at each time (+ the latest)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-at';
    await seedOrg(sql, ORG, ['a']);
    const mid = await series(sql, ORG, 'm', Array.from({ length: 105 }, (_, i) => i));
    const vals = await getMetricValuesAt(sql, mid, [T0 + 50_500, T0 - 1], { includeLatest: true });
    expect(vals.map(v => v.value)).toEqual([50, 104]);
    expect((await getMetricValuesAt(sql, mid, [T0 + 50_500])).map(v => v.value)).toEqual([50]);
  });

  test('a metric over 100 rows — easing after recovery is not a goalpost move (it used to be falsely suspected from the 100th value)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-goal-fp';
    await seedOrg(sql, ORG, ['a']);
    // the first 100 are poor (10), then it recovers (90). After recovering the target is lowered 100→80 (realism while on-track).
    await series(sql, ORG, 'cust', [...Array<number>(100).fill(10), ...Array<number>(10).fill(90)]);
    const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'reach N', metric: 'cust', target: 100, baseline: 0, ts: T0 });
    await updateKR(sql, kid, { target: 80, changed_by: 'agent:ceo', ts: T0 + 109_500 });
    const out = await renderOkrProgress(sql, ORG, { nowTs: T0 + 200_000 });
    expect(out).toContain('criteria relaxed');
    expect(out).not.toContain('goalpost suspected');
  });

  test('a metric over 100 rows — easing after a drop is caught as a goalpost move (it used to be missed because the 100th value was on-track)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-goal-fn';
    await seedOrg(sql, ORG, ['a']);
    await series(sql, ORG, 'cust', [...Array<number>(100).fill(95), ...Array<number>(10).fill(10)]);
    const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'reach N', metric: 'cust', target: 100, baseline: 0, ts: T0 });
    await updateKR(sql, kid, { target: 40, changed_by: 'agent:ceo', ts: T0 + 109_500 });
    const out = await renderOkrProgress(sql, ORG, { nowTs: T0 + 200_000 });
    expect(out).toContain('goalpost suspected (off-track when changed)');
  });
});

describe('when narrowed to the working set, it says so', () => {
  test('a node resident with no endorsed objectives still gets the section, with the number left out and where to read (titles are not included)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-ws';
    await seedOrg(sql, ORG, ['ops', 'obs']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'OPS_OBJECTIVE_TITLE', status: 'active' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'UNENDORSED_TITLE', status: 'active' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'OPS_KR_MARKER' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O2', description: 'UNENDORSED_KR_MARKER' });
    const nodeOps = await createOrgNode(sql, { trust_domain_id: ORG, label: 'ops', kind: 'team' });
    const nodeObs = await createOrgNode(sql, { trust_domain_id: ORG, label: 'obs', kind: 'team' });
    await addNodeMember(sql, nodeOps, 'ops');
    await addNodeMember(sql, nodeObs, 'obs');
    const [o1] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${ORG} AND objective_ref = 'O1'`;
    await endorseObjective(sql, nodeOps, o1!.id);

    const obs = await renderOkrProgress(sql, ORG, { agent_id: 'obs' });
    expect(obs).toContain('## OKR Progress');
    expect(obs).toContain('+2 active objectives · 2 active KRs outside your org node\'s working set');
    expect(obs).toContain('okr.list_objectives');
    expect(obs).not.toContain('UNENDORSED_TITLE');
    expect(obs).not.toContain('UNENDORSED_KR_MARKER');
    expect(obs).not.toContain('no active KR');

    const ops = await renderOkrProgress(sql, ORG, { agent_id: 'ops' });
    expect(ops).toContain('OPS_KR_MARKER');
    expect(ops).toContain('+1 active objective · 1 active KR outside');
    expect(ops).not.toContain('UNENDORSED_KR_MARKER');

    const all = await renderOkrProgress(sql, ORG);
    expect(all).toContain('UNENDORSED_KR_MARKER');
    expect(all).not.toContain('outside your org node');
  });
});

describe('counts active KRs left out because their objective is not active', () => {
  test('a ratified KR under a proposed objective stays as a count instead of a name, and the ratification result warns', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-inactive';
    await seedOrg(sql, ORG, ['agent:b1']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'live objective', status: 'active' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'LIVE_KR_MARKER' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'not adopted yet', status: 'proposed' });
    const p = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O2', description: 'HIDDEN_KR_MARKER', kr_type: 'learning' });
    const r = await ratifyKRDetailed(sql, p.id, { org_id: ORG });
    expect(r.active).toBe(true);
    expect(r.warning).toContain('O2');
    expect(r.warning).toContain('proposed');

    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('LIVE_KR_MARKER');
    expect(out).not.toContain('HIDDEN_KR_MARKER');                          // the name is still not included
    expect(out).toContain('1 active KR under objectives that are not active');
    expect(out).toContain('O2 [proposed] ×1');
    expect(out).toContain('okr.list_krs');
  });

  test('a ratification under an active objective has no warning', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-inactive-ok';
    await seedOrg(sql, ORG, ['agent:b1']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'live', status: 'active' });
    const p = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: 'k', kr_type: 'learning' });
    const r = await ratifyKRDetailed(sql, p.id, { org_id: ORG });
    expect(r.active).toBe(true);
    expect(r.warning).toBeUndefined();
  });
});

describe('KR sentence of a claim awaiting a verdict', () => {
  test('a long sentence is cut with a marker and the full text is given separately · a short sentence stays as it is', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-claim';
    await seedOrg(sql, ORG, ['agent:b1', 'user:auth']);
    const long = `${'a'.repeat(150)} the target is 42 accounts with condition Z ${'b'.repeat(100)}`;
    const k1 = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: long, kr_type: 'learning' });
    expect(await ratifyKR(sql, k1.id, { org_id: ORG })).toBe(true);
    const k2 = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: 'short KR', kr_type: 'learning' });
    expect(await ratifyKR(sql, k2.id, { org_id: ORG })).toBe(true);
    await claimKROutcome(sql, { org_id: ORG, kr_id: k1.id, outcome: 'satisfied', evidence_kind: 'self_report', note: 'n', actor: 'agent:b1' });
    await claimKROutcome(sql, { org_id: ORG, kr_id: k2.id, outcome: 'satisfied', evidence_kind: 'self_report', note: 'n', actor: 'agent:b1' });
    const claims = await listOpenKRClaims(sql, ORG);
    const c1 = claims.find(c => c.kr_id === k1.id)!;
    const c2 = claims.find(c => c.kr_id === k2.id)!;
    expect(c1.kr_description).toBe(long);
    expect(c1.kr_head.startsWith(long.slice(0, 160))).toBe(true);
    expect(c1.kr_head).toContain(`… [+${long.length - 160} chars`);
    expect(c1.kr_head).toContain('kr_description');
    expect(c2.kr_head).toBe('short KR');
    expect(c2.kr_description).toBe('short KR');
  });
});

describe('KR count left out by a scoped list · end_date normalization', () => {
  test('countKRsByReviewStatus — count per status (a missing status has no key)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-count';
    await seedOrg(sql, ORG, ['agent:b1']);
    const a = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: 'stays active', kr_type: 'learning' });
    expect(await ratifyKR(sql, a.id, { org_id: ORG })).toBe(true);
    const b = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: 'will retire', kr_type: 'learning' });
    expect(await ratifyKR(sql, b.id, { org_id: ORG })).toBe(true);
    expect(await retireKR(sql, b.id, 'user:auth', { reason: 'quarter ended' })).toBe(true);
    await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O2', description: 'still proposed', kr_type: 'learning' });
    expect(await countKRsByReviewStatus(sql, ORG)).toEqual({ active: 1, retired: 1, proposed: 1 });
    expect(await countKRsByReviewStatus(sql, ORG, { objective_ref: 'O2' })).toEqual({ proposed: 1 });
  });

  test('parseEndDate / normalizeEndDate — a date (time) becomes a date, anything else is refused', () => {
    expect(parseEndDate('2026-11-30')).toBe('2026-11-30');
    expect(parseEndDate('2026-11-30T23:59:59Z')).toBe('2026-11-30');
    expect(parseEndDate('2026-11-30T23:59:59.000+09:00')).toBe('2026-11-30');
    expect(parseEndDate('2026/11/30')).toBe('2026-11-30');
    expect(parseEndDate('2026-11/30')).toBeNull();
    expect(parseEndDate('2026-02-30')).toBeNull();
    expect(parseEndDate('Q4')).toBeNull();
    expect(parseEndDate(null)).toBeNull();
    expect(normalizeEndDate('  ')).toBeNull();
    expect(normalizeEndDate('2026-11-30T10:00:00Z')).toBe('2026-11-30');
    expect(() => normalizeEndDate('2026-q3')).toThrow(/end_date must be a calendar date/);
  });

  test('setObjective stores a datetime as a date and throws if it is not a date · an old row is shown to be outside the queue judgement', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-enddate';
    await seedOrg(sql, ORG, ['a']);
    const id = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'dated', end_date: '2026-06-30T23:59:59Z' });
    const [row] = await sql<Array<{ end_date: string }>>`SELECT end_date FROM objectives WHERE id = ${id}`;
    expect(row!.end_date).toBe('2026-06-30');
    expect(isReviewOverdue(row!.end_date, Date.parse('2026-07-15T12:00:00Z'))).toBe(true);
    await expect(setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'bad', end_date: 'Q4' })).rejects.toThrow(/end_date must be a calendar date/);
    // a row that went in before validation (direct UPDATE) — the fact that it is outside judgement shows up in the list.
    const legacy = await setObjective(sql, { org_id: ORG, objective_ref: 'O3', title: 'legacy' });
    await sql`UPDATE objectives SET end_date = 'end of year' WHERE id = ${legacy}`;
    const unreadable = await findObjectivesWithUnreadableEndDate(sql, ORG);
    expect(unreadable.map(u => [u.objective_ref, u.end_date])).toEqual([['O3', 'end of year']]);
  });
});
