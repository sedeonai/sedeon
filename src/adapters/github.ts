type HttpInit = { method?: string; headers: Record<string, string>; body?: string };
type HttpFetch = (url: string, init: HttpInit) => Promise<{ status: number; json(): Promise<unknown> }>;

let _http: HttpFetch | null = null;
export function setGithubHttp(fn: HttpFetch | null): void { assertUnsealed('setGithubHttp'); _http = fn; }
function http(): HttpFetch {
  return _http ?? ((url, init) => fetch(url, init) as unknown as ReturnType<HttpFetch>);
}

export interface CredentialProvider { getToken(org_id: string, adapter: string): Promise<string | null> }

// Until boot wires the provider (connector-credentials.ts) there is no token — GITHUB_TOKEN is handed out only after the organization is checked.
let _unwiredWarned = false;
const unwiredProvider: CredentialProvider = {
  async getToken() {
    if (process.env['GITHUB_TOKEN'] && !_unwiredWarned) {
      _unwiredWarned = true;
      console.error('[connectors] github: GITHUB_TOKEN is set, but this process did not wire connector credentials — no token');
    }
    return null;
  },
};
let _cred: CredentialProvider | null = null;
export function setCredentialProvider(p: CredentialProvider | null): void { assertUnsealed('setCredentialProvider'); _cred = p; }
function creds(): CredentialProvider { return _cred ?? unwiredProvider; }

export interface AdapterEntity { id: string; label?: string }

export interface ReadAdapter {
  kind: string;
  discover(ctx: { org_id: string; token?: string | null }): Promise<AdapterEntity[]>;
  /** If the observation fails (network, response error, missing field) it returns null instead of throwing — it must remain an observation failure, not 0. */
  observe(entity: { owner: string; repo: string }, field: string, ctx: { token?: string | null }): Promise<number | null>;
}

// Of the response's numeric fields only this list is read — config is external input, so the code decides which fields to read.
export const GITHUB_REPO_FIELDS = [
  'open_issues_count', 'stargazers_count', 'forks_count', 'subscribers_count',
  'watchers_count', 'size', 'network_count',
] as const;

const UA = 'sedeon-reality-adapter';

export const githubAdapter: ReadAdapter = {
  kind: 'github',

  // Not implemented yet, but the slot is kept — the targets to observe cannot be known in advance, and without discover the entity would be baked into metric_id.
  async discover() {
    throw new Error('githubAdapter.discover: not implemented');
  },

  async observe({ owner, repo }, field, ctx) {
    if (!(GITHUB_REPO_FIELDS as readonly string[]).includes(field)) return null;
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': UA };
    if (ctx.token) headers['Authorization'] = `Bearer ${ctx.token}`;
    let res: { status: number; json(): Promise<unknown> };
    try {
      res = await http()(`https://api.github.com/repos/${owner}/${repo}`, { headers });
    } catch {
      return null;
    }
    if (res.status !== 200) return null;
    let body: unknown;
    try { body = await res.json(); } catch { return null; }
    const v = (body as Record<string, unknown>)?.[field];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  },
};

export async function resolveGithubToken(org_id: string): Promise<string | null> {
  return creds().getToken(org_id, 'github');
}

import { assertUnsealed } from '../seal.ts';
import type { Connector, ConnectorRuntime, EvidenceCandidate } from '../connectors.ts';

const gs = (c: Record<string, unknown>, k: string): string | null => (typeof c[k] === 'string' ? (c[k] as string) : null);

const GITHUB_FIELD_EVIDENCE: Record<string, EvidenceCandidate> = {
  open_issues_count: { producer_kind: 'org',      verifier_kind: 'github', rationale: 'the org handles issues; GitHub records and verifies open/closed state' },
  size:              { producer_kind: 'org',      verifier_kind: 'github', rationale: 'the org produces commits; GitHub measures' },
  stargazers_count:  { producer_kind: 'external', verifier_kind: 'github', rationale: 'the outside community stars; GitHub counts' },
  forks_count:       { producer_kind: 'external', verifier_kind: 'github', rationale: 'outsiders fork; GitHub counts' },
  subscribers_count: { producer_kind: 'external', verifier_kind: 'github', rationale: 'outsiders subscribe; GitHub counts' },
  watchers_count:    { producer_kind: 'external', verifier_kind: 'github', rationale: 'outsiders watch; GitHub counts' },
  network_count:     { producer_kind: 'external', verifier_kind: 'github', rationale: 'the outside fork network; GitHub counts' },
};

