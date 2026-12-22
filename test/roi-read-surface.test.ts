import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner, registerMetric, setMetricValue, defineKR, alignObjective } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { injectBudget } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

async function ownedObj(sql: never, org: string, node: string, ref: string): Promise<string> {
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return obj;
}
async function kr(sql: never, org: string, ref: string, metric: string, value: number, target: number) {
  await registerMetric(sql, { org_id: org, name: metric, unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: metric, value });
  await defineKR(sql, { org_id: org, objective_ref: ref, description: `kr ${metric}`, metric, target, baseline: 0, direction: 'increase' });
}

describe('ROI/Contribution read surface (REST)', () => {
  test('GET /roi = reality+cost+roi, GET /contribution = agent share, cap gate, rollup', async () => {
    const sql = await openTestDb();
    const ORG = 'org:roi-surface';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    await seedOrg(sql, ORG, ['a']);
    const { publicKey, privateKey } = await generateTestKeyPair();
    const { base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:a', caps, privateKey, org: ORG })).token;
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'content-type': 'application/json' });
    const reader = await mk(['memory:read']);
    const nocap = await mk(['okr:write']);   // okr:write is not a read-surface capability (memory:read is required)

    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 10_000_000);
    const company = await ownedObj(sql as never, ORG, node, 'COMPANY');
    const team = await ownedObj(sql as never, ORG, node, 'TEAM');
    await alignObjective(sql, team, company);
    await kr(sql as never, ORG, 'COMPANY', 'mc', 40, 100);
    await kr(sql as never, ORG, 'TEAM', 'mt', 80, 100);
    const ct = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'c', objective_id: company, execution_purpose: 'OBJECTIVE' });
    const tt = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 't', objective_id: team, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', ct.id, [{ currency: 'provider_tokens', amount: 200 }], { contributor: 'alice' });
    await finishExecution(sql, 'task', tt.id, [{ currency: 'provider_tokens', amount: 300 }], { contributor: 'bob' });

    expect((await fetch(`${base}/api/objectives/${company}/roi`, { headers: H(nocap) })).status).toBe(403);

    const r1 = await (await fetch(`${base}/api/objectives/${company}/roi`, { headers: H(reader) })).json() as any;
    expect(r1.roi.reality).toBeCloseTo(0.4, 5);
    expect(r1.roi.cost).toEqual({ provider_tokens: 200 });
    expect(r1.roi.roi['provider_tokens']).toBeCloseTo(0.4 / 200, 8);

    const r2 = await (await fetch(`${base}/api/objectives/${company}/roi?rollup=1`, { headers: H(reader) })).json() as any;
    expect(r2.roi.reality).toBeCloseTo(0.6, 5);
    expect(r2.roi.cost).toEqual({ provider_tokens: 500 });

    const co = await (await fetch(`${base}/api/objectives/${company}/contribution?rollup=1`, { headers: H(reader) })).json() as any;
    const byAgent = Object.fromEntries((co.contribution as any[]).map(x => [x.agent_id, x]));
    expect(byAgent['alice'].cost).toEqual({ provider_tokens: 200 });
    expect(byAgent['alice'].share['provider_tokens']).toBeCloseTo(0.4, 5);
    expect(byAgent['bob'].share['provider_tokens']).toBeCloseTo(0.6, 5);
  });
});
