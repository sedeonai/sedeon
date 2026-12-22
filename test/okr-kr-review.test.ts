import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  reviewKR, registerMetric, bindMetricSource, defineKR, ratifyKR, getKRsWithProgress,
} from '../src/okr.ts';
import { connectorEvidenceCandidate } from '../src/connectors.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:kr-review-test';

describe('KR Review — reviewKR pure function (deterministic gate)', () => {
  // A committed KR needs an evidence grade of medium or higher — checking only the author's p != v misses self-reference such as meeting_count.
  test('committed + self-referential evidence (weak) → reject, the reason names the axis', () => {
    const r = reviewKR({ description: 'canon 축적 ≥5', kr_type: 'committed', direction: 'increase', target: 5,
      producer_kind: 'org', verifier_kind: 'org', metric_id: 'M1', metric_status: 'active',
      metric_source_kind: 'canon_count', metric_evidence_grade: 'weak',
      metric_failed_axes: ['C(population): 평가 모집단을 조직 활동이 만든다'] });
    expect(r.verdict).toBe('reject');
    expect(r.rejects.join(' ')).toContain('C(population)');
  });

  test('committed + Producer≠Verifier → ok (independent verification)', () => {
    // p/v come from the metric, so pass the metric field and evidence_grade together — an input with p/v but no metric never occurs in practice.
    const r = reviewKR({ description: 'PR merge rate ≥ 0.8', kr_type: 'committed', direction: 'maintain', target: 0.8, producer_kind: 'org', verifier_kind: 'github', metric_id: 'M1', metric_status: 'active', metric_source_kind: 'github', metric_evidence_grade: 'strong' });
    expect(r.verdict).toBe('ok');
    expect(r.rejects.length).toBe(0);
  });

  test('aspirational + Producer==Verifier → warn (not reject, stretch)', () => {
    const r = reviewKR({ description: 'canon 축적 ≥ 20', kr_type: 'aspirational', direction: 'increase', target: 20, producer_kind: 'org', verifier_kind: 'org' });
    expect(r.verdict).toBe('warn');
    expect(r.rejects.length).toBe(0);
    expect(r.warnings.join(' ')).toContain('self-referential');
  });

  test('committed + grade not yet judged → reject (an unjudged grade is not treated as a pass)', () => {
    // A metric is attached but there is no grade yet = the observation source's A/B/C is unknown. If unknown, do not promote.
    const r = reviewKR({ description: 'x', kr_type: 'committed', direction: 'increase', target: 1,
      producer_kind: null, verifier_kind: null, metric_id: 'M1', metric_status: 'active', metric_source_kind: 'event_count' });
    expect(r.verdict).toBe('reject');
    expect(r.rejects.join(' ')).toContain('ungraded');
    const noMetric = reviewKR({ description: 'x', kr_type: 'committed', direction: 'increase', target: 1, producer_kind: null, verifier_kind: null });
    expect(noMetric.warnings.join(' ')).toContain('Measurability');
  });

  test('activity verb (outcome shape) → warn', () => {
    const r = reviewKR({ description: 'Launch the onboarding flow', kr_type: 'committed', direction: 'increase', target: 1, producer_kind: 'org', verifier_kind: 'github' });
    expect(r.verdict).toBe('warn');
    expect(r.warnings.join(' ')).toContain('activity');
  });

  test('connector Evidence candidate — every internal substrate is org/org (self-referential)', () => {
    expect(connectorEvidenceCandidate('canon_count')).toEqual({ producer_kind: 'org', verifier_kind: 'org', rationale: expect.any(String) as unknown as string });
    expect(connectorEvidenceCandidate('meeting_count')?.verifier_kind).toBe('org');
    expect(connectorEvidenceCandidate('job_success_rate')?.verifier_kind).toBe('system');
    expect(connectorEvidenceCandidate('nonexistent')).toBeNull();
  });
});

