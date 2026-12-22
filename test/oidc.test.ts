import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, verifyToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { linkIdentity, getIdentityByEmail, IdentityLinkedElsewhereError, type GoogleClaims } from '../src/oidc.ts';
import { registerAgent } from '../src/principals.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

function randomPort(): number { return 19800 + Math.floor(Math.random() * 190); }

const verifierReturning = (claims: GoogleClaims) => async () => claims;
const verifierRejecting = () => async () => { throw new Error('bad signature'); };

async function withKeyedServer(
  port: number,
  verifier: ReturnType<typeof verifierReturning> | ReturnType<typeof verifierRejecting>,
  fn: (publicKey: CryptoKey | Uint8Array, sql: Awaited<ReturnType<typeof openTestDb>>) => Promise<void>,
) {
  const sql = await openTestDb();
  const { privatePem, publicPem, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = privatePem;
  process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = publicPem;
  const handle = await startServer({ sql, port, googleVerifier: verifier });
  try {
    await fn(publicKey, sql);
  } finally {
    delete process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'];
    delete process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'];
    await handle.stop();
  }
}

describe('Phase Q — Google login', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('G-1: linked email → sedeon JWT (sub=agent, caps from link)', async () => {
    const port = randomPort();
    await withKeyedServer(port, verifierReturning({ email: 'pat@acme.com', email_verified: true, sub: 'g1', hd: 'acme.com' }), async (publicKey, sql) => {
      await linkIdentity(sql, 'pat@acme.com', 'agent:pat', ['messages:read', 'messages:send'], Date.now());
      const res = await fetch(`http://localhost:${port}/api/auth/google`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'fake' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { token: string; sub: string };
      expect(body.sub).toBe('agent:pat');
      const v = await verifyToken(sql, body.token, { publicKey });
      expect(v.ok).toBe(true);
      if (v.ok) {
        expect(v.claims.sub).toBe('agent:pat');
        expect(v.claims.caps).toEqual(['messages:read', 'messages:send']);
      }
    });
  });

  test('unlinked email → 403', async () => {
    const port = randomPort();
    await withKeyedServer(port, verifierReturning({ email: 'stranger@example.com', email_verified: true, sub: 'g2', hd: 'example.com' }), async () => {
      const res = await fetch(`http://localhost:${port}/api/auth/google`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'fake' }),
      });
      expect(res.status).toBe(403);
    });
  });

  test('G-3: email_verified=false → 403', async () => {
    const port = randomPort();
    await withKeyedServer(port, verifierReturning({ email: 'pat@acme.com', email_verified: false, sub: 'g3', hd: 'acme.com' }), async (_pk, sql) => {
      await linkIdentity(sql, 'pat@acme.com', 'agent:pat', ['messages:read'], Date.now());
      const res = await fetch(`http://localhost:${port}/api/auth/google`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'fake' }),
      });
      expect(res.status).toBe(403);
    });
  });

  test('invalid Google token → 401', async () => {
    const port = randomPort();
    await withKeyedServer(port, verifierRejecting(), async () => {
      const res = await fetch(`http://localhost:${port}/api/auth/google`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'garbage' }),
      });
      expect(res.status).toBe(401);
    });
  });

  test('server without Google configured → 501', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const res = await fetch(`http://localhost:${port}/api/auth/google`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'x' }),
      });
      expect(res.status).toBe(501);
    } finally {
      await handle.stop();
    }
  });
});

describe('linking an address — concurrency and the login organization', () => {
  test('LI-1: two organizations link the same unlinked address at once — exactly one wins and the other is told it is linked elsewhere', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:li-x', ['user:li-x']);
    await seedOrg(sql, 'org:li-y', ['user:li-y']);
    const ts = Date.now();
    for (let i = 0; i < 8; i++) {
      const email = `race${i}-${ts}@li.test`;
      const r = await Promise.allSettled([
        linkIdentity(sql, email, 'user:li-x', [], ts, 'org:li-x', undefined, { within: 'org:li-x' }),
        linkIdentity(sql, email, 'user:li-y', [], ts, 'org:li-y', undefined, { within: 'org:li-y' }),
      ]);
      const won = r.findIndex((x) => x.status === 'fulfilled');
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      const lost = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toBeInstanceOf(IdentityLinkedElsewhereError);
      expect((await getIdentityByEmail(sql, email))!.org_id).toBe(won === 0 ? 'org:li-x' : 'org:li-y');
    }
  });

  test('LI-2: without an explicit org the link takes the login organization rule — the registry org, or none when memberships are ambiguous', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'user:li-reg', kind: 'human', org_id: 'org:li-r' });
    await seedOrg(sql, 'org:li-m1', ['user:li-reg', 'user:li-two']);
    await seedOrg(sql, 'org:li-m2', ['user:li-reg', 'user:li-two']);
    await linkIdentity(sql, 'reg@li.test', 'user:li-reg', [], Date.now());
    expect((await getIdentityByEmail(sql, 'reg@li.test'))!.org_id).toBe('org:li-r');
    await linkIdentity(sql, 'two@li.test', 'user:li-two', [], Date.now());
    expect((await getIdentityByEmail(sql, 'two@li.test'))!.org_id).toBeNull();
  });
});
