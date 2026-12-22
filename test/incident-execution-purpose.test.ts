import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { attentionMeetingPurpose } from '../src/attention.ts';
import { createOrgNode, endorseObjective, getOrCreateAuthorityRoot } from '../src/org-node.ts';
import { ensureObjective, setPrimaryOwner } from '../src/okr.ts';
import { injectBudget } from '../src/budget.ts';
import { createMeeting, closeMeeting } from '../src/meetings.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('incident execution_purpose tagging', () => {
  test('attentionMeetingPurpose mapping — the three incident kinds = INCIDENT, OFF_TRACK = OBJECTIVE, SOURCE_STALE = MAINTENANCE', () => {
    expect(attentionMeetingPurpose('REALITY_TXN')).toBe('INCIDENT');
    expect(attentionMeetingPurpose('STALE_ACTION')).toBe('INCIDENT');
    expect(attentionMeetingPurpose('WATCHDOG')).toBe('INCIDENT');
    expect(attentionMeetingPurpose('OFF_TRACK')).toBe('OBJECTIVE');
    expect(attentionMeetingPurpose('SOURCE_STALE')).toBe('MAINTENANCE');
    expect(attentionMeetingPurpose('NEW_PROPOSAL')).toBeUndefined();
    expect(attentionMeetingPurpose('BELIEF_CHALLENGE')).toBeUndefined();
  });

  test('incident meeting (execution_purpose=INCIDENT) → close → ledger SPEND entry tagged INCIDENT', async () => {
    const sql = await openTestDb();
    const ORG = 'org:incident-purpose';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Ops' });
    await injectBudget(sql, node, 'human_minutes', 1_000_000);
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'incident', kind: 'decision', convener: 'a', chair: 'a',
      commissioning_node_id: node, execution_purpose: 'INCIDENT',
    });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'findings_captured', actor: 'a', resources: [{ currency: 'human_minutes', amount: 25 }], contributor: 'a' });

    const rows = await sql<Array<{ execution_purpose: string | null; cost_category: string | null; amount: number }>>`
      SELECT e.execution_purpose, e.cost_category, e.amount
        FROM budget_ledger_entries e JOIN budget_accounts ac ON ac.id = e.account_id
       WHERE ac.org_node_id = ${node} AND e.entry_type = 'SPEND'`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.execution_purpose).toBe('INCIDENT');
    expect(rows[0]!.cost_category).toBe('coordination');
    expect(Number(rows[0]!.amount)).toBe(25);
  });

  test('objective meeting (no purpose) → SPEND entry purpose is null (backward compatible)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:incident-none';
    await seedOrg(sql, ORG, ['a']);
    const root = await getOrCreateAuthorityRoot(sql, ORG);
    await injectBudget(sql, root, 'human_minutes', 1_000_000);
    const obj = await ensureObjective(sql, ORG, 'O1');
    await endorseObjective(sql, root, obj);
    await setPrimaryOwner(sql, obj, root);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'o1', kind: 'decision', convener: 'a', chair: 'a', primary_objective_id: obj });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: 'a', resources: [{ currency: 'human_minutes', amount: 10 }], contributor: 'a' });
    const rows = await sql<Array<{ execution_purpose: string | null }>>`
      SELECT e.execution_purpose FROM budget_ledger_entries e JOIN budget_accounts ac ON ac.id = e.account_id
       WHERE ac.org_node_id = ${root} AND e.entry_type = 'SPEND'`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.execution_purpose).toBeNull();
  });
});
