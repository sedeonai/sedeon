import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  loadKek, encryptPrivate, decryptPrivate,
  rotateOrgKey, getActiveSigningKey, getVerifyKey, listOrgKeys, pruneRetiredKeys,
  defaultGraceMs,
} from '../src/orgkeys.ts';
import { generateTestKeyPair, issueToken, verifyToken, maxTokenTtlSec } from '../src/auth.ts';
import { generateKeyPair, exportPKCS8 } from 'jose';
import { randomBytes } from 'node:crypto';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

const KEK = randomBytes(32);

async function ensureOrg(sql: DB, id: string): Promise<void> {
  await sql`INSERT INTO orgs (id, name, created_at) VALUES (${id}, ${id}, ${now()})
            ON CONFLICT (id) DO NOTHING`;
}

describe('KEK loading', () => {
  test('base64 32B → Buffer', () => {
    const kek = loadKek({ SEDEON_KEK: randomBytes(32).toString('base64') } as NodeJS.ProcessEnv);
    expect(kek?.length).toBe(32);
  });
  test('unset → null (global fallback)', () => {
    expect(loadKek({} as NodeJS.ProcessEnv)).toBeNull();
  });
  test('wrong length → throws', () => {
    expect(() => loadKek({ SEDEON_KEK: Buffer.from('short').toString('base64') } as NodeJS.ProcessEnv)).toThrow();
  });
});

describe('envelope encryption and decryption', () => {
  test('round trip', async () => {
    const { privateKey } = await generateKeyPair('EdDSA', { extractable: true });
    const pem = await exportPKCS8(privateKey);
    const enc = encryptPrivate(pem, KEK);
    expect(enc).not.toContain('PRIVATE KEY');
    expect(decryptPrivate(enc, KEK)).toBe(pem);
  });
  test('tampering → throws (GCM auth)', async () => {
    const { privateKey } = await generateKeyPair('EdDSA', { extractable: true });
    const enc = encryptPrivate(await exportPKCS8(privateKey), KEK);
    const buf = Buffer.from(enc, 'base64');
    buf.writeUInt8(buf.readUInt8(buf.length - 1) ^ 0xff, buf.length - 1);
    expect(() => decryptPrivate(buf.toString('base64'), KEK)).toThrow();
  });
  test('cannot decrypt with the wrong KEK', async () => {
    const { privateKey } = await generateKeyPair('EdDSA', { extractable: true });
    const enc = encryptPrivate(await exportPKCS8(privateKey), KEK);
    expect(() => decryptPrivate(enc, randomBytes(32))).toThrow();
  });
});

describe('rotation state transitions', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await ensureOrg(sql, 'org:acme'); });

  test('first rotation → one active key', async () => {
    const r = await rotateOrgKey(sql, 'org:acme', KEK);
    expect(r.kid).toBeTruthy();
    const active = await getActiveSigningKey(sql, 'org:acme', KEK);
    expect(active?.kid).toBe(r.kid);
  });

  test('second rotation → old key retiring, new key active (exactly one active)', async () => {
    const t0 = now();
    const r1 = await rotateOrgKey(sql, 'org:acme', KEK, t0);
    const r2 = await rotateOrgKey(sql, 'org:acme', KEK, t0 + 1000);
    const keys = await listOrgKeys(sql, 'org:acme');
    const active = keys.filter((k) => k.status === 'active');
    const retiring = keys.filter((k) => k.status === 'retiring');
    expect(active.map((k) => k.kid)).toEqual([r2.kid]);
    expect(retiring.map((k) => k.kid)).toEqual([r1.kid]);
    expect((await getActiveSigningKey(sql, 'org:acme', KEK))?.kid).toBe(r2.kid);
  });

  test('a retiring key can still verify (overlap)', async () => {
    const r1 = await rotateOrgKey(sql, 'org:acme', KEK);
    await rotateOrgKey(sql, 'org:acme', KEK, now() + 1000);
    const vk = await getVerifyKey(sql, r1.kid);
    expect(vk?.status).toBe('retiring');
    expect(vk?.org_id).toBe('org:acme');
  });

  test('org without a key → signing key null (global fallback)', async () => {
    expect(await getActiveSigningKey(sql, 'org:empty', KEK)).toBeNull();
  });
});

