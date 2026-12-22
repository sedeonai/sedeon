import { test, expect, describe, afterAll, afterEach } from 'bun:test';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openTestDb, closeTestDb, now, ulid, type DB } from '../src/db.ts';
import { ensureOrg } from '../src/perms.ts';
import { putCredential } from '../src/agent-credentials.ts';
import { makeConnectorCredentialProvider, resetConnectorCredentialWarnings, type BuiltinConnector } from '../src/connector-credentials.ts';
import { registerExtensions } from '../src/extension-bootstrap.ts';
import { resolveGithubToken, setCredentialProvider } from '../src/adapters/github.ts';
import { resolveLinearToken, setLinearCredentialProvider } from '../src/adapters/linear.ts';
import { resolveSentryToken, setSentryCredentialProvider } from '../src/adapters/sentry.ts';

const KEK = randomBytes(32);
const SHARED: Record<BuiltinConnector, string> = { github: 'shared-gh', linear: 'shared-ln', sentry: 'shared-se' };
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  SEDEON_KEK: KEK.toString('base64'), GITHUB_TOKEN: SHARED.github, LINEAR_API_KEY: SHARED.linear, SENTRY_AUTH_TOKEN: SHARED.sentry, ...extra,
});

afterEach(() => {
  setCredentialProvider(null); setLinearCredentialProvider(null); setSentryCredentialProvider(null);
  resetConnectorCredentialWarnings();
});
afterAll(async () => { await closeTestDb(); });

async function orgs(sql: DB, ...ids: string[]): Promise<void> { for (const id of ids) await ensureOrg(sql, id, id, now()); }
async function own(sql: DB, org_id: string, adapter: string, secret: string): Promise<string> {
  return (await putCredential(sql, { org_id, adapter, kind: 'raw_token', secret, expires_at: now() + 86_400_000, actor: 'test' }, KEK)).id;
}

