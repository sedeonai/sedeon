import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  registerMetric, proposeMetric, ratifyMetric, deprecateMetric,
  bindMetricSource, getMetricDefHistory, listMetrics,
  defineKR, renderOkrProgress,
  evaluateKRReview, gradeExceeds,
} from '../src/okr.ts';
import { connectorCapability, evidenceCeiling, failedIndependenceAxes } from '../src/connectors.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:mgov';

describe('metric governance', () => {
  beforeEach(async () => { await openTestDb(); });

  test('registerMetric → active, and the definition is recorded as a belief (gate off)', async () => {
    const sql = await openTestDb();
    const id = await registerMetric(sql, { org_id: ORG, name: 'revenue', unit: '$', description: 'MRR' });
    expect((await listMetrics(sql, ORG))[0]!.status).toBe('active');
    const hist = await getMetricDefHistory(sql, id);
    expect(hist.length).toBe(1);
    expect(hist[0]!.change_kind).toBe('create');
    expect(hist[0]!.status).toBe('active');
  });

  test('SEDEON_METRIC_GATE=on → starts as proposed, becomes active on ratify', async () => {
    const sql = await openTestDb();
    const prev = process.env['SEDEON_METRIC_GATE'];
    process.env['SEDEON_METRIC_GATE'] = 'on';
    try {
      const id = await registerMetric(sql, { org_id: ORG, name: 'retention', proposed_by: 'agent:pat' });
      expect((await listMetrics(sql, ORG))[0]!.status).toBe('proposed');
      expect(await ratifyMetric(sql, id, 'agent:alice')).toBe(true);
      expect((await listMetrics(sql, ORG))[0]!.status).toBe('active');
      const hist = await getMetricDefHistory(sql, id);
      expect(hist.at(-1)!.change_kind).toBe('ratify');
      expect(hist.at(-1)!.changed_by).toBe('agent:alice');
      expect(await ratifyMetric(sql, id, 'agent:alice')).toBe(false);
    } finally {
      if (prev === undefined) delete process.env['SEDEON_METRIC_GATE']; else process.env['SEDEON_METRIC_GATE'] = prev;
    }
  });

  test('deprecate is a tombstone — the row is kept with its history (the mirror is only hidden)', async () => {
    const sql = await openTestDb();
    const id = await registerMetric(sql, { org_id: ORG, name: 'vanity' });
    expect(await deprecateMetric(sql, id, 'agent:alice')).toBe(true);
    const ms = await listMetrics(sql, ORG);
    expect(ms.length).toBe(1);
    expect(ms[0]!.status).toBe('deprecated');
    expect((await getMetricDefHistory(sql, id)).at(-1)!.change_kind).toBe('deprecate');
    expect(await deprecateMetric(sql, id, 'agent:alice')).toBe(false);
  });

  test('rebinding the connector supersedes the def belief (tracks tampering with the measuring method)', async () => {
    const sql = await openTestDb();
    const id = await registerMetric(sql, { org_id: ORG, name: 'm' });
    await bindMetricSource(sql, { org_id: ORG, name: 'm', source_kind: 'event_count', source_config: { event_kind: 'a' }, changed_by: 'agent:x' });
    await bindMetricSource(sql, { org_id: ORG, name: 'm', source_kind: 'message_volume', source_config: {}, changed_by: 'agent:y' });
    const sources = (await getMetricDefHistory(sql, id)).map(h => h.source_kind);
    expect(sources).toContain('event_count');
    expect(sources).toContain('message_volume');
  });

  test('a KR measured by a deprecated metric → preamble warning (exposes Goodhart effects)', async () => {
    const sql = await openTestDb();
    const mid = await registerMetric(sql, { org_id: ORG, name: 'm' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-x', metric: 'm', target: 10 });
    // Bypass the block with force — this test wants to see the preamble warning after deprecation.
    expect(await deprecateMetric(sql, mid, 'agent:alice')).toMatchObject({ blocked: true });
    expect(await deprecateMetric(sql, mid, 'agent:alice', { force: true })).toBe(true);
    expect(await renderOkrProgress(sql, ORG)).toContain('metric DEPRECATED');
  });

  test('proposeMetric → shown as not ratified, and disappears after ratify', async () => {
    const sql = await openTestDb();
    const mid = await proposeMetric(sql, { org_id: ORG, name: 'm', proposed_by: 'agent:pat' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'KR-x', metric: 'm', target: 10 });
    expect(await renderOkrProgress(sql, ORG)).toContain('not ratified');
    await ratifyMetric(sql, mid, 'agent:alice');
    expect(await renderOkrProgress(sql, ORG)).not.toContain('not ratified');
  });
});

describe('Measurement governance — source classification and evidence grade', () => {
  beforeEach(async () => { await openTestDb(); });

  test('the ceiling comes from the three axes A/B/C — system_derived does not mean medium', () => {
    const ceil = (kind: string, cfg: Record<string, unknown> | null = null) => evidenceCeiling(connectorCapability(kind, cfg));
    expect(ceil('meeting_count')).toBe('weak');            // fails C: it rises when meetings are held
    expect(ceil('canon_count')).toBe('weak');              // fails C
    expect(ceil('action_completion_rate')).toBe('weak');   // fails B: the owner declares completion
    expect(ceil('job_success_rate')).toBe('weak');         // fails C: organization activity creates the jobs
    expect(ceil('github')).toBe('strong');
    expect(ceil('sentry')).toBe('strong');
    expect(ceil('nonexistent')).toBe('weak');              // an unknown source is never computed upward
    // Only an approved config is higher than the default — org_heartbeat is loaded only by cron, so the total is fixed outside the organization.
    expect(ceil('job_success_rate', { kind: 'org_heartbeat' })).toBe('medium');
    expect(ceil('job_success_rate', { kind: 'generate_minutes' })).toBe('weak');
    expect(failedIndependenceAxes(connectorCapability('meeting_count', null)).join()).toContain('C(population)');
    expect(failedIndependenceAxes(connectorCapability('github', null))).toEqual([]);
    expect(gradeExceeds('strong', 'medium')).toBe(true);
    expect(gradeExceeds('medium', 'medium')).toBe(false);
  });

  test('bind derives the ceiling and it becomes the default grade (nobody writes it separately)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'events' });
    await registerMetric(sql, { org_id: ORG, name: 'jobs' });
    await registerMetric(sql, { org_id: ORG, name: 'beats' });
    await bindMetricSource(sql, { org_id: ORG, name: 'events', source_kind: 'event_count', source_config: {} });
    await bindMetricSource(sql, { org_id: ORG, name: 'jobs', source_kind: 'job_success_rate', source_config: {} });
    await bindMetricSource(sql, { org_id: ORG, name: 'beats', source_kind: 'job_success_rate', source_config: { kind: 'org_heartbeat' } });
    const by = new Map((await listMetrics(sql, ORG)).map(m => [m.name, m]));
    expect(by.get('events')!.evidence_ceiling).toBe('weak');
    expect(by.get('events')!.evidence_grade).toBe('weak');
    expect(by.get('jobs')!.evidence_ceiling).toBe('weak');
    expect(by.get('beats')!.evidence_ceiling).toBe('medium');
    expect(by.get('beats')!.source_class).toBe('system_derived');
    expect(by.get('jobs')!.source_kind).toBe('job_success_rate');
  });

  test('committed is rejected on a weak metric, and the refusal carries the remedy', async () => {
    const sql = await openTestDb();
    const mid = await registerMetric(sql, { org_id: ORG, name: 'events' });
    await bindMetricSource(sql, { org_id: ORG, name: 'events', source_kind: 'event_count', source_config: {} });
    const weak = await evaluateKRReview(sql, { description: 'event 수 ≥ 100', kr_type: 'committed',
      direction: 'increase', target: 100, metric_id: mid });
    expect(weak.verdict).toBe('reject');
    const msg = weak.rejects.join(' ');
    expect(msg).toContain('C(population)');
    expect(msg).toContain('aspirational');
    const asp = await evaluateKRReview(sql, { description: 'event 수 ≥ 100', kr_type: 'aspirational',
      direction: 'increase', target: 100, metric_id: mid });
    expect(asp.verdict).not.toBe('reject');
    const ok = await registerMetric(sql, { org_id: ORG, name: 'beats' });
    await bindMetricSource(sql, { org_id: ORG, name: 'beats', source_kind: 'job_success_rate', source_config: { kind: 'org_heartbeat' } });
    const good = await evaluateKRReview(sql, { description: '정기 작업 성공률 ≥ 0.95', kr_type: 'committed',
      direction: 'maintain', target: 0.95, metric_id: ok });
    expect(good.verdict).not.toBe('reject');
  });

  test('the authority overrides the grade (even if the server aggregates, it is weak when what is counted is self-reported)', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:mgov-override';
    await seedOrg(sql, ORG2, ['a']);
    const mid = await registerMetric(sql, { org_id: ORG2, name: 'jobs' });
    await bindMetricSource(sql, { org_id: ORG2, name: 'jobs', source_kind: 'job_success_rate', source_config: {} });
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const authority = (await issueToken(sql, { sub: 'user:owner', caps: ['okr:write'], org: ORG2, privateKey })).token;
      const agent = (await issueToken(sql, { sub: 'agent:a', caps: ['planning:propose', 'memory:read'], org: ORG2, privateKey })).token;
      const post = (token: string, body: unknown) => fetch(`${base}/api/metrics/${mid}/evidence`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect((await post(agent, { evidence_grade: 'strong', rationale: '내가 그렇다고 본다' })).status).toBe(403);
      expect((await post(authority, { evidence_grade: 'weak' })).status).toBe(400);
      expect((await post(authority, { evidence_grade: 'excellent', rationale: 'x' })).status).toBe(400);
      expect((await post(authority, { evidence_grade: 'weak', rationale: '이 job은 agent가 스스로 success를 쓴다' })).status).toBe(200);
      const m = (await listMetrics(sql, ORG2)).find(x => x.name === 'jobs')!;
      expect(m.evidence_grade).toBe('weak');
      expect(m.source_class).toBe('system_derived');
      // An override that raises the grade is blocked — allowing it would bypass the evidence-grade floor of committed.
      const up = await post(authority, { evidence_grade: 'strong', rationale: '중요한 KR이라 올린다' });
      expect(up.status).toBe(400);
      expect((await up.json() as { error: string }).error).toContain('ceiling');
      expect((await listMetrics(sql, ORG2)).find(x => x.name === 'jobs')!.evidence_grade).toBe('weak');
      // D15: a bound source sets source_class on every refresh — writing it here is refused instead of reverting quietly.
      const cls = await post(authority, { source_class: 'self_report', rationale: 'agents write their own success' });
      expect(cls.status).toBe(409);
      expect((await cls.json() as { error: string }).error).toContain('job_success_rate');
      expect((await listMetrics(sql, ORG2)).find(x => x.name === 'jobs')!.source_class).toBe('system_derived');
      const free = await registerMetric(sql, { org_id: ORG2, name: 'unbound' });
      const ok = await fetch(`${base}/api/metrics/${free}/evidence`, { method: 'POST',
        headers: { authorization: `Bearer ${authority}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source_class: 'self_report', rationale: 'typed in by the team' }) });
      expect(ok.status).toBe(200);
      expect((await listMetrics(sql, ORG2)).find(x => x.name === 'unbound')!.source_class).toBe('self_report');
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
