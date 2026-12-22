import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseManifest, parsePackManifestDetailed, type AdapterManifest } from '../src/extension-manifest.ts';
import { readPackage, admitExtension } from '../src/extension-package.ts';
import { RESERVED_PROVIDER_NAMES } from '../src/adapter-loader.ts';
import { changeSourceMismatch } from '../src/external-changes.ts';
import { checkChangeSource } from '../src/external-check.ts';
import { WorkItemStore, startServer } from '../examples/work-items/server.ts';
import { BASE, toolProvider } from '../examples/work-items/work_items/index.ts';

const ROOT = path.join(import.meta.dir, '..');
const EX = path.join(ROOT, 'examples/work-items');
const read = (p: string): string => fs.readFileSync(path.join(EX, p), 'utf8');

let TMP = '';
let store: WorkItemStore;
let srv: { port: number; stop(): void };
const KEYS = { helper: '', intake: '', alex: '' };
const realFetch = globalThis.fetch;
const local = (p: string): Promise<Response> => realFetch(`http://127.0.0.1:${srv.port}${p}`);

beforeAll(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-'));
  store = new WorkItemStore(path.join(TMP, 'work-items.sqlite'));
  store.seed();
  KEYS.helper = store.addKey('helper-bot', 'write').key;
  KEYS.intake = store.addKey('intake', 'read').key;
  KEYS.alex = store.addKey('alex', 'write').key;
  srv = startServer(store, { port: 0 });
  // Redirects the compose network address the adapter calls to the mock system inside the test.
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return realFetch(u.startsWith(`${BASE}/`) ? `http://127.0.0.1:${srv.port}${u.slice(BASE.length)}` : input, init);
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  srv?.stop();
  store?.close();
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

const host = (secret: string | null) => ({
  ctx: { org_id: 'acme', agent_id: 'agent:helper' },
  async credential() { return secret === null ? null : { kind: 'raw_token', secret, expires_at: Date.now() + 3_600_000 }; },
});
const adapterManifest = (): AdapterManifest => {
  const p = parseManifest(read('work_items/manifest.json'));
  if (!p.ok || p.manifest.kind !== 'adapter') throw new Error(`work_items manifest: ${p.ok ? 'not an adapter' : p.issues.join(' · ')}`);
  return p.manifest as AdapterManifest;
};
const changeKeys = (changes: unknown[]): string[] => changes.map((c) => (c as { change_key: string }).change_key);

describe('package', () => {
  test('both manifests parse with the current schema and read as a flat package · the pack\'s example implementation is this adapter (local)', () => {
    expect(adapterManifest().name).toBe('work_items');
    const pack = parsePackManifestDetailed(read('work_queue/manifest.json'));
    expect(pack.ok ? 'ok' : pack.issues).toBe('ok');
    const a = readPackage('adapter', 'work_items', EX);
    expect(a.path_problem).toBeNull();
    expect(a.files.map((f) => f.path)).toEqual(['README.md', 'index.ts', 'manifest.json']);
    const p = readPackage('pack', 'work_queue', EX);
    expect(p.path_problem).toBeNull();
    expect(p.files.map((f) => f.path)).toEqual(['README.md', 'manifest.json']);
    if (pack.ok) {
      expect(pack.manifest.needs.length).toBeGreaterThan(0);
      for (const n of pack.manifest.needs) expect(n.examples.map((e) => [e.kind, e.name, e.origin_tier])).toEqual([['adapter', 'work_items', 'local']]);
    }
  });

  test('the install decision table accepts it as local per the README install command · refuses it when the write approval is missing', () => {
    const a = readPackage('adapter', 'work_items', EX);
    const ctx = { reservedNames: RESERVED_PROVIDER_NAMES };
    const approve = /--approve-writes (\S+)/.exec(read('README.md'))?.[1]?.split(',') ?? [];
    const attestation = { sub: 'user:admin', jti: null, reason: 'try the example', authorized: true };
    const ok = admitExtension('adapter', a, { status: 'none' }, ctx, { expect_sha256: a.content_sha256, approve_writes: approve, attestation });
    expect(ok.admitted ? ok.origin.tier : ok).toBe('local');
    if (ok.admitted) expect(ok.writes.map((w) => w.name).sort()).toEqual([...approve].sort());
    const no = admitExtension('adapter', a, { status: 'none' }, ctx, { expect_sha256: a.content_sha256, attestation });
    expect(no.admitted).toBe(false);
  });

  test('provider, version, BASE, tool names and descriptions match the manifest · declaration = implementation', async () => {
    const m = adapterManifest();
    expect(toolProvider.provider()).toBe(m.name);
    expect(toolProvider.version()).toBe(m.version);
    const dests = [...m.tools.flatMap((t) => t.requests), ...(m.changes?.pull?.requests ?? [])].map((r) => `${r.scheme}://${r.host}${r.port ? `:${r.port}` : ''}`);
    expect([...new Set(dests)]).toEqual([BASE]);
    const tools = await toolProvider.toolsFor(host('k'));
    expect(tools.map((t) => [t.name, t.description])).toEqual(m.tools.map((t) => [t.name, t.description]));
    expect(changeSourceMismatch(m.changes, toolProvider.changeSource)).toBeNull();
  });
});

describe('mock system', () => {
  const api = (p: string, key: string | null, init: RequestInit = {}): Promise<Response> => realFetch(`http://127.0.0.1:${srv.port}${p}`, {
    ...init, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' },
  });

  test('no key 401 · write with a read key 403 · write with a write key 201 · the access log records the user and not the key', async () => {
    expect((await api('/api/v1/items', null)).status).toBe(401);
    expect((await api('/api/v1/items', 'wi_not-a-key')).status).toBe(401);
    expect((await api('/api/v1/items', KEYS.intake)).status).toBe(200);
    expect((await api('/api/v1/items', KEYS.intake, { method: 'POST', body: JSON.stringify({ title: 'x' }) })).status).toBe(403);
    expect((await api('/api/v1/items/WI-1/comments', KEYS.intake, { method: 'POST', body: JSON.stringify({ body: 'x' }) })).status).toBe(403);
    expect((await api('/api/v1/items/WI-1', KEYS.intake, { method: 'PATCH', body: JSON.stringify({ status: 'done' }) })).status).toBe(403);
    expect((await api('/api/v1/items', KEYS.alex, { method: 'POST', body: JSON.stringify({ title: 'A new item', priority: 'high' }) })).status).toBe(201);
    const log = store.accessLog(20);
    expect(log.filter((r) => r.status === 403).map((r) => r.user)).toEqual(['intake', 'intake', 'intake']);
    expect(log.some((r) => r.user === 'alex' && r.method === 'POST' && r.status === 201)).toBe(true);
    expect(JSON.stringify(store.accessLog(500))).not.toContain(KEYS.alex);
  });

  test('view screen — has no script and escapes text written by humans and residents', async () => {
    const it = store.createItem('alex', { title: '<script>alert(1)</script>', body: '<img src=x onerror=alert(1)>' });
    store.addComment('helper-bot', it.id, '<b>bold</b>');
    for (const p of ['/', `/items/${it.id}`]) {
      const r = await local(p);
      const html = await r.text();
      expect(r.status).toBe(200);
      expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(html).not.toContain('<script');
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<b>bold');
      expect(html).toContain('&#60;script&#62;');
    }
  });
});

describe('tools', () => {
  const byName = async (key: string) => Object.fromEntries((await toolProvider.toolsFor(host(key))).map((t) => [t.name, t]));

  test('without a key there are no tools', async () => {
    expect(await toolProvider.toolsFor(host(null))).toEqual([]);
    expect(await toolProvider.toolsFor(host('  \n'))).toEqual([]);
  });

  test('list, read, comment, status — reports only what happened', async () => {
    const t = await byName(KEYS.helper);
    const list = await t['work_items.list']!.handler({ status: 'all', limit: 2 }, host(KEYS.helper));
    expect(list.isError).toBeUndefined();
    expect(list.acquired).toBeUndefined();
    const page = JSON.parse(list.content) as { items: Array<{ id: string }>; next_page_token: string | null };
    expect(page.items).toHaveLength(2);
    expect(page.next_page_token).not.toBeNull();
    const got = await t['work_items.get']!.handler({ id: 'WI-2' }, host(KEYS.helper));
    expect(got.acquired).toEqual([{ resource_id: 'work_items:item:WI-2' }]);
    expect((JSON.parse(got.content) as { body: string }).body).toContain('Contact us');
    const c = await t['work_items.comment']!.handler({ id: 'WI-2', body: 'Looking at it now.' }, host(KEYS.helper));
    expect(c).toEqual({ content: 'Comment added to WI-2.', produced: [{ resource_id: 'work_items:item:WI-2', kind: 'append' }] });
    const s = await t['work_items.set_status']!.handler({ id: 'WI-2', status: 'done' }, host(KEYS.helper));
    expect(s.produced).toEqual([{ resource_id: 'work_items:item:WI-2', kind: 'update' }]);
    const after = store.getItem('WI-2')!;
    expect([after.status, after.last_actor, after.comments.at(-1)?.author, after.comments.at(-1)?.body]).toEqual(['done', 'helper-bot', 'helper-bot', 'Looking at it now.']);
  });

  test('on failure nothing is reported — write with a read key, a missing item, and no key in the error', async () => {
    const t = await byName(KEYS.intake);
    const c = await t['work_items.comment']!.handler({ id: 'WI-1', body: 'x' }, host(KEYS.intake));
    expect([c.isError, c.content.includes('403'), c.produced]).toEqual([true, true, undefined]);
    const s = await t['work_items.set_status']!.handler({ id: 'WI-1', status: 'done' }, host(KEYS.intake));
    expect([s.isError, s.produced]).toEqual([true, undefined]);
    const g = await t['work_items.get']!.handler({ id: 'WI-999' }, host(KEYS.intake));
    expect([g.isError, g.acquired]).toEqual([true, undefined]);
    expect(store.getItem('WI-1')!.comments).toHaveLength(0);
    expect(JSON.stringify([c, s, g])).not.toContain(KEYS.intake);
  });
});

describe('change source — the same check as adapter check-changes', () => {
  test('pull, cursor, re-request of the same page, since, convergence, no field outside the declaration, and no key in the report', async () => {
    const r = await checkChangeSource({ dir: path.join(EX, 'work_items'), secret: KEYS.intake });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.checks.map((c) => c.name)).toEqual(expect.arrayContaining(['manifest', 'declared = implemented', 'cursor', 'changes valid',
      'undeclared fields', 'order keys', 'convergence', 'repeat page', 'since']));
    expect(r.sample.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain(KEYS.intake);
  });
});

describe('items changed during a scan', () => {
  test('while paging through several pages, a change is not missed whether it hits an item already read or one not yet read', async () => {
    const pull = toolProvider.changeSource.pull;
    const h = host(KEYS.intake);
    const drain = async (cursor: string | null, seen: Set<string>): Promise<string | null> => {
      for (let i = 0; i < 50; i++) {
        const p = await pull({ cursor, since: null, limit: 2 }, h);
        changeKeys(p.changes).forEach((k) => seen.add(k));
        cursor = p.next_cursor;
        if (!p.more) return cursor;
      }
      throw new Error('the cursor never ended');
    };
    let cursor = await drain(null, new Set());
    const [a, b, c, d] = ['first', 'second', 'third', 'fourth'].map((title) => store.createItem('alex', { title }));
    const seen = new Set<string>();
    const first = await pull({ cursor, since: null, limit: 2 }, h);
    changeKeys(first.changes).forEach((k) => seen.add(k));
    expect(first.more).toBe(true);
    const a2 = store.updateItem('sam', a!.id, { priority: 'high' })!;
    const c2 = store.updateItem('sam', c!.id, { status: 'in_progress' })!;
    cursor = await drain(first.next_cursor, seen);
    await drain(cursor, seen);
    for (const it of [a2, b!, c2, d!]) expect([...seen]).toContain(`${it.id}@${it.updated_at}`);
  });
});

describe('clearing — an emptied assignee or due date is sent as null (an omitted field means unchanged)', () => {
  test('clearing the assignee or due date puts null in the next change, and change verification accepts it as a clearing', async () => {
    const { validateChange } = await import('../src/external-changes.ts');
    const decl = adapterManifest().changes!;
    const h = host(KEYS.intake);
    const it = store.createItem('alex', { title: 'clear me', assignee: 'helper-bot', due: '2030-01-01T00:00:00Z' });
    store.updateItem('sam', it.id, { assignee: 'none', due: 'none' });
    const p = await toolProvider.changeSource.pull({ cursor: null, since: String(Date.parse(it.updated_at)), limit: 100 }, h);
    const mine = p.changes.filter((c) => (c as { item_id: string }).item_id === it.id);
    expect(mine).toHaveLength(1);
    const v = validateChange(decl, mine[0]);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.change.attributes).toMatchObject({ assignee: null, due: null, last_actor: 'sam' });
    expect(v.change.dropped).toEqual([]);
  });
});

