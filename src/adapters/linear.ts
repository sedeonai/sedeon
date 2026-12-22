type HttpInit = { method?: string; headers: Record<string, string>; body?: string };
type HttpFetch = (url: string, init: HttpInit) => Promise<{ status: number; json(): Promise<unknown> }>;

let _http: HttpFetch | null = null;
export function setLinearHttp(fn: HttpFetch | null): void { assertUnsealed('setLinearHttp'); _http = fn; }
function http(): HttpFetch {
  return _http ?? ((url, init) => fetch(url, init) as unknown as ReturnType<HttpFetch>);
}

export interface CredentialProvider { getToken(org_id: string, adapter: string): Promise<string | null> }
// Until boot wires the provider (connector-credentials.ts) there is no token — LINEAR_API_KEY is handed out only after the organization is checked.
let _unwiredWarned = false;
const unwiredProvider: CredentialProvider = {
  async getToken() {
    if (process.env['LINEAR_API_KEY'] && !_unwiredWarned) {
      _unwiredWarned = true;
      console.error('[connectors] linear: LINEAR_API_KEY is set, but this process did not wire connector credentials — no token');
    }
    return null;
  },
};
let _cred: CredentialProvider | null = null;
export function setLinearCredentialProvider(p: CredentialProvider | null): void { assertUnsealed('setLinearCredentialProvider'); _cred = p; }
function creds(): CredentialProvider { return _cred ?? unwiredProvider; }
export async function resolveLinearToken(org_id: string): Promise<string | null> {
  return creds().getToken(org_id, 'linear');
}

// These are the only fields that can be observed — config is external input and cannot decide the shape of the call.
export const LINEAR_TEAM_FIELDS = [
  'done_count', 'in_progress_count', 'todo_count', 'backlog_count', 'canceled_count',
  'total_count', 'completion_rate',
] as const;
export type LinearTeamField = typeof LINEAR_TEAM_FIELDS[number];

const GRAPHQL_URL = 'https://api.linear.app/graphql';
/** 250 is the most a Linear connection returns at once. */
export const LINEAR_PAGE_SIZE = 250;
export const LINEAR_MAX_PAGES = 40;
const QUERY = `query Team($key: String!, $after: String) {
  teams(filter: { key: { eq: $key } }, first: 1) {
    nodes { issueCount issues(first: ${LINEAR_PAGE_SIZE}, after: $after) { nodes { state { type } } pageInfo { hasNextPage endCursor } } }
  }
}`;

function bucket(type: string): 'done' | 'in_progress' | 'todo' | 'backlog' | 'canceled' | null {
  switch (type) {
    case 'completed': return 'done';
    case 'started': return 'in_progress';
    case 'unstarted': return 'todo';
    case 'backlog': case 'triage': return 'backlog';
    case 'canceled': return 'canceled';
    default: return null;
  }
}

import { assertUnsealed } from '../seal.ts';
import type { Connector, ConnectorRuntime, EvidenceCandidate } from '../connectors.ts';
const ls = (c: Record<string, unknown>, k: string): string | null => (typeof c[k] === 'string' ? (c[k] as string) : null);

// This classification assumes Done passes through an independent reviewer gate (In Review) — in a team without that gate, done and completion are self-referential too.
const LINEAR_FIELD_EVIDENCE: Record<string, EvidenceCandidate> = {
  done_count:       { producer_kind: 'org', verifier_kind: 'reviewer', rationale: 'Done means it passed the In Review reviewer gate (independent verification)' },
  completion_rate:  { producer_kind: 'org', verifier_kind: 'reviewer', rationale: 'completion rate = based on reviewer-verified Done (independent)' },
  in_progress_count:{ producer_kind: 'org', verifier_kind: 'org', rationale: 'a workflow position the org controls (self-referential, not an outcome)' },
  todo_count:       { producer_kind: 'org', verifier_kind: 'org', rationale: 'a state the org controls (self-referential)' },
  backlog_count:    { producer_kind: 'org', verifier_kind: 'org', rationale: 'a state the org controls (self-referential)' },
  canceled_count:   { producer_kind: 'org', verifier_kind: 'org', rationale: 'a state the org controls (self-referential)' },
  total_count:      { producer_kind: 'org', verifier_kind: 'org', rationale: 'a total the org controls (self-referential)' },
};

