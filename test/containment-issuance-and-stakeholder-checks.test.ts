import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember, audit } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { linkIdentity } from '../src/oidc.ts';
import { generateTestKeyPair, issueToken, revokeWithAudit, keyFingerprint } from '../src/auth.ts';
import { checkMemberIssuance, capSourceOf } from '../src/token-policy.ts';
import { suspendAgent, resumeAgent, requestSuspension, dismissSuspensionRequest, listSuspensionRequests } from '../src/agent-suspension.ts'
import { decideIsolation } from '../src/member-isolation.ts';
import { startServer } from '../src/server.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

async function seed(org: string, ids: string[], profiles: Record<string, string[]> = {}): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, org, org);
  for (const id of ids) {
    await registerAgent(sql, {
      agent_id: id, org_id: org, kind: 'service',
      ...(profiles[id] ? { execution_profile: { caps: profiles[id] } } : {}),
    });
  }
  return sql;
}

describe('issuance capabilities — for itself within its current token, for others within the target\'s capability source', () => {
  test('self-issuance can only narrow', async () => {
    const sql = await seed('org:ci1', ['agent:me']);
    const ok = await checkMemberIssuance(sql, { actor: 'agent:me', actorCaps: ['token:write', 'memory:read', 'memory:write'], actorOrg: 'org:ci1', sub: 'agent:me', caps: ['memory:read'], org: 'org:ci1' });
    expect(ok).toEqual({ ok: true, kind: 'self' });
    const up = await checkMemberIssuance(sql, { actor: 'agent:me', actorCaps: ['token:write', 'memory:read'], actorOrg: 'org:ci1', sub: 'agent:me', caps: ['memory:read', 'agent:resume'], org: 'org:ci1' });
    expect(up.ok).toBe(false);
    if (!up.ok) { expect(up.status).toBe(403); expect(up.error).toContain('agent:resume'); }
  });

  test('admin:* does not cover governance capabilities (admin family only)', async () => {
    const sql = await seed('org:ci2', ['agent:adm']);
    const gov = await checkMemberIssuance(sql, { actor: 'agent:adm', actorCaps: ['admin:*'], sub: 'agent:adm', caps: ['agent:suspend'] });
    expect(gov.ok).toBe(false);
    const adm = await checkMemberIssuance(sql, { actor: 'agent:adm', actorCaps: ['admin:*'], sub: 'agent:adm', caps: ['admin:read'] });
    expect(adm).toEqual({ ok: true, kind: 'self' });
  });

  test('issuing to others works only within the target\'s capability source — the issuer need not hold that capability', async () => {
    const sql = await seed('org:ci3', ['agent:sup', 'agent:worker', 'agent:bare'], { 'agent:worker': ['memory:read', 'task:claim'] });
    const none = await checkMemberIssuance(sql, { actor: 'agent:sup', actorCaps: ['token:write'], actorOrg: 'org:ci3', sub: 'agent:bare', caps: ['memory:read'], org: 'org:ci3' });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.status).toBe(409);
    // It works although the issuer has only token:write — a supervisor does not hold the union of its workers' capabilities.
    const within = await checkMemberIssuance(sql, { actor: 'agent:sup', actorCaps: ['token:write'], actorOrg: 'org:ci3', sub: 'agent:worker', caps: ['memory:read', 'task:claim'], org: 'org:ci3' });
    expect(within).toEqual({ ok: true, kind: 'delegate' });
    const beyond = await checkMemberIssuance(sql, { actor: 'agent:sup', actorCaps: ['admin:*', 'token:write'], actorOrg: 'org:ci3', sub: 'agent:worker', caps: ['memory:read', 'agent:resume'], org: 'org:ci3' });
    expect(beyond.ok).toBe(false);
    if (!beyond.ok) expect(beyond.error).toContain('agent:resume');
  });

  test('the caps of a login identity are a source too', async () => {
    const sql = await seed('org:ci4', ['user:h']);
    await linkIdentity(sql, 'h@example.com', 'user:h', ['memory:read', 'agent:suspend'], now(), 'org:ci4');
    const src = await capSourceOf(sql, 'user:h');
    expect(src.from).toEqual(['login']);
    expect(src.caps).toEqual(['agent:suspend', 'memory:read']);
  });

  test('REST — impersonation, self-escalation, out-of-org and post-suspension issuance with a member token are blocked; within the source it works', async () => {
    const sql = await seed('org:ci5', ['agent:m', 'agent:puppet', 'agent:officer'], { 'agent:puppet': ['memory:read'] });
    for (const id of ['agent:m', 'agent:puppet']) await addOrgMember(sql, 'org:ci5', id);
    const { privateKey, privatePem, publicPem } = await generateTestKeyPair();
    const prev = { priv: process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'], pub: process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'], req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 21000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, port, kek: null });
    try {
      const m = await issueToken(sql, { sub: 'agent:m', caps: ['token:write', 'memory:read'], org: 'org:ci5', privateKey });
      const H = { Authorization: `Bearer ${m.token}`, 'Content-Type': 'application/json' };
      const mint = (body: Record<string, unknown>) => fetch(`http://localhost:${port}/api/tokens`, { method: 'POST', headers: H, body: JSON.stringify({ ttl_sec: 600, ...body }) });
      expect((await mint({ sub: 'agent:puppet', caps: ['memory:read', 'agent:resume'], org: 'org:ci5' })).status).toBe(403);
      expect((await mint({ sub: 'agent:m', caps: ['agent:suspend'], org: 'org:ci5' })).status).toBe(403);
      expect((await mint({ sub: 'agent:puppet', caps: ['memory:read'] })).status).toBe(403);
      const good = await mint({ sub: 'agent:puppet', caps: ['memory:read'], org: 'org:ci5' });
      expect(good.status).toBe(200);
      const { jti } = await good.json() as { jti: string };
      const [rec] = await sql<Array<{ actor: string; meta_json: { issuer_kind?: string; key_fp?: string } }>>`
        SELECT actor, meta_json FROM audit_log WHERE op = 'TOKEN_ISSUED' AND target_id = ${jti}`;
      expect(rec!.actor).toBe('agent:m');
      expect(rec!.meta_json.issuer_kind).toBe('member');
      expect(rec!.meta_json.key_fp).toBeTruthy();
      await suspendAgent(sql, { agent_id: 'agent:m', actor: 'agent:officer', reason: '확인 중', org_id: 'org:ci5' });
      const after = await mint({ sub: 'agent:puppet', caps: ['memory:read'], org: 'org:ci5' });
      expect(after.status).toBe(401);
      expect(await after.text()).toMatch(/token rejected: (cutoff|suspended)/);
    } finally {
      await handle.stop();
      for (const [k, v] of [['SEDEON_AUTH_PRIVATE_KEY_PEM', prev.priv], ['SEDEON_AUTH_PUBLIC_KEY_PEM', prev.pub], ['SEDEON_API_REQUIRE_TOKEN', prev.req]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  test('the registration wizard of the admin console declares the capability source before issuing', () => {
    const w = read('web/src/components/OnboardingWizard.tsx');
    const declare = w.indexOf('await declareCapSource(');
    const mint = w.indexOf("'/api/tokens'", declare);
    expect(declare).toBeGreaterThan(0);
    expect(mint).toBeGreaterThan(declare);
  });
});

describe('organization boundary', () => {
  test('cannot suspend or release a target of another organization, and cannot do anything without an org', async () => {
    const sql = await seed('org:cb1a', ['agent:x', 'agent:o']);
    await ensureOrg(sql, 'org:cb1b', 'org:cb1b');
    await registerAgent(sql, { agent_id: 'agent:y', org_id: 'org:cb1b', kind: 'service' });
    await expect(suspendAgent(sql, { agent_id: 'agent:y', actor: 'agent:o', reason: 'r', org_id: 'org:cb1a' })).rejects.toThrow(/does not belong to the organization/);
    await expect(suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: 'r' })).rejects.toThrow(/org required/);
    await expect(resumeAgent(sql, { agent_id: 'agent:y', actor: 'agent:o', reason: 'r', org_id: 'org:cb1a' })).rejects.toThrow(/does not belong to the organization/);
  });

  test('cannot dismiss another organization\'s request, and a suspension does not close another organization\'s request', async () => {
    const sql = await seed('org:cb2a', ['agent:both', 'agent:o', 'agent:r']);
    await addOrgMember(sql, 'org:cb2b', 'agent:both');
    const rb = await requestSuspension(sql, { org_id: 'org:cb2b', agent_id: 'agent:both', requested_by: 'agent:r', reason: '저쪽 조직의 의심' });
    await expect(dismissSuspensionRequest(sql, { request_id: rb.request.id, decided_by: 'agent:o', note: 'n', org_id: 'org:cb2a' }))
      .rejects.toThrow(/belongs to another organization/);
    await suspendAgent(sql, { agent_id: 'agent:both', actor: 'agent:o', reason: '이쪽 판단', org_id: 'org:cb2a', request_id: rb.request.id });
    expect((await listSuspensionRequests(sql, { org_id: 'org:cb2b', state: 'pending' })).map(r => r.id)).toEqual([rb.request.id]);
  });

  test('a member with an organization cannot issue tokens for another organization or tokens without an org', async () => {
    const sql = await seed('org:cb3', ['agent:m', 'agent:w'], { 'agent:w': ['memory:read'] });
    await addOrgMember(sql, 'org:cb3x', 'agent:w');
    for (const org of ['org:cb3x', undefined]) {
      const v = await checkMemberIssuance(sql, { actor: 'agent:m', actorCaps: ['token:write'], actorOrg: 'org:cb3', sub: 'agent:w', caps: ['memory:read'], ...(org ? { org } : {}) });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.error).toContain('organization boundary');
    }
  });
});

