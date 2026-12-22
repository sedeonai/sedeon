import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid } from '../src/db.ts';
import {
  registerMetric, setMetricValue, bindMetricSource,
  defineKR, updateKR, resolveKR, getKRHistory, getKRsWithProgress, renderOkrProgress,
  isRelaxation, auditKR, auditObjective, krOffTrackFrame,
} from '../src/okr.ts';
import type { KRRevision, MetricObservation } from '../src/okr.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:okr-hist';

describe('OKR KR definition history (belief supersede)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('defineKR → one KR belief + anchor link', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'decisions' });
    const kid = await defineKR(sql, {
      org_id: ORG, objective_ref: 'O1', description: '주간 결정 ≥ 3',
      metric: 'decisions', target: 3, direction: 'increase', baseline: 0,
    });
    const row = await sql<Array<{ belief_id: string | null; anchor_id: string | null }>>`
      SELECT belief_id, anchor_id FROM key_results WHERE id = ${kid}`;
    expect(row[0]!.belief_id).toBeTruthy();
    expect(row[0]!.anchor_id).toBeTruthy();

    const hist = await getKRHistory(sql, kid);
    expect(hist.length).toBe(1);
    expect(hist[0]!.target).toBe(3);
    expect(hist[0]!.change_kind).toBe('create');
    expect(hist[0]!.invalid_at).toBeNull();
  });

  test('goalpost-moving — when target changes 3→1, the past target=3 is preserved permanently', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'decisions' });
    const kid = await defineKR(sql, {
      org_id: ORG, objective_ref: 'O1', description: '주간 결정 ≥ 3',
      metric: 'decisions', target: 3, baseline: 0,
    });

    const ok = await updateKR(sql, kid, {
      description: '주간 결정 ≥ 1', target: 1, changed_by: 'agent:alice',
    });
    expect(ok).toBe(true);

    const krs = await getKRsWithProgress(sql, ORG);
    expect(krs[0]!.target).toBe(1);
    expect(krs[0]!.description).toBe('주간 결정 ≥ 1');

    const hist = await getKRHistory(sql, kid);
    expect(hist.length).toBe(2);
    expect(hist[0]!.target).toBe(3);
    expect(hist[0]!.invalid_at).not.toBeNull();
    expect(hist[0]!.superseded_by).toBe(hist[1]!.belief_id);
    expect(hist[1]!.target).toBe(1);
    expect(hist[1]!.change_kind).toBe('update');
    expect(hist[1]!.changed_by).toBe('agent:alice');
    expect(hist[1]!.invalid_at).toBeNull();
  });

  test('several KRs under one Objective do not supersede each other (independent anchors)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'm1' });
    await registerMetric(sql, { org_id: ORG, name: 'm2' });
    const k1 = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-A', metric: 'm1', target: 10 });
    const k2 = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-B', metric: 'm2', target: 20 });

    const h1 = await getKRHistory(sql, k1);
    const h2 = await getKRHistory(sql, k2);
    expect(h1.length).toBe(1);
    expect(h2.length).toBe(1);
    expect(h1[0]!.invalid_at).toBeNull();
    expect(h2[0]!.invalid_at).toBeNull();
    expect((await getKRsWithProgress(sql, ORG)).length).toBe(2);
  });

  test('resolveKR (metric binding) is also kept in the history', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'decisions' });
    const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'unresolved KR' });
    expect((await getKRHistory(sql, kid))[0]!.status).toBe('unresolved');

    const ok = await resolveKR(sql, kid, { org_id: ORG, metric: 'decisions', target: 5 });
    expect(ok).toBe(true);

    const hist = await getKRHistory(sql, kid);
    expect(hist.length).toBe(2);
    expect(hist[1]!.status).toBe('metric_backed');
    expect(hist[1]!.target).toBe(5);
  });

  test('legacy call without org_id → belief path skipped (no regression), history is an empty array', async () => {
    const sql = await openTestDb();
    const kid = await defineKR(sql, { objective_ref: 'O1', description: 'legacy KR', target: 5 });
    const row = await sql<Array<{ belief_id: string | null; anchor_id: string | null }>>`
      SELECT belief_id, anchor_id FROM key_results WHERE id = ${kid}`;
    expect(row[0]!.belief_id).toBeNull();
    expect(row[0]!.anchor_id).toBeNull();
    expect(await getKRHistory(sql, kid)).toEqual([]);
  });
});