describe('compose overlay', () => {
  const overlay = read('compose.yaml');
  const compose = fs.readFileSync(path.join(ROOT, 'compose.yaml'), 'utf8');

  test('work-items service — the same image as the server, example folder read-only, loopback port, adapter address = service name and port', () => {
    expect(overlay).toMatch(/^ {2}work-items:$/m);
    expect(overlay).toContain('- ./examples/work-items:/opt/work-items:ro');
    expect(overlay).toContain('- "127.0.0.1:8080:8080"');
    expect(overlay).toContain('entrypoint: ["bun", "/opt/work-items/server.ts"]');
    const serverImage = /\n {2}server:\n[\s\S]*?\n {4}image: (\S+)/.exec(compose)?.[1];
    expect(serverImage).toBeDefined();
    expect(/\n {4}image: (\S+)/.exec(overlay)?.[1]).toBe(serverImage);
    expect(BASE).toBe('http://work-items:8080');
  });

  test.skipIf(!Bun.which('docker'))('docker compose config merges the two files (fake .env; paths relative to the repository root)', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-compose-'));
    try {
      fs.copyFileSync(path.join(ROOT, 'compose.yaml'), path.join(d, 'compose.yaml'));
      fs.mkdirSync(path.join(d, 'examples/work-items'), { recursive: true });
      fs.copyFileSync(path.join(EX, 'compose.yaml'), path.join(d, 'examples/work-items/compose.yaml'));
      fs.writeFileSync(path.join(d, '.env'), 'POSTGRES_PASSWORD=not-a-real-password\n');
      const r = spawnSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'examples/work-items/compose.yaml', 'config', '--format', 'json'],
        { cwd: d, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' } });
      if (r.status !== 0) throw new Error(`docker compose config failed: ${r.stderr}`);
      type Svc = { volumes?: Array<{ source: string; target: string; read_only?: boolean }>; ports?: Array<{ host_ip?: string; target: number }>; networks?: Record<string, unknown> };
      const cfg = JSON.parse(r.stdout) as { services: Record<string, Svc> };
      const wi = cfg.services['work-items']!;
      const bind = wi.volumes?.find((v) => v.target === '/opt/work-items');
      expect([d, fs.realpathSync(d)].map((x) => path.join(x, 'examples/work-items'))).toContain(bind?.source ?? '');
      expect(bind?.read_only).toBe(true);
      expect(wi.ports?.map((p) => [p.host_ip, p.target])).toEqual([['127.0.0.1', 8080]]);
      expect(Object.keys(wi.networks ?? {})).toContain('default');
      expect(Object.keys(cfg.services['server']!.networks ?? {})).toContain('default');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
