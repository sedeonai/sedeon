import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { createOrgNode } from '../src/org-node.ts';
import { setObjective } from '../src/okr.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('Budget governance surface (REST)', () => {
  test('inject/allocate/balance + cap gate + set-primary-owner', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1b';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    await seedOrg(sql, ORG, ['x']);
    const { publicKey, privateKey } = await generateTestKeyPair();
    const { base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'content-type': 'application/json' });
    const writer = await mk(['okr:write']);
    const reader = await mk(['memory:read']);

    const parent = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Company' });
    const child = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research', parent_node_id: parent });

    // memory:read cannot inject — governance needs okr:write.
    expect((await fetch(`${base}/api/budget/inject`, { method: 'POST', headers: H(reader),
      body: JSON.stringify({ org_node_id: parent, currency_type: 'money', amount: 1000 }) })).status).toBe(403);
    expect((await fetch(`${base}/api/budget/inject`, { method: 'POST', headers: H(writer),
      body: JSON.stringify({ org_node_id: parent, currency_type: 'money', amount: 1000 }) })).status).toBe(200);

    const b1 = await (await fetch(`${base}/api/budget/balance?org_node_id=${parent}&currency_type=money`, { headers: H(reader) })).json() as any;
    expect(b1.balance.remaining).toBe(1000);

    expect((await fetch(`${base}/api/budget/allocate`, { method: 'POST', headers: H(writer),
      body: JSON.stringify({ from_node_id: parent, to_node_id: child, currency_type: 'money', amount: 300 }) })).status).toBe(200);
    const pb = await (await fetch(`${base}/api/budget/balance?org_node_id=${parent}&currency_type=money`, { headers: H(reader) })).json() as any;
    const cb = await (await fetch(`${base}/api/budget/balance?org_node_id=${child}&currency_type=money`, { headers: H(reader) })).json() as any;
    expect(pb.balance.remaining).toBe(700);
    expect(cb.balance.remaining).toBe(300);
    expect(pb.balance.remaining + cb.balance.remaining).toBe(1000);

    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });
    expect((await fetch(`${base}/api/org-nodes/set-primary-owner`, { method: 'POST', headers: H(writer),
      body: JSON.stringify({ objective_id: obj, node_id: child }) })).status).toBe(400);
    await fetch(`${base}/api/org-nodes/endorse`, { method: 'POST', headers: H(writer),
      body: JSON.stringify({ node_id: child, objective_id: obj }) });
    expect((await fetch(`${base}/api/org-nodes/set-primary-owner`, { method: 'POST', headers: H(writer),
      body: JSON.stringify({ objective_id: obj, node_id: child }) })).status).toBe(200);

    expect((await fetch(`${base}/api/budget/inject`, { method: 'POST', headers: H(writer),
      body: JSON.stringify({ org_node_id: parent }) })).status).toBe(400);
  });
});
