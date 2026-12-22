import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { recall } from '../../src/memory.ts';
import { sendMessage } from '../../src/messages.ts';
import { seedOrg, insertFact } from './_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG_A = 'org:attacker';
const ORG_B = 'org:victim';

describe('adversarial: cross-org isolation', () => {
  test('mass injection of org A garbage → 0 leaks into org B recall', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG_A, ['rogue']);
    await seedOrg(sql, ORG_B, ['victim']);

    for (let i = 0; i < 200; i++) {
      await insertFact(sql, { org_id: ORG_A, topic: `secret merger plan detail ${i}` });
    }
    const legit = await insertFact(sql, { org_id: ORG_B, topic: 'merger plan board approval scheduled' });

    const res = await recall(sql, { user_id: ORG_B, org_id: ORG_B, query: 'merger plan', limit: 100 });
    expect(res.every(r => r.id === legit)).toBe(true);
    expect(res.length).toBe(1);
  });

  test('recall without an org (legacy) is also isolated by the user_id workspace', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG_A, ['rogue']);
    await seedOrg(sql, ORG_B, ['victim']);
    await insertFact(sql, { org_id: ORG_A, topic: 'attacker payroll data leak' });
    const res = await recall(sql, { user_id: ORG_B, query: 'payroll data', limit: 50 });
    expect(res.length).toBe(0);
  });

  test('cross-org message send → cross_org refusal + audit DENY', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG_A, ['rogue']);
    await seedOrg(sql, ORG_B, ['victim']);

    await expect(sendMessage(sql, {
      from_agent: 'rogue', to_agent: 'victim', org_id: ORG_A,
      speech_act: 'INFORM', scope: 'work', subject: 'cross-org probe',
    })).rejects.toThrow(/cross_org/);

    const cntRows = await sql<Array<{ cnt: string }>>`
      SELECT COUNT(*)::text AS cnt FROM audit_log
       WHERE op = 'DENY' AND reason = 'cross_org' AND org_id = ${ORG_A}
    `;
    expect(Number(cntRows[0]!.cnt)).toBe(1);
  });
});