describe('S4 — prune', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await ensureOrg(sql, 'org:acme'); });

  test('a retiring key within its grace period is kept', async () => {
    const t0 = now();
    const r1 = await rotateOrgKey(sql, 'org:acme', KEK, t0);
    await rotateOrgKey(sql, 'org:acme', KEK, t0 + 1000);
    const n = await pruneRetiredKeys(sql, defaultGraceMs(), t0 + 2000);
    expect(n).toBe(0);
    expect((await getVerifyKey(sql, r1.kid))?.status).toBe('retiring');
  });

  test('a retiring key past its grace period → retired, verification refused', async () => {
    const t0 = now();
    const r1 = await rotateOrgKey(sql, 'org:acme', KEK, t0);
    await rotateOrgKey(sql, 'org:acme', KEK, t0 + 1000);
    const n = await pruneRetiredKeys(sql, defaultGraceMs(), t0 + 1000 + defaultGraceMs() + 1);
    expect(n).toBe(1);
    expect(await getVerifyKey(sql, r1.kid)).toBeNull();
  });

  test('nonexistent kid → null', async () => {
    expect(await getVerifyKey(sql, 'nope')).toBeNull();
  });
});

describe('S4 — the default grace outlasts every token the old key signed', () => {
  test('a long-lived token signed with the old key keeps verifying through a default prune — the key goes only after the longest token lifetime', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:grace');
    await rotateOrgKey(sql, 'org:grace', KEK);
    const sk = (await getActiveSigningKey(sql, 'org:grace', KEK))!;
    const tok = await issueToken(sql, { sub: 'agent:grace', caps: [], privateKey: sk.privateKey, kid: sk.kid, org: 'org:grace', ttl_sec: 30 * 86_400 });
    await rotateOrgKey(sql, 'org:grace', KEK);
    const { publicKey } = await generateTestKeyPair();
    const keyResolver = async (kid: string) => { const vk = await getVerifyKey(sql, kid); return vk ? { publicKey: vk.publicKey, org_id: vk.org_id } : null; };
    const verify = () => verifyToken(sql, tok.token, { publicKey, keyResolver });
    expect(await pruneRetiredKeys(sql, undefined, now() + 2 * 86_400_000, { org_id: 'org:grace' })).toBe(0);
    expect((await verify()).ok).toBe(true);
    expect(await pruneRetiredKeys(sql, undefined, now() + maxTokenTtlSec() * 1000 + 2 * 3_600_000, { org_id: 'org:grace' })).toBe(1);
    expect(await verify()).toMatchObject({ ok: false, reason: 'unknown_key' });
  });

  test('the default follows SEDEON_TOKEN_MAX_TTL_SEC', () => {
    expect(defaultGraceMs({ SEDEON_TOKEN_MAX_TTL_SEC: '3600' } as NodeJS.ProcessEnv)).toBe(2 * 3_600_000);
    expect(defaultGraceMs({} as NodeJS.ProcessEnv)).toBe(90 * 86_400_000 + 3_600_000);
  });
});

describe('S4 — `token verify` finds an organization key by kid, as the server does', () => {
  test('a token signed with an organization key verifies in the diagnostic — and fails as unknown_key once that key is retired', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:cliv');
    await rotateOrgKey(sql, 'org:cliv', KEK);
    const sk = (await getActiveSigningKey(sql, 'org:cliv', KEK))!;
    const tok = await issueToken(sql, { sub: 'agent:cliv', caps: ['memory:read'], privateKey: sk.privateKey, kid: sk.kid, org: 'org:cliv', ttl_sec: 3600 });
    const kp = await generateTestKeyPair();
    const verify = async () => {
      const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'token', 'verify', tok.token, '--json'], {
        cwd: process.cwd(),
        env: { ...process.env, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem },
        stdout: 'pipe', stderr: 'pipe',
      });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      return JSON.parse(out) as { ok: boolean; reason?: string; claims?: { sub: string } };
    };
    expect(await verify()).toMatchObject({ ok: true, claims: { sub: 'agent:cliv' } });
    await rotateOrgKey(sql, 'org:cliv', KEK);
    expect(await pruneRetiredKeys(sql, 0, undefined, { org_id: 'org:cliv' })).toBe(1);
    expect(await verify()).toMatchObject({ ok: false, reason: 'unknown_key' });
  });
});
