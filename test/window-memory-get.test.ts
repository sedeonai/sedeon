import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { getMemoryForViewer, formatMemoryGet } from '../src/memory-get.ts';

afterAll(async () => { await closeTestDb(); });

async function member(sql: DB, org: string, ctx: string, o: { text: string; unit: 'passage' | 'fact'; at: number; meta?: Record<string, unknown> }): Promise<string> {
  const id = ulid();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash,
                          source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind, meta_json)
    VALUES (${id}, ${org}, ${org}, 'agent:w', 'episodic', 'session', ${o.text}, ${o.unit === 'passage' ? o.text : null}, ${ctx}, ${contentHash(id)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${o.at}, ${o.at}, ${o.at}, ${o.unit}, 'fact', ${o.meta ? sql.json(o.meta as never) : null})`;
  return id;
}

describe('window of the session label notice', () => {
  test('24 facts + 1 passage (same valid_at) — the passage comes first · "showing 20 of 25"', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmget-${Date.now()}`;
    const ctx = ulid();
    const at = Date.parse('2026-11-01T00:00:00Z');
    for (let i = 0; i < 24; i++) await member(sql, ORG, ctx, { text: `fact ${i}`, unit: 'fact', at });
    const p = await member(sql, ORG, ctx, { text: 'the passage', unit: 'passage', at });
    const r = await getMemoryForViewer(sql, { id: ctx, user_id: ORG, org_id: ORG, viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(r.status).toBe('not_visible');
    if (r.status !== 'not_visible') return;
    expect(r.session_members?.length).toBe(20);
    expect(r.session_members?.[0]?.id).toBe(p);
    expect(r.session_window).toEqual({ shown: 20, total: 25, omitted: 5, more: true, limit: 20, order: 'current first, passages first, then oldest first' });
    const f = formatMemoryGet(ctx, r);
    expect(f.isError).toBe(true);
    expect(f.text).toStartWith(`${ctx} is not a memory id — it is a session label`);
    expect(f.text).toContain('showing 20 of 25 readable memories (current first, passages first, then oldest first) — 5 not shown');
  }, 30_000);

  test('when all are shown it says so · memory the viewer cannot see (confidential) is not counted', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmget2-${Date.now()}`;
    const ctx = ulid();
    const at = Date.parse('2026-11-01T00:00:00Z');
    const a = await member(sql, ORG, ctx, { text: 'first', unit: 'passage', at });
    const b = await member(sql, ORG, ctx, { text: 'second', unit: 'passage', at: at + 1000 });
    await member(sql, ORG, ctx, { text: 'secret', unit: 'passage', at: at + 2000, meta: { confidential: true } });
    const r = await getMemoryForViewer(sql, { id: ctx, user_id: ORG, org_id: ORG, viewer_agent_id: 'agent:x', sees_confidential: false });
    if (r.status !== 'not_visible') throw new Error('expected not_visible');
    expect(r.session_members?.map(m => m.id)).toEqual([a, b]);
    expect(r.session_window?.total).toBe(2);
    expect(formatMemoryGet(ctx, r).text).toContain(`2 readable memories (all shown · current first, passages first, then oldest first): ${a}, ${b}.`);
  });

  test('when the session has no visible memory, the answer is the same as for a missing id (no window either)', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmget3-${Date.now()}`;
    const ctx = ulid();
    await member(sql, ORG, ctx, { text: 'secret', unit: 'passage', at: Date.now(), meta: { confidential: true } });
    const r = await getMemoryForViewer(sql, { id: ctx, user_id: ORG, org_id: ORG, viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(r).toEqual({ status: 'not_visible' });
  });
});
