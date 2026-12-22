import { assertUnsealed } from '../seal.ts';
import type { Connector, ConnectorRuntime, EvidenceCandidate } from '../connectors.ts';

type HttpInit = { method?: string; headers: Record<string, string> };
type HttpFetch = (url: string, init: HttpInit) => Promise<{ status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } }>;
let _http: HttpFetch | null = null;
export function setSentryHttp(fn: HttpFetch | null): void { assertUnsealed('setSentryHttp'); _http = fn; }
function http(): HttpFetch { return _http ?? ((url, init) => fetch(url, init) as unknown as ReturnType<HttpFetch>); }

export interface CredentialProvider { getToken(org_id: string, adapter: string): Promise<string | null> }
// Until boot wires the provider (connector-credentials.ts) there is no token — SENTRY_AUTH_TOKEN is handed out only after the organization is checked.
let _unwiredWarned = false;
const unwiredProvider: CredentialProvider = {
  async getToken() {
    if (process.env['SENTRY_AUTH_TOKEN'] && !_unwiredWarned) {
      _unwiredWarned = true;
      console.error('[connectors] sentry: SENTRY_AUTH_TOKEN is set, but this process did not wire connector credentials — no token');
    }
    return null;
  },
};
let _cred: CredentialProvider | null = null;
export function setSentryCredentialProvider(p: CredentialProvider | null): void { assertUnsealed('setSentryCredentialProvider'); _cred = p; }
function creds(): CredentialProvider { return _cred ?? unwiredProvider; }
export async function resolveSentryToken(org_id: string): Promise<string | null> { return creds().getToken(org_id, 'sentry'); }

export const SENTRY_PROJECT_FIELDS = ['unresolved_issues', 'resolved_issues', 'total_issues', 'resolution_rate'] as const;
export type SentryProjectField = typeof SENTRY_PROJECT_FIELDS[number];

const cfgStr = (c: Record<string, unknown>, k: string): string | null => (typeof c[k] === 'string' ? (c[k] as string) : null);

/** 100 is the most a Sentry issue list returns per page. */
export const SENTRY_PAGE_LIMIT = 100;
export const SENTRY_MAX_PAGES = 50;

/** Sentry sends rel="next" with results="false" even on the last page — only results="true" means there is a next page. */
export function sentryNextLink(link: string | null | undefined): string | null {
  if (!link) return null;
  for (const part of link.split(',')) {
    if (!/rel="next"/.test(part)) continue;
    const m = /<([^>]+)>/.exec(part);
    return m && /results="true"/.test(part) ? m[1]! : null;
  }
  return null;
}

/** Counts every page to the end — if it cannot (page cap exceeded, next page unknown) the result is null instead of a truncated count. */
async function countIssues(orgSlug: string, project: string, query: string, token: string): Promise<number | null> {
  let url: string | null = `https://sentry.io/api/0/projects/${encodeURIComponent(orgSlug)}/${encodeURIComponent(project)}/issues/?query=${encodeURIComponent(query)}&limit=${SENTRY_PAGE_LIMIT}`;
  let n = 0;
  for (let page = 0; url; page++) {
    if (page >= SENTRY_MAX_PAGES) return null;
    let res: Awaited<ReturnType<HttpFetch>>;
    try { res = await http()(url, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }); }
    catch { return null; }
    if (res.status !== 200) return null;
    let body: unknown;
    try { body = await res.json(); } catch { return null; }
    if (!Array.isArray(body)) return null;
    n += body.length;
    const link = res.headers?.get('link') ?? null;
    if (link !== null) { url = sentryNextLink(link); continue; }
    if (body.length >= SENTRY_PAGE_LIMIT) return null;      // a full page with no known next page — cannot tell whether it is the end
    url = null;
  }
  return n;
}

export const sentryAdapter = {
  kind: 'sentry' as const,
  async observe(entity: { org: string; project: string }, field: string, ctx: { token?: string | null }): Promise<number | null> {
    if (!(SENTRY_PROJECT_FIELDS as readonly string[]).includes(field)) return null;
    if (!ctx.token) return null;
    const { org, project } = entity;
    switch (field as SentryProjectField) {
      case 'unresolved_issues': return countIssues(org, project, 'is:unresolved', ctx.token);
      case 'resolved_issues':   return countIssues(org, project, 'is:resolved', ctx.token);
      case 'total_issues': {
        const u = await countIssues(org, project, 'is:unresolved', ctx.token);
        const r = await countIssues(org, project, 'is:resolved', ctx.token);
        return u == null || r == null ? null : u + r;
      }
      case 'resolution_rate': {
        const u = await countIssues(org, project, 'is:unresolved', ctx.token);
        const r = await countIssues(org, project, 'is:resolved', ctx.token);
        if (u == null || r == null) return null;
        const denom = u + r;
        return denom === 0 ? null : r / denom;   // no issues means the ratio is undefined (keep the stale value)
      }
      default: return null;
    }
  },
};

const SENTRY_FIELD_EVIDENCE: Record<string, EvidenceCandidate> = {
  unresolved_issues: { producer_kind: 'system', verifier_kind: 'sentry', rationale: 'the app produces real errors and Sentry records them (the organization cannot claim zero)' },
  total_issues:      { producer_kind: 'system', verifier_kind: 'sentry', rationale: 'Sentry records the app\'s errors' },
  resolved_issues:   { producer_kind: 'org',    verifier_kind: 'sentry', rationale: 'the org resolves; Sentry reopens automatically on recurrence (independent verification)' },
  resolution_rate:   { producer_kind: 'org',    verifier_kind: 'sentry', rationale: 'resolution rate = based on resolves that Sentry verifies through recurrence (independent)' },
};

export const sentryConnector: Connector = {
  kind: 'sentry',
  freshnessMs: () => 3_600_000,
  async evaluate(rt: ConnectorRuntime): Promise<number | null> {
    const org = cfgStr(rt.config, 'org') ?? process.env['SENTRY_ORG'] ?? null;
    const project = cfgStr(rt.config, 'project'), field = cfgStr(rt.config, 'field');
    if (!org || !project || !field) return null;
    const token = await resolveSentryToken(rt.org_id);
    return sentryAdapter.observe({ org, project }, field, { token });
  },
  evidence(config): EvidenceCandidate | null {
    const field = typeof config?.['field'] === 'string' ? (config['field'] as string) : null;
    return (field && SENTRY_FIELD_EVIDENCE[field])
      || { producer_kind: 'system', verifier_kind: 'sentry', rationale: 'Sentry records and verifies the external state (the reality of errors)' };
  },
};
