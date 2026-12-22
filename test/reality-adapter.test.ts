import { test, expect, describe, afterAll, beforeEach, afterEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { githubAdapter, setGithubHttp } from '../src/adapters/github.ts';
import { getConnector, observationHealth, makeConnectorRuntime } from '../src/connectors.ts';
import { registerMetric, setMetricValue, bindMetricSource, refreshOrgMetrics, listMetrics, getMetricHistory } from '../src/okr.ts';

afterAll(async () => { await closeTestDb(); });
afterEach(() => setGithubHttp(null));

const ORG = 'org:reality-adapter';

function mockHttp(resp: { status: number; body?: unknown; throw?: boolean }) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  setGithubHttp(async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (resp.throw) throw new Error('network down');
    return { status: resp.status, json: async () => resp.body ?? {} };
  });
  return calls;
}

describe('Reality Adapter — GitHub observe() (Surface#2)', () => {
  test('200 + numeric field → value', async () => {
    mockHttp({ status: 200, body: { open_issues_count: 7, stargazers_count: 42 } });
    expect(await githubAdapter.observe({ owner: 'o', repo: 'r' }, 'open_issues_count', {})).toBe(7);
    expect(await githubAdapter.observe({ owner: 'o', repo: 'r' }, 'stargazers_count', {})).toBe(42);
  });

  test('404 (private or missing) → null = Observation Failure', async () => {
    mockHttp({ status: 404, body: { message: 'Not Found' } });
    expect(await githubAdapter.observe({ owner: 'o', repo: 'r' }, 'open_issues_count', {})).toBeNull();
  });

  test('field outside the whitelist → null (no HTTP call)', async () => {
    const calls = mockHttp({ status: 200, body: { secret: 1 } });
    expect(await githubAdapter.observe({ owner: 'o', repo: 'r' }, 'secret', {})).toBeNull();
    expect(calls.length).toBe(0);
  });

  test('missing or non-numeric field → null', async () => {
    mockHttp({ status: 200, body: { open_issues_count: 'lots' } });
    expect(await githubAdapter.observe({ owner: 'o', repo: 'r' }, 'open_issues_count', {})).toBeNull();
  });

  test('network throw → null (Observation Failure)', async () => {
    mockHttp({ status: 200, throw: true });
    expect(await githubAdapter.observe({ owner: 'o', repo: 'r' }, 'open_issues_count', {})).toBeNull();
  });

  test('with a token, an Authorization header', async () => {
    const calls = mockHttp({ status: 200, body: { open_issues_count: 1 } });
    await githubAdapter.observe({ owner: 'o', repo: 'r' }, 'open_issues_count', { token: 'ghp_x' });
    expect(calls[0]!.headers['Authorization']).toBe('Bearer ghp_x');
    expect(calls[0]!.url).toContain('/repos/o/r');
  });

  test('discover() is not implemented in the first slice (interface only)', async () => {
    await expect(githubAdapter.discover({ org_id: ORG })).rejects.toThrow('not implemented');
  });
});

describe('Reality Adapter — github connector + Observation Status', () => {
  beforeEach(async () => { await openTestDb(); });

  test('github connector end-to-end → metric observed (mock http)', async () => {
    const sql = await openTestDb();
    mockHttp({ status: 200, body: { open_issues_count: 12 } });
    await registerMetric(sql, { org_id: ORG, name: 'open_issues', unit: '' });
    await bindMetricSource(sql, { org_id: ORG, name: 'open_issues', source_kind: 'github', source_config: { owner: 'o', repo: 'r', field: 'open_issues_count' } });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBe(12);
    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'open_issues')!;
    expect(m.current_value).toBe(12);
  });

  test('github API failure → not_observed, stale value kept + durable absence', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'oi', unit: '' });
    await setMetricValue(sql, { org_id: ORG, name: 'oi', value: 5, updated_by: 'agent:seed' });
    await bindMetricSource(sql, { org_id: ORG, name: 'oi', source_kind: 'github', source_config: { owner: 'o', repo: 'r', field: 'open_issues_count' } });
    mockHttp({ status: 404, body: { message: 'Not Found' } });
    const [r] = await refreshOrgMetrics(sql, ORG);
    expect(r!.value).toBeNull();
    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'oi')!;
    expect(m.current_value).toBe(5);
    expect((await getMetricHistory(sql, m.id)).length).toBe(1);
    const all = await sql`SELECT status FROM metric_observations WHERE metric_id=${m.id} ORDER BY observed_at`;
    expect(all[1]!.status).toBe('not_observed');
  });

  test('missing config → null (owner/repo/field absent)', async () => {
    const sql = await openTestDb();
    const conn = getConnector('github')!;
    expect(await conn.evaluate(makeConnectorRuntime(sql, { org_id: ORG, config: { owner: 'o', repo: 'r' }, nowTs: 1 }))).toBeNull();
  });
});

describe('Observation Status — Healthy / Stale / Missing (R8-C)', () => {
  const FRESH = 3_600_000;
  test('no value → missing', () => {
    expect(observationHealth({ currentValue: null, lastObservedAt: null, latestStatus: 'not_observed' }, 1000, FRESH)).toBe('missing');
  });
  test('value + recent observation failure → stale', () => {
    expect(observationHealth({ currentValue: 5, lastObservedAt: 1000, latestStatus: 'not_observed' }, 2000, FRESH)).toBe('stale');
  });
  test('value + observed but freshness exceeded → stale (external)', () => {
    expect(observationHealth({ currentValue: 5, lastObservedAt: 1000, latestStatus: 'observed' }, 1000 + FRESH + 1, FRESH)).toBe('stale');
  });
  test('value + observed + fresh → healthy', () => {
    expect(observationHealth({ currentValue: 5, lastObservedAt: 1000, latestStatus: 'observed' }, 1000 + FRESH - 1, FRESH)).toBe('healthy');
  });
  test('freshness=null (internal) → healthy regardless of age', () => {
    expect(observationHealth({ currentValue: 5, lastObservedAt: 1, latestStatus: 'observed' }, 9e15, null)).toBe('healthy');
  });
});
