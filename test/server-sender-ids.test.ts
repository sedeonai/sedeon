// The server's own senders ('system' and ids that start with 'system:') are reserved: no organization registers one or adds one to its
// members, so none can be suspended — and a row left for one from before does not silence the server's notices in any organization.
import { test, expect, afterAll, describe } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { isServerSenderId } from '../src/server-senders.ts';
import { sendMessage } from '../src/messages.ts';
import { createUrgentReport, URGENT_SENDER } from '../src/urgent-reports.ts';
import { startTestServer } from './adversarial/_helpers.ts';

const A = `org:ssi-a-${Date.now()}`, B = `org:ssi-b-${Date.now()}`;
const A_ADMIN = 'user:ssi-a-admin', B_OWNER = 'user:ssi-b-owner', B_X = 'agent:ssi-b-x', B_Y = 'agent:ssi-b-y';
const ADMIN_CAPS = ['admin:*', 'messages:read', 'messages:send', 'memory:read', 'agent:suspend', 'agent:resume'];

afterAll(async () => { await closeTestDb(); });

async function member(sql: DB, id: string, kind: 'human' | 'service', caps: string[] | null, org: string): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${kind}, ${caps ? sql.json({ caps } as never) : null}, 'active', ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, org, id);
}

const urgentTo = async (sql: DB, to: string, org: string): Promise<number> =>
  (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE from_agent = ${URGENT_SENDER} AND to_agent = ${to} AND org_id = ${org}`)[0]!.n;

describe('server sender ids are reserved', () => {
  test('the reserved shape is exactly "system" and the "system:" prefix', () => {
    for (const id of ['system', 'system:urgent', 'system:risk', 'system:anything-new']) expect(isServerSenderId(id), id).toBe(true);
    for (const id of ['systems', 'agent:system', 'user:system:x', 'System:urgent', '']) expect(isServerSenderId(id), id).toBe(false);
  });

  test('no organization registers one or adds one to its members — REST and the library refuse; an ordinary id still registers', async () => {
    const prevClaim = process.env['SEDEON_REQUIRE_ORG_CLAIM'];
    process.env['SEDEON_REQUIRE_ORG_CLAIM'] = 'on';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const sql = await openTestDb();
    await ensureOrg(sql, A, A);
    await member(sql, A_ADMIN, 'human', ADMIN_CAPS, A);
    const keys = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, keys.publicKey);
    const token = (await issueToken(sql, { sub: A_ADMIN, caps: ADMIN_CAPS, org: A, privateKey: keys.privateKey, ttl_sec: 3600, aud: 'rest', actor: A_ADMIN })).token;
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, text: await res.text() };
    };
    try {
      for (const id of ['system:urgent', 'system', 'system:anything-new']) {
        const reg = await post('/api/service-agents', { agent_id: id });
        expect(reg.status, `register ${id}`).toBe(400);
        expect(reg.text).toContain("the server's own senders");
      }
      const add = await post(`/api/orgs/${encodeURIComponent(A)}/members`, { agent_id: 'system:risk' });
      expect(add.status).toBe(400);
      expect(add.text).toContain("the server's own senders");
      expect((await sql`SELECT 1 FROM agents WHERE agent_id IN ('system:urgent', 'system', 'system:anything-new', 'system:risk')`).length).toBe(0);
      expect((await sql`SELECT 1 FROM org_members WHERE agent_id IN ('system:urgent', 'system', 'system:anything-new', 'system:risk')`).length).toBe(0);
      // the suspension route has nothing of this organization to suspend
      const sus = await post('/api/agents/system:urgent/suspend', { reason: 'x' });
      expect(sus.status).not.toBe(200);

      await expect(registerAgent(sql, { agent_id: 'system:tasks', kind: 'service', org_id: A, created_by: A_ADMIN })).rejects.toThrow(/the server's own senders/);
      await expect(addOrgMember(sql, A, 'system', A_ADMIN)).rejects.toThrow(/the server's own senders/);

      const ok = await post('/api/service-agents', { agent_id: 'agent:ssi-ordinary' });
      expect(ok.status).toBe(200);
    } finally {
      await handle.stop();
      if (prevClaim === undefined) delete process.env['SEDEON_REQUIRE_ORG_CLAIM']; else process.env['SEDEON_REQUIRE_ORG_CLAIM'] = prevClaim;
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  }, 30_000);

  test('a row left for a server sender — even a suspended one — does not stop the server\'s notices in another organization', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, B, B);
    await member(sql, B_OWNER, 'human', null, B);
    await member(sql, B_X, 'service', ['messages:send'], B);
    await member(sql, B_Y, 'service', ['messages:send'], B);
    const t = now();
    await sql`
      INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at)
      VALUES (${URGENT_SENDER}, 'service', 'suspended', ${A}, ${t}, ${t})
      ON CONFLICT (agent_id) DO UPDATE SET status = 'suspended'`;
    try {
      const before = await urgentTo(sql, B_OWNER, B);
      const m = await sendMessage(sql, { from_agent: B_X, to_agent: B_Y, speech_act: 'INFORM', scope: 'chat', org_id: B, ts: t + 1, payload: { body: 'x' } });
      const r = (await createUrgentReport(sql, { org_id: B, actor: B_Y, actorCaps: [], reason: 'a control failed', source_ref: `message:${m}`, t: t + 2 })).report;
      expect(r.recipients).toContain(B_OWNER);
      expect(r.notified).toContain(B_OWNER);
      expect(await urgentTo(sql, B_OWNER, B)).toBe(before + 1);
    } finally {
      await sql`DELETE FROM agents WHERE agent_id = ${URGENT_SENDER}`;
    }
  }, 30_000);
});
