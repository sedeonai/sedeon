import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  registerMetric, setMetricValue, listMetrics,
  defineKR, resolveKR, getKRsWithProgress, computeProgress, renderOkrProgress,
  bindMetricSource, refreshMetric, refreshOrgMetrics, getMetricHistory,
} from '../src/okr.ts';
import { observe, type Connector } from '../src/connectors.ts';
import { ulid, now } from '../src/db.ts';
import { setOrgMemory, getOrgPreamble } from '../src/org.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:okr-test';

describe('OKR Phase 1 — metric registry + measurement-belief KR', () => {
  beforeEach(async () => { await openTestDb(); });

  test('OKR-1: register metric + set value + metric-backed KR → progress computed', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'active_customers', unit: ' customers' });
    expect(await setMetricValue(sql, { org_id: ORG, name: 'active_customers', value: 432, updated_by: 'agent:alice' })).toBe(true);

    const kid = await defineKR(sql, {
      org_id: ORG, objective_ref: 'O1: sustainable business',
      description: 'Reach 1500 paying customers',
      metric: 'active_customers', target: 1500, direction: 'increase',
    });
    expect(kid).toBeTruthy();

    const krs = await getKRsWithProgress(sql, ORG);
    expect(krs.length).toBe(1);
    const k = krs[0]!;
    expect(k.status).toBe('metric_backed');
    expect(k.current_value).toBe(432);
    expect(k.target).toBe(1500);
    expect(k.metric_name).toBe('active_customers');
    expect(k.progress).toBeCloseTo(432 / 1500, 5);
  });

  test('OKR-2: KR without a resolvable metric → unresolved (not dropped)', async () => {
    const sql = await openTestDb();
    const kid = await defineKR(sql, {
      org_id: ORG, objective_ref: 'O1', description: 'Improve customer satisfaction',
    });
    expect(kid).toBeTruthy();
    const krs = await getKRsWithProgress(sql, ORG);
    expect(krs.length).toBe(1);
    expect(krs[0]!.status).toBe('unresolved');
    expect(krs[0]!.metric_id).toBeNull();
    expect(krs[0]!.progress).toBeNull();

    const kid2 = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'X', metric: 'no_such_metric' });
    const k2 = (await getKRsWithProgress(sql, ORG)).find(k => k.id === kid2)!;
    expect(k2.status).toBe('unresolved');
  });

  test('OKR-3: resolve an unresolved KR by binding a metric → metric_backed', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'nps' });
    await setMetricValue(sql, { org_id: ORG, name: 'nps', value: 38 });
    const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'Improve satisfaction' });
    expect((await getKRsWithProgress(sql, ORG))[0]!.status).toBe('unresolved');

    expect(await resolveKR(sql, kid, { org_id: ORG, metric: 'nps', target: 50, direction: 'increase' })).toBe(true);
    const k = (await getKRsWithProgress(sql, ORG))[0]!;
    expect(k.status).toBe('metric_backed');
    expect(k.current_value).toBe(38);
    expect(k.target).toBe(50);

    expect(await resolveKR(sql, kid, { org_id: ORG, metric: 'ghost' })).toBe(false);
  });

  test('OKR-4: computeProgress handles increase/decrease/maintain + baseline', () => {
    expect(computeProgress('increase', 60, 100, 40)).toBeCloseTo((60 - 40) / (100 - 40), 5);
    expect(computeProgress('increase', 150, 100, 0)).toBe(1);
    expect(computeProgress('decrease', 5, 2, 8)).toBeCloseTo((8 - 5) / (8 - 2), 5);
    expect(computeProgress('decrease', 1, 2, 8)).toBe(1);
    expect(computeProgress('maintain', 14, 12, null)).toBe(1);
    expect(computeProgress('maintain', 6, 12, null)).toBeCloseTo(0.5, 5);
    expect(computeProgress('increase', null, 100, 0)).toBeNull();
    expect(computeProgress('increase', 50, null, 0)).toBeNull();
  });

  test('OKR-5: progress surfaces in getOrgPreamble (always-in-context)', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: ORG, org_id: ORG, kind: 'mission', content: 'Win SMB.' });
    await registerMetric(sql, { org_id: ORG, name: 'active_customers', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'active_customers', value: 432 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1: ARR growth', description: 'Reach 1500 customers', metric: 'active_customers', target: 1500 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1: ARR growth', description: 'Improve satisfaction' });

    const preamble = await getOrgPreamble(sql, ORG);
    expect(preamble).toContain('Win SMB.');
    expect(preamble).toContain('## OKR Progress');
    expect(preamble).toContain('O1: ARR growth');
    expect(preamble).toContain('432');
    expect(preamble).toContain('1500');
    expect(preamble).toContain('29%');
    expect(preamble).toContain('[unresolved] Improve satisfaction');
  });

  test('OKR-6: empty org → no OKR Progress section / empty preamble', async () => {
    const sql = await openTestDb();
    expect(await renderOkrProgress(sql, ORG)).toBe('');
    expect(await getOrgPreamble(sql, ORG)).toBe('');
  });

  test('OKR-7: org-scoped — no cross-org leak', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: 'org:a', name: 'm' });
    await setMetricValue(sql, { org_id: 'org:a', name: 'm', value: 1 });
    await defineKR(sql, { org_id: 'org:a', objective_ref: 'OA', description: 'A goal', metric: 'm', target: 10 });
    await registerMetric(sql, { org_id: 'org:b', name: 'm' });

    expect((await getKRsWithProgress(sql, 'org:a')).length).toBe(1);
    expect((await getKRsWithProgress(sql, 'org:b')).length).toBe(0);
    expect((await listMetrics(sql, 'org:b')).length).toBe(1);
    expect((await listMetrics(sql, 'org:a')).every(m => m.org_id === 'org:a')).toBe(true);
  });

  test('OKR-8: re-registering a metric is idempotent (keeps id + value)', async () => {
    const sql = await openTestDb();
    const id1 = await registerMetric(sql, { org_id: ORG, name: 'wau', unit: 'users' });
    await setMetricValue(sql, { org_id: ORG, name: 'wau', value: 100 });
    const id2 = await registerMetric(sql, { org_id: ORG, name: 'wau', unit: 'weekly users', description: 'updated' });
    expect(id2).toBe(id1);
    const m = (await listMetrics(sql, ORG))[0]!;
    expect(m.current_value).toBe(100);
    expect(m.unit).toBe('weekly users');
  });
});

