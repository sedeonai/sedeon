// work_items: an example adapter for the mock work-item system in ../server.ts. Copy this directory to start an
// adapter for your own system.
//
// manifest.json declares everything below, and the operator reviews and approves it at install:
//   tools          what AI teammates can call. The descriptions they see are the manifest's; the code repeats them.
//   reports        a read tool reports what it actually read (acquired); a write tool reports what it changed (produced).
//   change source  the server calls changeSource.pull() and turns new and changed items into events. It returns
//                  metadata only: the server drops every field the manifest does not declare (titles, bodies, comments).
// Every request goes to one destination, BASE, the literal destination in manifest.json.
// The credential is the system's API key (kind raw_token). Each teammate gets a key of its own, so the system's access
// log shows who did what; the change source reads with a separate read-only key.
import { z } from 'zod';

const NAME = 'work_items';
const VERSION = '0.1.0';
/** The system's address on the compose network: the scheme, host and port of every request in manifest.json. */
export const BASE = 'http://work-items:8080';

type Host = { credential(): Promise<{ secret: string } | null> };
type Report = { resource_id: string };
type Result = {
  content: string; isError?: boolean;
  acquired?: Report[];
  produced?: Array<Report & { kind: 'create' | 'append' | 'update' }>;
};
type Tool = {
  name: string; description: string; inputSchema: Record<string, unknown>;
  handler(input: Record<string, unknown>, host: Host): Promise<Result>;
};

async function keyOf(host: Host): Promise<string | null> {
  const c = await host.credential();
  const key = c?.secret.trim();
  return key ? key : null;
}

async function call(key: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let data: unknown = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

/** The system's answer as a sentence the caller can act on. It never includes the key. */
function answer(status: number, data: unknown): string {
  const msg = (data as { error?: unknown } | null)?.error;
  return `the work-item system answered ${status}${typeof msg === 'string' ? `: ${msg}` : ''}`;
}
const failed = (status: number, data: unknown): Result => ({ content: answer(status, data), isError: true });
const unreachable = (e: unknown): Result => ({ content: `cannot reach the work-item system: ${(e as Error).message}`, isError: true });
const NO_KEY: Result = { content: 'no key for the work-item system is stored for you; ask the operator to store one', isError: true };
const idOf = (input: Record<string, unknown>): string => String(input['id'] ?? '').trim();
const resource = (id: string): string => `${NAME}:item:${id}`;

const TOOLS: Tool[] = [
  {
    name: `${NAME}.list`,
    description: 'List items in the work-item system, least recently updated first: id, title, status, priority, assignee, due time, '
      + 'last update and who made it, and the number of comments. Bodies and comments are not included; read one item with '
      + 'work_items.get. Filter by status (open, in_progress, done or all; default open) or assignee, or ask only for items '
      + 'updated since a time. Continue with next_page_token.',
    inputSchema: {
      status: z.enum(['open', 'in_progress', 'done', 'all']).optional().describe('default open'),
      assignee: z.string().max(32).optional().describe('a user name in the work-item system'),
      updated_since: z.string().optional().describe('ISO 8601 time; only items updated at or after it'),
      limit: z.number().int().min(1).max(100).optional().describe('page size, default 25'),
      page_token: z.string().optional().describe('next_page_token from the previous page'),
    },
    async handler(input, host) {
      const key = await keyOf(host);
      if (!key) return NO_KEY;
      const q = new URLSearchParams({ status: typeof input['status'] === 'string' ? input['status'] : 'open' });
      for (const k of ['assignee', 'updated_since', 'limit', 'page_token']) {
        if (input[k] !== undefined && input[k] !== null) q.set(k, String(input[k]));
      }
      try {
        const r = await call(key, 'GET', `/api/v1/items?${q}`);
        if (r.status !== 200) return failed(r.status, r.data);
        return { content: JSON.stringify(r.data, null, 2) };   // a list is not a read of any one item: nothing to report
      } catch (e) { return unreachable(e); }
    },
  },
  {
    name: `${NAME}.get`,
    description: 'Read one item with its full body and all of its comments.',
    inputSchema: { id: z.string().min(1).max(32).describe('item id, e.g. WI-3') },
    async handler(input, host) {
      const key = await keyOf(host);
      if (!key) return NO_KEY;
      const id = idOf(input);
      try {
        const r = await call(key, 'GET', `/api/v1/items/${encodeURIComponent(id)}`);
        if (r.status !== 200) return failed(r.status, r.data);
        return { content: JSON.stringify(r.data, null, 2), acquired: [{ resource_id: resource(id) }] };
      } catch (e) { return unreachable(e); }
    },
  },
  {
    name: `${NAME}.comment`,
    description: 'Add a comment to one item. Everyone who can see the item sees the comment exactly as written, and it cannot be '
      + 'edited or deleted afterwards.',
    inputSchema: {
      id: z.string().min(1).max(32).describe('item id, e.g. WI-3'),
      body: z.string().min(1).max(20_000).describe('the comment, exactly as it will appear'),
    },
    async handler(input, host) {
      const key = await keyOf(host);
      if (!key) return NO_KEY;
      const id = idOf(input);
      try {
        const r = await call(key, 'POST', `/api/v1/items/${encodeURIComponent(id)}/comments`, { body: String(input['body'] ?? '') });
        if (r.status !== 201) return failed(r.status, r.data);
        return { content: `Comment added to ${id}.`, produced: [{ resource_id: resource(id), kind: 'append' }] };
      } catch (e) { return unreachable(e); }
    },
  },
  {
    name: `${NAME}.set_status`,
    description: "Set one item's status: open, in_progress or done. Setting done closes the item.",
    inputSchema: {
      id: z.string().min(1).max(32).describe('item id, e.g. WI-3'),
      status: z.enum(['open', 'in_progress', 'done']),
    },
    async handler(input, host) {
      const key = await keyOf(host);
      if (!key) return NO_KEY;
      const id = idOf(input);
      const status = String(input['status'] ?? '');
      try {
        const r = await call(key, 'PATCH', `/api/v1/items/${encodeURIComponent(id)}`, { status });
        if (r.status !== 200) return failed(r.status, r.data);
        return { content: `${id} is now ${status}.`, produced: [{ resource_id: resource(id), kind: 'update' }] };
      } catch (e) { return unreachable(e); }
    },
  },
];

/** Where a pull stands. A pass reads every item updated at or after `since`, page by page (`page` is the system's page
 *  token); `max` is the latest update time the pass has seen. */
type Cursor = { since: number | null; page: string | null; max: number | null };
const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(s: string | null): Cursor | null {
  if (!s) return null;
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Partial<Cursor>;
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return { since: num(c.since), page: typeof c.page === 'string' ? c.page : null, max: num(c.max) };
  } catch { return null; }
}
type ItemMeta = {
  id: string; status: string; priority: string; assignee: string | null; due: string | null;
  created_at: string; updated_at: string; last_actor: string;
};

