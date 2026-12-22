import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, ulid, now, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { recall, recallWindow, recallNote, believe, embedBackfill, listMemories, parseMemoryCursor, LIST_MEMORIES_MAX_LIMIT } from '../src/memory.ts';
import { makeEmbedder } from '../src/embedder.ts';
import { setMemoryPerm } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });

async function row(sql: DB, org: string, text: string, o: { meta?: Record<string, unknown>; at?: number } = {}): Promise<string> {
  const id = ulid();
  const t = o.at ?? now();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash,
                          source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind, meta_json)
    VALUES (${id}, ${org}, ${org}, 'agent:w', 'episodic', 'session', ${text.slice(0, 60)}, ${text}, ${ulid()}, ${contentHash(id + text)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact', ${o.meta ? sql.json(o.meta as never) : null})`;
  return id;
}

describe('cut after the gate', () => {
  test('even when top candidates are confidential, limit is filled with visible ones · more if there are more', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-conf-${Date.now()}`;
    for (let i = 0; i < 3; i++) await row(sql, ORG, `approval policy approval policy approval confidential draft ${i}`, { meta: { confidential: true } });
    const vis: string[] = [];
    for (let i = 0; i < 3; i++) vis.push(await row(sql, ORG, `approval policy note ${i}`));
    const r = await recallWindow(sql, { user_id: ORG, org_id: ORG, query: 'approval policy', limit: 2, viewer_agent_id: 'agent:x', sees_confidential: false, hybrid: false });
    expect(r.rows.length).toBe(2);
    expect(r.rows.every(x => vis.includes(x.id))).toBe(true);
    expect(r.window).toEqual({ shown: 2, total: null, omitted: null, more: true, limit: 2, order: 'most relevant first' });
    expect(r.mode).toBe('fts');
    const all = await recallWindow(sql, { user_id: ORG, org_id: ORG, query: 'approval policy', limit: 5, viewer_agent_id: 'agent:x', sees_confidential: false, hybrid: false });
    expect(all.rows.length).toBe(3);
    expect(all.window.more).toBe(false);
    // the count of invisible ones is not reported
    expect(JSON.stringify(all.window)).not.toMatch(/hidden|withheld|confidential/);
  });

  test('even when private beliefs of others take the top ranks, it fills with visible beliefs', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-bel-${Date.now()}`;
    const parent = await row(sql, ORG, 'pricing review');
    for (let i = 0; i < 3; i++) {
      await believe(sql, { user_id: ORG, org_id: ORG, holder: `agent:h${i}`, parent_id: parent, content: `pricing belief pricing private ${i}`, confidence: 0.5, is_private_default: true } as Parameters<typeof believe>[1]);
    }
    for (let i = 0; i < 2; i++) await believe(sql, { user_id: ORG, org_id: ORG, holder: `agent:p${i}`, parent_id: parent, content: `pricing belief open ${i}`, confidence: 0.5 });
    const rows = await recall(sql, { user_id: ORG, org_id: ORG, query: 'pricing belief', limit: 2, kind: 'belief', viewer_agent_id: 'agent:x', hybrid: false });
    expect(rows.length).toBe(2);
    expect(rows.every(r => r.topic_summary.includes('open'))).toBe(true);
  });

  test('when restricted-source rows are hidden, the next ones fill in · last_accessed changes only for returned rows', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-acl-${Date.now()}`;
    const old = now() - 86_400_000;
    const guarded = await row(sql, ORG, 'salary band salary band salary review', { at: old });
    await setMemoryPerm(sql, { memory_id: guarded, contributor_agents: [], source_resources: ['gdoc:salary'] });
    await sql`UPDATE memories SET last_accessed = ${old} WHERE id = ${guarded}`;
    const open = await row(sql, ORG, 'salary band public note');
    const rows = await recall(sql, { user_id: ORG, org_id: ORG, query: 'salary band', limit: 1, viewer_agent_id: 'agent:x', hybrid: false });
    expect(rows.map(r => r.id)).toEqual([open]);
    const [g] = await sql<Array<{ last_accessed: string }>>`SELECT last_accessed FROM memories WHERE id = ${guarded}`;
    expect(Number(g!.last_accessed)).toBe(old);
  });

  test('recallNote — within the cap it tells you to raise limit, at the cap to narrow the query', () => {
    const w = { shown: 5, total: null, omitted: null, more: true, limit: 5, order: 'most relevant first' };
    expect(recallNote(w)).toBe('showing 5 memories (most relevant first) — more exist; raise limit (max 50) for lower-ranked matches, or narrow the query');
    expect(recallNote({ ...w, limit: 50, shown: 50 })).toMatch(/narrow the query — limit is already at its maximum/);
    expect(recallNote({ ...w, more: false, shown: 3 })).toBe('3 memories (all shown · most relevant first)');
  });
});

describe('hybrid returns limit 50', () => {
  test('the branch cap overrides limit (it used to be at most 40)', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-hyb-${Date.now()}`;
    const e = makeEmbedder({ kind: 'stub' });
    for (let i = 0; i < 60; i++) await row(sql, ORG, `kayak trip note number ${i}`);
    await embedBackfill(sql, { embedder: e, user_id: ORG });
    const r = await recallWindow(sql, { user_id: ORG, org_id: ORG, query: 'kayak trip', limit: 50, embedder: e });
    expect(r.mode).toBe('hybrid');
    expect(r.rows.length).toBe(50);
    expect(r.window.more).toBe(true);
    // A small limit stays at the branch cap 20 — the ranking does not change
    const r5 = await recall(sql, { user_id: ORG, org_id: ORG, query: 'kayak trip', limit: 5, embedder: e });
    expect(r5.length).toBe(5);
  }, 30_000);
});

