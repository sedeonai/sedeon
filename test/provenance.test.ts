import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { ensureOrg } from '../src/perms.ts';
import { rotateOrgKey } from '../src/orgkeys.ts';
import { signArtifact, verifyArtifact, sha256b64url } from '../src/provenance.ts';
import { randomBytes } from 'node:crypto';

afterAll(async () => { await closeTestDb(); });
const KEK = randomBytes(32);

describe('S5 — provenance sign/verify', () => {
  test('round trip: sign → verify ok, source_org, atype and aid restored', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:A', 'org:A');
    await rotateOrgKey(sql, 'org:A', KEK);
    const content = 'production deploy target is us-west-2';
    const jws = await signArtifact(sql, { atype: 'belief', aid: 'belief:123', org: 'org:A', content, holder: 'agent:pat' }, KEK);
    const r = await verifyArtifact(sql, jws, content);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.source_org).toBe('org:A');
      expect(r.atype).toBe('belief');
      expect(r.aid).toBe('belief:123');
      expect(r.holder).toBe('agent:pat');
    }
  });

  test('hash_mismatch: rejected when the accompanying content is tampered with', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:A', 'org:A');
    await rotateOrgKey(sql, 'org:A', KEK);
    const jws = await signArtifact(sql, { atype: 'fact', aid: 'f1', org: 'org:A', content: 'original content' }, KEK);
    const r = await verifyArtifact(sql, jws, 'tampered content');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('hash_mismatch');
  });

  test('signing with an org that has no active key → throws (opt-in guard)', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:nokey', 'org:nokey');
    await expect(signArtifact(sql, { atype: 'belief', aid: 'x', org: 'org:nokey', content: 'c' }, KEK)).rejects.toThrow();
  });

  test('org_mismatch (manual spoof): signed with key A + payload.org claims B → rejected', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:A', 'org:A');
    await ensureOrg(sql, 'org:B', 'org:B');
    await rotateOrgKey(sql, 'org:A', KEK);
    await rotateOrgKey(sql, 'org:B', KEK);
    // a real spoof is signed with key A but has only payload org B — signArtifact cannot build it, so SignJWT is used.
    const { SignJWT } = await import('jose');
    const { getActiveSigningKey } = await import('../src/orgkeys.ts');
    const keyA = (await getActiveSigningKey(sql, 'org:A', KEK))!;
    const content = 'forged as B';
    const forged = await new SignJWT({ atype: 'belief', aid: 'x', org: 'org:B', h: sha256b64url(content) })
      .setProtectedHeader({ alg: 'EdDSA', kid: keyA.kid }).setIssuedAt().sign(keyA.privateKey);
    const r = await verifyArtifact(sql, forged, content);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('org_mismatch');
  });

  test('unknown_key: a kid that does not exist → rejected', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:A', 'org:A');
    await rotateOrgKey(sql, 'org:A', KEK);
    const content = 'x';
    const jws = await signArtifact(sql, { atype: 'belief', aid: 'a', org: 'org:A', content }, KEK);
    await sql`DELETE FROM org_keys WHERE org_id = 'org:A'`;
    const r = await verifyArtifact(sql, jws, content);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('unknown_key');
  });

  test('bad_signature: re-signing with another org key still gives a kid mismatch / broken signature → rejected', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:A', 'org:A');
    await rotateOrgKey(sql, 'org:A', KEK);
    const content = 'x';
    const jws = await signArtifact(sql, { atype: 'belief', aid: 'a', org: 'org:A', content }, KEK);
    const parts = jws.split('.');
    parts[1] = Buffer.from(JSON.stringify({ atype: 'belief', aid: 'a', org: 'org:A', h: sha256b64url(content), tampered: true })).toString('base64url');
    const r = await verifyArtifact(sql, parts.join('.'), content);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('bad_signature');
  });

  test('malformed: a string that is not a JWS → rejected', async () => {
    const sql = await openTestDb();
    const r = await verifyArtifact(sql, 'not-a-jws', 'x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('malformed');
  });
});