describe('OKR step 2 — Audit Substrate (Visible): preamble legibility + drift', () => {
  beforeEach(async () => { await openTestDb(); });

  test('null reasons are distinguished — no observation source bound vs not yet fetched vs connector returned no value', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'manual_m' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-manual', metric: 'manual_m', target: 10 });
    await registerMetric(sql, { org_id: ORG, name: 'rate_m' });
    await bindMetricSource(sql, { org_id: ORG, name: 'rate_m', source_kind: 'job_success_rate', source_config: {} });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-rate', metric: 'rate_m', target: 1 });

    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('no source bound');
    expect(out).toContain('there is no path for values to come in');
    expect(out).not.toContain('manual metric');
    expect(out).toContain('never fetched (source job_success_rate bound)');
    expect(out).not.toContain('no data');
  });

  test('when fetched but no value came back, the source is named', async () => {
    const sql = await openTestDb();
    const t = now();
    await registerMetric(sql, { org_id: ORG, name: 'rate_b' });
    await bindMetricSource(sql, { org_id: ORG, name: 'rate_b', source_kind: 'job_success_rate', source_config: {} });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-rate-b', metric: 'rate_b', target: 1 });
    // An observation was actually attempted and nothing came back = the not_observed row that refreshMetric leaves.
    const [m] = await sql<Array<{ id: string; org_id: string }>>`SELECT id, org_id FROM metrics WHERE org_id = ${ORG} AND name = 'rate_b'`;
    await sql`INSERT INTO metric_observations (id, metric_id, org_id, value, observed_at, source, status, drift)
              VALUES (${ulid(t)}, ${m!.id}, ${m!.org_id}, NULL, ${t}, ${'source:job_success_rate'}, 'not_observed', NULL)`;

    const out = await renderOkrProgress(sql, ORG, { nowTs: t });
    expect(out).toContain('no value yet (source job_success_rate returned none)');
    expect(out).not.toContain('never fetched');
  });

  test('the value cell shows source and freshness', async () => {
    const sql = await openTestDb();
    const t = now();
    await registerMetric(sql, { org_id: ORG, name: 'cust', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'cust', value: 432, ts: t - 3 * 86_400_000 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'reach 1500', metric: 'cust', target: 1500 });

    const out = await renderOkrProgress(sql, ORG, { nowTs: t });
    expect(out).toContain('432');
    expect(out).toContain('manual');
    expect(out).toContain('3d ago');
  });

  test('goalpost-moving appears in the preamble as an automatic warning (capture defence)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'decisions' });
    const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'DECIDE ≥ 3', metric: 'decisions', target: 3 });

    expect(await renderOkrProgress(sql, ORG)).not.toContain('⚠');

    await updateKR(sql, kid, { target: 1, changed_by: 'agent:alice' });
    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('⚠');
    expect(out).toContain('target 3→1');
    expect(out).toContain('last by agent:alice');
  });
});

