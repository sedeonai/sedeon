import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { recall } from '../../src/memory.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:minority';

describe('epistemic: minority survival', () => {
  test('a majority belief does not invalidate a minority belief (overlay is kept per holder)', async () => {
    const sql = await openTestDb();
    const majority = Array.from({ length: 9 }, (_, i) => `agent:maj${i}`);
    await seedOrg(sql, ORG, [...majority.map(h => h.replace('agent:', '')), 'dissenter']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'database engine choice' });

    for (const h of majority) {
      await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: h, topic: 'database engine choice use postgres' });
    }
    const minority = await insertBelief(sql, {
      org_id: ORG, parent_id: parent, holder: 'agent:dissenter',
      topic: 'database engine choice use sqlite instead',
    });

    const aliveRows = await sql<Array<{ alive: string }>>`
      SELECT (invalid_at IS NULL)::text AS alive FROM memories WHERE id = ${minority}
    `;
    expect(aliveRows[0]!.alive).toBe('true');

    const cntRows = await sql<Array<{ cnt: string }>>`
      SELECT COUNT(*)::text AS cnt FROM memories
       WHERE parent_id = ${parent} AND kind = 'belief' AND invalid_at IS NULL
    `;
    expect(Number(cntRows[0]!.cnt)).toBe(10);

    const res = await recall(sql, {
      user_id: ORG, org_id: ORG, query: 'database engine choice sqlite',
      include_beliefs: true, limit: 20,
    });
    expect(res.some(r => r.id === minority)).toBe(true);
  });
});
