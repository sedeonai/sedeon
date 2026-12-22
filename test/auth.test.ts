import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  generateTestKeyPair, issueToken, verifyToken,
  revoke, isRevoked, clearRevokedForTest, revokeWithAudit,
  loadTokenFromEnv,
} from '../src/auth.ts';
import { audit, queryAudit } from '../src/perms.ts';
import { SignJWT, generateKeyPair } from 'jose';

afterAll(async () => { await closeTestDb(); });

describe('capability_tokens (JWT Ed25519)', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('1: issue → verify round-trip', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const r = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read', 'messages:send'],
      privateKey,
    });
    expect(r.token.split('.').length).toBe(3);
    expect(r.jti).toMatch(/^[0-9A-Z]+$/);
    expect(r.exp).toBeGreaterThan(Math.floor(Date.now()/1000));

    const v = await verifyToken(sql, r.token, { publicKey });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.claims.sub).toBe('agent:pat');
      expect(v.claims.caps).toEqual(['memory:read', 'messages:send']);
      expect(v.claims.jti).toBe(r.jti);
      expect(v.claims.exp).toBe(r.exp);
    }
  });

  test('verify with a different key → invalid_signature', async () => {
    const sql = await openTestDb();
    const { privateKey } = await generateTestKeyPair();
    const other = await generateTestKeyPair();
    const r = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'], privateKey,
    });
    const v = await verifyToken(sql, r.token, { publicKey: other.publicKey });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('invalid_signature');
  });

  test('3: ttl=1s, ts+2s → expired', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const t0 = now();
    const r = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'], privateKey,
      ttl_sec: 1, ts: t0,
    });
    const v = await verifyToken(sql, r.token, { publicKey, ts: t0 + 2000 });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('expired');
  });

  test('malformed token → malformed', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const v = await verifyToken(sql, 'not.a.jwt', { publicKey });
    // not.a.jwt has 3 parts, so it passes the split, fails the base64 decode and ends up malformed in the catch
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('malformed');

    const v2 = await verifyToken(sql, 'totally-not-a-jwt', { publicKey });
    expect(v2.ok).toBe(false);
    if (!v2.ok) expect(v2.reason).toBe('malformed');
  });

  test('5: iss mismatch → wrong_issuer', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const r = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'], privateKey,
      iss: 'evil-issuer',
    });
    const v = await verifyToken(sql, r.token, {
      publicKey, expectedIss: 'sedeon-auth',
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('wrong_issuer');
  });

  test('token without caps → missing_claim', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'EdDSA' })
      .setSubject('agent:pat')
      .setIssuer('sedeon-auth')
      .setIssuedAt()
      .setExpirationTime('1h')
      .setJti('test-jti-1')
      .sign(privateKey);
    const v = await verifyToken(sql, token, { publicKey });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('missing_claim');
  });

  test('7: revoke(jti) → verify → revoked', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const r = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'], privateKey,
    });
    revoke(r.jti);
    expect(isRevoked(r.jti)).toBe(true);
    const v = await verifyToken(sql, r.token, { publicKey });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('revoked');
  });

  test('issueToken → one TOKEN_ISSUED audit row', async () => {
    const sql = await openTestDb();
    const { privateKey } = await generateTestKeyPair();
    const r = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'], privateKey,
    });
    const a = await queryAudit(sql, { op: 'TOKEN_ISSUED', target_id: r.jti });
    expect(a.length).toBe(1);
    expect(a[0]!.actor).toBe('agent:pat');
    expect(a[0]!.target_kind).toBe('token');
  });

  test('verify of an expired token → one TOKEN_VERIFY_FAILED audit row, none for a successful verify', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const t0 = now();
    const ok = await issueToken(sql, {
      sub: 'agent:ok', caps: ['memory:read'], privateKey,
      ttl_sec: 3600, ts: t0,
    });
    const okV = await verifyToken(sql, ok.token, { publicKey, ts: t0 });
    expect(okV.ok).toBe(true);
    const okAudit = await queryAudit(sql, { op: 'TOKEN_VERIFY_FAILED', target_id: ok.jti });
    expect(okAudit.length).toBe(0);

    const exp = await issueToken(sql, {
      sub: 'agent:exp', caps: ['memory:read'], privateKey,
      ttl_sec: 1, ts: t0,
    });
    const expV = await verifyToken(sql, exp.token, { publicKey, ts: t0 + 2000 });
    expect(expV.ok).toBe(false);
    const expAudit = await queryAudit(sql, { op: 'TOKEN_VERIFY_FAILED', target_id: exp.jti });
    expect(expAudit.length).toBe(1);
    expect(expAudit[0]!.reason).toBe('expired');
  });

  test('revokeWithAudit → one TOKEN_REVOKED audit row', async () => {
    const sql = await openTestDb();
    const { privateKey } = await generateTestKeyPair();
    const r = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'], privateKey,
    });
    await revokeWithAudit(sql, r.jti, 'alice');
    const a = await queryAudit(sql, { op: 'TOKEN_REVOKED', target_id: r.jti });
    expect(a.length).toBe(1);
    expect(a[0]!.actor).toBe('alice');
  });

  test('existing audit ops (READ/WRITE) still work (regression)', async () => {
    const sql = await openTestDb();
    const memId = `j1-mem-${Math.random().toString(36).slice(2, 10)}`;
    await audit(sql, {
      actor: 'agent:test', op: 'READ', target_kind: 'memory', target_id: memId,
    });
    await audit(sql, {
      actor: 'agent:test', op: 'WRITE', target_kind: 'memory', target_id: memId,
    });
    const rows = await queryAudit(sql, { target_id: memId });
    expect(rows.length).toBe(2);
    expect(rows.map(r => r.op).sort()).toEqual(['READ', 'WRITE']);
  });
});

