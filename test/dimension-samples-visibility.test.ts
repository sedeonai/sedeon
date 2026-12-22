// A candidate dimension's samples are belief text, so they pass the reader's read gate: a member from a source the reader was not granted,
// a confidential member and another organization's member are not shown, and the next readable members fill the three samples.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { seedOrg, insertFact, startTestServer } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('dimension samples follow the read gate', () => {
  test('a member sees only readable samples · the grade adds the confidential one · another organization\'s member is never a sample', async () => {
    const sql = await openTestDb();
    const ORG = `org:dsv-${Date.now()}`, ORG2 = `org:dsv2-${Date.now()}`;
    const H = 'agent:dsv-holder', READER = 'agent:dsv-reader', CLEARED = 'agent:dsv-cleared', OUT = 'agent:dsv-out';
    await seedOrg(sql, ORG, [H, READER, CLEARED]);
    await seedOrg(sql, ORG2, [OUT]);
    const P = await insertFact(sql, { org_id: ORG, topic: 'dsv premise' });
    const restricted = await believe(sql, { user_id: ORG, org_id: ORG, holder: H, parent_id: P, content: 'DSVSOURCE from a restricted document', confidence: 0.8, source_resources: ['docs:file:dsv-restricted'] });
    const conf = await believe(sql, { user_id: ORG, org_id: ORG, holder: 'agent:dsv-h2', parent_id: P, content: 'DSVCONF a confidential observation', confidence: 0.8, meta: { confidential: true } });
    const other = await believe(sql, { user_id: ORG2, org_id: ORG2, holder: OUT, parent_id: await insertFact(sql, { org_id: ORG2, topic: 'dsv other premise' }), content: 'DSVOTHER another organization', confidence: 0.8 });
    const open: string[] = [];
    for (let i = 0; i < 4; i++) open.push(await believe(sql, { user_id: ORG, org_id: ORG, holder: `agent:dsv-o${i}`, parent_id: P, content: `DSVOPEN readable observation ${i}`, confidence: 0.8 }));
    const t = now();
    await sql`
      INSERT INTO candidate_dimensions (id, org_id, source, status, label, member_ids, independent_actors, warrant, warrant_weighted, parents, size, created_at, updated_at)
      VALUES (${ulid()}, ${ORG}, 'emergent', 'awaiting_veto', NULL, ${sql.json([restricted, conf, other, ...open])}, 5, 'direct_observation', 5, ${sql.json([P])}, 7, ${t}, ${t})`;

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const samplesFor = async (sub: string, caps: string[]) => {
        const token = (await issueToken(sql, { sub, caps, org: ORG, privateKey })).token;
        const r = await fetch(`${base}/api/dimensions?status=awaiting_veto`, { headers: { authorization: `Bearer ${token}` } });
        expect(r.status).toBe(200);
        const text = await r.text();
        return { text, samples: (JSON.parse(text) as { rows: Array<{ samples: string[] }> }).rows[0]!.samples };
      };
      const reader = await samplesFor(READER, ['messages:read']);
      expect(reader.samples).toEqual(['DSVOPEN readable observation 0', 'DSVOPEN readable observation 1', 'DSVOPEN readable observation 2']);
      for (const mark of ['DSVSOURCE', 'DSVCONF', 'DSVOTHER']) expect(reader.text.includes(mark), mark).toBe(false);
      const cleared = await samplesFor(CLEARED, ['memory:read', 'governance:confidential']);
      expect(cleared.samples).toEqual(['DSVCONF a confidential observation', 'DSVOPEN readable observation 0', 'DSVOPEN readable observation 1']);
      expect(cleared.text.includes('DSVSOURCE') || cleared.text.includes('DSVOTHER')).toBe(false);
      // with belief read permission turned off the gate no longer stops another organization's belief — the organization boundary still does
      process.env['SEDEON_BELIEF_PERMS'] = 'off';
      try {
        const loose = await samplesFor(CLEARED, ['memory:read', 'governance:confidential']);
        expect(loose.text.includes('DSVOTHER')).toBe(false);
      } finally { delete process.env['SEDEON_BELIEF_PERMS']; }
    } finally {
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
