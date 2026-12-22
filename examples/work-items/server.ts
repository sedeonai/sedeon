// A mock work-item system: a stand-in for an issue tracker or a ticket queue, so that the example adapter next to it
// (work_items/) can be tried end to end without an account anywhere. Bun and bun:sqlite only; no dependencies.
// It is for trying things out only: its keys, its storage and its pages are not meant for real data.
//
// Commands (`bun server.ts <command>`; with the compose file next to this one, `docker compose run --rm -T work-items <command>`):
//   serve                                     HTTP on HOST:PORT (default 127.0.0.1:8080); data in WORK_ITEMS_DB
//   seed                                      sample users and items; running it again changes nothing
//   user add <name> [--robot]
//   key add <user> --scope read|write         prints a new key, once; only its hash is stored
//   key list | key revoke <key-id>
//   item add --as <user> --title <text> [--body <text>] [--priority high|normal|low] [--assignee <user>] [--due <time>]
//   item update <id> --as <user> [--title <text>] [--status open|in_progress|done] [--priority …]
//                    [--assignee <user>|none] [--due <time>|none]
//   item comment <id> --as <user> --body <text>
//   log [--limit <n>]                         the access log: which key called what
//
// HTTP API. Send `Authorization: Bearer <key>`; the calls that change something need a key with the write scope.
//   GET   /api/v1/items               item metadata, least recently updated first. Filters: status (open, in_progress,
//                                     done or all; default all), assignee, updated_since (ISO 8601, inclusive).
//                                     Paging: limit (1-100, default 25) and page_token (the previous next_page_token).
//   GET   /api/v1/items/:id           one item with its body and comments
//   POST  /api/v1/items               {title, body?, priority?, assignee?, due?}
//   PATCH /api/v1/items/:id           {title?, status?, priority?, assignee?, due?}
//   POST  /api/v1/items/:id/comments  {body}
// Read-only pages, no key: GET / (all items) and GET /items/:id (one item with its comments). GET /health answers ok.
//
// Every change (create, update, comment) sets the item's updated_at and last_actor. updated_at is unique and strictly
// increasing across all items, so a client that pages through updated_since and page_token sees every change, including
// changes made while it pages: a changed item moves behind the page token instead of shifting the pages.
import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';

export const STATUSES = ['open', 'in_progress', 'done'] as const;
export const PRIORITIES = ['high', 'normal', 'low'] as const;
export const SCOPES = ['read', 'write'] as const;
export type Status = typeof STATUSES[number];
export type Priority = typeof PRIORITIES[number];
export type Scope = typeof SCOPES[number];

export interface ItemSummary {
  id: string; title: string; status: Status; priority: Priority; assignee: string | null; due: string | null;
  created_at: string; updated_at: string; last_actor: string; comments: number;
}
export interface Comment { id: number; author: string; body: string; created_at: string }
export interface ItemDetail extends Omit<ItemSummary, 'comments'> { body: string; comments: Comment[] }
export interface Caller { key_id: string; user: string; scope: Scope }
export interface ListQuery { status?: string; assignee?: string; updated_since?: string; limit?: string | number; page_token?: string }

export class InputError extends Error {}

type ItemRow = {
  n: number; title: string; body: string; status: string; priority: string; assignee: string | null; due: number | null;
  created_at: number; updated_at: number; last_actor: string;
};
type Patch = { title?: unknown; body?: unknown; status?: unknown; priority?: unknown; assignee?: unknown; due?: unknown };

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ID_RE = /^WI-([1-9][0-9]{0,8})$/;
const MAX_TITLE = 200;
const MAX_TEXT = 20_000;

