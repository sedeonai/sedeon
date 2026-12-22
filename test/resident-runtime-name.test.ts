import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { registerAgent, AgentIdTakenError } from '../src/principals.ts';
import { runtimeName, agentVaultSlug, residentStateVolume, assertAgentVaultNamespace } from '../src/execution-backend.ts';

// A resident's container, state volume and vault drawer are named from its id. Two ids that would get one name are not both registered, so
// one organization cannot take another's drawer or state by registering a look-alike id.

const A = 'org:rtname-a', B = 'org:rtname-b';
const ADMIN_A = 'user:rtname-admin-a', ADMIN_B = 'user:rtname-admin-b';
const RES_A = 'rtname:helper';
const ADMIN_CAPS = ['admin:read', 'admin:write', 'identity:bind'];
const SAVED = process.env['SEDEON_API_REQUIRE_TOKEN'];

afterAll(async () => {
  if (SAVED === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED;
  await closeTestDb();
});

async function admin(sql: DB, id: string, org: string): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, 'human', ${sql.json({ caps: ADMIN_CAPS } as never)}, 'active', ${org}, ${t}, ${t})`;
  await addOrgMember(sql, org, id);
}

describe('one runtime name per principal', () => {
  test('another organization\'s look-alike id is refused with 409 that does not name the id it resembles · a different id registers', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, A, A);
    await ensureOrg(sql, B, B);
    await admin(sql, ADMIN_A, A);
    await admin(sql, ADMIN_B, B);
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const keys = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0 });
    const base = `http://localhost:${handle.server.port}`;
    const tok = async (sub: string, org: string) => (await issueToken(sql, { sub, caps: ADMIN_CAPS, org, privateKey: keys.privateKey })).token;
    const post = (t: string, body: unknown) => fetch(`${base}/api/service-agents`, {
      method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const tA = await tok(ADMIN_A, A);
      const tB = await tok(ADMIN_B, B);
      expect((await post(tA, { agent_id: RES_A, kind: 'service' })).status).toBe(200);
      for (const look of ['rtname:HELPER', 'Rtname:Helper', 'rtname-helper', 'rtname/helper', 'rtname helper']) {
        const r = await post(tB, { agent_id: look, kind: 'service' });
        expect(r.status).toBe(409);
        const body = await r.json() as { error: string };
        expect(body.error).toContain('already in use');
        expect(body.error).not.toContain(RES_A);
      }
      // An accented letter is one character outside the set, like ':' — 'rtname:help\u00e9r' is named rtname-help-r, not rtname-helper.
      expect((await post(tB, { agent_id: 'rtname:help\u00e9r', kind: 'service' })).status).toBe(200);
      expect((await post(tB, { agent_id: 'rtname:other', kind: 'service' })).status).toBe(200);
      // Registering an id again still updates it.
      expect((await post(tA, { agent_id: RES_A, kind: 'service', display_name: 'Helper' })).status).toBe(200);
      const rows = await sql<Array<{ agent_id: string }>>`SELECT agent_id FROM agents WHERE lower(agent_id) LIKE 'rtname%'`;
      expect(rows.map((r) => r.agent_id).sort()).toEqual(['rtname:helper', 'rtname:help\u00e9r', 'rtname:other'].sort());
    } finally { await handle.stop(); }
  });

  test('the database holds the rule too: a second id with the same name is refused, and of two registrations at once one stands', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, A, A);
    await ensureOrg(sql, B, B);
    await registerAgent(sql, { agent_id: 'rtname:solo', org_id: A });
    const t = now();
    let err: unknown = null;
    try { await sql`INSERT INTO agents (agent_id, kind, status, created_at, updated_at) VALUES ('RTNAME:SOLO', 'service', 'active', ${t}, ${t})`; } catch (e) { err = e; }
    expect((err as { constraint_name?: string } | null)?.constraint_name).toBe('uq_agents_runtime_name');
    await expect(registerAgent(sql, { agent_id: 'rtname-solo', org_id: B })).rejects.toBeInstanceOf(AgentIdTakenError);
    const both = await Promise.allSettled([
      registerAgent(sql, { agent_id: 'rtname:race', org_id: A }),
      registerAgent(sql, { agent_id: 'rtname-race', org_id: B }),
    ]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(AgentIdTakenError);
  });

  test('the name given to a container, state volume and vault drawer is the one the database compares — one dash per character', async () => {
    const sql = await openTestDb();
    for (const id of ['rtname:a\u{1F600}b', 'rtname:a--b', 'rtname:\u00dcn\u00ef', 'rtname:e\u0301', 'rtname:x/y', 'rtname:\u0130', 'Rtname:MiXeD']) {
      const [r] = await sql<Array<{ k: string }>>`SELECT lower(regexp_replace(${id}, '[^A-Za-z0-9_.-]', '-', 'g')) AS k`;
      expect(runtimeName(id).toLowerCase()).toBe(r!.k);
      expect(agentVaultSlug(id)).toBe(r!.k);
    }
    expect(runtimeName('rtname:a\u{1F600}b')).toBe('rtname-a-b');
    expect(residentStateVolume('rtname:a\u{1F600}b')).not.toBe(residentStateVolume('rtname:a--b'));
  });

  test('a vault reference may not step out of the principal\'s drawer with . or ..', () => {
    expect(() => assertAgentVaultNamespace('infisical:prod/agents/rtname-b/../rtname-a/KEY', 'rtname:b')).toThrow(/'\.' or '\.\.' steps/);
    expect(() => assertAgentVaultNamespace('infisical:prod/agents/rtname-b/./KEY', 'rtname:b')).toThrow(/'\.' or '\.\.' steps/);
    expect(() => assertAgentVaultNamespace('infisical:prod/agents/rtname-b/KEY', 'rtname:b')).not.toThrow();
  });
});