describe('a suspended principal cannot suspend, release, dismiss or issue', () => {
  test('a suspended resident cannot release another suspension (two suspended ones used to be able to release each other)', async () => {
    const sql = await seed('org:cs1', ['agent:a', 'agent:b', 'agent:c', 'agent:d']);
    await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:a', reason: 'b 의심', org_id: 'org:cs1' });
    await suspendAgent(sql, { agent_id: 'agent:d', actor: 'agent:c', reason: 'd 의심', org_id: 'org:cs1' });
    await expect(resumeAgent(sql, { agent_id: 'agent:b', actor: 'agent:d', reason: '풀어준다', org_id: 'org:cs1' })).rejects.toThrow(/a suspended actor/);
    await expect(suspendAgent(sql, { agent_id: 'agent:c', actor: 'agent:d', reason: '보복', org_id: 'org:cs1' })).rejects.toThrow(/a suspended actor/);
    const req = await requestSuspension(sql, { org_id: 'org:cs1', agent_id: 'agent:a', requested_by: 'agent:c', reason: 'a 의심' });
    await expect(dismissSuspensionRequest(sql, { request_id: req.request.id, decided_by: 'agent:d', note: '아니다', org_id: 'org:cs1' })).rejects.toThrow(/a suspended actor/);
  });
});

