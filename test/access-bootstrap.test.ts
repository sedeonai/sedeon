// Gate off registers nothing; on brings up the built-in providers, and IdentityMap is plugged in through binding lookup (passing email through bypasses governance).
// If the gate is on and nothing could be brought up, it must not be silent.
import { test, expect, describe, afterAll, afterEach, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { listAccessProviders, clearAccessProviders } from '../src/access.ts';
import { registerBuiltinAccessProviders } from '../src/access-bootstrap.ts';
import {
  googleDriveAccessProvider, setGoogleDriveIdentityMap, setGoogleDriveCredentialProvider, setGoogleDriveHttp,
} from '../src/adapters/google-drive.ts';
import { registerAgent, bindIdentity } from '../src/principals.ts';
import { seedOrg } from './adversarial/_helpers.ts';

const ENV = 'SEDEON_ACCESS_PROVIDER';
afterAll(async () => { await closeTestDb(); });
// With SEDEON_KEK set, bootstrap plugs the DB credential backend into a module global and it leaks into later tests — common in a developer env, so cut it.
const KEK_ENV = 'SEDEON_KEK';
let savedKek: string | undefined;
beforeEach(() => {
  clearAccessProviders();
  delete process.env[ENV];
  savedKek = process.env[KEK_ENV];
  delete process.env[KEK_ENV];
});
afterEach(() => { if (savedKek === undefined) delete process.env[KEK_ENV]; else process.env[KEK_ENV] = savedKek; setGoogleDriveIdentityMap(null); });

describe('boot registration', () => {
  test('gate off registers nothing (no regression)', async () => {
    const sql = await openTestDb();
    const r = await registerBuiltinAccessProviders(sql);
    expect(r.enabled).toBe(false);
    expect(r.registered).toEqual([]);
    expect(listAccessProviders()).toEqual([]);
  });

  test('gate on brings the built-in providers up in REGISTRY', async () => {
    const sql = await openTestDb();
    process.env[ENV] = 'on';
    try {
      const r = await registerBuiltinAccessProviders(sql);
      expect(r.enabled).toBe(true);
      expect(r.failed).toEqual([]);
      expect(r.registered).toContain('google');
      expect(listAccessProviders()).toContain('google');
    } finally { delete process.env[ENV]; }
  });

  test('IdentityMap is plugged in through binding lookup (the adapter default, email pass-through, bypasses governance)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:access-boot';
    await seedOrg(sql, ORG, ['agent:r1']);
    await registerAgent(sql, { agent_id: 'agent:r1', display_name: 'R1', kind: 'service', org_id: ORG, created_by: 'user:x' });
    const b = await bindIdentity(sql, {
      agent_id: 'agent:r1', provider: 'google', subject: 'research-bot@x.iam.gserviceaccount.com',
      bound_by: 'user:x', org_id: ORG, ts: now(),
    });
    if (b.status === 'proposed') {
      const { ratifyIdentityBinding } = await import('../src/principals.ts');
      await ratifyIdentityBinding(sql, b.id, { actor: 'user:y', org_id: ORG });   // a second person — the proposer cannot ratify
    }

    process.env[ENV] = 'on';
    setGoogleDriveHttp(async () => ({
      status: 200,
      async json() { return { permissions: [{ type: 'user', role: 'reader', emailAddress: 'research-bot@x.iam.gserviceaccount.com' }] }; },
    }));
    setGoogleDriveCredentialProvider({ async getToken() { return 'tok'; } });
    try {
      await registerBuiltinAccessProviders(sql);
      const snap = await googleDriveAccessProvider.snapshot({ provider: 'google', type: 'document', id: 'f1', raw: 'google:document:f1' });
      expect(await googleDriveAccessProvider.project(snap, 'agent:r1')).toBe(true);
      expect(await googleDriveAccessProvider.project(snap, 'agent:nobody')).toBe(false);
    } finally {
      delete process.env[ENV];
      setGoogleDriveIdentityMap(null); setGoogleDriveCredentialProvider(null); setGoogleDriveHttp(null);
    }
  });

  test('gate on but nothing brought up is not silent', async () => {
    const sql = await openTestDb();
    process.env[ENV] = 'on';
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]): void => { errs.push(a.join(' ')); };
    try {
      // Registration succeeds but REGISTRY is emptied to create a state where the gate is on and nothing exists.
      await registerBuiltinAccessProviders(sql);
      clearAccessProviders();
      errs.length = 0;
      await registerBuiltinAccessProviders(sql);
      expect(errs.join('\n')).toContain('providers:');
    } finally { console.error = orig; delete process.env[ENV]; }
  });
});
