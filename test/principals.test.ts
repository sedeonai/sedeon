import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  registerAgent, getAgent, bindIdentity, ratifyIdentityBinding, revokeIdentity,
  resolveVendorSubject, makeBindingIdentityMap,
} from '../src/principals.ts';
import { queryAudit } from '../src/perms.ts';
import { seedOrg, startTestServer, makeKeys, mintToken } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:principals';

describe('Agent Registry + Identity Binding', () => {
  beforeEach(async () => { await openTestDb(); });

  test('registerAgent — registers the agent as first-class (kind/owner), idempotent', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:research-bot', kind: 'service', owner: 'user:owner', purpose: 'research', org_id: ORG });
    const a = await getAgent(sql, 'agent:research-bot');
    expect(a?.kind).toBe('service');
    expect(a?.owner).toBe('user:owner');
    await registerAgent(sql, { agent_id: 'agent:research-bot', kind: 'service', display_name: 'Research Bot' });
    expect((await getAgent(sql, 'agent:research-bot'))?.display_name).toBe('Research Bot');
  });

  test('bindIdentity — active binding + resolve + audit IDENTITY_BOUND', async () => {
    const sql = await openTestDb();
    const r = await bindIdentity(sql, { agent_id: 'agent:bot', provider: 'google', subject: 'bot@x.iam.gserviceaccount.com', bound_by: 'user:owner', org_id: ORG });
    expect(r.status).toBe('active');
    expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBe('bot@x.iam.gserviceaccount.com');
    const aud = (await queryAudit(sql, { op: 'IDENTITY_BOUND' })).filter(a => a.target_id === r.id);
    expect(aud.length).toBe(1);
  });

  test('re-bind — revokes the existing active binding and moves to the new subject (a single valid binding)', async () => {
    const sql = await openTestDb();
    await bindIdentity(sql, { agent_id: 'agent:bot', provider: 'google', subject: 'old@x.gserviceaccount.com' });
    await bindIdentity(sql, { agent_id: 'agent:bot', provider: 'google', subject: 'new@x.gserviceaccount.com' });
    expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBe('new@x.gserviceaccount.com');
    const active = await sql`SELECT COUNT(*)::int c FROM identity_bindings WHERE agent_id='agent:bot' AND provider='google' AND status='active'`;
    expect((active[0] as { c: number }).c).toBe(1);
  });

  test('revokeIdentity — no longer resolves + audit IDENTITY_REVOKED', async () => {
    const sql = await openTestDb();
    await bindIdentity(sql, { agent_id: 'agent:bot', provider: 'google', subject: 'bot@x.gserviceaccount.com' });
    const n = await revokeIdentity(sql, { agent_id: 'agent:bot', provider: 'google', actor: 'user:owner' });
    expect(n).toBe(1);
    expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBeNull();
    expect((await queryAudit(sql, { op: 'IDENTITY_REVOKED' })).length).toBe(1);
  });

  test('review gate on → proposed (does not resolve) → ratify → active', async () => {
    const sql = await openTestDb();
    const prev = process.env['SEDEON_IDENTITY_REVIEW'];
    process.env['SEDEON_IDENTITY_REVIEW'] = 'on';
    try {
      const r = await bindIdentity(sql, { agent_id: 'agent:bot', provider: 'google', subject: 'bot@x.gserviceaccount.com' });
      expect(r.status).toBe('proposed');
      expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBeNull();
      expect(await ratifyIdentityBinding(sql, r.id, { actor: 'user:owner' })).toBe(true);
      expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBe('bot@x.gserviceaccount.com');
    } finally {
      if (prev === undefined) delete process.env['SEDEON_IDENTITY_REVIEW']; else process.env['SEDEON_IDENTITY_REVIEW'] = prev;
    }
  });

  test('B5: bindings of one key made at once leave one valid binding', async () => {
    const sql = await openTestDb();
    await Promise.all(['a', 'b', 'c', 'd'].map(s =>
      bindIdentity(sql, { agent_id: 'agent:bot', provider: 'google', subject: `${s}@x.gserviceaccount.com` })));
    const active = await sql`SELECT COUNT(*)::int c FROM identity_bindings WHERE agent_id='agent:bot' AND provider='google' AND status='active'`;
    expect((active[0] as { c: number }).c).toBe(1);
  });

  test('F1: the proposer of a binding cannot ratify it — the row stays proposed, another holder ratifies', async () => {
    const sql = await openTestDb();
    const prev = process.env['SEDEON_IDENTITY_REVIEW'];
    process.env['SEDEON_IDENTITY_REVIEW'] = 'on';
    try {
      const r = await bindIdentity(sql, { agent_id: 'agent:bot', provider: 'google', subject: 'bot@x.gserviceaccount.com', bound_by: 'user:ann' });
      expect(await ratifyIdentityBinding(sql, r.id, { actor: 'user:ann' })).toBe(false);
      expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBeNull();
      expect(await ratifyIdentityBinding(sql, r.id, { actor: 'user:ben' })).toBe(true);
      expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBe('bot@x.gserviceaccount.com');
    } finally {
      if (prev === undefined) delete process.env['SEDEON_IDENTITY_REVIEW']; else process.env['SEDEON_IDENTITY_REVIEW'] = prev;
    }
  });

  test('F1-REST: ratifying your own proposal is 403 with the reason', async () => {
    const sql = await openTestDb();
    const O = 'org:pr-ratify';
    await seedOrg(sql, O, ['agent:bot', 'user:ann', 'user:ben']);
    await registerAgent(sql, { agent_id: 'agent:bot', kind: 'service', org_id: O });
    const prev = process.env['SEDEON_IDENTITY_REVIEW'], prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_IDENTITY_REVIEW'] = 'on';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const keys = await makeKeys();
    const { handle, base } = await startTestServer(sql, keys.publicKey);
    try {
      const ann = await mintToken(sql, keys, { sub: 'user:ann', org: O, caps: ['identity:bind'] });
      const ben = await mintToken(sql, keys, { sub: 'user:ben', org: O, caps: ['identity:bind'] });
      const call = (tok: string, path: string, body?: unknown) => fetch(base + path, {
        method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const made = await (await call(ann, '/api/service-agents/agent:bot/bindings', { provider: 'google', subject: 'bot@x.gserviceaccount.com' })).json() as { id: string; status: string };
      expect(made.status).toBe('proposed');
      const self = await call(ann, `/api/service-agents/agent:bot/bindings/${made.id}/ratify`);
      expect(self.status).toBe(403);
      expect(await self.text()).toContain('cannot ratify');
      expect((await call(ben, `/api/service-agents/agent:bot/bindings/${made.id}/ratify`)).status).toBe(200);
      expect(await resolveVendorSubject(sql, 'agent:bot', 'google')).toBe('bot@x.gserviceaccount.com');
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_IDENTITY_REVIEW']; else process.env['SEDEON_IDENTITY_REVIEW'] = prev;
      if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
    }
  });

  test('makeBindingIdentityMap — every subject resolves through a binding, an email-shaped id included', async () => {
    const sql = await openTestDb();
    await bindIdentity(sql, { agent_id: 'agent:alice', provider: 'google', subject: 'alice@company.com' });
    await registerAgent(sql, { agent_id: 'ceo@company.com', kind: 'service', org_id: ORG });
    const idmap = makeBindingIdentityMap(sql, 'google');
    expect(await idmap('agent:alice')).toBe('alice@company.com');
    expect(await idmap('agent:unbound')).toBeNull();
    expect(await idmap('direct@x.com')).toBeNull();
    expect(await idmap('ceo@company.com')).toBeNull();
    await bindIdentity(sql, { agent_id: 'direct@x.com', provider: 'google', subject: 'direct@x.com' });
    expect(await idmap('direct@x.com')).toBe('direct@x.com');
  });
});