export const changeSource = {
  async pull(input: { cursor: string | null; since: string | null; limit: number }, host: Host) {
    const key = await keyOf(host);
    if (!key) throw new Error('no key for the work-item system is stored for the change source');
    // Without a cursor the server may pass `since`, the last update time it holds (after a reset or a resync). Only
    // later changes are new; update times are whole milliseconds, so the pass starts at since + 1.
    const resume = input.since !== null && /^\d+$/.test(input.since) ? Number(input.since) + 1 : null;
    const cur = decodeCursor(input.cursor) ?? { since: resume, page: null, max: null };
    const q = new URLSearchParams({ status: 'all', limit: String(Math.min(100, Math.max(1, input.limit || 100))) });
    if (cur.since !== null) q.set('updated_since', new Date(cur.since).toISOString());
    if (cur.page) q.set('page_token', cur.page);
    const r = await call(key, 'GET', `/api/v1/items?${q}`);
    if (r.status !== 200) throw new Error(answer(r.status, r.data));
    const body = r.data as { items?: ItemMeta[]; next_page_token?: string | null } | null;
    const items = Array.isArray(body?.items) ? body.items : [];
    let max = cur.max;
    const changes = items.map((it) => {
      const t = Date.parse(it.updated_at);
      if (Number.isFinite(t) && (max === null || t > max)) max = t;
      return {
        item_id: it.id,
        kind: it.status === 'done' ? 'closed' : it.created_at === it.updated_at ? 'created' : 'updated',
        order_key: it.updated_at,
        change_key: `${it.id}@${it.updated_at}`,
        // Declared attributes only. An empty assignee or due time is sent as null, which clears it on the server; a
        // field left out would mean it did not change.
        attributes: {
          status: it.status, priority: it.priority, last_actor: it.last_actor,
          assignee: it.assignee || null, due: it.due || null,
        },
      };
    });
    if (body?.next_page_token) return { changes, next_cursor: encodeCursor({ since: cur.since, page: body.next_page_token, max }), more: true };
    // The pass is over. The next one starts at the latest update time seen, inclusive: a change stored in that same
    // millisecond after this read is not missed, and the changes already seen come back with the same change_key, which
    // the server drops as duplicates.
    return { changes, next_cursor: encodeCursor({ since: max ?? cur.since, page: null, max: null }), more: false };
  },
};

export const toolProvider = {
  provider: (): string => NAME,
  version: (): string => VERSION,
  /** No key, no tools: a teammate without a key does not see tools it cannot use. */
  async toolsFor(host: Host): Promise<Tool[]> {
    return (await keyOf(host)) ? TOOLS : [];
  },
  changeSource,
};