const iso = (t: number): string => new Date(t).toISOString();
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function text(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new InputError(`${field} must be a string`);
  const s = v.trim();
  if (s.length > max) throw new InputError(`${field} is at most ${max} characters`);
  return s;
}
function oneOf<T extends string>(v: unknown, values: readonly T[], field: string): T {
  if (typeof v === 'string' && (values as readonly string[]).includes(v)) return v as T;
  throw new InputError(`${field} must be one of ${values.join(', ')}`);
}
/** undefined = not given · null = clear it ('none') · a number = epoch ms */
function dueOf(v: unknown): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === 'none') return null;
  const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(t)) throw new InputError('due must be an ISO 8601 time');
  return Math.trunc(t);
}
const pageToken = (updatedAt: number): string => Buffer.from(`after:${updatedAt}`).toString('base64url');
function afterOf(token: string | undefined): number {
  if (!token) return -1;
  const m = /^after:(\d{1,16})$/.exec(Buffer.from(token, 'base64url').toString('utf8'));
  if (!m) throw new InputError('page_token is not valid');
  return Number(m[1]);
}

export class WorkItemStore {
  readonly db: Database;

  constructor(file: string) {
    this.db = new Database(file, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(name), scope TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS items (n INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
        priority TEXT NOT NULL, assignee TEXT, due INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL UNIQUE,
        last_actor TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY, item INTEGER NOT NULL REFERENCES items(n), author TEXT NOT NULL,
        body TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS access_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, key_id TEXT, user TEXT,
        method TEXT NOT NULL, path TEXT NOT NULL, status INTEGER NOT NULL);
    `);
  }

  close(): void { this.db.close(); }

  user(name: string): { name: string; kind: string } | null {
    return this.db.query<{ name: string; kind: string }, [string]>('SELECT name, kind FROM users WHERE name = ?').get(name);
  }
  addUser(name: string, kind: 'person' | 'robot'): void {
    if (!NAME_RE.test(name)) throw new InputError("a user name is 1-32 characters: a-z first, then a-z, 0-9, '_' or '-'");
    if (this.user(name)) throw new InputError(`user '${name}' already exists`);
    this.db.query('INSERT INTO users (name, kind, created_at) VALUES (?, ?, ?)').run(name, kind, Date.now());
  }
  addKey(user: string, scope: string): { id: string; key: string } {
    if (!this.user(user)) throw new InputError(`no user '${user}'`);
    const s = oneOf(scope, SCOPES, 'scope');
    const id = `k_${randomBytes(4).toString('hex')}`;
    const key = `wi_${randomBytes(24).toString('base64url')}`;
    this.db.query('INSERT INTO keys (id, user, scope, hash, created_at) VALUES (?, ?, ?, ?, ?)').run(id, user, s, sha256(key), Date.now());
    return { id, key };
  }
  revokeKey(id: string): boolean {
    return this.db.query('UPDATE keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id).changes === 1;
  }
  keys(): Array<{ id: string; user: string; scope: string; created_at: string; revoked_at: string | null }> {
    return this.db.query<{ id: string; user: string; scope: string; created_at: number; revoked_at: number | null }, []>(
      'SELECT id, user, scope, created_at, revoked_at FROM keys ORDER BY created_at, id').all()
      .map((k) => ({ ...k, created_at: iso(k.created_at), revoked_at: k.revoked_at === null ? null : iso(k.revoked_at) }));
  }
  authenticate(key: string): Caller | null {
    const k = this.db.query<{ id: string; user: string; scope: string }, [string]>(
      'SELECT id, user, scope FROM keys WHERE hash = ? AND revoked_at IS NULL').get(sha256(key));
    return k ? { key_id: k.id, user: k.user, scope: k.scope === 'write' ? 'write' : 'read' } : null;
  }

  /** The time of a change: now, but always after every change already stored (strictly increasing, even across processes). */
  private changeTime(): number {
    const r = this.db.query<{ m: number | null }, []>('SELECT max(updated_at) AS m FROM items').get();
    return Math.max(Date.now(), (r?.m ?? 0) + 1);
  }
  private assigneeOf(v: unknown): string | null | undefined {
    if (v === undefined) return undefined;
    if (v === null || v === 'none') return null;
    if (typeof v !== 'string' || !this.user(v)) throw new InputError(`assignee must be a user name (or none)`);
    return v;
  }
  private row(id: string): ItemRow | null {
    const m = ID_RE.exec(id);
    return m ? this.db.query<ItemRow, [number]>('SELECT * FROM items WHERE n = ?').get(Number(m[1])) : null;
  }

  createItem(actor: string, input: Patch): ItemDetail {
    const title = text(input.title, 'title', MAX_TITLE);
    if (!title) throw new InputError('title is required');
    const body = text(input.body, 'body', MAX_TEXT) ?? '';
    const priority = input.priority === undefined ? 'normal' : oneOf(input.priority, PRIORITIES, 'priority');
    const assignee = this.assigneeOf(input.assignee) ?? null;
    const due = dueOf(input.due) ?? null;
    const n = this.db.transaction(() => {
      const t = this.changeTime();
      return Number(this.db.query(`INSERT INTO items (title, body, status, priority, assignee, due, created_at, updated_at, last_actor)
        VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?)`).run(title, body, priority, assignee, due, t, t, actor).lastInsertRowid);
    }).immediate();
    return this.getItem(`WI-${n}`)!;
  }

  updateItem(actor: string, id: string, patch: Patch): ItemDetail | null {
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    const title = text(patch.title, 'title', MAX_TITLE);
    if (title !== undefined) { if (!title) throw new InputError('title cannot be empty'); sets.push('title = ?'); args.push(title); }
    if (patch.status !== undefined) { sets.push('status = ?'); args.push(oneOf(patch.status, STATUSES, 'status')); }
    if (patch.priority !== undefined) { sets.push('priority = ?'); args.push(oneOf(patch.priority, PRIORITIES, 'priority')); }
    const assignee = this.assigneeOf(patch.assignee);
    if (assignee !== undefined) { sets.push('assignee = ?'); args.push(assignee); }
    const due = dueOf(patch.due);
    if (due !== undefined) { sets.push('due = ?'); args.push(due); }
    if (!sets.length) throw new InputError('nothing to change: give title, status, priority, assignee or due');
    const found = this.db.transaction(() => {
      const r = this.row(id);
      if (!r) return false;
      this.db.query(`UPDATE items SET ${sets.join(', ')}, updated_at = ?, last_actor = ? WHERE n = ?`).run(...args, this.changeTime(), actor, r.n);
      return true;
    }).immediate();
    return found ? this.getItem(id) : null;
  }

  addComment(actor: string, id: string, body: unknown): Comment | null {
    const b = text(body, 'body', MAX_TEXT);
    if (!b) throw new InputError('body is required');
    const cid = this.db.transaction(() => {
      const r = this.row(id);
      if (!r) return null;
      const t = this.changeTime();
      const c = this.db.query('INSERT INTO comments (item, author, body, created_at) VALUES (?, ?, ?, ?)').run(r.n, actor, b, t);
      this.db.query('UPDATE items SET updated_at = ?, last_actor = ? WHERE n = ?').run(t, actor, r.n);
      return Number(c.lastInsertRowid);
    }).immediate();
    if (cid === null) return null;
    return this.getItem(id)!.comments.find((c) => c.id === cid) ?? null;
  }

  listItems(q: ListQuery): { items: ItemSummary[]; next_page_token: string | null } {
    const where = ['updated_at > ?'];
    const args: Array<string | number> = [afterOf(q.page_token)];
    if (q.updated_since !== undefined && q.updated_since !== '') {
      const since = Date.parse(q.updated_since);
      if (!Number.isFinite(since)) throw new InputError('updated_since must be an ISO 8601 time');
      where.push('updated_at >= ?'); args.push(since);
    }
    const status = q.status === undefined || q.status === '' ? 'all' : oneOf(q.status, [...STATUSES, 'all'] as const, 'status');
    if (status !== 'all') { where.push('status = ?'); args.push(status); }
    if (q.assignee) { where.push('assignee = ?'); args.push(q.assignee); }
    const limit = q.limit === undefined || q.limit === '' ? 25 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new InputError('limit must be an integer from 1 to 100');
    const rows = this.db.query<ItemRow & { comments: number }, Array<string | number>>(
      `SELECT items.*, (SELECT count(*) FROM comments WHERE comments.item = items.n) AS comments FROM items
       WHERE ${where.join(' AND ')} ORDER BY updated_at LIMIT ?`).all(...args, limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { items: page.map(summary), next_page_token: rows.length > limit && last ? pageToken(last.updated_at) : null };
  }

  recent(): ItemSummary[] {
    return this.db.query<ItemRow & { comments: number }, []>(
      `SELECT items.*, (SELECT count(*) FROM comments WHERE comments.item = items.n) AS comments FROM items
       ORDER BY updated_at DESC LIMIT 500`).all().map(summary);
  }

  getItem(id: string): ItemDetail | null {
    const r = this.row(id);
    if (!r) return null;
    const comments = this.db.query<{ id: number; author: string; body: string; created_at: number }, [number]>(
      'SELECT id, author, body, created_at FROM comments WHERE item = ? ORDER BY id').all(r.n)
      .map((c) => ({ ...c, created_at: iso(c.created_at) }));
    const { comments: _count, ...rest } = summary({ ...r, comments: comments.length });
    return { ...rest, body: r.body, comments };
  }

  log(e: { key_id: string | null; user: string | null; method: string; path: string; status: number }): void {
    this.db.query('INSERT INTO access_log (at, key_id, user, method, path, status) VALUES (?, ?, ?, ?, ?, ?)')
      .run(Date.now(), e.key_id, e.user, e.method, e.path.slice(0, 300), e.status);
  }
  accessLog(limit = 50): Array<{ at: string; key_id: string | null; user: string | null; method: string; path: string; status: number }> {
    return this.db.query<{ at: number; key_id: string | null; user: string | null; method: string; path: string; status: number }, [number]>(
      'SELECT at, key_id, user, method, path, status FROM (SELECT * FROM access_log ORDER BY id DESC LIMIT ?) ORDER BY id').all(limit)
      .map((r) => ({ ...r, at: iso(r.at) }));
  }

  seed(): { users: string[]; items: number } {
    const users: string[] = [];
    for (const [name, kind] of [['alex', 'person'], ['sam', 'person'], ['helper-bot', 'robot'], ['intake', 'robot']] as const) {
      if (!this.user(name)) { this.addUser(name, kind); users.push(name); }
    }
    const count = this.db.query<{ c: number }, []>('SELECT count(*) AS c FROM items').get()?.c ?? 0;
    if (count > 0) return { users, items: 0 };
    this.createItem('alex', { title: 'Update the onboarding checklist',
      body: 'The checklist still links to the old equipment request form. Replace the link with the new form and check the other links.' });
    this.createItem('sam', { title: 'Broken link on the help page', priority: 'high', due: iso(Date.now() + 2 * 86_400_000),
      body: 'The "Contact us" link at the bottom of the help page returns 404.' });
    const done = this.createItem('alex', { title: "Archive last quarter's meeting notes", priority: 'low',
      body: 'Move the notes into the archive folder and keep the index page.' });
    this.updateItem('alex', done.id, { status: 'done' });
    return { users, items: 3 };
  }
}

function summary(r: ItemRow & { comments: number }): ItemSummary {
  return {
    id: `WI-${r.n}`, title: r.title, status: r.status as Status, priority: r.priority as Priority, assignee: r.assignee,
    due: r.due === null ? null : iso(r.due), created_at: iso(r.created_at), updated_at: iso(r.updated_at), last_actor: r.last_actor,
    comments: r.comments,
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

async function bodyOf(req: Request): Promise<Patch> {
  let v: unknown;
  try { v = await req.json(); } catch { throw new InputError('the request body must be JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new InputError('the request body must be a JSON object');
  return v as Patch;
}

async function route(store: WorkItemStore, req: Request, url: URL, parts: string[], caller: Caller): Promise<Response> {
  if (parts[1] !== 'v1' || parts[2] !== 'items' || parts.length > 5) return json({ error: 'not found' }, 404);
  if (req.method !== 'GET' && caller.scope !== 'write') return json({ error: 'this key is read-only; changing items needs a key with the write scope' }, 403);
  const id = parts[3];
  if (parts.length === 3 && req.method === 'GET') return json(store.listItems(Object.fromEntries(url.searchParams)));
  if (parts.length === 3 && req.method === 'POST') return json(store.createItem(caller.user, await bodyOf(req)), 201);
  if (parts.length === 4 && id && req.method === 'GET') { const it = store.getItem(id); return it ? json(it) : json({ error: `no item ${id}` }, 404); }
  if (parts.length === 4 && id && req.method === 'PATCH') {
    const it = store.updateItem(caller.user, id, await bodyOf(req));
    return it ? json(it) : json({ error: `no item ${id}` }, 404);
  }
  if (parts.length === 5 && id && parts[4] === 'comments' && req.method === 'POST') {
    const c = store.addComment(caller.user, id, (await bodyOf(req)).body);
    return c ? json(c, 201) : json({ error: `no item ${id}` }, 404);
  }
  return json({ error: 'not found' }, 404);
}

async function api(store: WorkItemStore, req: Request, url: URL, parts: string[]): Promise<Response> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
  const caller = m ? store.authenticate(m[1]!) : null;
  let res: Response;
  try {
    res = caller ? await route(store, req, url, parts, caller) : json({ error: 'missing or unknown API key' }, 401);
  } catch (e) {
    res = e instanceof InputError ? json({ error: e.message }, 400) : json({ error: 'internal error' }, 500);
  }
  store.log({ key_id: caller?.key_id ?? null, user: caller?.user ?? null, method: req.method, path: url.pathname + url.search, status: res.status });
  return res;
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function html(title: string, main: string, status = 200): Response {
  const doc = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
body{font:14px/1.5 system-ui,sans-serif;margin:2rem;color:#222}table{border-collapse:collapse}td,th{padding:.3rem .6rem;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}
.body,.comment{white-space:pre-wrap;max-width:48rem}.comment{border-left:3px solid #ccc;padding:.2rem .8rem;margin:.8rem 0}small{color:#666}
</style></head><body><p><a href="/">Work items</a> · read-only view</p>${main}</body></html>`;
  // No scripts on these pages: they show text that people and AI teammates wrote.
  return new Response(doc, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } });
}
function listPage(store: WorkItemStore): Response {
  const rows = store.recent().map((i) => `<tr><td><a href="/items/${esc(i.id)}">${esc(i.id)}</a></td><td>${esc(i.title)}</td><td>${esc(i.status)}</td>
<td>${esc(i.priority)}</td><td>${esc(i.assignee ?? '')}</td><td>${esc(i.due ?? '')}</td><td>${esc(i.updated_at)}</td><td>${esc(i.last_actor)}</td><td>${i.comments}</td></tr>`).join('');
  return html('Work items', `<h1>Work items</h1><table><tr><th>Item</th><th>Title</th><th>Status</th><th>Priority</th><th>Assignee</th><th>Due</th>
<th>Updated</th><th>By</th><th>Comments</th></tr>${rows}</table>`);
}
function itemPage(i: ItemDetail): Response {
  const comments = i.comments.map((c) => `<div class="comment"><small>${esc(c.author)} · ${esc(c.created_at)}</small><div>${esc(c.body)}</div></div>`).join('');
  return html(`${i.id} ${i.title}`, `<h1>${esc(i.id)} ${esc(i.title)}</h1><p>${esc(i.status)} · ${esc(i.priority)} priority · assignee ${esc(i.assignee ?? 'none')}
· due ${esc(i.due ?? 'none')} · updated ${esc(i.updated_at)} by ${esc(i.last_actor)}</p><div class="body">${esc(i.body)}</div>
<h2>Comments (${i.comments.length})</h2>${comments || '<p>None.</p>'}`);
}

