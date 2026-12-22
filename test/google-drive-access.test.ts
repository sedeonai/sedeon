import { test, expect, describe, afterEach, beforeEach } from 'bun:test';
import {
  googleDriveAccessProvider as gd,
  setGoogleDriveHttp, setGoogleDriveCredentialProvider, setGoogleDriveIdentityMap,
  resolveGoogleDriveToken, resetGoogleDriveTokenCache,
  mintServiceAccountToken, resetGoogleSaTokenCache,
} from '../src/adapters/google-drive.ts';
import { generateKeyPairSync } from 'node:crypto';
import { parseResourceRef } from '../src/access.ts';

// Fixture copied from the shape of a real Drive permissions.list response
const REAL_PERMS = { permissions: [
  { type: 'user', role: 'reader', emailAddress: 'alice@example.com' },
  { type: 'user', role: 'owner', emailAddress: 'owner@example.com' },
] };

function mockHttp(status: number, body: unknown) {
  return async () => ({ status, json: async () => body });
}
const RES = parseResourceRef('google:document:1pK0IU9nGrLGVPJWak')!;

beforeEach(() => { setGoogleDriveIdentityMap(null); });
afterEach(() => { setGoogleDriveHttp(null); setGoogleDriveCredentialProvider(null); setGoogleDriveIdentityMap(null); });

describe('GoogleDriveAccessProvider — canAccess (replaying real response shapes)', () => {
  test('differential — shared email=allow, unshared email=deny', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return 'tok'; } });
    setGoogleDriveHttp(mockHttp(200, REAL_PERMS));
    expect(await gd.canAccess!('alice@example.com', RES)).toBe(true);
    expect(await gd.canAccess!('outsider@example.com', RES)).toBe(false);
    expect(await gd.canAccess!('owner@example.com', RES)).toBe(true);
  });

  test('type=anyone (public link) → allow for everyone', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return 'tok'; } });
    setGoogleDriveHttp(mockHttp(200, { permissions: [{ type: 'anyone', role: 'reader' }] }));
    expect(await gd.canAccess!('anyone@whatever.com', RES)).toBe(true);
  });

  test('Vendor Mapping fails (not an email) → deny (no observation)', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return 'tok'; } });
    setGoogleDriveHttp(mockHttp(200, REAL_PERMS));
    expect(await gd.canAccess!('agent:no-email', RES)).toBe(false);
  });

  test('no credential → throw (observeAccess absorbs it as deny)', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return null; } });
    expect(gd.canAccess!('alice@example.com', RES)).rejects.toThrow();
  });

  test('API 401 → throw (observation failed → deny)', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return 'expired'; } });
    setGoogleDriveHttp(mockHttp(401, { error: { message: 'invalid credentials' } }));
    expect(gd.canAccess!('alice@example.com', RES)).rejects.toThrow();
  });

  test('IdentityMap injection — agent_id → email mapping', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return 'tok'; } });
    setGoogleDriveHttp(mockHttp(200, REAL_PERMS));
    setGoogleDriveIdentityMap((s) => (s === 'agent:alice' ? 'alice@example.com' : null));
    expect(await gd.canAccess!('agent:alice', RES)).toBe(true);
    expect(await gd.canAccess!('agent:bob', RES)).toBe(false);
  });

  test('Service Account — self-sign an RS256 JWT with the SA key → jwt-bearer token (Robot Identity)', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const saJson = { client_email: 'research-bot@x.iam.gserviceaccount.com', private_key: privateKey, token_uri: 'https://oauth2.googleapis.com/token' };
    const prev = process.env['GOOGLE_SA_KEY_B64'];
    process.env['GOOGLE_SA_KEY_B64'] = Buffer.from(JSON.stringify(saJson)).toString('base64');
    resetGoogleSaTokenCache();
    let assertion = '';
    setGoogleDriveHttp(async (_url, init) => { assertion = new URLSearchParams(init.body || '').get('assertion') || ''; return { status: 200, json: async () => ({ access_token: 'sa-AT', expires_in: 3600 }) }; });
    try {
      expect(await mintServiceAccountToken()).toBe('sa-AT');
      const parts = assertion.split('.');
      expect(parts.length).toBe(3);
      const dec = (s: string) => JSON.parse(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
      expect(dec(parts[0]!).alg).toBe('RS256');
      expect(dec(parts[1]!).iss).toBe('research-bot@x.iam.gserviceaccount.com');
    } finally {
      resetGoogleSaTokenCache(); setGoogleDriveHttp(null);
      if (prev === undefined) delete process.env['GOOGLE_SA_KEY_B64']; else process.env['GOOGLE_SA_KEY_B64'] = prev;
    }
  });

  test('durable refresh flow — refresh_token → access_token issued (3 env vars)', async () => {
    resetGoogleDriveTokenCache();
    const prev = { c: process.env['GOOGLE_OAUTH_CLIENT_ID'], s: process.env['GOOGLE_OAUTH_CLIENT_SECRET'], r: process.env['GOOGLE_OAUTH_REFRESH_TOKEN'], t: process.env['GOOGLE_DRIVE_TOKEN'] };
    delete process.env['GOOGLE_DRIVE_TOKEN'];
    process.env['GOOGLE_OAUTH_CLIENT_ID'] = 'cid'; process.env['GOOGLE_OAUTH_CLIENT_SECRET'] = 'sec'; process.env['GOOGLE_OAUTH_REFRESH_TOKEN'] = 'rt';
    let called = 0;
    setGoogleDriveHttp(async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) { called++; return { status: 200, json: async () => ({ access_token: 'minted-AT', expires_in: 3600 }) }; }
      return { status: 200, json: async () => REAL_PERMS };
    });
    try {
      expect(await resolveGoogleDriveToken('')).toBe('minted-AT');
      expect(await resolveGoogleDriveToken('')).toBe('minted-AT');
      expect(called).toBe(1);
    } finally {
      resetGoogleDriveTokenCache();
      for (const [k, v] of [['GOOGLE_OAUTH_CLIENT_ID', prev.c], ['GOOGLE_OAUTH_CLIENT_SECRET', prev.s], ['GOOGLE_OAUTH_REFRESH_TOKEN', prev.r], ['GOOGLE_DRIVE_TOKEN', prev.t]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});