async function insertEvent(sql: any, org_id: string, kind: string, ts: number): Promise<void> {
  const id = ulid(ts);
  await sql`
    INSERT INTO events (id, ts, recorded_at, agent_id, user_id, org_id, kind, content, content_hash)
    VALUES (${id}, ${ts}, ${ts}, ${'agent:x'}, ${org_id}, ${org_id}, ${kind}, ${'c'}, ${id})
  `;
}

describe('OKR Phase 2 — connector (event_count) auto-refresh', () => {
  beforeEach(async () => { await openTestDb(); });

  test('P2-1: event_count connector counts org-scoped events and fills the metric', async () => {
    const sql = await openTestDb();
    const tNow = now();
    for (let i = 0; i < 3; i++) await insertEvent(sql, ORG, 'challenge', tNow - i * 1000);
    await insertEvent(sql, ORG, 'other', tNow);            // other kind — must not be counted
    await insertEvent(sql, 'org:other', 'challenge', tNow); // other org — must not be counted

    await registerMetric(sql, { org_id: ORG, name: 'challenges_total', unit: '' });
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'challenges_total', source_kind: 'event_count', source_config: { event_kind: 'challenge' } })).toBe(true);

    const results = await refreshOrgMetrics(sql, ORG);
    expect(results.length).toBe(1);
    expect(results[0]!.value).toBe(3);

    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'challenges_total')!;
    expect(m.current_value).toBe(3);
    expect(m.updated_by).toBe('source:event_count');
  });

  test('P2-2: window_days bounds the count', async () => {
    const sql = await openTestDb();
    const tNow = now();
    await insertEvent(sql, ORG, 'meeting', tNow - 1000);
    await insertEvent(sql, ORG, 'meeting', tNow - 100 * 86_400_000);
    await registerMetric(sql, { org_id: ORG, name: 'recent_meetings' });
    await bindMetricSource(sql, { org_id: ORG, name: 'recent_meetings', source_kind: 'event_count', source_config: { event_kind: 'meeting', window_days: 90 } });

    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBe(1);
  });

  test('P2-3: every value change is recorded in append-only history (manual + connector)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'h', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'h', value: 10, updated_by: 'agent:alice' });
    await setMetricValue(sql, { org_id: ORG, name: 'h', value: 20, updated_by: 'agent:alice' });
    const mid = (await listMetrics(sql, ORG)).find(x => x.name === 'h')!.id;
    const hist = await getMetricHistory(sql, mid);
    expect(hist.length).toBe(2);
    expect(hist.map(o => o.value)).toEqual([10, 20]);
    expect(hist[0]!.source).toBe('agent:alice');
  });

  test('P2-4: connector returning null leaves the stale value untouched', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'rate' });
    await setMetricValue(sql, { org_id: ORG, name: 'rate', value: 0.5 });
    await bindMetricSource(sql, { org_id: ORG, name: 'rate', source_kind: 'job_success_rate', source_config: {} });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBeNull();
    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'rate')!;
    expect(m.current_value).toBe(0.5);
  });

  test('event_count without event_kind counts ALL events (symmetric with message_volume)', async () => {
    const sql = await openTestDb();
    const tNow = now();
    await insertEvent(sql, ORG, 'utterance', tNow);
    await insertEvent(sql, ORG, 'challenge', tNow);
    await registerMetric(sql, { org_id: ORG, name: 'all_events' });
    await bindMetricSource(sql, { org_id: ORG, name: 'all_events', source_kind: 'event_count', source_config: {} });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBe(2);
  });

  test('P2-5: unknown connector kind is rejected at bind time', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'z' });
    await expect(bindMetricSource(sql, { org_id: ORG, name: 'z', source_kind: 'rm -rf', source_config: {} }))
      .rejects.toThrow(/unknown connector/);
  });

  test('P2-6: refreshMetric end-to-end feeds KR progress', async () => {
    const sql = await openTestDb();
    const tNow = now();
    for (let i = 0; i < 5; i++) await insertEvent(sql, ORG, 'canon_promotion', tNow - i * 1000);
    const id = await registerMetric(sql, { org_id: ORG, name: 'canon_promotions' });
    await bindMetricSource(sql, { org_id: ORG, name: 'canon_promotions', source_kind: 'event_count', source_config: { event_kind: 'canon_promotion' } });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'Promote 10 canon', metric: 'canon_promotions', target: 10, direction: 'increase' });

    const v = await refreshMetric(sql, { id, org_id: ORG, source_kind: 'event_count', source_config: { event_kind: 'canon_promotion' } });
    expect(v).toBe(5);
    const k = (await getKRsWithProgress(sql, ORG))[0]!;
    expect(k.current_value).toBe(5);
    expect(k.progress).toBeCloseTo(0.5, 5);
  });
});

