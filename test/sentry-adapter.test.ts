import { test, expect, describe, afterEach } from 'bun:test';
import { sentryAdapter, sentryConnector, setSentryHttp } from '../src/adapters/sentry.ts';
import { getConnector, connectorEvidenceCandidate, makeConnectorRuntime } from '../src/connectors.ts';
import { reviewKR } from '../src/okr.ts';

afterEach(() => { setSentryHttp(null); });

function mockIssues() {
  setSentryHttp(async (url) => ({
    status: 200,
    async json() {
      if (url.includes('is%3Aunresolved') || url.includes('is:unresolved')) return [{}, {}, {}];
      if (url.includes('is%3Aresolved') || url.includes('is:resolved')) return [{}];
      return [];
    },
  }));
}
const T = { token: 'sntryu_mock' };

describe('Sentry adapter — observe (mocked)', () => {
  test('issue counts per status + derived value', async () => {
    mockIssues();
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'unresolved_issues', T)).toBe(3);
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'resolved_issues', T)).toBe(1);
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'total_issues', T)).toBe(4);
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'resolution_rate', T)).toBe(0.25);
  });

  test('with zero issues, resolution_rate is null (undefined)', async () => {
    setSentryHttp(async () => ({ status: 200, async json() { return []; } }));
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'resolution_rate', T)).toBeNull();
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'unresolved_issues', T)).toBe(0);
  });

  test('outside the whitelist / no token / non-200 → null', async () => {
    mockIssues();
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'stargazers_count', T)).toBeNull();
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'unresolved_issues', { token: null })).toBeNull();
    setSentryHttp(async () => ({ status: 403, async json() { return {}; } }));
    expect(await sentryAdapter.observe({ org: 'ghi', project: 'p' }, 'unresolved_issues', T)).toBeNull();
  });
});

describe('Sentry — registry registration + Evidence + KR review', () => {
  test('registered in the registry (getConnector)', () => {
    expect(getConnector('sentry')).toBeDefined();
    expect(getConnector('sentry')!.kind).toBe('sentry');
  });

  test('Evidence — errors are system/sentry, resolution is org/sentry (all external verifiers)', () => {
    expect(connectorEvidenceCandidate('sentry', { field: 'unresolved_issues' })).toEqual({ producer_kind: 'system', verifier_kind: 'sentry', rationale: expect.any(String) as unknown as string });
    expect(connectorEvidenceCandidate('sentry', { field: 'resolution_rate' })?.producer_kind).toBe('org');
    expect(connectorEvidenceCandidate('sentry', { field: 'resolution_rate' })?.verifier_kind).toBe('sentry');
  });

  test('committed Outcome KR on sentry unresolved_issues → passes reviewKR (system≠sentry)', () => {
    const ev = connectorEvidenceCandidate('sentry', { field: 'unresolved_issues' })!;
    // state the metric fields explicitly — p/v come from the metric, so a combination without a metric cannot occur in practice.
    const r = reviewKR({ description: '미해결 에러 ≤ 5', kr_type: 'committed', direction: 'decrease', target: 5, producer_kind: ev.producer_kind, verifier_kind: ev.verifier_kind, metric_id: 'M1', metric_status: 'active', metric_source_kind: 'sentry', metric_evidence_grade: 'strong' });
    expect(r.verdict).toBe('ok');
  });

  test('connector.evaluate with missing config (project/field) → null', async () => {
    expect(await sentryConnector.evaluate(makeConnectorRuntime(null as never, { org_id: 'o', config: { field: 'unresolved_issues' }, nowTs: 1 }))).toBeNull();
  });
});