describe('stakeholder separation', () => {
  test('cannot dismiss a request about itself', async () => {
    const sql = await seed('org:ck1', ['agent:x', 'agent:r']);
    const req = await requestSuspension(sql, { org_id: 'org:ck1', agent_id: 'agent:x', requested_by: 'agent:r', reason: 'x 의심' });
    await expect(dismissSuspensionRequest(sql, { request_id: req.request.id, decided_by: 'agent:x', note: '나는 결백', org_id: 'org:ck1' }))
      .rejects.toThrow(/the dismisser is the subject of the request/);
  });

  test('the principal that carried out a suspension cannot release it', async () => {
    const sql = await seed('org:ck2', ['agent:x', 'agent:officer', 'agent:other']);
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:officer', reason: '의심', org_id: 'org:ck2' });
    await expect(resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:officer', reason: '번복', org_id: 'org:ck2' })).rejects.toThrow(/carried out this suspension/);
    await resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:other', reason: '오탐', org_id: 'org:ck2' });
  });

  test('a member who issued a live token to the target cannot release or dismiss — root issuance gives a lineage warning', async () => {
    const sql = await seed('org:ck3', ['agent:x', 'agent:y', 'agent:issuer', 'agent:officer', 'agent:clean']);
    const { privateKey } = await generateTestKeyPair();
    await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: 'org:ck3', privateKey, actor: 'agent:issuer', issuer_kind: 'member' });
    await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: 'org:ck3', privateKey, actor: 'system:operator', issuer_kind: 'operator' });
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:officer', reason: '의심', org_id: 'org:ck3' });
    await expect(resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:issuer', reason: 'r', org_id: 'org:ck3' })).rejects.toThrow(/issued a token to the target/);
    const rec = await resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:clean', reason: '오탐', org_id: 'org:ck3' });
    expect(rec.lineage_warnings.join()).toContain('operator');
    await issueToken(sql, { sub: 'agent:y', caps: ['memory:read'], org: 'org:ck3', privateKey, actor: 'agent:issuer', issuer_kind: 'member' });
    const req = await requestSuspension(sql, { org_id: 'org:ck3', agent_id: 'agent:y', requested_by: 'agent:clean', reason: 'y 의심' });
    await expect(dismissSuspensionRequest(sql, { request_id: req.request.id, decided_by: 'agent:issuer', note: '아니다', org_id: 'org:ck3' }))
      .rejects.toThrow(/issued a token to the target/);
  });

  test('a member who issued to the target after the suspension cannot release even after revoking that token (not only the state at release time is considered)', async () => {
    const sql = await seed('org:ck4', ['agent:z', 'agent:officer', 'agent:late']);
    const { privateKey } = await generateTestKeyPair();
    const t0 = now();
    await suspendAgent(sql, { agent_id: 'agent:z', actor: 'agent:officer', reason: '의심', org_id: 'org:ck4', t: t0 - 10_000 });
    // The rule for a member who issued after the suspension is tested with an issuance record left from before — issuing to a suspended principal is now blocked outright.
    await expect(issueToken(sql, { sub: 'agent:z', caps: ['memory:read'], org: 'org:ck4', privateKey, actor: 'agent:late', issuer_kind: 'member', ts: t0 - 5_000 })).rejects.toThrow(/suspended/);
    await audit(sql, { actor: 'agent:late', op: 'TOKEN_ISSUED', target_kind: 'token', target_id: 'JTI-CK4', org_id: 'org:ck4', ts: t0 - 5_000,
      meta: { sub: 'agent:z', caps: ['memory:read'], exp: Math.floor(t0 / 1000) + 3600, iss: 'sedeon-auth', org: 'org:ck4', issuer_kind: 'member' } });
    await revokeWithAudit(sql, 'JTI-CK4', 'agent:late');
    await expect(resumeAgent(sql, { agent_id: 'agent:z', actor: 'agent:late', reason: 'r', org_id: 'org:ck4', t: t0 })).rejects.toThrow(/issued a token to the target/);
  });

  test('unknown provenance means independence unconfirmed — neither approved nor refused automatically, it is recorded', async () => {
    const sql = await seed('org:ck5', ['agent:x', 'agent:officer', 'agent:clean', 'agent:second']);
    const { privateKey } = await generateTestKeyPair();
    await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: 'org:ck5', privateKey });   // old shape without an issuance path
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:officer', reason: '의심', org_id: 'org:ck5' });
    const rec = await resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:clean', reason: '오탐', org_id: 'org:ck5' });
    expect(rec.independence).toBe('unverified');
    expect(rec.unverified_reasons.join()).toContain('unknown origin');
    expect(rec.unverified_reasons.join()).toContain('cap-source change');
    expect(rec.outcome).toBe('pending_confirmation');
    await decideIsolation(sql, { org_id: 'org:ck5', actor: 'agent:second', actorCaps: ['agent:resume'], id: rec.isolation.id, action: 'confirm' });
    const [a] = await sql<Array<{ meta_json: { independence?: string } }>>`
      SELECT meta_json FROM audit_log WHERE op = 'AGENT_RESUMED' AND target_id = 'agent:x' ORDER BY ts DESC LIMIT 1`;
    expect(a!.meta_json.independence).toBe('unverified');
  });
});