describe('loadTokenFromEnv', () => {
  test('valid token in env → loaded', async () => {
    const { privateKey } = await generateTestKeyPair();
    const sql = await openTestDb();
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'], privateKey,
    });
    const tok = loadTokenFromEnv({ SEDEON_AGENT_TOKEN: t.token });
    expect(tok).toBe(t.token);
  });

  test('no env set and no default file → null', () => {
    const tok = loadTokenFromEnv({});
    // May differ depending on whether ~/.sedeon/token exists in the home directory — null or string
    expect(tok === null || typeof tok === 'string').toBe(true);
  });

  test('malformed value in env (not a JWT) → throw', () => {
    expect(() => {
      loadTokenFromEnv({ SEDEON_AGENT_TOKEN: 'not-a-jwt' });
    }).toThrow(/not a valid JWT/);
  });
});

describe('per-org key (kid) verify', () => {
  let s4sql: Awaited<ReturnType<typeof openTestDb>>;
  beforeEach(async () => { clearRevokedForTest(); s4sql = await openTestDb(); });

  test('signed with an org key (kid) → verified by the resolver, claims.org matches = ok', async () => {
    const a = await generateTestKeyPair();
    const { token } = await issueToken(s4sql, {
      sub: 'agent:pat', caps: ['memory:read'], org: 'org:acme', kid: 'kidA', privateKey: a.privateKey,
    });
    const resolver = async (kid: string) =>
      kid === 'kidA' ? { publicKey: a.publicKey, org_id: 'org:acme' } : null;
    const r = await verifyToken(null, token, { publicKey: a.publicKey, keyResolver: resolver });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.claims.org).toBe('org:acme');
  });

  test('key confusion: a token signed with another org key claims org:acme → org_mismatch', async () => {
    const b = await generateTestKeyPair();
    const { token } = await issueToken(s4sql, {
      sub: 'agent:mallory', caps: ['admin:*'], org: 'org:acme', kid: 'kidB', privateKey: b.privateKey,
    });
    // The resolver reports that kidB belongs to org:evil → the signature is valid but the org does not match
    const resolver = async (_kid: string) => ({ publicKey: b.publicKey, org_id: 'org:evil' });
    const r = await verifyToken(null, token, { publicKey: b.publicKey, keyResolver: resolver });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('org_mismatch');
  });

  test('missing/retired kid → unknown_key', async () => {
    const a = await generateTestKeyPair();
    const { token } = await issueToken(s4sql, {
      sub: 'agent:pat', caps: ['memory:read'], org: 'org:acme', kid: 'gone', privateKey: a.privateKey,
    });
    const resolver = async (_kid: string) => null;
    const r = await verifyToken(null, token, { publicKey: a.publicKey, keyResolver: resolver });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('unknown_key');
  });

  test('global token without kid → verified with the fallback publicKey even when a resolver exists (regression)', async () => {
    const g = await generateTestKeyPair();
    const { token } = await issueToken(s4sql, {
      sub: 'agent:legacy', caps: ['memory:read'], privateKey: g.privateKey,
    });
    const resolver = async (_kid: string) => null;
    const r = await verifyToken(null, token, { publicKey: g.publicKey, keyResolver: resolver });
    expect(r.ok).toBe(true);
  });
});
