import { test, expect, describe, afterEach } from 'bun:test';
import { linearAdapter, setLinearHttp, LINEAR_PAGE_SIZE, LINEAR_MAX_PAGES } from '../src/adapters/linear.ts';
import { sentryAdapter, setSentryHttp, sentryNextLink, SENTRY_PAGE_LIMIT, SENTRY_MAX_PAGES } from '../src/adapters/sentry.ts';

afterEach(() => { setLinearHttp(null); setSentryHttp(null); });
const T = { token: 'mock-token' };

type LinNode = { state: { type: string } };
function mockLinear(issues: LinNode[], opts: { issueCount?: number; pageInfo?: boolean } = {}): Array<string | null> {
  const afters: Array<string | null> = [];
  setLinearHttp(async (_url, init) => {
    const vars = (JSON.parse(init.body ?? '{}') as { variables: { after: string | null } }).variables;
    afters.push(vars.after);
    const start = vars.after ? Number(vars.after) : 0;
    const nodes = issues.slice(start, start + LINEAR_PAGE_SIZE);
    const end = start + nodes.length;
    const issuesConn: Record<string, unknown> = { nodes };
    if (opts.pageInfo !== false) issuesConn['pageInfo'] = { hasNextPage: end < issues.length, endCursor: end < issues.length ? String(end) : null };
    return { status: 200, async json() { return { data: { teams: { nodes: [{ issueCount: opts.issueCount ?? issues.length, issues: issuesConn }] } } }; } };
  });
  return afters;
}
const many = (n: number, type: string): LinNode[] => Array.from({ length: n }, () => ({ state: { type } }));

describe('Linear — counts to the end', () => {
  test('a team over 250 issues — follows every page and counts by state · the completion rate is over the whole', async () => {
    const issues = [...many(400, 'completed'), ...many(150, 'started'), ...many(50, 'canceled')];
    const afters = mockLinear(issues);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBe(400);
    expect(afters).toEqual([null, '250', '500']);
    mockLinear(issues);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'in_progress_count', T)).toBe(150);
    mockLinear(issues);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'completion_rate', T)).toBe(400 / 550);
  });

  test('null when it cannot count to the end — page limit exceeded · a full page without pageInfo', async () => {
    const huge = many(LINEAR_PAGE_SIZE * (LINEAR_MAX_PAGES + 1), 'completed');
    mockLinear(huge);
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBeNull();
    mockLinear(many(LINEAR_PAGE_SIZE, 'completed'), { pageInfo: false });
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBeNull();
    mockLinear(many(10, 'completed'), { pageInfo: false });
    expect(await linearAdapter.observe({ team: 'MAG' }, 'done_count', T)).toBe(10);
  });

  test('total_count is issueCount — it does not follow pages', async () => {
    const afters = mockLinear(many(600, 'completed'), { issueCount: 600 });
    expect(await linearAdapter.observe({ team: 'MAG' }, 'total_count', T)).toBe(600);
    expect(afters).toEqual([null]);
  });
});

function mockSentry(counts: Record<string, number>, opts: { link?: boolean } = {}): string[] {
  const urls: string[] = [];
  setSentryHttp(async (url) => {
    urls.push(url);
    const u = new URL(url);
    const q = u.searchParams.get('query') ?? '';
    const n = counts[q] ?? 0;
    const start = Number((u.searchParams.get('cursor') ?? '0:0:0').split(':')[1]);
    const body = Array.from({ length: Math.max(0, Math.min(SENTRY_PAGE_LIMIT, n - start)) }, (_, i) => ({ id: String(start + i) }));
    const more = start + body.length < n;
    const next = new URL(url); next.searchParams.set('cursor', `0:${start + SENTRY_PAGE_LIMIT}:0`);
    const link = `<${url}>; rel="previous"; results="false"; cursor="0:0:1", <${next}>; rel="next"; results="${more}"; cursor="0:${start + SENTRY_PAGE_LIMIT}:0"`;
    return { status: 200, async json() { return body; }, ...(opts.link === false ? {} : { headers: { get: (h: string) => (h.toLowerCase() === 'link' ? link : null) } }) };
  });
  return urls;
}

describe('Sentry — counts to the end', () => {
  test('a count over 100 — follows Link · the resolution rate is right (400 / 1600 → 0.8)', async () => {
    mockSentry({ 'is:unresolved': 400, 'is:resolved': 1600 });
    expect(await sentryAdapter.observe({ org: 'o', project: 'p' }, 'unresolved_issues', T)).toBe(400);
    mockSentry({ 'is:unresolved': 400, 'is:resolved': 1600 });
    expect(await sentryAdapter.observe({ org: 'o', project: 'p' }, 'resolution_rate', T)).toBe(0.8);
    const urls = mockSentry({ 'is:unresolved': 100 });
    expect(await sentryAdapter.observe({ org: 'o', project: 'p' }, 'unresolved_issues', T)).toBe(100);
    expect(urls.length).toBe(1);
  });

  test('null when it cannot count to the end — a full page without the header · page limit exceeded · a not-full page without the header is the end', async () => {
    mockSentry({ 'is:unresolved': 250 }, { link: false });
    expect(await sentryAdapter.observe({ org: 'o', project: 'p' }, 'unresolved_issues', T)).toBeNull();
    mockSentry({ 'is:unresolved': SENTRY_PAGE_LIMIT * (SENTRY_MAX_PAGES + 2) });
    expect(await sentryAdapter.observe({ org: 'o', project: 'p' }, 'unresolved_issues', T)).toBeNull();
    mockSentry({ 'is:unresolved': 7 }, { link: false });
    expect(await sentryAdapter.observe({ org: 'o', project: 'p' }, 'unresolved_issues', T)).toBe(7);
  });

  test('sentryNextLink — a URL only when rel="next" and results="true"', () => {
    const link = '<https://s/a?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", <https://s/a?cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"';
    expect(sentryNextLink(link)).toBe('https://s/a?cursor=0:100:0');
    expect(sentryNextLink(link.replace('results="true"', 'results="false"'))).toBeNull();
    expect(sentryNextLink(null)).toBeNull();
    expect(sentryNextLink('<https://s/a>; rel="previous"; results="true"')).toBeNull();
  });
});