export async function handle(store: WorkItemStore, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'api') return api(store, req, url, parts);
  if (req.method !== 'GET') return json({ error: 'not found' }, 404);
  if (url.pathname === '/health') return new Response('ok');
  if (parts.length === 0) return listPage(store);
  if (parts.length === 2 && parts[0] === 'items') {
    const it = store.getItem(parts[1]!);
    return it ? itemPage(it) : html('Not found', `<p>No item ${esc(parts[1]!)}.</p>`, 404);
  }
  return html('Not found', '<p>Not found.</p>', 404);
}

export function startServer(store: WorkItemStore, o: { port?: number; hostname?: string } = {}): { port: number; stop(): void } {
  const server = Bun.serve({ port: o.port ?? 8080, hostname: o.hostname ?? '127.0.0.1', fetch: (req) => handle(store, req) });
  return { port: server.port ?? 0, stop: () => { server.stop(true); } };
}

const USAGE = `usage: bun server.ts <command>
  serve | seed | user add <name> [--robot] | key add <user> --scope read|write | key list | key revoke <key-id>
  item add --as <user> --title <text> [--body <text>] [--priority high|normal|low] [--assignee <user>] [--due <time>]
  item update <id> --as <user> [--title <text>] [--status open|in_progress|done] [--priority …] [--assignee <user>|none] [--due <time>|none]
  item comment <id> --as <user> --body <text> | log [--limit <n>]`;

