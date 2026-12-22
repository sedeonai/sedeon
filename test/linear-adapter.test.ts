import { test, expect, describe, afterEach } from 'bun:test';
import { linearAdapter, setLinearHttp, setLinearCredentialProvider } from '../src/adapters/linear.ts';
import { connectorCapability, evidenceCeiling, failedIndependenceAxes, connectorEvidenceCandidate } from '../src/connectors.ts';
import { reviewKR } from '../src/okr.ts';

afterEach(() => { setLinearHttp(null); setLinearCredentialProvider(null); });

function mockTeam() {
  setLinearHttp(async (_url, _init) => ({
    status: 200,
    async json() {
      return { data: { teams: { nodes: [{ issueCount: 5, issues: { nodes: [
        { state: { type: 'completed' } }, { state: { type: 'completed' } },
        { state: { type: 'started' } }, { state: { type: 'unstarted' } },
        { state: { type: 'canceled' } },
      ] } }] } } };
    },
  }));
}
const T = { token: 'lin_api_mock' };

describe('Linear adapter — observe (mocked)', () => {
  test('aggregates counts by state', async () => {
    mockTeam();
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBe(2);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'in_progress_count', T)).toBe(1);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'todo_count', T)).toBe(1);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'canceled_count', T)).toBe(1);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'total_count', T)).toBe(5);
  });

  test('completion_rate = done / (all except cancelled)', async () => {
    mockTeam();
    expect(await linearAdapter.observe({ team: 'MAG' }, 'completion_rate', T)).toBe(0.5);
  });

  test('with no work to do completion_rate is null (ratio undefined, stale value kept)', async () => {
    setLinearHttp(async () => ({ status: 200, async json() { return { data: { teams: { nodes: [{ issueCount: 0, issues: { nodes: [] } }] } } }; } }));
    expect(await linearAdapter.observe({ team: 'MAG' }, 'completion_rate', T)).toBeNull();
  });

  test('field outside the whitelist / no token / non-200 / no team gives null (Observation Failure)', async () => {
    mockTeam();
    expect(await linearAdapter.observe({ team: 'MAG' }, 'stargazers_count', T)).toBeNull();
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', { token: null })).toBeNull();
    setLinearHttp(async () => ({ status: 401, async json() { return {}; } }));
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBeNull();
    setLinearHttp(async () => ({ status: 200, async json() { return { data: { teams: { nodes: [] } } }; } }));
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBeNull();
  });

  test('network exception gives null', async () => {
    setLinearHttp(async () => { throw new Error('network'); });
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBeNull();
  });
});

describe('Linear — Evidence classification + KR Review integration', () => {
  test('done/completion = org/reviewer (external), state counts = org/org (self-referential)', () => {
    expect(connectorEvidenceCandidate('linear', { field: 'done_count' })).toEqual({ producer_kind: 'org', verifier_kind: 'reviewer', rationale: expect.any(String) as unknown as string });
    expect(connectorEvidenceCandidate('linear', { field: 'completion_rate' })?.verifier_kind).toBe('reviewer');
    expect(connectorEvidenceCandidate('linear', { field: 'in_progress_count' })?.verifier_kind).toBe('org');
  });

  test('a committed Outcome KR on linear completion_rate passes reviewKR (Producer is not Verifier)', () => {
    const ev = connectorEvidenceCandidate('linear', { field: 'completion_rate' })!;
    const r = reviewKR({ description: '완료율 ≥ 0.8', kr_type: 'committed', direction: 'maintain', target: 0.8, producer_kind: ev.producer_kind, verifier_kind: ev.verifier_kind, metric_id: 'M1', metric_status: 'active', metric_source_kind: 'linear', metric_evidence_grade: 'strong' });
    expect(r.verdict).toBe('ok');
  });

  // even an external-system connector is not external when its config counts the organization's own board state — the value rises when the organization moves issues.
  test('linear in_progress_count (the organization\'s own state) gives ceiling weak, so a committed KR is rejected', () => {
    expect(connectorEvidenceCandidate('linear', { field: 'in_progress_count' })!.verifier_kind).toBe('org');
    expect(evidenceCeiling(connectorCapability('linear', { field: 'in_progress_count' }))).toBe('weak');
    expect(evidenceCeiling(connectorCapability('linear', { field: 'completion_rate' }))).toBe('strong');
    const r = reviewKR({ description: '진행중 이슈 ≥ 5', kr_type: 'committed', direction: 'increase', target: 5,
      producer_kind: 'org', verifier_kind: 'org', metric_id: 'M1', metric_status: 'active',
      metric_source_kind: 'linear', metric_evidence_grade: 'weak',
      metric_failed_axes: failedIndependenceAxes(connectorCapability('linear', { field: 'in_progress_count' })) });
    expect(r.verdict).toBe('reject');
    expect(r.rejects.join(' ')).toContain('C(population)');
  });
});
