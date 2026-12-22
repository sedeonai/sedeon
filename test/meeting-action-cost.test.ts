import { test, expect, describe, afterAll, afterEach, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { injectBudget, getObjectiveCost, getBalance } from '../src/budget.ts';
import { createTransaction, invokeTransaction } from '../src/transactions.ts';
import { createMeeting, adjournMeeting, closeMeeting } from '../src/meetings.ts';
import { setGithubHttp, setCredentialProvider, type CredentialProvider } from '../src/adapters/github.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
afterEach(() => { setGithubHttp(null); setCredentialProvider(null); });
beforeEach(async () => { await openTestDb(); });

const tokenProvider = (tok: string | null): CredentialProvider => ({ async getToken() { return tok; } });
function mockGithub() {
  setGithubHttp(async (url, init) => {
    if ((init.method ?? 'GET') === 'POST' && url.endsWith('/issues')) {
      return { status: 201, json: async () => ({ number: 7, node_id: 'I_node7', state: 'open' }) };
    }
    return { status: 404, json: async () => ({}) };
  });
}

async function ownedObj(sql: never, org: string, ref: string): Promise<{ obj: string; node: string }> {
  await seedOrg(sql, org, ['a']);
  const node = await createOrgNode(sql, { trust_domain_id: org, label: 'Team' });
  await injectBudget(sql, node, 'provider_tokens', 10_000_000);
  await injectBudget(sql, node, 'human_minutes', 10_000_000);
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return { obj, node };
}

describe('meeting/action finishExecution wiring', () => {
  test('action invoke → execution cost, counted in ROI (getObjectiveCost)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:act-cost';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub();
    const id = await createTransaction(sql, {
      org_id: ORG, adapter: 'github', action_kind: 'create_issue',
      params: { owner: 'o', repo: 'r', title: 'bug', body: 'd' }, expected: { field: 'state', equals: 'open' },
      objective_id: obj, execution_purpose: 'OBJECTIVE',
    });
    const a = await invokeTransaction(sql, id, { ts: 1000, resources: [{ currency: 'provider_tokens', amount: 500 }], contributor: 'a' });
    expect(a.status).toBe('verifying');

    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 500 });
    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(500);
  });

  test('meeting adjourn → coordination cost, counted in budget but excluded from ROI (getObjectiveCost)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtg-cost';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'sync', kind: 'decision', convener: 'a',
      primary_objective_id: obj, execution_purpose: 'OBJECTIVE',
    });
    const ok = await adjournMeeting(sql, mid, { resources: [{ currency: 'human_minutes', amount: 45 }], contributor: 'a' });
    expect(ok).toBe(true);

    // coordination category → excluded from getObjectiveCost (execution-only).
    expect(await getObjectiveCost(sql, obj)).toEqual({});
    expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(45);
  });

  test('adjourn without resources → charge 0 (backward compatible)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtg-none';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: 'a', primary_objective_id: obj });
    expect(await adjournMeeting(sql, mid)).toBe(true);
    expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(0);
  });

  test('meeting close → coordination cost charged (symmetric to adjourn; the dominant closing path)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtg-close';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'decide', kind: 'decision', convener: 'a',
      primary_objective_id: obj, execution_purpose: 'OBJECTIVE',
    });
    const ok = await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: 'a', resources: [{ currency: 'human_minutes', amount: 30 }], contributor: 'a' });
    expect(ok).toBe(true);
    expect(await getObjectiveCost(sql, obj)).toEqual({});
    expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(30);
  });

  test('action_item completion → execution cost (counted in ROI), charged to the objective owner', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ai-cost';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const { createActionItem, completeActionItem } = await import('../src/actions.ts');
    const aid = await createActionItem(sql, { org_id: ORG, description: 'do X', owner: 'a', objective_id: obj, execution_purpose: 'OBJECTIVE', actor: 'a' });
    const ok = await completeActionItem(sql, aid, { actor: 'a', resources: [{ currency: 'provider_tokens', amount: 700 }], contributor: 'a' });
    expect(ok).toBe(true);
    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 700 });
    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(700);
  });

  test('action_item bad currency → throws before the state transition (can be re-reported)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ai-badcur';
    const { obj } = await ownedObj(sql as never, ORG, 'O1');
    const { createActionItem, completeActionItem, getActionItem } = await import('../src/actions.ts');
    const aid = await createActionItem(sql, { org_id: ORG, description: 'do Y', owner: 'a', objective_id: obj, execution_purpose: 'OBJECTIVE', actor: 'a' });
    await expect(completeActionItem(sql, aid, { actor: 'a', resources: [{ currency: 'human_hours', amount: 1 }] })).rejects.toThrow(/human_hours/);
    expect((await getActionItem(sql, aid))?.status).not.toBe('done');
  });

  test('meeting close without resources (sweep auto-close) → charge 0 (backward compatible)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtg-close-none';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: 'a', primary_objective_id: obj });
    expect(await closeMeeting(sql, { meeting_id: mid, outcome: 'findings_captured', actor: 'system:meeting-sweep' })).toBe(true);
    expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(0);
  });
});