function parseArgs(args: string[]): { pos: string[]; flags: Map<string, string | true> } {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags.set(a.slice(2), next); i++; } else flags.set(a.slice(2), true);
  }
  return { pos, flags };
}

export function run(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number | null {
  const { pos, flags } = parseArgs(argv);
  const flag = (k: string): string | undefined => { const v = flags.get(k); return typeof v === 'string' ? v : undefined; };
  const [cmd, sub, arg] = pos;
  const store = new WorkItemStore(process.env['WORK_ITEMS_DB'] ?? 'work-items.sqlite');
  const actor = (): string => {
    const as = flag('as');
    if (!as || !store.user(as)) throw new InputError('--as <user> must name a user');
    return as;
  };
  try {
    if (cmd === 'serve') {
      const port = Number(process.env['PORT'] ?? 8080);
      const s = startServer(store, { port, hostname: process.env['HOST'] ?? '127.0.0.1' });
      out(`work-items listening on port ${s.port}`);
      return null;
    }
    if (cmd === 'seed') {
      const r = store.seed();
      out(`users added: ${r.users.join(', ') || 'none'} · items added: ${r.items}`);
    } else if (cmd === 'user' && sub === 'add' && arg) {
      store.addUser(arg, flags.has('robot') ? 'robot' : 'person');
      out(`user ${arg} added`);
    } else if (cmd === 'key' && sub === 'add' && arg) {
      const k = store.addKey(arg, flag('scope') ?? '');
      err(`key ${k.id} for ${arg} (${flag('scope')}) — shown once; only its hash is stored`);
      out(k.key);   // stdout carries the key alone, so `> key.txt` captures just the key
    } else if (cmd === 'key' && sub === 'list') {
      for (const k of store.keys()) out(`${k.id}  ${k.user}  ${k.scope}  ${k.created_at}${k.revoked_at ? `  revoked ${k.revoked_at}` : ''}`);
    } else if (cmd === 'key' && sub === 'revoke' && arg) {
      if (!store.revokeKey(arg)) throw new InputError(`no active key ${arg}`);
      out(`key ${arg} revoked`);
    } else if (cmd === 'item' && sub === 'add') {
      const it = store.createItem(actor(), { title: flag('title'), body: flag('body'), priority: flag('priority'), assignee: flag('assignee'), due: flag('due') });
      out(it.id);
    } else if (cmd === 'item' && sub === 'update' && arg) {
      const it = store.updateItem(actor(), arg, { title: flag('title'), status: flag('status'), priority: flag('priority'), assignee: flag('assignee'), due: flag('due') });
      if (!it) throw new InputError(`no item ${arg}`);
      out(`${it.id} updated`);
    } else if (cmd === 'item' && sub === 'comment' && arg) {
      const c = store.addComment(actor(), arg, flag('body'));
      if (!c) throw new InputError(`no item ${arg}`);
      out(`comment ${c.id} added to ${arg}`);
    } else if (cmd === 'log') {
      for (const r of store.accessLog(Number(flag('limit') ?? 50) || 50)) {
        out(`${r.at}  ${r.user ?? '-'}  ${r.key_id ?? '-'}  ${r.method} ${r.path}  ${r.status}`);
      }
    } else {
      err(USAGE);
      store.close();
      return 2;
    }
    store.close();
    return 0;
  } catch (e) {
    store.close();
    if (e instanceof InputError) { err(`error: ${e.message}`); return 2; }
    throw e;
  }
}

if (import.meta.main) {
  const code = run(process.argv.slice(2));
  if (code !== null) process.exit(code);
}
