// The [ ] label must show the memory id — if it carried the context, a resident would cite that value as memory_id and it would read as 'no such memory'. The K in the truncation notice counts rows.

import { describe, test, expect } from 'bun:test';
import { openTestDb, ulid, now } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { grepMemories } from '../src/context.ts';

type DB = Awaited<ReturnType<typeof openTestDb>>;

async function seedRow(sql: DB, user: string, body: string, context: string | null, validAt: number): Promise<string> {
  const id = ulid();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
                          raw_dialogue, context, content_hash, source_event_ids, storage_tier,
                          feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${user}, ${user}, 'agent:a', 'episodic', 'session', 'note',
            ${body}, ${context}, ${'h' + id}, ${sql.json([])}, 'db_only',
            0.5, 0.5, ${now()}, ${validAt}, ${now()}, 'passage', 'fact')`;
  return id;
}

const userOf = () => `greplabel-${Math.random().toString(36).slice(2, 8)}`;

describe('grep label — memory id', () => {
  test('[memory=<id> session=<context>] — the memory= value of the line becomes memory_ids as is · context is not an id', async () => {
    const sql = await openTestDb();
    const user = userOf();
    const ctx = ulid();   // a context shaped like an id
    const base = Date.parse('2026-10-01T00:00:00Z');
    const id = await seedRow(sql, user, 'the quarterly digest was delivered to the steward', ctx, base);
    await seedRow(sql, user, 'another digest note, unrelated', ulid(), base + 1000);

    const g = await grepMemories(sql, { user_id: user, pattern: 'digest' });
    expect(g.hits).toBe(2);
    const line = g.text.split('\n').find(l => l.includes('quarterly'))!;
    expect(line.startsWith(`- [memory=${id} session=${ctx}] `)).toBe(true);

    const cited = /\[memory=([^\s\]]+)/.exec(line)![1]!;
    const scoped = await grepMemories(sql, { user_id: user, pattern: 'digest', memory_ids: [cited] });
    expect(scoped.scanned).toBe(1);
    expect(scoped.hits).toBe(1);
    expect(scoped.text).toContain('quarterly');
    // Using the value that used to show in [ ] (context) as an id matches nothing — that is how it came to read as "no such memory"
    const byCtx = await grepMemories(sql, { user_id: user, pattern: 'digest', memory_ids: [ctx] });
    expect(byCtx.scanned).toBe(0);
  });

  test('without a context, session= is not added', async () => {
    const sql = await openTestDb();
    const user = userOf();
    const id = await seedRow(sql, user, 'a lone record without a session', null, Date.parse('2026-10-01T00:00:00Z'));
    const g = await grepMemories(sql, { user_id: user, pattern: 'lone record' });
    const line = g.text.split('\n').find(l => l.startsWith('- '))!;
    expect(line.startsWith(`- [memory=${id}] `)).toBe(true);
    expect(line).not.toContain('session=');
  });
});

describe('the K in the truncation notice is a row count', () => {
  test('five rows in the same session · cap 3 → "3 of 5 places" (before: 1 place because the labels were the same)', async () => {
    const sql = await openTestDb();
    const user = userOf();
    const ctx = ulid();
    const base = Date.parse('2026-10-01T00:00:00Z');
    for (let i = 0; i < 5; i++) await seedRow(sql, user, `retention policy item ${i} was discussed`, ctx, base + i * 1000);
    const g = await grepMemories(sql, { user_id: user, pattern: 'retention policy', max_hits: 3 });
    expect(g.hits).toBe(3);
    expect(g.text).toContain('only 3 of 5 matching places are shown');
  });

  test('three beliefs · cap 2 → "2 of 3 places" (before: 1 place, every line folded to `- [belief]`)', async () => {
    const sql = await openTestDb();
    const user = userOf();
    const parent = await seedRow(sql, user, 'the vendor shortlist was published', null, Date.parse('2026-10-01T00:00:00Z'));
    // The holders must differ so they do not replace each other under the one-slot-per-(parent_id, holder) rule
    for (const h of ['agent:b1', 'agent:b2', 'agent:b3']) {
      await believe(sql, { user_id: user, holder: h, parent_id: parent, content: `the shortlist favours incumbents (${h})`, confidence: 0.6 });
    }
    const g = await grepMemories(sql, { user_id: user, pattern: 'favours incumbents', kind: 'belief', max_hits: 2 });
    expect(g.hits).toBe(2);
    expect(g.text).toContain('only 2 of 3 matching places are shown');
  });
});
