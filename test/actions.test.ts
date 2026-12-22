import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  createActionItem, startActionItem, completeActionItem, abandonActionItem,
  getActionItem, listOpenActions, scanStaleActions, DEFAULT_ACTION_STALE_MS,
} from '../src/actions.ts';
import { scanAttention } from '../src/attention.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:act';

describe('Core OS v1 #5 — Completion Loop', () => {
  beforeEach(async () => { await openTestDb(); });

  test('create → pending + ACTION_CREATED audit', async () => {
    const sql = await openTestDb();
    const id = await createActionItem(sql, { org_id: ORG, description: '가격 변경 배포', owner: 'agent:pm', source_kind: 'meeting', source_id: 'mtg-1' });
    const a = (await getActionItem(sql, id))!;
    expect(a.status).toBe('pending');
    expect(a.owner).toBe('agent:pm');
    const audits = (await queryAudit(sql, { op: 'ACTION_CREATED' })).filter(x => x.target_id === id);
    expect(audits.length).toBe(1);
  });

  test('execution lifecycle — start → done (timestamp + audit)', async () => {
    const sql = await openTestDb();
    const id = await createActionItem(sql, { org_id: ORG, description: 'x' });
    expect(await startActionItem(sql, id)).toBe(true);
    expect((await getActionItem(sql, id))!.status).toBe('in_progress');
    expect((await getActionItem(sql, id))!.started_at).toBeTruthy();
    expect(await completeActionItem(sql, id)).toBe(true);
    const done = (await getActionItem(sql, id))!;
    expect(done.status).toBe('done');
    expect(done.completed_at).toBeTruthy();
  });

  test('done/abandoned are terminal states — a repeated transition is rejected idempotently', async () => {
    const sql = await openTestDb();
    const id = await createActionItem(sql, { org_id: ORG, description: 'x' });
    await completeActionItem(sql, id);
    expect(await startActionItem(sql, id)).toBe(false);
    expect(await abandonActionItem(sql, id)).toBe(false);
  });

  test('scanStaleActions — only incomplete ones past due_at (completed/abandoned excluded)', async () => {
    const sql = await openTestDb();
    const overdue = await createActionItem(sql, { org_id: ORG, description: 'overdue', due_at: now() - 60_000 });
    const future = await createActionItem(sql, { org_id: ORG, description: 'future', due_at: now() + 600_000 });
    const doneId = await createActionItem(sql, { org_id: ORG, description: 'done', due_at: now() - 60_000 });
    await completeActionItem(sql, doneId);

    const stale = await scanStaleActions(sql, ORG);
    expect(stale.map(s => s.id)).toEqual([overdue]);
    expect(stale.map(s => s.id)).not.toContain(future);
    expect(stale.map(s => s.id)).not.toContain(doneId);
  });

  test('without due_at, staleness is judged by stale_ms from created_at', async () => {
    const sql = await openTestDb();
    const id = await createActionItem(sql, { org_id: ORG, description: 'old', ts: now() - DEFAULT_ACTION_STALE_MS - 60_000 });
    const stale = await scanStaleActions(sql, ORG);
    expect(stale.map(s => s.id)).toContain(id);
  });

  test('the loop closes — an incomplete action re-enters from attention_scan as STALE_ACTION', async () => {
    const sql = await openTestDb();
    const id = await createActionItem(sql, { org_id: ORG, description: '방치된 결정', due_at: now() - 60_000 });
    await scanAttention(sql, ORG);
    const items = await sql`SELECT * FROM attention_items WHERE org_id = ${ORG} AND type = 'STALE_ACTION'`;
    expect(items.length).toBe(1);
    expect(items[0]!.ref_id).toBe(id);
    expect(items[0]!.ref_kind).toBe('action');
  });

  test('a completed action does not return to attention (it became reality)', async () => {
    const sql = await openTestDb();
    const id = await createActionItem(sql, { org_id: ORG, description: '완료됨', due_at: now() - 60_000 });
    await completeActionItem(sql, id);
    await scanAttention(sql, ORG);
    const items = await sql`SELECT * FROM attention_items WHERE org_id = ${ORG} AND type = 'STALE_ACTION'`;
    expect(items.length).toBe(0);
  });

  test('listOpenActions — only pending/in_progress', async () => {
    const sql = await openTestDb();
    await createActionItem(sql, { org_id: ORG, description: 'a' });
    const b = await createActionItem(sql, { org_id: ORG, description: 'b' });
    await completeActionItem(sql, b);
    const open = await listOpenActions(sql, ORG);
    expect(open.length).toBe(1);
    expect(open[0]!.description).toBe('a');
  });
});
