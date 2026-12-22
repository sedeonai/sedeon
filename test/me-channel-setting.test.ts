// A personal Slack webhook or e-mail address receives the bodies of the person's messages, so setting one is reading by another road. It takes a
// token that may read messages, from the person's own sign-in: not a token an MCP client connection holds, and not a resident's (a resident has
// no personal channel). Each change is in the audit log, without the secret part of the webhook or the whole address.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:mcs';
const PERSON = 'user:mcs-person', ROSTER_ONLY = 'user:mcs-roster-only', RESIDENT = 'agent:mcs-resident';
const HOOK = 'https://hooks.slack.com/services/TMCS0001/BMCS0001/mcs-secret-part';

async function member(sql: DB, id: string, kind: 'human' | 'service' | null): Promise<void> {
  const t = now();
  if (kind) {
    await sql`
      INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at)
      VALUES (${id}, ${kind}, 'active', ${ORG}, ${t}, ${t})
      ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, status = 'active'`;
  }
  await addOrgMember(sql, ORG, id);
}

describe('setting a personal channel', () => {
  test('who may set one, and what the audit log keeps', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, ORG, ORG);
    await member(sql, PERSON, 'human');
    await member(sql, ROSTER_ONLY, null);
    await member(sql, RESIDENT, 'service');
    const kp = await generateTestKeyPair();
    const t = now();
    const GRANT = 'grant-mcs-1';
    await sql`
      INSERT INTO oauth_grants (id, client_id, subject, org_id, approver, caps, created_at, last_used_at, expires_at)
      VALUES (${GRANT}, 'client-mcs', ${PERSON}, ${ORG}, ${PERSON}, ${['messages:read', 'messages:send']}, ${t}, ${t}, ${t + 3_600_000})`;
    const tok = async (sub: string, caps: string[], extra: { grant?: string } = {}) =>
      (await issueToken(sql, { sub, caps, org: ORG, privateKey: kp.privateKey, aud: 'rest', ...extra })).token;
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey: kp.publicKey, port: 0, kek: null });
    const base = `http://127.0.0.1:${handle.server.port}`;
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const r = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, text: await r.text() };
    };
    const audits = async () => [...await sql<Array<{ actor: string; target_kind: string; target_id: string; meta_json: Record<string, unknown> }>>`
      SELECT actor, target_kind, target_id, meta_json FROM audit_log WHERE target_kind = 'personal_channel' ORDER BY ts, id`];
    try {
      const full = await tok(PERSON, ['messages:read', 'messages:send']);
      const sendOnly = await tok(PERSON, ['messages:send']);
      const viaClient = await tok(PERSON, ['messages:read', 'messages:send'], { grant: GRANT });
      const resident = await tok(RESIDENT, ['messages:read', 'messages:send']);
      const rosterOnly = await tok(ROSTER_ONLY, ['messages:read', 'messages:send']);

      for (const [path, body] of [['/api/me/slack', { webhook_url: HOOK }], ['/api/me/email', { email: 'person@mcs.example.test' }]] as const) {
        const so = await call(sendOnly, 'PUT', path, body);
        expect(so.status, `${path} send-only`).toBe(403);
        expect(so.text).toContain('messages:read');
        const vc = await call(viaClient, 'PUT', path, body);
        expect(vc.status, `${path} MCP client`).toBe(403);
        expect(vc.text).toContain('MCP client');
        const rs = await call(resident, 'PUT', path, body);
        expect(rs.status, `${path} resident`).toBe(403);
        expect(rs.text).toContain('personal channel');
      }
      expect((await sql`SELECT 1 FROM slack_hooks`).length).toBe(0);
      expect((await sql`SELECT 1 FROM agent_emails`).length).toBe(0);
      expect(await audits()).toEqual([]);

      expect((await call(full, 'PUT', '/api/me/slack', { webhook_url: HOOK })).status).toBe(200);
      expect((await call(full, 'PUT', '/api/me/email', { email: 'person@mcs.example.test' })).status).toBe(200);
      expect((await call(rosterOnly, 'PUT', '/api/me/email', { email: 'roster@mcs.example.test' })).status).toBe(200);
      expect((await call(full, 'DELETE', '/api/me/slack')).status).toBe(200);
      expect((await call(full, 'DELETE', '/api/me/email')).status).toBe(200);

      const rows = await audits();
      expect(rows.map(r => [r.actor, r.target_id, r.meta_json['channel'], r.meta_json['action']])).toEqual([
        [PERSON, PERSON, 'slack_webhook', 'set'],
        [PERSON, PERSON, 'email', 'set'],
        [ROSTER_ONLY, ROSTER_ONLY, 'email', 'set'],
        [PERSON, PERSON, 'slack_webhook', 'removed'],
        [PERSON, PERSON, 'email', 'removed'],
      ]);
      expect(rows[0]!.meta_json['workspace']).toBe('TMCS0001');
      expect(rows[1]!.meta_json['domain']).toBe('mcs.example.test');
      const dump = JSON.stringify(rows);
      expect(dump).not.toContain('mcs-secret-part');
      expect(dump).not.toContain('person@');
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  }, 30_000);
});
