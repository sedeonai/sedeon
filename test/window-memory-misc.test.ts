import { test, expect, describe, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb, closeTestDb, ulid, now, contentHash } from '../src/db.ts';
import { embedBackfill } from '../src/memory.ts';
import { makeEmbedder } from '../src/embedder.ts';
import { clusterObservationBeliefs, clusterObservationBeliefsWindow, recordCandidateDimensionsDetailed } from '../src/cluster.ts';
import { FilesBackend } from '../src/files.ts';

afterAll(async () => { await closeTestDb(); });

describe('cluster candidate window', () => {
  test('when candidates exceed the limit, it returns the total and the dropped count · the existing function returns clusters only', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmm-cl-${Date.now()}`;
    const parent = ulid(); const t0 = now();
    await sql`
      INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, content_hash, source_event_ids, storage_tier,
                            feedback_weight, importance_weight, created_at, valid_at, last_accessed)
      VALUES (${parent}, ${ORG}, ${ORG}, 'agent:w', 'episodic', 'session', 'parent', 'parent', ${contentHash(parent)}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${t0}, ${t0}, ${t0})`;
    for (let i = 0; i < 3; i++) {
      const id = ulid(); const t = t0 + i;
      await sql`
        INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, confidence, parent_id, topic_summary, content_hash,
                              source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, meta_json)
        VALUES (${id}, ${ORG}, ${ORG}, ${'agent:o' + i}, 'semantic', 'persona', 'belief', ${'agent:o' + i}, 0.5, ${parent}, 'meeting load rising',
                ${contentHash(id)}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, ${sql.json({ warrant: 'DIRECT' })})`;
    }
    await embedBackfill(sql, { embedder: makeEmbedder({ kind: 'stub' }), user_id: ORG });
    const capped = await clusterObservationBeliefsWindow(sql, { org_id: ORG, limit: 2 });
    expect(capped.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'newest first' });
    const all = await clusterObservationBeliefsWindow(sql, { org_id: ORG });
    expect(all.window).toEqual({ shown: 3, total: 3, omitted: 0, more: false, limit: 500, order: 'newest first' });
    expect(all.clusters.length).toBe(1);
    expect(await clusterObservationBeliefs(sql, { org_id: ORG })).toEqual(all.clusters);
    const rec = await recordCandidateDimensionsDetailed(sql, { org_id: ORG, limit: 2 });
    expect(rec.window.more).toBe(true);
    expect(rec.recorded).toBe(1);
  }, 30_000);
});

describe('file backend recall is newest first · total', () => {
  test('from the most recent line · how many lines of how many', () => {
    const root = mkdtempSync(join(tmpdir(), 'wmm-files-'));
    try {
      const fb = new FilesBackend(root);
      const base = Date.parse('2026-11-01T00:00:00Z');
      for (let i = 0; i < 7; i++) fb.remember(`kayak note ${i}`, { user_id: 'alice', agent_id: i % 2 ? 'a1' : 'a2', ts: base + i * 60_000 });
      fb.remember('unrelated', { user_id: 'alice', agent_id: 'a1', ts: base + 10 * 60_000 });
      const r = fb.recallWindow({ query: 'kayak', limit: 3 });
      expect(r.rows.map(x => x.line.replace(/^.*\] /, ''))).toEqual(['kayak note 6', 'kayak note 5', 'kayak note 4']);
      expect(r.window).toEqual({ shown: 3, total: 7, omitted: 4, more: true, limit: 3, order: 'newest first' });
      expect(fb.recall({ query: 'kayak', limit: 3 })).toEqual(r.rows);
      expect(fb.recallWindow({ query: 'kayak', limit: 10 }).window.more).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
