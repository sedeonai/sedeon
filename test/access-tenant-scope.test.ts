// If the observation cache key is only (provider, resource), one org's snapshot is used by another org — it gets answers without credentials and 'observation failure → deny' collapses.
// If the SA token cache is also one module global, a principal uses the token of whichever principal fetched it first.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  MockAccessProvider, observeAccess, parseResourceRef,
  type AccessProvider, type ResourceRef, type AclSnapshot, type AccessObserveCtx,
} from '../src/access.ts';
import {
  mintServiceAccountToken, resetGoogleSaTokenCache, setGoogleDriveSAKeyProvider, setGoogleDriveHttp,
  googleDriveAccessProvider, setGoogleDriveCredentialProvider,
} from '../src/adapters/google-drive.ts';
import { generateKeyPairSync } from 'node:crypto';

// RS256 signing needs a real PEM — the signature value is not verified, but sign() requires a PEM.
const { privateKey: PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

afterAll(async () => { await closeTestDb(); });

describe('A — the observation cache is per tenant', () => {
  test('a snapshot of org A does not leak to org B', async () => {
    const sql = await openTestDb();
    const t = now();
    const ref = parseResourceRef('mock:doc:shared-file')!;

    const provA = new MockAccessProvider('mock', 3_600_000);
    provA.grant('agent:x', ref.raw);
    const a = await observeAccess(sql, provA, 'agent:x', ref, { t, org_id: 'org:A' });
    expect(a.allow).toBe(true);
    expect(a.reason).toBe('observed');

    expect((await observeAccess(sql, provA, 'agent:x', ref, { t: t + 1000, org_id: 'org:A' })).reason).toBe('fresh_cache');

    // Org B's vendor is down — if the cache is per tenant it cannot use A's cache, so it is deny.
    const provB = new MockAccessProvider('mock', 3_600_000);
    provB.setFailing(true);
    const b = await observeAccess(sql, provB, 'agent:x', ref, { t: t + 1000, org_id: 'org:B' });
    expect(b.allow).toBe(false);
    expect(b.reason).toBe('stale_deny');
  });

  test('without an org, the old behaviour (only observations without an org are shared) — no regression', async () => {
    const sql = await openTestDb();
    const t = now();
    const ref = parseResourceRef('mock:doc:legacy')!;
    const prov = new MockAccessProvider('mock', 3_600_000);
    prov.grant('agent:x', ref.raw);
    expect((await observeAccess(sql, prov, 'agent:x', ref, { t })).reason).toBe('observed');
    expect((await observeAccess(sql, prov, 'agent:x', ref, { t: t + 10 })).reason).toBe('fresh_cache');
  });

  test('the provider receives the org through ctx (the place where Drive used to pass an empty string)', async () => {
    const sql = await openTestDb();
    const seen: Array<string | undefined> = [];
    const spy: AccessProvider = {
      provider: () => 'spy',
      freshnessMs: () => null,
      async snapshot(_r: ResourceRef, ctx?: AccessObserveCtx): Promise<AclSnapshot> {
        seen.push(ctx?.org_id);
        return ['agent:x'];
      },
      project: (snap: AclSnapshot, subject: string) => Array.isArray(snap) && snap.includes(subject),
    };
    const ref = parseResourceRef('spy:doc:1')!;
    await observeAccess(sql, spy, 'agent:x', ref, { org_id: 'org:A' });
    await observeAccess(sql, spy, 'agent:x', ref, { org_id: 'org:B' });
    expect(seen).toEqual(['org:A', 'org:B']);
  });

  test('the Drive adapter **actually uses** the ctx org for the credential lookup (the place that used to pass an empty string)', async () => {
    // The spy above only checks that observeAccess passes ctx — whether the adapter really uses the org for the credential lookup is checked separately.
    const asked: string[] = [];
    setGoogleDriveCredentialProvider({ async getToken(org_id) { asked.push(org_id); return 'tok'; } });
    setGoogleDriveHttp(async () => ({ status: 200, async json() { return { permissions: [] }; } }));
    try {
      const ref = parseResourceRef('google:document:f1')!;
      await googleDriveAccessProvider.snapshot(ref, { org_id: 'org:A' });
      await googleDriveAccessProvider.snapshot(ref, { org_id: 'org:B' });
      expect(asked).toEqual(['org:A', 'org:B']);
    } finally { setGoogleDriveCredentialProvider(null); setGoogleDriveHttp(null); }
  });
});

describe('B — the SA token cache is per principal', () => {
  beforeEach(() => { resetGoogleSaTokenCache(); });

  test('residents never share a token', async () => {
    setGoogleDriveSAKeyProvider({
      async getKey(_org, agent) {
        return { client_email: `${agent ?? 'none'}@sa`, private_key: PEM, token_uri: 'https://tok' };
      },
    });
    setGoogleDriveHttp(async (_url, init) => {
      const assertion = new URLSearchParams(init.body ?? '').get('assertion') ?? '';
      const claims = JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString());
      return { status: 200, async json() { return { access_token: `AT:${claims.iss}`, expires_in: 3600 }; } };
    });
    try {
      const t = Date.now();
      const a = await mintServiceAccountToken(undefined, t, { org_id: 'org:A', agent_id: 'agent:builder-1' });
      const b = await mintServiceAccountToken(undefined, t, { org_id: 'org:A', agent_id: 'agent:chair-1' });
      expect(a).toBe('AT:agent:builder-1@sa');
      expect(b).toBe('AT:agent:chair-1@sa');
      expect(await mintServiceAccountToken(undefined, t + 1000, { org_id: 'org:A', agent_id: 'agent:builder-1' })).toBe(a);
    } finally { setGoogleDriveSAKeyProvider(null); setGoogleDriveHttp(null); }
  });

  test('different orgs never share a token', async () => {
    setGoogleDriveSAKeyProvider({
      async getKey(org) { return { client_email: `${org}@sa`, private_key: PEM, token_uri: 'https://tok' }; },
    });
    setGoogleDriveHttp(async (_url, init) => {
      const assertion = new URLSearchParams(init.body ?? '').get('assertion') ?? '';
      const claims = JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString());
      return { status: 200, async json() { return { access_token: `AT:${claims.iss}`, expires_in: 3600 }; } };
    });
    try {
      const t = Date.now();
      expect(await mintServiceAccountToken(undefined, t, { org_id: 'org:A' })).toBe('AT:org:A@sa');
      expect(await mintServiceAccountToken(undefined, t, { org_id: 'org:B' })).toBe('AT:org:B@sa');
    } finally { setGoogleDriveSAKeyProvider(null); setGoogleDriveHttp(null); }
  });
});
