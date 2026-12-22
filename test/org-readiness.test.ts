import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now, type DB } from '../src/db.ts';
import { orgReadiness, readinessSummary } from '../src/org-readiness.ts';
import { createOrgNode, addNodeMember } from '../src/org-node.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function agent(sql: DB, id: string, org: string, kind: 'human' | 'service', caps: string[] = [], status = 'active'): Promise<void> {
  const t = now();
  await sql`INSERT INTO agents (agent_id, kind, status, org_id, execution_profile, created_at, updated_at)
            VALUES (${id}, ${kind}, ${status}, ${org}, ${sql.json({ caps } as never)}, ${t}, ${t}) ON CONFLICT (agent_id) DO UPDATE SET status = EXCLUDED.status, execution_profile = EXCLUDED.execution_profile`;
}
async function objective(sql: DB, org: string, ref: string, node: string | null): Promise<void> {
  const t = now();
  await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, created_at, updated_at) VALUES (${ulid()}, ${org}, ${ref}, ${`Objective ${ref}`}, 'active', ${t}, ${t})`;
  if (node) await sql`UPDATE objectives SET primary_owner_node_id = ${node} WHERE org_id = ${org} AND objective_ref = ${ref}`;
}
const codes = (r: Awaited<ReturnType<typeof orgReadiness>>) => r.findings.map((f) => f.code).sort();

describe('organization readiness check', () => {
  test('who receives urgent reports · convening authority · human channel', async () => {
    const sql = await openTestDb();
    const ORG = `org:or-${ulid()}`;
    const resident = `agent:or-resident-${ulid().slice(-6)}`, gone = `agent:or-gone-${ulid().slice(-6)}`, human = `user:or-h-${ulid().slice(-6)}`;
    await seedOrg(sql, ORG, [resident, gone]);
    await agent(sql, resident, ORG, 'service', []);
    await agent(sql, gone, ORG, 'service', [], 'suspended');
    const empty = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Empty' });
    const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, empty, gone);                                   // only a suspended member — counted as an empty node
    await objective(sql, ORG, 'O1', null);
    await objective(sql, ORG, 'O2', empty);
    let r = await orgReadiness(sql, ORG);
    expect(codes(r)).toEqual(['no_convene_authority', 'no_human_owner', 'objective_owner_node_empty', 'objective_without_owner_node']);
    expect(r.findings.find((f) => f.code === 'objective_without_owner_node')?.refs).toEqual(['O1']);
    expect(r.findings.find((f) => f.code === 'objective_owner_node_empty')?.refs).toEqual(['O2']);
    expect(r.counts).toEqual({ risk: 2, warning: 2 });
    await addNodeMember(sql, team, resident);
    await sql`UPDATE objectives SET primary_owner_node_id = ${team} WHERE org_id = ${ORG}`;
    await agent(sql, resident, ORG, 'service', ['meeting:convene']);
    await seedOrg(sql, ORG, [human]);
    await agent(sql, human, ORG, 'human');
    r = await orgReadiness(sql, ORG);
    expect(codes(r)).toEqual(['human_recipient_without_channel']);
    expect(r.findings[0]!.refs).toEqual([human]);
    await sql`INSERT INTO agent_emails (agent_id, email, created_at) VALUES (${human}, 'owner@example.com', ${now()})`;
    r = await orgReadiness(sql, ORG);
    expect(r.findings).toEqual([]);
  });

  test('the /health summary carries counts only — no ids', async () => {
    const sql = await openTestDb();
    const ORG = `org:or-${ulid()}`;
    await seedOrg(sql, ORG, []);
    await objective(sql, ORG, 'O1', null);
    const s = await readinessSummary(sql);
    expect(s.orgs).toBeGreaterThan(0);
    expect(s.with_risk).toBeGreaterThan(0);
    expect(JSON.stringify(s)).not.toContain(ORG);
    expect(Object.keys(s).sort()).toEqual(['orgs', 'risks', 'truncated', 'warnings', 'with_risk', 'with_warning']);
  });
});