describe('listMemories — newest-first pages · total · next page', () => {
  test('pages · cursor · total · confidential is removed in SQL', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-list-${Date.now()}`;
    const base = Date.parse('2026-11-01T00:00:00Z');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await row(sql, ORG, `row ${i}`, { at: base + i * 1000 }));
    const conf = await row(sql, ORG, 'confidential row', { at: base + 9000, meta: { confidential: true } });
    const p1 = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 2, viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(p1.rows.map(r => r.id)).toEqual([ids[4]!, ids[3]!]);
    expect(p1.window).toEqual({ shown: 2, total: 5, omitted: 3, more: true, limit: 2, order: 'newest first' });
    expect(p1.next_before).toBe(`${base + 3000}:${ids[3]}`);
    const p2 = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 2, before: p1.next_before!, viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(p2.rows.map(r => r.id)).toEqual([ids[2]!, ids[1]!]);
    expect(p2.window.total).toBe(3);
    const p3 = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 2, before: p2.next_before!, viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(p3.rows.map(r => r.id)).toEqual([ids[0]!]);
    expect(p3.window.more).toBe(false);
    expect(p3.next_before).toBeNull();
    const cleared = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 1, viewer_agent_id: 'agent:x', sees_confidential: true });
    expect(cleared.rows[0]!.id).toBe(conf);
  });

  test('the limit cap is not silently cut — the applied value is carried in window.limit', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-lim-${Date.now()}`;
    await row(sql, ORG, 'only row');
    const r = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 500 });
    expect(r.window.limit).toBe(LIST_MEMORIES_MAX_LIMIT);
    expect(r.window.total).toBe(1);
    const bad = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: Number.NaN });
    expect(bad.window.limit).toBe(100);
  });

  test('restricted-source rows — goes further down by the hidden amount to fill the page, and does not count the total (the hidden count is not leaked)', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-lacl-${Date.now()}`;
    const base = Date.parse('2026-11-01T00:00:00Z');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await row(sql, ORG, `row ${i}`, { at: base + i * 1000 }));
    await setMemoryPerm(sql, { memory_id: ids[3]!, contributor_agents: [], source_resources: ['gdoc:x'] });
    const r = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 3, viewer_agent_id: 'agent:x' });
    expect(r.rows.map(x => x.id)).toEqual([ids[4]!, ids[2]!, ids[1]!]);
    expect(r.window.total).toBeNull();
    expect(r.window.more).toBe(true);
  });

  test('keyword filtering uses FTS_CONFIG — a word whose stem changes also matches (the old REST fallback was simple, so it did not match)', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmr-fts-${Date.now()}`;
    const id = await row(sql, ORG, 'We held three meetings about the roadmap.');
    const r = await listMemories(sql, { user_id: ORG, org_id: ORG, query: 'meeting' });
    expect(r.rows.map(x => x.id)).toEqual([id]);
  });

  test('a bad cursor throws', () => {
    expect(() => parseMemoryCursor('nonsense')).toThrow(/before:/);
    expect(parseMemoryCursor('1700000000000:01ABC')).toEqual({ valid_at: 1700000000000, id: '01ABC' });
  });
});

describe('boundary guard — new read entry points also carry the viewer', () => {
  test('recallWindow and listMemories calls in mcp-server · server · cli pass viewer_agent_id', () => {
    for (const file of ['src/mcp-server.ts', 'src/server.ts', 'src/cli.ts']) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/\bawait\s+(recallWindow|listMemories)\s*\(/g)) {
        let depth = 0, j = src.indexOf('(', m.index! + m[0].length - 1);
        const open = j;
        for (; j < src.length; j++) {
          if (src[j] === '(') depth++;
          else if (src[j] === ')') { depth--; if (depth === 0) break; }
        }
        expect(src.slice(open, j).includes('viewer_agent_id'), `${file}:${src.slice(0, m.index!).split('\n').length} ${m[1]}()`).toBe(true);
      }
    }
  });
});
