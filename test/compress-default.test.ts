import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { seedOrg, startTestServer, makeKeys, mintToken } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('memory compression default interval', () => {
  test('no setting → a REST write enqueues a compression job · off → it does not', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cd';
    await seedOrg(sql, ORG, ['agent:cd1']);
    const saved = { tm: process.env['SEDEON_TRIGGER_TURN_MODULO'], tok: process.env['SEDEON_API_REQUIRE_TOKEN'] };
    delete process.env['SEDEON_TRIGGER_TURN_MODULO'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const keys = await makeKeys();
    const { handle, base } = await startTestServer(sql, keys.publicKey);
    try {
      const tok = await mintToken(sql, keys, { sub: 'agent:cd1', org: ORG, caps: ['memory:write', 'memory:read'] });
      const rec = async (session_id: string, content: string): Promise<number> =>
        (await fetch(`${base}/api/memories`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ content, session_id, kind: 'utterance' }) })).status;
      const jobs = async (session_id: string): Promise<number> =>
        Number((await sql<Array<{ n: string }>>`SELECT COUNT(*)::text AS n FROM jobs WHERE kind = 'consolidate_session' AND payload->>'session_id' = ${session_id}`)[0]!.n);
      expect(await rec('cd-s1', 'The customer prefers email over phone for renewals.')).toBe(200);
      expect(await jobs('cd-s1')).toBe(1);
      expect(await rec('cd-s1', 'The renewal date moved to March.')).toBe(200);
      expect(await jobs('cd-s1')).toBe(1);
      process.env['SEDEON_TRIGGER_TURN_MODULO'] = 'off';
      expect(await rec('cd-s2', 'A record with compression switched off.')).toBe(200);
      expect(await jobs('cd-s2')).toBe(0);
    } finally {
      for (const [k, v] of [['SEDEON_TRIGGER_TURN_MODULO', saved.tm], ['SEDEON_API_REQUIRE_TOKEN', saved.tok]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      await handle.stop();
    }
  });
});