describe('KR Review — lifecycle gate (SEDEON_KR_REVIEW)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('gate on + committed KR bound to canon_count → review_status=rejected, entry to OKR blocked', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_KR_REVIEW'] = 'on';
    try {
      await registerMetric(sql, { org_id: ORG, name: 'canon', unit: ' canon' });
      await bindMetricSource(sql, { org_id: ORG, name: 'canon', source_kind: 'canon_count' });
      const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'canon 축적 ≥5', metric: 'canon', target: 5, direction: 'increase', kr_type: 'committed' });

      const row = await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${kid}`;
      expect(row[0]!.review_status).toBe('rejected');

      const krs = await getKRsWithProgress(sql, ORG);
      expect(krs.find(k => k.id === kid)).toBeUndefined();

      const aud = await sql<Array<{ reason: string }>>`SELECT reason FROM audit_log WHERE target_id = ${kid} AND reason LIKE 'kr_review:%'`;
      expect(aud.some(a => a.reason === 'kr_review:reject')).toBe(true);
    } finally { delete process.env['SEDEON_KR_REVIEW']; }
  });

  test('gate on + Producer≠Verifier KR → proposed → ratifyKR → active (enters OKR)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_KR_REVIEW'] = 'on';
    try {
      await registerMetric(sql, { org_id: ORG, name: 'jobhealth', unit: '' });
      // Narrowed to org_heartbeat, the total comes from cron and is eligible for committed — job_success_rate overall has a denominator the organization's activity creates, so it is grade C.
      await bindMetricSource(sql, { org_id: ORG, name: 'jobhealth', source_kind: 'job_success_rate', source_config: { kind: 'org_heartbeat' } });
      const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'job 성공률 ≥ 0.95', metric: 'jobhealth', target: 0.95, direction: 'maintain', kr_type: 'committed' });

      let row = await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${kid}`;
      expect(row[0]!.review_status).toBe('proposed');
      expect((await getKRsWithProgress(sql, ORG)).find(k => k.id === kid)).toBeUndefined();

      expect(await ratifyKR(sql, kid, { actor: 'founder', org_id: ORG })).toBe(true);
      row = await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${kid}`;
      expect(row[0]!.review_status).toBe('active');
      expect((await getKRsWithProgress(sql, ORG)).find(k => k.id === kid)).toBeDefined();
    } finally { delete process.env['SEDEON_KR_REVIEW']; }
  });

  test('external Reality connector — github committed Outcome KR → active (Producer≠Verifier)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_KR_REVIEW'] = 'on';
    try {
      expect(connectorEvidenceCandidate('github', { field: 'open_issues_count' })).toEqual({ producer_kind: 'org', verifier_kind: 'github', rationale: expect.any(String) as unknown as string });
      expect(connectorEvidenceCandidate('github', { field: 'stargazers_count' })?.producer_kind).toBe('external');

      await registerMetric(sql, { org_id: ORG, name: 'open_issues', unit: ' issues' });
      await bindMetricSource(sql, { org_id: ORG, name: 'open_issues', source_kind: 'github', source_config: { owner: 'o', repo: 'r', field: 'open_issues_count' } });

      const m = await sql<Array<{ producer_kind: string; verifier_kind: string }>>`SELECT producer_kind, verifier_kind FROM metrics WHERE org_id=${ORG} AND name='open_issues'`;
      expect(m[0]).toEqual({ producer_kind: 'org', verifier_kind: 'github' });

      const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: '열린 이슈 ≤ 10', metric: 'open_issues', target: 10, direction: 'decrease', kr_type: 'committed' });
      let row = await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${kid}`;
      expect(row[0]!.review_status).toBe('proposed');
      expect(await ratifyKR(sql, kid, { actor: 'founder', org_id: ORG })).toBe(true);
      row = await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${kid}`;
      expect(row[0]!.review_status).toBe('active');
    } finally { delete process.env['SEDEON_KR_REVIEW']; }
  });

  test('gate off → no regression, review_status=active immediately (legacy)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'canon2', unit: ' canon' });
    await bindMetricSource(sql, { org_id: ORG, name: 'canon2', source_kind: 'canon_count' });
    const kid = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'canon ≥5', metric: 'canon2', target: 5, direction: 'increase' });
    const row = await sql<Array<{ review_status: string; kr_type: string }>>`SELECT review_status, kr_type FROM key_results WHERE id = ${kid}`;
    expect(row[0]!.review_status).toBe('active');
    expect(row[0]!.kr_type).toBe('committed');
  });
});
