import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { proposeKR } from '../src/okr.ts';
import { submitPlanningReview } from '../src/planning.ts';
import { measure, fits, responseBudget } from '../src/mcp-budget.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type Out = { proposals: Array<{ id: string; review_status: string; reject_reason: string | null; reviews?: Array<{ sections: Array<{ note: string }> }> }>; omitted_closed?: number; more?: string };

describe('planning.list_kr_proposals — size cap', () => {
  test('all proposed (including the oldest) · closed ones: newest 10 plus the number left out · long reasons are truncated with a marker · full · filter · REST unchanged', async () => {
    const sql = await openTestDb();
    const ORG = `org:krp-size-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me', 'agent:steward']);
    const t0 = Date.now() - 100_000;
    // the oldest one is the open proposal — cutting by newest first would drop it.
    const open = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:me', org_id: ORG, objective_ref: 'O1', description: '열린 제안', kr_type: 'aspirational' });
    await sql`UPDATE key_results SET created_at = ${t0} WHERE id = ${open.id}`;
    const longReason = '반려 사유 '.repeat(400);
    const closedIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:me', org_id: ORG, objective_ref: i < 5 ? 'O2' : 'O3', description: `과거 제안 ${i}`, kr_type: 'aspirational' });
      await sql`UPDATE key_results SET review_status = 'rejected', reject_reason = ${longReason}, created_at = ${t0 + 1000 + i} WHERE id = ${kr.id}`;
      await submitPlanningReview(sql, { org_id: ORG, author: 'agent:steward', target_id: kr.id, target_kind: 'kr', severity: 'warn', sections: [{ kind: 'scope', note: '노트 '.repeat(500) }] });
      closedIds.push(kr.id);
    }
    const newestFirst = [...closedIds].reverse();

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: 'agent:me', caps: ['memory:read', 'planning:propose'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      const rest = await (await fetch(`${base}/api/planning/krs/proposals`, { headers: { authorization: `Bearer ${token}` } })).json() as { proposals: unknown[] };
      expect(rest.proposals.length).toBe(16);

      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'krp-size', version: '0' });
        await client.connect(ct); clients.push(client);
        const raw = async (args: Record<string, unknown>) => ((await client.callTool({ name: 'planning.list_kr_proposals', arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text;
        const call = async (args: Record<string, unknown>) => JSON.parse(await raw(args)) as Out;

        const d = await call({});
        expect(d.proposals[0]!.id, label).toBe(open.id);
        expect(d.proposals.slice(1).map(p => p.id), label).toEqual(newestFirst.slice(0, 10));
        expect(d.omitted_closed, label).toBe(5);
        expect(d.more, label).toContain('left out 5 older');
        expect(d.proposals[1]!.reject_reason!.length, label).toBeLessThan(800);
        expect(d.proposals[1]!.reject_reason, label).toContain('chars omitted');                  // says it truncated
        expect((await raw({})).length, label).toBeLessThan(25_000);
        // limit 100 with full is also split into pages by the response budget guard — following the cursors yields all 16 unchanged.
        {
          type R = { content: Array<{ text: string }>; isError?: boolean };
          let r = await client.callTool({ name: 'planning.list_kr_proposals', arguments: { limit: 100, full: true } }) as R;
          expect(r.content[0]!.text, label).toContain('[split into pages] the planning.list_kr_proposals response');
          const all = [...(JSON.parse(r.content[1]!.text) as Out).proposals];
          let pages = 1;
          for (let c = r.content[0]!.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1]; c; c = r.content[0]!.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1]) {
            expect(fits(measure(r), responseBudget()), label).toBe(true);
            r = await client.callTool({ name: 'result.read', arguments: { cursor: c } }) as R;
            all.push(...(JSON.parse(r.content[1]!.text) as Out).proposals);
            pages++;
          }
          expect(pages, label).toBeGreaterThan(1);
          expect(all.map(p => p.id), label).toEqual([open.id, ...newestFirst]);
          expect(all.filter(p => p.reject_reason === longReason).length, label).toBe(15);
        }

        const full = await call({ limit: 2, full: true });
        expect(full.proposals.length, label).toBe(3);
        expect(full.proposals[1]!.reject_reason!.length, label).toBe(longReason.length);
        expect(full.omitted_closed, label).toBe(13);

        expect((await call({ status: 'proposed' })).proposals.map(p => p.id), label).toEqual([open.id]);
        const o2 = await call({ objective_ref: 'O2' });
        expect(o2.proposals.map(p => p.id), label).toEqual(newestFirst.slice(10));
        expect(o2.omitted_closed, label).toBeUndefined();
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