describe('the issuing actor comes from an authenticated source', () => {
  test('CLI token issue records the operator (signing key) as issuer, not the recipient', async () => {
    const sql = await openTestDb();
    const kp = await generateTestKeyPair();
    await ensureOrg(sql, 'org:cr1', 'org:cr1');
    await addOrgMember(sql, 'org:cr1', 'agent:cr1');
    const proc = Bun.spawnSync({
      cmd: ['bun', 'run', 'src/cli.ts', 'token', 'issue', '--sub', 'agent:cr1', '--caps', 'memory:read', '--org', 'org:cr1', '--json'],
      cwd: new URL('../', import.meta.url).pathname,
      env: { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']!, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem },
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const [rec] = await sql<Array<{ actor: string; meta_json: { issuer_kind?: string; key_fp?: string } }>>`
      SELECT actor, meta_json FROM audit_log WHERE op = 'TOKEN_ISSUED' AND meta_json->>'sub' = 'agent:cr1' ORDER BY ts DESC LIMIT 1`;
    expect(rec!.actor).toBe('system:operator');
    expect(rec!.meta_json.issuer_kind).toBe('operator');
    expect(rec!.meta_json.key_fp).toBe(await keyFingerprint(kp.publicKey));
  });

  test('CLI token issue for an organization its subject is not a member of is refused, as POST /api/tokens refuses it — and says how to add it', async () => {
    const sql = await openTestDb();
    const kp = await generateTestKeyPair();
    await ensureOrg(sql, 'org:cr2', 'org:cr2');
    const proc = Bun.spawnSync({
      cmd: ['bun', 'run', 'src/cli.ts', 'token', 'issue', '--sub', 'agent:cr2', '--caps', 'memory:read', '--org', 'org:cr2', '--json'],
      cwd: new URL('../', import.meta.url).pathname,
      env: { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']!, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem },
    });
    expect(proc.exitCode).toBe(2);
    expect(proc.stdout.toString()).toBe('');
    expect(proc.stderr.toString()).toContain("'agent:cr2' is not a member of org 'org:cr2'");
    expect(proc.stderr.toString()).toContain('org member add org:cr2 agent:cr2');
    const issued = await sql`SELECT 1 FROM audit_log WHERE op = 'TOKEN_ISSUED' AND meta_json->>'sub' = 'agent:cr2'`;
    expect(issued.length).toBe(0);
  });

  test('every issuance call in the product passes the issuance path (so a new path cannot be missed)', () => {
    const sites: string[] = [];
    const argObject = (s: string, open: number): string => {
      let depth = 0;
      for (let j = open; j < s.length; j++) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}' && --depth === 0) return s.slice(open, j + 1);
      }
      return s.slice(open);
    };
    for (const f of ['src/cli.ts', 'src/server.ts']) {
      const s = read(f);
      let i = s.indexOf('issueToken(sql, {');
      while (i >= 0) {
        const call = argObject(s, s.indexOf('{', i));
        sites.push(`${f}: ${call.includes('issuer_kind') ? 'ok' : call.slice(0, 120)}`);
        i = s.indexOf('issueToken(sql, {', i + 1);
      }
    }
    expect(sites.length).toBe(5);
    expect(sites.filter(x => !x.endsWith(': ok'))).toEqual([]);
  });
});

describe('direct MCP — the same checks apply on a live resident\'s path', () => {
  async function mcpAs(sql: DB, sub: string, caps: string[], org: string | null, keys: Awaited<ReturnType<typeof generateTestKeyPair>>, userId?: string) {
    const token = (await issueToken(sql, { sub, caps, ...(org ? { org } : {}), privateKey: keys.privateKey })).token;
    const server = await buildMcpServer({ sql, apiToken: token, userId: userId ?? org ?? 'tenant:none', publicKey: keys.publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'c0', version: '0' });
    await client.connect(ct);
    const call = async (name: string, args: Record<string, unknown>) =>
      await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { call, close: () => client.close() };
  }

  test('the suspender cannot release via MCP either, and when another holder releases, independence unconfirmed comes back with it', async () => {
    const sql = await seed('org:cm1', ['agent:x', 'agent:officer', 'agent:reviewer']);
    const keys = await generateTestKeyPair();
    const officer = await mcpAs(sql, 'agent:officer', ['agent:suspend', 'agent:resume'], 'org:cm1', keys);
    const reviewer = await mcpAs(sql, 'agent:reviewer', ['agent:resume'], 'org:cm1', keys);
    try {
      expect((await officer.call('agent.suspend', { agent_id: 'agent:x', reason: '의심' })).isError).toBeFalsy();
      const self = await officer.call('agent.resume', { agent_id: 'agent:x', reason: '번복' });
      expect(self.isError).toBe(true);
      expect(self.content[0]!.text).toContain('carried out this suspension');
      const ok = await reviewer.call('agent.resume', { agent_id: 'agent:x', reason: '오탐' });
      expect(ok.isError).toBeFalsy();
      expect(ok.content[0]!.text).toContain('independence unverified');
    } finally { await officer.close(); await reviewer.close(); }
  }, 30_000);

  test('a token without an org claim cannot suspend via MCP either (the boundary is not drawn by a tenant fallback)', async () => {
    const sql = await seed('org:cm2', ['agent:x']);
    const keys = await generateTestKeyPair();
    // Even with a tenant id equal to the target's organization, a direct session does not start without a signed org claim.
    await expect(mcpAs(sql, 'agent:loner', ['agent:suspend'], null, keys, 'org:cm2')).rejects.toThrow('names no organization');
  }, 30_000);
});
