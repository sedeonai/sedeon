import { waitFor } from './_wait.ts';
import { test, expect, describe, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { defaultWebMounts, serveWebMount, type WebMount } from '../src/web-static.ts';

afterAll(async () => { await closeTestDb(); });

function fakeDist(label: string): { root: string; dist: string } {
  const root = mkdtempSync(join(tmpdir(), `web-static-${label}-`));
  const dist = join(root, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), `<!doctype html><title>${label}</title><script type="module" src="/${label}/assets/index-abc123.js"></script>`);
  writeFileSync(join(dist, 'assets', 'index-abc123.js'), `console.log('${label}');`);
  writeFileSync(join(dist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(root, 'secret.txt'), 'outside dist');   // next to dist — must not be served
  return { root, dist };
}
const mountOf = (dist: string): WebMount => ({ prefix: '/console', dir: dist, title: 'admin console', description: 'admin console for operators', source: 'web' });
const get = (m: WebMount, path: string) => serveWebMount(m, new URL(`http://h${path}`));

describe('serving the built screens', () => {
  test('a bare prefix gets a trailing / and is sent again', async () => {
    const r = await get(mountOf(fakeDist('console').dist), '/console?x=1');
    expect(r.status).toBe(308);
    expect(r.headers.get('location')).toBe('/console/?x=1');
  });

  test('index.html · paths inside the screen · existing files · cache', async () => {
    const m = mountOf(fakeDist('console').dist);
    for (const p of ['/console/', '/console/governance', '/console/service-agents/agent:a', '/console/orgs/']) {
      const r = await get(m, p);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('text/html');
      expect(r.headers.get('cache-control')).toBe('no-cache');
      expect(await r.text()).toContain('<title>console</title>');
    }
    const js = await get(m, '/console/assets/index-abc123.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');
    expect(js.headers.get('cache-control')).toContain('immutable');
    expect(js.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await js.text()).toContain("console.log('console')");
    const icon = await get(m, '/console/favicon.svg');
    expect(icon.status).toBe(200);
    expect(icon.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  test('a missing file under assets/ is 404', async () => {
    const r = await get(mountOf(fakeDist('console').dist), '/console/assets/index-old999.js');
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain('<title>');
  });

  test('a path escaping dist is 404', async () => {
    const m = mountOf(fakeDist('console').dist);
    for (const p of ['/console/..%2fsecret.txt', '/console/%2e%2e/secret.txt', '/console/assets/..%2f..%2fsecret.txt', '/console/..%5csecret.txt', '/console/%00', '/console/%E0%A4%A']) {
      const r = await get(m, p);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain('outside dist');
    }
  });

  test('without a build, a 404 says how to build', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'web-static-empty-'));
    const r = await get(mountOf(empty), '/console/');
    expect(r.status).toBe(404);
    const t = await r.text();
    expect(t).toContain('admin console is not built');
    expect(t).toContain('cd web && bun install && bun run build');
  });

  test('real server — first screen · both screens · API unchanged · notification link default', async () => {
    const sql = await openTestDb();
    const { generateTestKeyPair, issueToken, clearRevokedForTest } = await import('../src/auth.ts');
    const { startServer, clearConnectionsForTest } = await import('../src/server.ts');
    const { setAgentEmail } = await import('../src/email.ts');
    clearRevokedForTest(); clearConnectionsForTest();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = 19400 + Math.floor(Math.random() * 90);
    const prev = { req: process.env['SEDEON_API_REQUIRE_TOKEN'], app: process.env['SEDEON_AGENT_APP_URL'] };
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    delete process.env['SEDEON_AGENT_APP_URL'];
    const consoleDist = fakeDist('console').dist, appDist = fakeDist('app').dist;
    const mails: string[] = [];
    const handle = await startServer({ sql, publicKey, port, webDirs: { console: consoleDist, app: appDist }, emailTransport: async ({ text }) => { mails.push(text); return true; } });
    const base = `http://localhost:${port}`;
    try {
      const landing = await fetch(`${base}/`);
      expect(landing.status).toBe(200);
      const html = await landing.text();
      expect(html).toContain('href="/console/"');
      expect(html).toContain('href="/app/"');
      expect(html).toContain('/app/</a> — app for people (inbox, tasks, reports)');
      expect(html).toContain('/console/</a> — admin console for operators');
      expect(await (await fetch(`${base}/console/audit`)).text()).toContain('<title>console</title>');
      const appRoute = await fetch(`${base}/app/?msg=abc`);
      expect(await appRoute.text()).toContain('<title>app</title>');
      expect((await fetch(`${base}/app/assets/index-abc123.js`)).headers.get('cache-control')).toContain('immutable');
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect((await fetch(`${base}/api/me`)).status).toBe(401);
      await setAgentEmail(sql, 'agent:alice', 'alice@example.com', Date.now());
      const t = await issueToken(sql, { sub: 'agent:ceo', caps: ['messages:send'], privateKey });
      const res = await fetch(`${base}/api/messages`, { method: 'POST', headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:alice', speech_act: 'INFORM', scope: 'work', subject: 'fyi', body: 'hello' }) });
      const sent = await res.json() as { id: string };
      await waitFor(() => mails.length === 1, { label: '1 notification mail' });
      expect(mails[0]).toContain(`http://localhost:${port}/app/?msg=${sent.id}`);
    } finally {
      await handle.stop();
      if (prev.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev.req;
      if (prev.app !== undefined) process.env['SEDEON_AGENT_APP_URL'] = prev.app;
    }
  });

  test('the default location is web/dist and agent-web/dist of the repository', () => {
    const [c, a] = defaultWebMounts();
    expect(c!.prefix).toBe('/console');
    expect(c!.dir.endsWith(join('web', 'dist'))).toBe(true);
    expect(a!.prefix).toBe('/app');
    expect(a!.dir.endsWith(join('agent-web', 'dist'))).toBe(true);
  });
});