describe('OKR audit verdict (goalpost / Ship of Theseus)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('isRelaxation — relaxation verdict per direction', () => {
    expect(isRelaxation('increase', 3, 1)).toBe(true);
    expect(isRelaxation('increase', 1, 3)).toBe(false);
    expect(isRelaxation('decrease', 100, 50)).toBe(false);
    expect(isRelaxation('decrease', 50, 100)).toBe(true);
    expect(isRelaxation('maintain', 12, 6)).toBe(true);
    expect(isRelaxation('increase', 3, 3)).toBe(false);
  });

  const rev = (target: number, metric_id: string | null, extra: Partial<KRRevision> = {}): KRRevision => ({
    belief_id: 'b', description: 'd', target, direction: 'increase', baseline: 0, deadline: null,
    metric_id, status: 'metric_backed', change_kind: 'update', changed_by: 'agent:x',
    valid_at: 0, invalid_at: null, superseded_by: null, ...extra,
  });

  test('auditKR — relaxation + off-track = goalpost, relaxation + on-track = relaxed, tightening = tightened', () => {
    const hist = [rev(3, 'm1'), rev(1, 'm1')];
    expect(auditKR(hist, 0.1).verdict).toBe('goalpost_suspected');
    expect(auditKR(hist, 0.9).verdict).toBe('relaxed');
    expect(auditKR([rev(1, 'm1'), rev(5, 'm1')], 0.1).verdict).toBe('tightened');
    expect(auditKR([rev(3, 'm1')], 0.1).verdict).toBe('unchanged');
  });

  test('auditKR — metric replacement = measurement_swapped', () => {
    const hist = [rev(3, 'm1'), rev(3, 'm2')];
    const a = auditKR(hist, 0.9);
    expect(a.metricSwapped).toBe(true);
    expect(a.verdict).toBe('measurement_swapped');
  });

  test('auditObjective — overlap below threshold → re-ratification recommended', () => {
    const swapped = auditKR([rev(3, 'm1'), rev(3, 'm2')], 0.9);
    const stable = auditKR([rev(3, 'm1'), rev(1, 'm1')], 0.9);
    expect(auditObjective('O1', [swapped, swapped]).reRatifyRecommended).toBe(true);
    expect(auditObjective('O1', [swapped, stable]).reRatifyRecommended).toBe(false);
    expect(auditObjective('O1', [stable]).reRatifyRecommended).toBe(false);
  });

  test('goalpost-moving appears classified in the preamble', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'cust' });
    await setMetricValue(sql, { org_id: ORG, name: 'cust', value: 10 });
    const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'reach N', metric: 'cust', target: 100, baseline: 0 });
    await updateKR(sql, kid, { target: 40, changed_by: 'agent:ceo' });
    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('goalpost suspected');
    expect(out).toContain('target 100→40');
  });

  test('cumulative Objective measurement replacement → re-ratification recommendation in the header', async () => {
    const sql = await openTestDb();
    for (const m of ['m1', 'm2', 'n1', 'n2']) await registerMetric(sql, { org_id: ORG, name: m });
    const k1 = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-A', metric: 'm1', target: 10 });
    const k2 = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-B', metric: 'n1', target: 10 });
    await resolveKR(sql, k1, { org_id: ORG, metric: 'm2' });
    await resolveKR(sql, k2, { org_id: ORG, metric: 'n2' });
    const out = await renderOkrProgress(sql, ORG);
    expect(out).toContain('Objective re-ratification recommended');
    expect(out).toContain('overlap 0%');
  });
});