async function insertMeeting(sql: any, org_id: string, state: string, ts: number): Promise<void> {
  const id = ulid(ts);
  await sql`
    INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, created_at)
    VALUES (${id}, ${org_id}, ${'t'}, ${'sync'}, ${'agent:x'}, ${'agent:x'}, ${state}, ${ts})
  `;
}
async function insertMessage(sql: any, org_id: string, speech_act: string, ts: number): Promise<void> {
  const id = ulid(ts);
  await sql`
    INSERT INTO messages (id, ts, from_agent, to_agent, speech_act, scope, org_id)
    VALUES (${id}, ${ts}, ${'agent:a'}, ${'agent:b'}, ${speech_act}, ${'workspace'}, ${org_id})
  `;
}
async function insertJob(sql: any, org_id: string, kind: string, state: string, ts: number): Promise<void> {
  const id = ulid(ts);
  await sql`
    INSERT INTO jobs (id, kind, payload, state, triggered_by, org_id, created_at)
    VALUES (${id}, ${kind}, ${sql.json({ n: id })}, ${state}, ${'cron'}, ${org_id}, ${ts})
  `;
}

describe('OKR Phase 2 — meeting_count / message_volume / job_success_rate', () => {
  beforeEach(async () => { await openTestDb(); });

  test('P2-7: meeting_count counts org meetings, optional state filter', async () => {
    const sql = await openTestDb();
    const tNow = now();
    await insertMeeting(sql, ORG, 'closed', tNow);
    await insertMeeting(sql, ORG, 'closed', tNow - 1000);
    await insertMeeting(sql, ORG, 'scheduled', tNow);          // excluded by the state filter
    await insertMeeting(sql, 'org:other', 'closed', tNow);     // other org excluded

    await registerMetric(sql, { org_id: ORG, name: 'closed_meetings' });
    await bindMetricSource(sql, { org_id: ORG, name: 'closed_meetings', source_kind: 'meeting_count', source_config: { state: 'closed' } });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBe(2);
  });

  test('P2-8: message_volume counts org messages, optional speech_act filter', async () => {
    const sql = await openTestDb();
    const tNow = now();
    await insertMessage(sql, ORG, 'DECIDE', tNow);
    await insertMessage(sql, ORG, 'DECIDE', tNow - 1000);
    await insertMessage(sql, ORG, 'INFORM', tNow);             // excluded by the speech_act filter
    await insertMessage(sql, 'org:other', 'DECIDE', tNow);     // other org excluded

    await registerMetric(sql, { org_id: ORG, name: 'decisions' });
    await bindMetricSource(sql, { org_id: ORG, name: 'decisions', source_kind: 'message_volume', source_config: { speech_act: 'DECIDE' } });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBe(2);
  });

  test('P2-9: job_success_rate = done/(done+failed), pending excluded', async () => {
    const sql = await openTestDb();
    const tNow = now();
    await insertJob(sql, ORG, 'k', 'done', tNow);
    await insertJob(sql, ORG, 'k', 'done', tNow - 1000);
    await insertJob(sql, ORG, 'k', 'done', tNow - 2000);
    await insertJob(sql, ORG, 'k', 'failed', tNow - 3000);
    await insertJob(sql, ORG, 'k', 'pending', tNow - 4000);    // non-terminal → excluded from the denominator

    await registerMetric(sql, { org_id: ORG, name: 'job_health', unit: '%' });
    await bindMetricSource(sql, { org_id: ORG, name: 'job_health', source_kind: 'job_success_rate', source_config: {} });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBeCloseTo(3 / 4, 5);
  });

  test('P2-10: job_success_rate returns null when no terminal jobs (stale preserved)', async () => {
    const sql = await openTestDb();
    await insertJob(sql, ORG, 'k', 'pending', now());
    await registerMetric(sql, { org_id: ORG, name: 'jh2' });
    await setMetricValue(sql, { org_id: ORG, name: 'jh2', value: 0.9 });
    await bindMetricSource(sql, { org_id: ORG, name: 'jh2', source_kind: 'job_success_rate', source_config: {} });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBeNull();
    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'jh2')!;
    expect(m.current_value).toBe(0.9);
  });
});