export const githubConnector: Connector = {
  kind: 'github',
  freshnessMs: () => 3_600_000,
  async evaluate(rt: ConnectorRuntime): Promise<number | null> {
    const owner = gs(rt.config, 'owner'), repo = gs(rt.config, 'repo'), field = gs(rt.config, 'field');
    if (!owner || !repo || !field) return null;
    const token = await resolveGithubToken(rt.org_id);
    return githubAdapter.observe({ owner, repo }, field, { token });
  },
  evidence(config): EvidenceCandidate | null {
    const field = typeof config?.['field'] === 'string' ? (config['field'] as string) : null;
    return (field && GITHUB_FIELD_EVIDENCE[field])
      || { producer_kind: 'org', verifier_kind: 'github', rationale: 'GitHub records and verifies the external state (external verifier)' };
  },
};

export interface IssueReceipt { number: number; node_id: string; state: string }

export async function createIssue(
  { owner, repo }: { owner: string; repo: string },
  { title, body }: { title: string; body?: string },
  ctx: { token?: string | null },
): Promise<IssueReceipt | null> {
  if (!ctx.token) return null;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json', 'User-Agent': UA,
    Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json',
  };
  let res: { status: number; json(): Promise<unknown> };
  try {
    res = await http()(`https://api.github.com/repos/${owner}/${repo}/issues`, { method: 'POST', headers, body: JSON.stringify({ title, body: body ?? '' }) });
  } catch { return null; }
  if (res.status !== 201) return null;
  let b: unknown;
  try { b = await res.json(); } catch { return null; }
  const o = b as Record<string, unknown>;
  if (typeof o?.['number'] !== 'number' || typeof o?.['node_id'] !== 'string') return null;
  return { number: o['number'] as number, node_id: o['node_id'] as string, state: String(o['state'] ?? 'open') };
}

export async function closeIssue(
  { owner, repo, number }: { owner: string; repo: string; number: number },
  ctx: { token?: string | null },
): Promise<IssueReceipt | null> {
  if (!ctx.token) return null;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json', 'User-Agent': UA,
    Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json',
  };
  let res: { status: number; json(): Promise<unknown> };
  try {
    res = await http()(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, { method: 'PATCH', headers, body: JSON.stringify({ state: 'closed' }) });
  } catch { return null; }
  if (res.status !== 200) return null;
  let b: unknown;
  try { b = await res.json(); } catch { return null; }
  const o = b as Record<string, unknown>;
  return { number, node_id: String(o?.['node_id'] ?? ''), state: String(o?.['state'] ?? 'closed') };
}

export async function reopenIssue(
  { owner, repo, number }: { owner: string; repo: string; number: number },
  ctx: { token?: string | null },
): Promise<IssueReceipt | null> {
  if (!ctx.token) return null;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json', 'User-Agent': UA,
    Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json',
  };
  let res: { status: number; json(): Promise<unknown> };
  try {
    res = await http()(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, { method: 'PATCH', headers, body: JSON.stringify({ state: 'open' }) });
  } catch { return null; }
  if (res.status !== 200) return null;
  let b: unknown;
  try { b = await res.json(); } catch { return null; }
  const o = b as Record<string, unknown>;
  return { number, node_id: String(o?.['node_id'] ?? ''), state: String(o?.['state'] ?? 'open') };
}

export async function observeIssue(
  { owner, repo, number }: { owner: string; repo: string; number: number },
  ctx: { token?: string | null },
): Promise<{ state: string } | null> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': UA };
  if (ctx.token) headers['Authorization'] = `Bearer ${ctx.token}`;
  let res: { status: number; json(): Promise<unknown> };
  try {
    res = await http()(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, { headers });
  } catch { return null; }
  if (res.status !== 200) return null;
  let b: unknown;
  try { b = await res.json(); } catch { return null; }
  const state = (b as Record<string, unknown>)?.['state'];
  return typeof state === 'string' ? { state } : null;
}
