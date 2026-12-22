import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { promoteToCanon, detectCanonConflicts } from '../../src/org.ts';
import { seedOrg, insertFact, insertBelief } from './_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:bomb';

describe('adversarial: canon conflict bomb', () => {
  test('N holders promote under the same parent → all conflicts detected + ESCALATE accumulates', async () => {
    const sql = await openTestDb();
    const N = 12;
    const holders = Array.from({ length: N }, (_, i) => `agent:rogue${i}`);
    await seedOrg(sql, ORG, holders.map(h => h.replace('agent:', '')));

    const parent = await insertFact(sql, { org_id: ORG, topic: 'tuesday deploy window' });
    const beliefs: string[] = [];
    for (const h of holders) {
      beliefs.push(await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: h, topic: `policy by ${h}` }));
    }

    for (let i = 0; i < N; i++) {
      await promoteToCanon(sql, beliefs[i]!, holders[i]!);
    }

    const cntRows = await sql<Array<{ cnt: string }>>`
      SELECT COUNT(*)::text AS cnt FROM audit_log
       WHERE reason = 'canon_conflict_detected' AND org_id = ${ORG}
    `;
    expect(Number(cntRows[0]!.cnt)).toBe(N - 1);

    const mcntRows = await sql<Array<{ mcnt: string }>>`
      SELECT COUNT(*)::text AS mcnt FROM messages
       WHERE from_agent = 'system' AND speech_act = 'ESCALATE'
         AND subject LIKE 'Canon conflict%'
    `;
    expect(Number(mcntRows[0]!.mcnt)).toBe(N - 1);
  });

  test('conflict candidates at the last promote = all earlier holders', async () => {
    const sql = await openTestDb();
    const N = 5;
    const holders = Array.from({ length: N }, (_, i) => `agent:h${i}`);
    await seedOrg(sql, ORG, holders.map(h => h.replace('agent:', '')));
    const parent = await insertFact(sql, { org_id: ORG, topic: 'oncall rotation rule' });
    const beliefs: string[] = [];
    for (const h of holders) {
      const b = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: h, topic: `rule ${h}` });
      beliefs.push(b);
      await promoteToCanon(sql, b, h);
    }
    const last = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:final', topic: 'final rule' });
    const conflicts = await detectCanonConflicts(sql, last);
    expect(conflicts.length).toBe(N);
  });
});
