import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { linkIdentity, unlinkIdentity, type GoogleClaims } from '../src/oidc.ts';
import { waitFor } from './_wait.ts';

// Google sign-in takes an address Google vouches for, and the first sign-in ties the link to its Google account — an address given to someone
// else later does not sign them in as the person it was linked for.

const ORG = 'org:gbind';
const P = 'user:gbind-p', G = 'user:gbind-g';
// Gmail names cannot contain a hyphen, so no Gmail account holds GMAIL.
const WORK = 'p@corp.test', GMAIL = 'gbind-person@gmail.com';
const SAVED = process.env['SEDEON_API_REQUIRE_TOKEN'];

afterAll(async () => {
  if (SAVED === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED;
  await closeTestDb();
});

async function person(sql: DB, id: string): Promise<void> {
  const t = now();
  await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at) VALUES (${id}, 'human', 'active', ${ORG}, ${t}, ${t})`;
  await addOrgMember(sql, ORG, id);
}

async function setup() {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await person(sql, P);
  await person(sql, G);
  await linkIdentity(sql, WORK, P, ['messages:read'], now(), ORG);
  await linkIdentity(sql, GMAIL, G, ['messages:read'], now(), ORG);
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const keys = await generateTestKeyPair();
  // Only Google's signature check is stubbed — the test hands the claims in as the token; the address rule, the link, the tie and the
  // issuance are the product path.
  const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0,
    googleVerifier: async (idToken: string) => JSON.parse(idToken) as GoogleClaims });
  const base = `http://localhost:${handle.server.port}`;
  const signIn = async (c: GoogleClaims) => {
    const r = await fetch(`${base}/api/auth/google`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id_token: JSON.stringify(c) }) });
    return { status: r.status, body: await r.json() as { sub?: string; error?: string } };
  };
  return { sql, signIn, stop: () => handle.stop() };
}

const work = (sub: string): GoogleClaims => ({ email: WORK, email_verified: true, sub, hd: 'corp.test' });

describe('Google sign-in', () => {
  test('the first sign-in ties the link to its Google account — another account with the address is refused until the link is made again', async () => {
    const s = await setup();
    try {
      expect((await s.signIn(work('g-first'))).body.sub).toBe(P);
      const other = await s.signIn(work('g-second'));
      expect([other.status, other.body.error]).toEqual([403, expect.stringContaining('tied to the Google account it was first signed in with')]);
      expect((await s.signIn(work('g-first'))).status).toBe(200);
      // Linking the address again without removing it keeps the account it is tied to.
      await linkIdentity(s.sql, WORK, P, ['messages:read', 'messages:send'], now(), ORG);
      expect((await s.signIn(work('g-second'))).status).toBe(403);
      // Removing the link forgets the account: the next first sign-in ties it again.
      await unlinkIdentity(s.sql, WORK);
      await linkIdentity(s.sql, WORK, P, ['messages:read'], now(), ORG);
      expect((await s.signIn(work('g-second'))).status).toBe(200);
      expect((await s.signIn(work('g-first'))).status).toBe(403);
    } finally { await s.stop(); }
  });

  test('an address Google does not host is refused before anything is tied · a Workspace account and a Gmail address sign in', async () => {
    const s = await setup();
    try {
      const plain = await s.signIn({ email: WORK, email_verified: true, sub: 'g-plain' });
      expect([plain.status, plain.body.error]).toEqual([403, expect.stringContaining('Google does not host')]);
      const [row] = await s.sql<Array<{ google_sub: string | null }>>`SELECT google_sub FROM oidc_identities WHERE email = ${WORK}`;
      expect(row!.google_sub).toBeNull();
      expect((await s.signIn(work('g-ws'))).body.sub).toBe(P);
      expect((await s.signIn({ email: GMAIL, email_verified: true, sub: 'g-gmail' })).body.sub).toBe(G);
    } finally { await s.stop(); }
  });

  test('of two first sign-ins at once from different accounts, one is refused', async () => {
    const s = await setup();
    try {
      // The link's row is held locked until both sign-ins wait on it, so they reach the tie together whatever the timing.
      let release!: () => void;
      const released = new Promise<void>((r) => { release = r; });
      let held!: () => void;
      const isHeld = new Promise<void>((r) => { held = r; });
      const holder = s.sql.begin(async (tx) => {
        await tx`SELECT email FROM oidc_identities WHERE email = ${WORK} FOR UPDATE`;
        held();
        await released;
      });
      await isHeld;
      const both = Promise.all(['g-a', 'g-b'].map((sub) => s.signIn(work(sub))));
      try {
        await waitFor(async () => (await s.sql<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%UPDATE oidc_identities SET google_sub%'`)[0]!.n === 2,
          { label: 'both first sign-ins wait on the link' });
      } finally { release(); await holder; }
      expect((await both).map((r) => r.status).sort()).toEqual([200, 403]);
    } finally { await s.stop(); }
  });
});
