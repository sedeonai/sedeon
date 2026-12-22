import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { reportGap, triageGap, resolveGap, verifyGap } from '../src/platform-gaps.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

async function resolvedGap(sql: DB, org: string, opts: { filer?: string; triager?: string; resolver?: string } = {}): Promise<string> {
  const r = await reportGap(sql, { org_id: org, filed_by: opts.filer ?? 'agent:f', blocked_capability: `막힌 일 ${Math.random()}`, missing_kind: 'tool',
    missing: '새 도구', evidence: '도구 검색 0건', tried: '없음', blocks: 'O1' }) as { gap?: { id: string }; id?: string };
  const id = (r.gap?.id ?? r.id)!;
  await triageGap(sql, { gap_id: id, actor: opts.triager ?? 'user:op1', classification: 'platform_gap', disposition: 'accepted', note: '만든다' });
  await resolveGap(sql, { gap_id: id, actor: opts.resolver ?? 'user:op2', note: '추가함' });
  return id;
}

describe('verifyGap — principal · operations axis · audit trail', () => {
  test('the classifier, the resolver, admin:write and admin:* are refused (with a reason) · an organization resident without the claim capability is allowed · the original submitter who was blocked is allowed too', async () => {
    const sql = await openTestDb();
    const ORG = 'org:gv-1';
    const id = await resolvedGap(sql, ORG, { triager: 'agent:t', resolver: 'agent:r' });
    const v = (agent_id: string, caps: string[]) => verifyGap(sql, { gap_id: id, org_id: ORG, agent_id, caps, outcome: 'verified', note: '원래 일을 다시 해 봤고 된다' });
    await expect(v('agent:t', [])).rejects.toThrow(/you triaged this gap — someone else must verify it/);
    await expect(v('agent:r', [])).rejects.toThrow(/you resolved this gap — someone else must verify it/);
    await expect(v('agent:x', ['memory:read', 'admin:write'])).rejects.toThrow(/operator-axis token \(admin:write\)/);
    await expect(v('agent:x', ['admin:*'])).rejects.toThrow(/operator-axis token \(admin:\*\)/);
    expect((await v('agent:chair', ['memory:read'])).stage).toBe('verified');
    const id2 = await resolvedGap(sql, ORG, { filer: 'agent:f2' });
    expect((await verifyGap(sql, { gap_id: id2, org_id: ORG, agent_id: 'agent:f2', caps: ['task:claim'], outcome: 'verified', note: '된다' })).stage).toBe('verified');
  });

  test('even after a reopen and a reclassify/resolve by another hand overwrites the field, the classifier of the earlier cycle cannot verify (audit trail)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:gv-2';
    const id = await resolvedGap(sql, ORG, { triager: 'agent:t1', resolver: 'agent:r1' });
    await verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:f', caps: [], outcome: 'reopened', note: '여전히 막힌다 — 재현' });
    await triageGap(sql, { gap_id: id, actor: 'agent:t2', classification: 'platform_gap', disposition: 'accepted', note: '다시 고친다' });
    await resolveGap(sql, { gap_id: id, actor: 'agent:t2', note: '다시 고침' });
    const [cols] = await sql<Array<{ triaged_by: string; resolved_by: string }>>`SELECT triaged_by, resolved_by FROM platform_gaps WHERE id = ${id}`;
    expect([cols!.triaged_by, cols!.resolved_by]).toEqual(['agent:t2', 'agent:t2']);
    await expect(verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:t1', caps: [], outcome: 'verified', note: '된다' })).rejects.toThrow(/you triaged this gap/);
    await expect(verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:r1', caps: [], outcome: 'verified', note: '된다' })).rejects.toThrow(/you resolved this gap/);
  });
});

describe('surface — direct MCP requires an org claim · REST passes the caps', () => {
  test('a direct token without org is refused · an admin:write token over REST is refused · an organization resident verifies through MCP', async () => {
    const sql = await openTestDb();
    const ORG = `org:gv3-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:s', 'agent:ops']);
    const id = await resolvedGap(sql, ORG);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const clients: Client[] = [];
    try {
      const opsTok = (await issueToken(sql, { sub: 'agent:ops', caps: ['admin:write', 'memory:read'], org: ORG, privateKey })).token;
      const rest = await fetch(`${base}/api/platform/gaps/${id}/verify`, { method: 'POST', headers: { authorization: `Bearer ${opsTok}`, 'content-type': 'application/json' }, body: JSON.stringify({ outcome: 'verified', note: '된다' }) });
      expect(rest.status).toBe(400);
      expect(((await rest.json()) as { error: string }).error).toContain('operator-axis token (admin:write)');
      const mk = async (token: string, userId: string) => {
        const server = await buildMcpServer({ sql, apiToken: token, userId, publicKey });
        const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
        const c = new Client({ name: 'gv', version: '0' }); await c.connect(ct); clients.push(c); return c;
      };
      // A direct session needs the token's organization — none is substituted from a userId, an env setting or anything else.
      const noOrg = (await issueToken(sql, { sub: 'agent:s', caps: ['memory:read'], privateKey })).token;
      await expect(mk(noOrg, ORG)).rejects.toThrow('names no organization');
      const resident = (await issueToken(sql, { sub: 'agent:s', caps: ['memory:read'], org: ORG, privateKey })).token;
      const r2 = await (await mk(resident, ORG)).callTool({ name: 'platform.verify_gap', arguments: { gap_id: id, outcome: 'verified', note: '원래 일을 해 봤고 된다' } }) as { content: Array<{ text: string }>; isError?: boolean };
      expect(r2.isError, r2.content[0]!.text).toBeFalsy();
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
