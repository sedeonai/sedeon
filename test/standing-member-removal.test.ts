// A resident registered in an organization belongs to it by its registration as well as by the roster, and while standing is on the supervisor
// starts it with a new token for that organization. So removing a standing resident from its own organization's members would not stop it: the
// removal is refused with what to do instead. Removing it from a second organization, or once standing is off, goes ahead.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember, removeOrgMember, isOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const A = 'org:smr-a', B = 'org:smr-b';
const ADMIN = 'user:smr-admin', HOME = 'agent:smr-home', IDLE = 'agent:smr-idle', VISITOR = 'agent:smr-visitor';

async function agent(sql: DB, id: string, org: string, standing: boolean): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, status, org_id, standing, created_at, updated_at)
    VALUES (${id}, 'service', 'active', ${org}, ${standing}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET org_id = EXCLUDED.org_id, standing = EXCLUDED.standing, status = 'active'`;
}

describe('removing a standing resident from its own organization', () => {
  test('refused with guidance; a second organization, or standing off, is removed as before', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, A, A);
    await ensureOrg(sql, B, B);
    await agent(sql, HOME, A, true);
    await agent(sql, IDLE, A, false);
    await agent(sql, VISITOR, B, true);
    for (const id of [ADMIN, HOME, IDLE, VISITOR]) await addOrgMember(sql, A, id);
    await addOrgMember(sql, B, VISITOR);
    const kp = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey: kp.publicKey, port: 0, kek: null });
    const base = `http://127.0.0.1:${handle.server.port}`;
    const admin = (await issueToken(sql, { sub: ADMIN, caps: ['admin:write', 'admin:read'], org: A, privateKey: kp.privateKey, aud: 'rest' })).token;
    const remove = async (id: string) => {
      const r = await fetch(`${base}/api/orgs/${encodeURIComponent(A)}/members/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${admin}` } });
      return { status: r.status, text: await r.text() };
    };
    try {
      const refused = await remove(HOME);
      expect(refused.status).toBe(409);
      expect(refused.text).toContain('standing');
      expect(refused.text).toContain('suspend');
      expect(await isOrgMember(sql, HOME, A)).toBe(true);
      await expect(removeOrgMember(sql, A, HOME, ADMIN)).rejects.toThrow(/standing/);

      expect((await remove(IDLE)).status).toBe(200);       // registered here, but not standing: nothing restarts it
      expect(await isOrgMember(sql, IDLE, A)).toBe(false);
      expect((await remove(VISITOR)).status).toBe(200);    // standing, but registered in B: removing it from A is what it says
      expect(await isOrgMember(sql, VISITOR, A)).toBe(false);
      expect(await isOrgMember(sql, VISITOR, B)).toBe(true);

      await sql`UPDATE agents SET standing = FALSE WHERE agent_id = ${HOME}`;
      expect((await remove(HOME)).status).toBe(200);
      expect(await isOrgMember(sql, HOME, A)).toBe(false);
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  }, 30_000);
});