async function insertCanonBelief(sql: any, org_id: string, canon: boolean, ts: number): Promise<void> {
  const id = ulid(ts);
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, content_hash, topic_summary, created_at, valid_at, last_accessed, source_event_ids)
    VALUES (${id}, ${org_id}, ${org_id}, ${'agent:x'}, ${'semantic'}, ${'persona'}, ${'belief'}, ${'agent:x'},
            ${id}, ${'b'}, ${ts}, ${ts}, ${ts}, ${sql.json([])})
  `;
  if (canon) await sql`UPDATE memories SET meta_json = ${sql.json({ canon: 'true' })} WHERE id = ${id}`;
}
async function insertAction(sql: any, org_id: string, status: string, ts: number): Promise<void> {
  const id = ulid(ts);
  await sql`
    INSERT INTO action_items (id, org_id, description, status, created_at)
    VALUES (${id}, ${org_id}, ${'do x'}, ${status}, ${ts})
  `;
}

describe('OKR — dogfood connectors (canon_count / action_completion_rate)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('canon_count counts org canon beliefs only (non-canon + other org excluded)', async () => {
    const sql = await openTestDb();
    const tNow = now();
    await insertCanonBelief(sql, ORG, true, tNow);
    await insertCanonBelief(sql, ORG, true, tNow - 1000);
    await insertCanonBelief(sql, ORG, false, tNow);            // not canon → excluded
    await insertCanonBelief(sql, 'org:other', true, tNow);     // other org → excluded

    await registerMetric(sql, { org_id: ORG, name: 'canon' });
    await bindMetricSource(sql, { org_id: ORG, name: 'canon', source_kind: 'canon_count', source_config: {} });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBe(2);
  });

  test('action_completion_rate = done/total', async () => {
    const sql = await openTestDb();
    const tNow = now();
    await insertAction(sql, ORG, 'done', tNow);
    await insertAction(sql, ORG, 'done', tNow - 1000);
    await insertAction(sql, ORG, 'pending', tNow - 2000);
    await insertAction(sql, ORG, 'in_progress', tNow - 3000);
    await insertAction(sql, 'org:other', 'done', tNow);        // other org → excluded

    await registerMetric(sql, { org_id: ORG, name: 'completion_rate' });
    await bindMetricSource(sql, { org_id: ORG, name: 'completion_rate', source_kind: 'action_completion_rate', source_config: {} });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBeCloseTo(2 / 4, 5);
  });

  test('action_completion_rate returns null when no actions (stale preserved, distinct from 0)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'cr2' });
    await setMetricValue(sql, { org_id: ORG, name: 'cr2', value: 0.5 });
    await bindMetricSource(sql, { org_id: ORG, name: 'cr2', source_kind: 'action_completion_rate', source_config: {} });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBeNull();
    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'cr2')!;
    expect(m.current_value).toBe(0.5);
  });
});

const constConn = (v: number | null): Connector => ({ kind: 'const', evaluate: async () => v });

describe('Reality Contract — Observation Type Migration', () => {
  beforeEach(async () => { await openTestDb(); });

  test('RC-1: observe() wraps a value into an Observation Success', async () => {
    const sql = await openTestDb();
    const ob = await observe(constConn(42), sql, { org_id: ORG, config: {}, nowTs: 1000 }, {
      provenance: 'source:event_count', key: 'metric:x',
    });
    expect(ob.status).toBe('observed');
    expect(ob.value).toBe(42);
    expect(ob.observed_at).toBe(1000);
    expect(ob.provenance).toBe('source:event_count');
    expect(ob.key).toBe('metric:x');                            // confidence is deliberately absent — no made-up confidence is attached
    expect(ob.drift).toBeNull();
    expect('confidence' in ob).toBe(false);
  });

  test('RC-2: observe() null → Observation Failure(not_observed), value null', async () => {
    const sql = await openTestDb();
    const ob = await observe(constConn(null), sql, { org_id: ORG, config: {}, nowTs: 1000 }, { prevValue: 7 });
    expect(ob.status).toBe('not_observed');
    expect(ob.value).toBeNull();
    expect(ob.drift).toBeNull();
  });

  test('observe() computes drift = value − prevValue (the change, not an absolute value)', async () => {
    const sql = await openTestDb();
    const up = await observe(constConn(30), sql, { org_id: ORG, config: {}, nowTs: 1 }, { prevValue: 12 });
    expect(up.drift).toBe(18);
    const down = await observe(constConn(5), sql, { org_id: ORG, config: {}, nowTs: 2 }, { prevValue: 12 });
    expect(down.drift).toBe(-7);
  });

  test('RC-4: refreshMetric Success persists status=observed + drift in the stream', async () => {
    const sql = await openTestDb();
    await insertEvent(sql, ORG, 'meeting', now());
    await registerMetric(sql, { org_id: ORG, name: 'mc', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'mc', value: 5, updated_by: 'agent:seed' });
    await bindMetricSource(sql, { org_id: ORG, name: 'mc', source_kind: 'event_count', source_config: { event_kind: 'meeting' } });

    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBe(1);
    const hist = await getMetricHistory(sql, r!.metric_id);
    expect(hist.map(o => o.value)).toEqual([5, 1]);
    expect(hist[1]!.drift).toBe(-4);
  });

  test('RC-5: refreshMetric not_observed → stale preserved + durable absence row (getMetricHistory excludes it)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'sr', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'sr', value: 0.9, updated_by: 'agent:seed' });
    await bindMetricSource(sql, { org_id: ORG, name: 'sr', source_kind: 'job_success_rate', source_config: {} });

    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBeNull();
    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'sr')!;
    expect(m.current_value).toBe(0.9);

    expect((await getMetricHistory(sql, r!.metric_id)).length).toBe(1);
    const allRows = await sql`SELECT value, status FROM metric_observations WHERE metric_id = ${r!.metric_id} ORDER BY observed_at ASC`;
    expect(allRows.length).toBe(2);
    expect(allRows[1]!.status).toBe('not_observed');
    expect(allRows[1]!.value).toBeNull();
  });

  test('RC-6: renderOkrProgress flags NOT OBSERVED on a stale value (§32 step0②)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'sr', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'sr', value: 0.9, updated_by: 'agent:seed' });
    await bindMetricSource(sql, { org_id: ORG, name: 'sr', source_kind: 'job_success_rate', source_config: {} });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O: reliability', description: 'success rate', metric: 'sr', target: 1, direction: 'increase' });

    await refreshOrgMetrics(sql, ORG);
    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('0.9');
    expect(out).toContain('NOT OBSERVED');
  });

  test('RC-7: renderOkrProgress shows value drift (Δ) after a connector change', async () => {
    const sql = await openTestDb();
    await insertEvent(sql, ORG, 'meeting', now());
    await registerMetric(sql, { org_id: ORG, name: 'mc', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'mc', value: 5, updated_by: 'agent:seed' });
    await bindMetricSource(sql, { org_id: ORG, name: 'mc', source_kind: 'event_count', source_config: { event_kind: 'meeting' } });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O: cadence', description: 'meetings', metric: 'mc', target: 10, direction: 'increase' });

    await refreshOrgMetrics(sql, ORG);
    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('Δ-4');
  });
});