describe('OKR off-track v2 — goalpost judged by off-track at the time of the change', () => {
  beforeEach(async () => { await openTestDb(); });

  const rev = (target: number, valid_at: number, extra: Partial<KRRevision> = {}): KRRevision => ({
    belief_id: 'b', description: 'd', target, direction: 'increase', baseline: 0, deadline: null,
    metric_id: 'm1', status: 'metric_backed', change_kind: 'update', changed_by: 'agent:ceo',
    valid_at, invalid_at: null, superseded_by: null, ...extra,
  });
  const obs = (value: number, observed_at: number): MetricObservation => ({ value, observed_at, source: null });

  test('off-track at change time but recovered now → v1 misses it, v2 catches it as goalpost', () => {
    const hist = [rev(100, 10), rev(40, 20)];
    const metricObs = [obs(10, 15)];
    expect(auditKR(hist, 0.95).verdict).toBe('relaxed');
    const a = auditKR(hist, 0.95, { metricObs, baseline: 0 });
    expect(a.verdict).toBe('goalpost_suspected');
    expect(a.timed).toBe(true);
    expect(a.offTrackRelaxations).toBe(1);
  });

  test('relaxation made while on-track (making an over-ambitious target realistic) → not goalpost (avoids false positive)', () => {
    const hist = [rev(100, 10), rev(40, 20)];
    const metricObs = [obs(90, 15)];
    const a = auditKR(hist, 0.1, { metricObs, baseline: 0 });
    expect(a.verdict).toBe('relaxed');
    expect(a.offTrackRelaxations).toBe(0);
  });

  test('repeated pattern (off-track → relaxation ×2) → offTrackRelaxations=2, shown as ×2', () => {
    const hist = [rev(100, 10), rev(70, 20), rev(40, 30)];
    const metricObs = [obs(10, 15), obs(20, 25)];
    const a = auditKR(hist, 0.5, { metricObs, baseline: 0 });
    expect(a.verdict).toBe('goalpost_suspected');
    expect(a.offTrackRelaxations).toBe(2);
    expect(a.summary).toContain('×2');
  });

  test('(e2e) even if the metric recovers after the change, the preamble marks goalpost by the change-time state', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:offtrack';
    const t = now();
    await registerMetric(sql, { org_id: ORG2, name: 'cust' });
    await setMetricValue(sql, { org_id: ORG2, name: 'cust', value: 10, ts: t });
    const kid = await defineKR(sql, { org_id: ORG2, objective_ref: 'O1', description: 'reach', metric: 'cust', target: 100, baseline: 0, ts: t });
    await updateKR(sql, kid, { target: 40, changed_by: 'agent:ceo', ts: t + 1000 });
    await setMetricValue(sql, { org_id: ORG2, name: 'cust', value: 50, ts: t + 2000 });
    const out = await renderOkrProgress(sql, ORG2, { nowTs: t + 3000 });
    expect(out).toContain('goalpost suspected (off-track when changed)');
  });
});

describe('OKR kr_type off-track framing (Presentation)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('the kind of response is framed differently per kr_type', () => {
    expect(krOffTrackFrame('committed').label).toContain('Commitment at risk');
    expect(krOffTrackFrame('committed').note).toContain('committed to');
    expect(krOffTrackFrame('aspirational').label).toContain('Stretch');
    expect(krOffTrackFrame('aspirational').note).toContain('not a failure');
    expect(krOffTrackFrame('learning').label).toContain('Experiment');
    expect(krOffTrackFrame('learning').note).toContain('not a success/failure verdict');
    const labels = new Set(['committed', 'aspirational', 'learning'].map(t => krOffTrackFrame(t as never).label));
    expect(labels.size).toBe(3);
  });

  test('(e2e) only off-track KRs show the kr_type frame in the preamble', async () => {
    const sql = await openTestDb();
    const ORG3 = 'org:frame';
    const t = now();
    await registerMetric(sql, { org_id: ORG3, name: 'ship' });
    await setMetricValue(sql, { org_id: ORG3, name: 'ship', value: 10, ts: t });
    await defineKR(sql, { org_id: ORG3, objective_ref: 'O1', description: 'ship things', metric: 'ship', target: 100, baseline: 0, kr_type: 'committed', ts: t });
    await registerMetric(sql, { org_id: ORG3, name: 'explore' });
    await setMetricValue(sql, { org_id: ORG3, name: 'explore', value: 5, ts: t });
    await defineKR(sql, { org_id: ORG3, objective_ref: 'O1', description: 'explore wide', metric: 'explore', target: 100, baseline: 0, kr_type: 'aspirational', ts: t });
    await registerMetric(sql, { org_id: ORG3, name: 'done' });
    await setMetricValue(sql, { org_id: ORG3, name: 'done', value: 90, ts: t });
    await defineKR(sql, { org_id: ORG3, objective_ref: 'O1', description: 'done well', metric: 'done', target: 100, baseline: 0, kr_type: 'committed', ts: t });

    const out = await renderOkrProgress(sql, ORG3, { nowTs: t + 1000 });
    expect(out).toContain('Commitment at risk');
    expect(out).toContain('Stretch goal behind plan');
    expect(out).toContain('done well');
    const doneLine = out.split('\n').find(l => l.includes('done well'))!;
    expect(doneLine).not.toContain('Commitment at risk');
  });
});