describe('built-in connector tokens — the organization’s own credential first, the server-wide token only for the platform organization', () => {
  for (const adapter of ['github', 'linear', 'sentry'] as const) {
    test(`${adapter}: with two organizations the server-wide token serves neither until one is the platform organization`, async () => {
      const sql = await openTestDb();
      await orgs(sql, 'org:a', 'org:b');
      await own(sql, 'org:a', adapter, `own-${adapter}`);
      const open = makeConnectorCredentialProvider(sql, adapter, { env: env(), kek: KEK });
      expect(await open.getToken('org:a', adapter)).toBe(`own-${adapter}`);
      expect(await open.getToken('org:b', adapter)).toBeNull();
      expect(await open.getToken('', adapter)).toBeNull();

      const pinned = makeConnectorCredentialProvider(sql, adapter, { env: env({ SEDEON_PLATFORM_ORG: 'org:b' }), kek: KEK });
      expect(await pinned.getToken('org:b', adapter)).toBe(SHARED[adapter]);
      expect(await pinned.getToken('org:a', adapter)).toBe(`own-${adapter}`);
      expect(await pinned.getToken('', adapter)).toBeNull();
      expect(await pinned.getToken('org:b', 'some-other-adapter')).toBeNull();
    });
  }

  test('with one organization the server-wide token serves it, and an action that names no organization', async () => {
    const sql = await openTestDb();
    await orgs(sql, 'org:only');
    for (const extra of [{}, { SEDEON_PLATFORM_ORG: 'org:only' }] as Array<Record<string, string>>) {
      const p = makeConnectorCredentialProvider(sql, 'github', { env: env(extra), kek: KEK });
      expect(await p.getToken('org:only', 'github')).toBe(SHARED.github);
      expect(await p.getToken('', 'github')).toBe(SHARED.github);
      expect(await p.getToken('org:elsewhere', 'github')).toBeNull();
    }
  });

  test('with no organization rows (a single-tenant server) the server-wide token serves every call', async () => {
    const sql = await openTestDb();
    const p = makeConnectorCredentialProvider(sql, 'linear', { env: env(), kek: KEK });
    expect(await p.getToken('root', 'linear')).toBe(SHARED.linear);
    expect(await p.getToken('', 'linear')).toBe(SHARED.linear);
  });

  test('a held or expired credential of the platform organization is not replaced by the server-wide token', async () => {
    const sql = await openTestDb();
    await orgs(sql, 'org:a', 'org:b');
    const id = await own(sql, 'org:a', 'github', 'own-gh');
    const p = makeConnectorCredentialProvider(sql, 'github', { env: env({ SEDEON_PLATFORM_ORG: 'org:a' }), kek: KEK });
    expect(await p.getToken('org:a', 'github')).toBe('own-gh');

    const t = now();
    await sql`
      INSERT INTO stop_cords (id, org_id, report_id, pulled_by, target_kind, target_id, link, basis, impact, state, period_ms, hold_until, max_until, created_at, updated_at)
      VALUES (${ulid()}, 'org:a', 'report-1', 'user:x', 'credential', ${id}, '{}'::jsonb, ARRAY['test'], '{}'::jsonb, 'active', 60000, ${t + 60_000}, ${t + 120_000}, ${t}, ${t})`;
    expect(await p.getToken('org:a', 'github')).toBeNull();

    await sql`DELETE FROM stop_cords`;
    await sql`UPDATE agent_credentials SET expires_at = ${t - 1} WHERE id = ${id}`;
    expect(await p.getToken('org:a', 'github')).toBeNull();
  });

  test('without SEDEON_KEK there is no organization store: only the platform organization gets the server-wide token', async () => {
    const sql = await openTestDb();
    await orgs(sql, 'org:a', 'org:b');
    const noKek = { ...env({ SEDEON_PLATFORM_ORG: 'org:a' }), SEDEON_KEK: '' };
    const p = makeConnectorCredentialProvider(sql, 'sentry', { env: noKek });
    expect(await p.getToken('org:a', 'sentry')).toBe(SHARED.sentry);
    expect(await p.getToken('org:b', 'sentry')).toBeNull();
  });

  test('boot wiring — a connector host routes all three connectors through the provider', async () => {
    const sql = await openTestDb();
    await orgs(sql, 'org:a', 'org:b');
    const keys = ['GITHUB_TOKEN', 'LINEAR_API_KEY', 'SENTRY_AUTH_TOKEN', 'SEDEON_PLATFORM_ORG'] as const;
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    try {
      process.env['GITHUB_TOKEN'] = SHARED.github; process.env['LINEAR_API_KEY'] = SHARED.linear; process.env['SENTRY_AUTH_TOKEN'] = SHARED.sentry;
      process.env['SEDEON_PLATFORM_ORG'] = 'org:a';
      // Unwired, no adapter hands out its variable — not even to the platform organization.
      for (const org of ['org:a', 'org:b']) {
        expect(await resolveGithubToken(org)).toBeNull();
        expect(await resolveLinearToken(org)).toBeNull();
        expect(await resolveSentryToken(org)).toBeNull();
      }
      await registerExtensions(sql, 'cli-metric');
      expect(await resolveGithubToken('org:b')).toBeNull();
      expect(await resolveLinearToken('org:b')).toBeNull();
      expect(await resolveSentryToken('org:b')).toBeNull();
      expect(await resolveGithubToken('org:a')).toBe(SHARED.github);
      expect(await resolveLinearToken('org:a')).toBe(SHARED.linear);
      expect(await resolveSentryToken('org:a')).toBe(SHARED.sentry);
    } finally {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  });

  test('every command that drains the whole job queue boots as a job runner', () => {
    const SRC = path.resolve(process.cwd(), 'src');
    const drains: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (p.endsWith('.ts') && !p.endsWith(`${path.sep}jobs.ts`) && /(?<!function )\brunJobs\(/.test(fs.readFileSync(p, 'utf8'))) drains.push(path.relative(SRC, p));
      }
    };
    walk(SRC);
    expect(drains).toEqual(['cli.ts']);
    const cli = fs.readFileSync(path.join(SRC, 'cli.ts'), 'utf8');
    const sites = [...cli.matchAll(/\brunJobs\(/g)].map(m => m.index!);
    expect(sites.length).toBeGreaterThanOrEqual(2);
    for (const at of sites) {
      const block = cli.slice(cli.lastIndexOf("if (cmd === '", at), at);
      expect(block).toContain("registerExtensions(sql, 'run-jobs', { seal: true })");
    }
  });
});
