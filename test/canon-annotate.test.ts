// A correction note leaves the original text and grade untouched and attaches directly below the original with the speaker as subject — the preamble carries at most 3 per canon.
import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, now, contentHash, type DB } from '../src/db.ts';
import { proposeCanon, adoptCanon, annotateCanon, getCanonBeliefs, getOrgPreamble } from '../src/org.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

async function belief(sql: DB, org: string, text: string): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, compiled_truth,
                                  content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${org}, ${org}, 'agent:chair', 'semantic', 'persona', 'belief', 'agent:chair', ${text}, ${text},
                    ${contentHash(text + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

describe('canon.annotate', () => {
  test('original text unchanged, note directly below the original with the speaker as subject — grade unchanged · preamble carries at most 3', async () => {
    const sql = await openTestDb();
    const ORG = `org:cn-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:chair', 'agent:b2']);
    const adopted = await belief(sql, ORG, 'O2 의 활성 KR 은 KR1·KR2 다');
    await proposeCanon(sql, adopted, 'agent:chair', { falsification_condition: 'KR 목록이 바뀌면' });
    expect((await adoptCanon(sql, adopted, 'agent:b2')).ok).toBe(true);
    const proposal = await belief(sql, ORG, '최소 4회 독립 재현됐다');
    await proposeCanon(sql, proposal, 'agent:chair', { falsification_condition: '재현이 깨지면' });

    await annotateCanon(sql, { org_id: ORG, canon_id: adopted, note: 'KR2 는 retire 됐다 — 지금 활성은 KR1 뿐', annotated_by: 'agent:b2', source_ref: 'msg-1', ts: now() });
    await annotateCanon(sql, { org_id: ORG, canon_id: proposal, note: '"4회"는 과장 — 독립 재현은 2회', annotated_by: 'agent:b2' });
    await expect(annotateCanon(sql, { org_id: ORG, canon_id: adopted, note: '  ', annotated_by: 'agent:b2' })).rejects.toThrow(/note required/);
    await expect(annotateCanon(sql, { org_id: ORG, canon_id: 'nope', note: 'x', annotated_by: 'agent:b2' })).rejects.toThrow(/not_canon/);

    const rows = await getCanonBeliefs(sql, ORG);
    const a = rows.find(r => r.id === adopted)!;
    expect(a.text).toBe('O2 의 활성 KR 은 KR1·KR2 다');
    expect(a.authority_level).toBe('operational');
    expect(a.annotations.map(n => [n.annotated_by, n.source_ref])).toEqual([['agent:b2', 'msg-1']]);

    let pre = await getOrgPreamble(sql, ORG);
    const block = pre.slice(pre.indexOf('O2 의 활성 KR'), pre.indexOf('O2 의 활성 KR') + 400);
    expect(block).toMatch(/↳ agent:b2 notes \(\d{4}-\d{2}-\d{2}\): KR2 는 retire 됐다/);
    expect(pre).toMatch(/agent:chair proposes: "최소 4회 독립 재현됐다"  \(id=[0-9A-Z]+\)\n  ↳ agent:b2 notes .*과장/);

    for (let i = 0; i < 4; i++) await annotateCanon(sql, { org_id: ORG, canon_id: adopted, note: `보충 ${i}`, annotated_by: 'agent:chair', ts: now() + 1000 + i });
    pre = await getOrgPreamble(sql, ORG);
    expect(pre).toContain('보충 3');
    expect(pre).not.toContain('KR2 는 retire');
    expect(pre).toContain('(+2 older notes — canon.get)');
    expect((await getCanonBeliefs(sql, ORG)).find(r => r.id === adopted)!.annotations.length).toBe(5);
  });

  test('surface — only the canon governance capability · admin:* is not enough · two modes · another org\'s canon is 404', async () => {
    const sql = await openTestDb();
    const ORG = `org:cn2-${Date.now()}`, OTHER = `org:cn3-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:chair', 'agent:b1']); await seedOrg(sql, OTHER, ['agent:x']);
    const cid = await belief(sql, ORG, '전제');
    await proposeCanon(sql, cid, 'agent:chair', { falsification_condition: 'f' });
    const foreign = await belief(sql, OTHER, '남의 전제');
    await proposeCanon(sql, foreign, 'agent:x', { falsification_condition: 'f' });
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const gov = (await issueToken(sql, { sub: 'agent:chair', caps: ['canon:propose', 'memory:read'], org: ORG, privateKey })).token;
    const plain = (await issueToken(sql, { sub: 'agent:b1', caps: ['memory:read', 'memory:write'], org: ORG, privateKey })).token;
    const admin = (await issueToken(sql, { sub: 'ops', caps: ['admin:*'], org: ORG, privateKey })).token;
    const post = (tok: string, id: string, body: unknown) => fetch(`${base}/api/canon/${id}/annotations`, { method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const clients: Client[] = [];
    try {
      expect((await post(plain, cid, { note: 'x' })).status).toBe(403);
      expect((await post(admin, cid, { note: 'x' })).status).toBe(403);
      expect((await post(gov, cid, {})).status).toBe(400);
      expect((await post(gov, foreign, { note: 'x' })).status).toBe(404);
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: gov, userId: ORG }], ['direct', { sql, apiToken: gov, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'cn', version: '0' });
        await client.connect(ct); clients.push(client);
        const r = await client.callTool({ name: 'canon.annotate', arguments: { canon_id: cid, note: `정정 ${label}`, source_ref: 'm' } }) as { content: Array<{ text: string }>; isError?: boolean };
        expect(r.isError, `${label}: ${r.content[0]!.text}`).toBeFalsy();
        expect(r.content[0]!.text, label).toContain('original text is unchanged');
        const list = JSON.parse(((await client.callTool({ name: 'canon.list', arguments: {} })) as { content: Array<{ text: string }> }).content[0]!.text) as { rows: Array<{ id: string; notes: number; latest_note?: { head: string } }> };
        const row = list.rows.find(x => x.id === cid)!;
        expect(row.latest_note?.head, label).toBe(`정정 ${label}`);
        const full = JSON.parse(((await client.callTool({ name: 'canon.get', arguments: { id: cid } })) as { content: Array<{ text: string }> }).content[0]!.text) as { notes: Array<{ note: string }> };
        expect(full.notes.map(n => n.note), label).toContain(`정정 ${label}`);
        expect(full.notes.length, label).toBe(row.notes);
      }
      const [au] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM audit_log WHERE target_id = ${cid} AND meta_json->>'canon' = 'annotate' LIMIT 1`;
      expect(au!.org_id).toBe(ORG);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
