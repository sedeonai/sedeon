// A memory list page that stops inside a stretch of memories hidden from the reader continues with a sealed cursor — the next_before it
// returns does not carry the id or the time of a memory the reader cannot see, and paging still gets past the stretch.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { listMemories, parseMemoryCursor } from '../src/memory.ts';
import { setMemoryPerm } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });

async function row(sql: DB, org: string, text: string, at: number): Promise<string> {
  const id = ulid(at);
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash, source_event_ids,
                          storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${org}, ${org}, 'agent:mlc-writer', 'episodic', 'session', ${text}, ${text}, 'sess-mlc', ${contentHash(id)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${at}, ${at}, ${at}, 'passage', 'fact')`;
  return id;
}

describe('memory list cursor past hidden memories', () => {
  test('a page with nothing visible hands back a sealed cursor that names no hidden memory, and paging reaches the visible one', async () => {
    const sql = await openTestDb();
    const ORG = `org:mlc-${Date.now()}`;
    const base = Date.parse('2026-11-02T00:00:00Z');
    const visible = await row(sql, ORG, 'mlc visible row', base);
    const hidden: string[] = [];
    for (let i = 1; i <= 60; i++) {
      const id = await row(sql, ORG, `mlc hidden row ${i}`, base + i * 1000);
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: ['docs:file:mlc-restricted'] });
      hidden.push(id);
    }
    const viewer = { user_id: ORG, org_id: ORG, viewer_agent_id: 'agent:mlc-reader', sees_confidential: false, limit: 1 };
    let before: string | undefined;
    const seen: string[] = [];
    for (let page = 0; page < 10 && seen.length === 0; page++) {
      const r = await listMemories(sql, { ...viewer, ...(before ? { before } : {}) });
      seen.push(...r.rows.map(x => x.id));
      if (r.rows.length === 0) {
        expect(r.next_before, 'more to scan').not.toBeNull();
        const cur = r.next_before!;
        for (const id of hidden) expect(cur.includes(id), 'the cursor names a hidden memory').toBe(false);
        for (let i = 1; i <= 60; i++) expect(cur.includes(String(base + i * 1000)), 'the cursor carries a hidden memory\'s time').toBe(false);
        expect(() => parseMemoryCursor(cur, viewer.viewer_agent_id)).not.toThrow();
        // bound to the reader it was handed to — another reader cannot continue from it
        expect(() => parseMemoryCursor(cur, 'agent:mlc-someone-else')).toThrow(/^before:/);
      }
      before = r.next_before ?? undefined;
    }
    expect(seen).toEqual([visible]);
  });

  test('a sealed cursor that was altered is refused as a bad cursor', async () => {
    const sql = await openTestDb();
    const ORG = `org:mlc2-${Date.now()}`;
    const base = Date.parse('2026-11-03T00:00:00Z');
    for (let i = 1; i <= 50; i++) {
      const id = await row(sql, ORG, `mlc2 hidden row ${i}`, base + i * 1000);
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: ['docs:file:mlc-restricted'] });
    }
    const r = await listMemories(sql, { user_id: ORG, org_id: ORG, viewer_agent_id: 'agent:mlc-reader', sees_confidential: false, limit: 1 });
    expect(r.rows.length).toBe(0);
    const cur = r.next_before!;
    const flipped = cur.slice(0, -2) + (cur.endsWith('AA') ? 'BB' : 'AA');
    expect(() => parseMemoryCursor(cur, 'agent:mlc-reader')).not.toThrow();
    expect(() => parseMemoryCursor(flipped, 'agent:mlc-reader')).toThrow(/^before:/);
    // a plain cursor at a visible position keeps the readable form
    expect(parseMemoryCursor(`${base}:01ABC`)).toEqual({ valid_at: base, id: '01ABC' });
  });
});
