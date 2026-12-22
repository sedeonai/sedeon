import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { grantAgentResource } from '../src/perms.ts';
import {
  listDeclassifyRequests, listDeclassifyRequestsPage, declassifyListView, declassifyListNote,
  parseDeclassifyCursor, encodeDeclassifyCursor, resetCapSightingCache, DECLASSIFY_SCAN_CAP,
} from '../src/declassify-queue.ts';

let sql: DB;
const ORG = 'org:dqw';
const MAKER = 'agent:dqw-maker';
const FIN = 'agent:dqw-fin', MKT = 'agent:dqw-mkt';
const RES_F = 'mock:document:dqw-f', RES_M = 'mock:document:dqw-m';

beforeEach(async () => { sql = await openTestDb(); resetCapSightingCache(); });
afterAll(async () => { await closeTestDb(); });

async function anchor(topic: string): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
              content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${ORG}, ${ORG}, ${MAKER}, 'semantic', 'session', 'fact', ${topic},
                    ${contentHash(topic + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}
async function beliefOn(resource: string, viewers: string[]): Promise<string> {
  const id = await believe(sql, {
    user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: await anchor(`anchor ${resource}`),
    content: `restricted belief on ${resource}`, confidence: 0.9, source_resources: [resource],
  });
  for (const v of viewers) await grantAgentResource(sql, { agent_id: v, resource_id: resource, actor: 'admin' });
  return id;
}
/** Inserts request rows directly (fast even when many). req_key = id — avoids the unique pending index. */
async function req(id: string, belief: string, state: string, created_at: number, requested_by = MAKER): Promise<void> {
  await sql`INSERT INTO declassify_requests (id, org_id, belief_memory_id, to_resources, req_key, requested_by, reason, state, created_at, updated_at)
            VALUES (${id}, ${ORG}, ${belief}, ${sql.json([])}, ${id}, ${requested_by}, 'reason', ${state}, ${created_at}, ${created_at})`;
}
const pad = (i: number) => String(i).padStart(3, '0');

async function seedQueue(): Promise<number> {
  const fin = await beliefOn(RES_F, [FIN]);
  const mkt = await beliefOn(RES_M, [MKT]);
  const t0 = now() - 10_000_000;
  for (let i = 0; i < 40; i++) await req(`F${pad(i)}`, fin, 'pending', t0 + i);
  for (let i = 0; i < 70; i++) await req(`M${pad(i)}`, mkt, 'approved', t0 + 1_000 + i);
  return t0;
}

describe('limit is filled after filtering', () => {
  test('even when 70 decided requests leak in, all 40 old pending requests are visible (array shape too) · queue view = oldest first', async () => {
    await seedQueue();
    expect((await listDeclassifyRequests(sql, { org_id: ORG, viewer: FIN })).length).toBe(40);
    const page = await listDeclassifyRequestsPage(sql, { org_id: ORG, viewer: FIN, state: 'pending', order: 'oldest_first' });
    expect(page.rows.length).toBe(40);
    expect(page.rows[0]!.id).toBe('F000');
    expect(page.window).toEqual({ shown: 40, total: 40, omitted: 0, more: false, limit: 100, order: 'oldest first' });
    expect(page.total_matching).toBe(40);
    expect(page.hidden_by_clearance).toBe(0);
    expect(page.next_cursor).toBeNull();
    expect(declassifyListNote(page, 'pending')).toBe('40 pending declassify requests (all shown · oldest first)');
  });
});

describe('continue by cursor · report the hidden count', () => {
  test('visible requests after 70 requests outside clearance, limit 10 at a time — no gaps or duplicates · the first page reports 70 hidden', async () => {
    const t0 = await seedQueue();
    let page = await listDeclassifyRequestsPage(sql, { org_id: ORG, viewer: FIN, limit: 10 });
    expect(page.rows.map(r => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => `F${pad(39 - i)}`));
    expect(page.hidden_by_clearance).toBe(70);
    expect(page.total_matching).toBe(110);
    expect(page.window).toEqual({ shown: 10, total: null, omitted: null, more: true, limit: 10, order: 'newest first' });
    expect(page.next_cursor).toBe(encodeDeclassifyCursor({ created_at: t0 + 30, id: 'F030' }));
    const note = declassifyListNote(page, null);
    expect(note).toContain('showing 10 declassify requests (all states) (newest first) — more exist');
    expect(note).toContain(`next page: cursor "${page.next_cursor}"`);
    expect(note).toContain('70 more in this range are not shown because you cannot read their original');
    const ids = page.rows.map(r => r.id);
    let pages = 1;
    while (page.next_cursor) {
      page = await listDeclassifyRequestsPage(sql, { org_id: ORG, viewer: FIN, limit: 10, cursor: page.next_cursor });
      ids.push(...page.rows.map(r => r.id));
      pages++;
      expect(page.hidden_by_clearance).toBe(0);
    }
    expect(pages).toBe(4);
    expect(ids).toEqual(Array.from({ length: 40 }, (_, i) => `F${pad(39 - i)}`));
    expect(page.window).toEqual({ shown: 10, total: 10, omitted: 0, more: false, limit: 10, order: 'newest first' });
  });

  test('requesters see their own requests regardless of clearance (not counted as hidden)', async () => {
    const fin = await beliefOn(RES_F, [FIN]);
    const t0 = now() - 1_000_000;
    await req('OWN', fin, 'pending', t0, MKT);          // MKT cannot see RES_F, but it is their own request
    await req('OTHER', fin, 'pending', t0 + 1);
    const page = await listDeclassifyRequestsPage(sql, { org_id: ORG, viewer: MKT });
    expect(page.rows.map(r => r.id)).toEqual(['OWN']);
    expect(page.hidden_by_clearance).toBe(1);
  });

  test('requests at the same time — ordering by id is decided to the end, so there are no gaps or duplicates between pages', async () => {
    const fin = await beliefOn(RES_F, [FIN]);
    const T = now() - 5_000;
    for (const id of ['T3', 'T1', 'T5', 'T2', 'T4']) await req(id, fin, 'pending', T);
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof listDeclassifyRequestsPage>> = await listDeclassifyRequestsPage(sql, { org_id: ORG, limit: 2, ...(cursor ? { cursor } : {}) });
      ids.push(...page.rows.map(r => r.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(ids).toEqual(['T5', 'T4', 'T3', 'T2', 'T1']);
  });
});

describe('without filtering, count · limit · cursor', () => {
  test('operator (no viewer) — counts the remainder · the next page counts again from the cursor', async () => {
    await seedQueue();
    const p1 = await listDeclassifyRequestsPage(sql, { org_id: ORG, limit: 25 });
    expect(p1.rows[0]!.id).toBe('M069');
    expect(p1.window).toEqual({ shown: 25, total: 110, omitted: 85, more: true, limit: 25, order: 'newest first' });
    const p2 = await listDeclassifyRequestsPage(sql, { org_id: ORG, limit: 25, cursor: p1.next_cursor });
    expect(p2.rows[0]!.id).toBe('M044');
    expect(p2.window).toEqual({ shown: 25, total: 85, omitted: 60, more: true, limit: 25, order: 'newest first' });
  });

  test('reports the applied limit · rejects a malformed cursor', async () => {
    await seedQueue();
    expect((await listDeclassifyRequestsPage(sql, { org_id: ORG, limit: 10_000 })).window.limit).toBe(500);
    expect((await listDeclassifyRequestsPage(sql, { org_id: ORG, limit: 0 })).window.limit).toBe(1);
    await expect(listDeclassifyRequestsPage(sql, { org_id: ORG, cursor: 'garbage' })).rejects.toThrow(/invalid cursor/);
    expect(parseDeclassifyCursor('123.ABC')).toEqual({ c: 123, i: 'ABC' });
    expect(parseDeclassifyCursor('nope')).toBeNull();
  });
});

describe('scan limit', () => {
  test('when hidden requests alone exceed the limit, it stops and gives a place to continue — the next page yields the oldest visible request', async () => {
    const fin = await beliefOn(RES_F, [FIN]);
    const mkt = await beliefOn(RES_M, [MKT]);
    const t0 = now() - 10_000_000;
    await req('F-OLD', fin, 'pending', t0);
    await sql`
      INSERT INTO declassify_requests (id, org_id, belief_memory_id, to_resources, req_key, requested_by, reason, state, created_at, updated_at)
      SELECT 'H' || lpad(g::text, 5, '0'), ${ORG}, ${mkt}, '[]'::jsonb, 'H' || g::text, ${MAKER}, 'reason', 'approved',
             ${t0}::bigint + 1000 + g, ${t0}::bigint + 1000 + g
        FROM generate_series(1, ${DECLASSIFY_SCAN_CAP + 50}::int) AS g`;
    const p1 = await listDeclassifyRequestsPage(sql, { org_id: ORG, viewer: FIN, limit: 10 });
    expect(p1.rows).toEqual([]);
    expect(p1.scan_capped).toBe(true);
    expect(p1.hidden_by_clearance).toBe(DECLASSIFY_SCAN_CAP);
    expect(p1.window.more).toBe(true);
    expect(p1.next_cursor).not.toBeNull();
    expect(declassifyListNote(p1, null)).toContain(`scanning stopped after ${DECLASSIFY_SCAN_CAP} requests`);
    const p2 = await listDeclassifyRequestsPage(sql, { org_id: ORG, viewer: FIN, limit: 10, cursor: p1.next_cursor });
    expect(p2.rows.map(r => r.id)).toEqual(['F-OLD']);
    expect(p2.hidden_by_clearance).toBe(50);
    expect(p2.scan_capped).toBe(false);
    expect(p2.window).toEqual({ shown: 1, total: 1, omitted: 0, more: false, limit: 10, order: 'newest first' });
  });
});

describe('surface defaults', () => {
  test('when the viewer can adjudicate: pending · oldest first / otherwise all · newest first / all / an unknown state is rejected', () => {
    expect(declassifyListView({ can_decide: true })).toEqual({ state: 'pending', order: 'oldest_first' });
    expect(declassifyListView({ can_decide: false })).toEqual({ state: null, order: 'newest_first' });
    expect(declassifyListView({ can_decide: true, state: 'all' })).toEqual({ state: null, order: 'newest_first' });
    expect(declassifyListView({ can_decide: true, state: 'rejected' })).toEqual({ state: 'rejected', order: 'newest_first' });
    expect(declassifyListView({ can_decide: false, state: 'pending' })).toEqual({ state: 'pending', order: 'oldest_first' });
    expect(declassifyListView({ can_decide: true, state: 'bogus' })).toEqual({ error: expect.stringContaining("unknown state 'bogus'") as unknown as string });
  });
});