export const linearConnector: Connector = {
  kind: 'linear',
  freshnessMs: () => 3_600_000,
  async evaluate(rt: ConnectorRuntime): Promise<number | null> {
    const team = ls(rt.config, 'team'), field = ls(rt.config, 'field');
    if (!team || !field) return null;
    const token = await resolveLinearToken(rt.org_id);
    return linearAdapter.observe({ team }, field, { token });
  },
  evidence(config): EvidenceCandidate | null {
    const field = typeof config?.['field'] === 'string' ? (config['field'] as string) : null;
    return (field && LINEAR_FIELD_EVIDENCE[field])
      || { producer_kind: 'org', verifier_kind: 'reviewer', rationale: 'the Linear reviewer gate (external verification)' };
  },
};

export const linearAdapter = {
  kind: 'linear' as const,

  /** Per-state counts cover every page to the end — counting only the first page would leave an arbitrary sample's value as an externally verified observation. */
  async observe(entity: { team: string }, field: string, ctx: { token?: string | null }): Promise<number | null> {
    if (!(LINEAR_TEAM_FIELDS as readonly string[]).includes(field)) return null;
    if (!ctx.token) return null;
    const token = ctx.token;
    type TeamNode = { issueCount?: number; issues?: { nodes?: Array<{ state?: { type?: string } }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } };
    const fetchPage = async (after: string | null): Promise<TeamNode | null> => {
      let res: { status: number; json(): Promise<unknown> };
      try {
        res = await http()(GRAPHQL_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: token },
          body: JSON.stringify({ query: QUERY, variables: { key: entity.team, after } }),
        });
      } catch { return null; }
      if (res.status !== 200) return null;
      let body: unknown;
      try { body = await res.json(); } catch { return null; }
      return (body as { data?: { teams?: { nodes?: TeamNode[] } } })?.data?.teams?.nodes?.[0] ?? null;
    };
    let node = await fetchPage(null);
    if (!node) return null;
    if (field === 'total_count' && typeof node.issueCount === 'number') return node.issueCount;
    const issueCount = node.issueCount;
    const counts = { done: 0, in_progress: 0, todo: 0, backlog: 0, canceled: 0 };
    for (let page = 1; ; page++) {
      const nodes = node.issues?.nodes ?? [];
      for (const iss of nodes) {
        const b = iss.state?.type ? bucket(iss.state.type) : null;
        if (b) counts[b]++;
      }
      const info = node.issues?.pageInfo;
      // Response without pageInfo: if a page is full we cannot tell whether it is the end → falls through below to observation failure
      const hasNext = info ? info.hasNextPage === true : nodes.length >= LINEAR_PAGE_SIZE;
      if (!hasNext) break;
      if (!info?.endCursor || page >= LINEAR_MAX_PAGES) return null;              // cannot count to the end — do not report a truncated count
      const next = await fetchPage(info.endCursor);
      if (!next) return null;
      node = next;
    }
    const total = typeof issueCount === 'number' ? issueCount : (counts.done + counts.in_progress + counts.todo + counts.backlog + counts.canceled);
    switch (field as LinearTeamField) {
      case 'done_count': return counts.done;
      case 'in_progress_count': return counts.in_progress;
      case 'todo_count': return counts.todo;
      case 'backlog_count': return counts.backlog;
      case 'canceled_count': return counts.canceled;
      case 'total_count': return total;
      case 'completion_rate': {
        // Canceled items are excluded from the denominator; with a zero denominator the ratio is undefined, so it is null, not 0.
        const denom = counts.done + counts.in_progress + counts.todo + counts.backlog;
        return denom === 0 ? null : counts.done / denom;
      }
      default: return null;
    }
  },
};
