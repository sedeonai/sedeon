import { test, expect, describe, afterAll, beforeEach, afterEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { detectAccessRegressions, blindLines } from '../src/access-regression.ts';
import { MockAccessProvider, registerAccessProvider, clearAccessProviders } from '../src/access.ts';
import { setMemoryPerm } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(() => { clearAccessProviders(); registerAccessProvider(new MockAccessProvider('mock', null)); });
afterEach(() => { clearAccessProviders(); });

const ORG = 'org:areg-w';

async function snap(sql: DB, resource: string, subjects: string[], ts: number, id: string = ulid(ts)): Promise<void> {
  await sql`
    INSERT INTO access_observations (id, provider, resource_id, org_id, snapshot, observed_at, source, confidence, created_at)
    VALUES (${id}, 'mock', ${resource}, ${ORG}, ${sql.json(subjects as never)}, ${ts}, 'live', 1, ${ts})`;
}

describe('the latest shrinkage is seen even when history accumulates', () => {
  test('30 re-observed rows of the same snapshot for an earlier resource exceed the limit (10), yet the latest shrinkage of a later resource is still caught', async () => {
    const sql = await openTestDb();
    const t = now() - 1_000_000;
    for (let i = 0; i < 30; i++) await snap(sql, 'mock:document:aaa', ['alice@x.com'], t + i * 10);
    await snap(sql, 'mock:document:zzz', ['alice@x.com', 'bob@x.com'], t + 500);
    await snap(sql, 'mock:document:zzz', ['alice@x.com'], t + 600);
    const r = await detectAccessRegressions(sql, { org_id: ORG, max_rows: 10 });
    expect(r.regressions.map(x => [x.resource_id, x.lost])).toEqual([['mock:document:zzz', ['bob@x.com']]]);
    expect(r.blind.scanned_rows).toBe(32);
    expect(r.blind.compared_pairs).toBe(1);
    expect(r.blind.truncated).toBe(false);
    expect(r.blind.not_scanned).toBe(0);
    expect(r.blind.single_snapshot).toBe(0);
  });
});

describe('the limit is reported', () => {
  test('when changed pairs exceed the limit, it reports how many were not compared — in the CLI line too', async () => {
    const sql = await openTestDb();
    const t = now() - 1_000_000;
    for (const [i, res] of ['mock:document:r1', 'mock:document:r2', 'mock:document:r3'].entries()) {
      await snap(sql, res, ['alice@x.com', 'bob@x.com'], t + i * 100);
      await snap(sql, res, ['alice@x.com'], t + i * 100 + 50);
    }
    const r = await detectAccessRegressions(sql, { org_id: ORG, max_rows: 2 });
    expect(r.regressions.length).toBe(2);
    expect(r.blind).toEqual({ single_snapshot: 0, unreadable: [], scanned_rows: 6, compared_pairs: 2, not_scanned: 1, truncated: true, max_rows: 2 });
    const lines = blindLines(r.blind);
    expect(lines[0]).toBe('blind spots: 0 resource(s) with a single snapshot cannot be compared');
    expect(lines.join('\n')).toContain('stopped at the limit of 2 pair(s) — 1 changed pair(s) not compared');
    const all = await detectAccessRegressions(sql, { org_id: ORG });
    expect(all.regressions.length).toBe(3);
    expect(blindLines(all.blind).join('\n')).not.toContain('stopped at the limit');
  });
});

describe('the edge of the since window', () => {
  test('compares with the snapshot just before the window — catches a shrinkage at the boundary and does not count that resource as a single snapshot', async () => {
    const sql = await openTestDb();
    const t = now() - 1_000_000;
    await snap(sql, 'mock:document:edge', ['alice@x.com', 'bob@x.com'], t);
    await snap(sql, 'mock:document:edge', ['alice@x.com'], t + 1_000);
    await snap(sql, 'mock:document:lonely', ['alice@x.com'], t + 2_000);
    const r = await detectAccessRegressions(sql, { org_id: ORG, since: t + 500 });
    expect(r.regressions.map(x => x.resource_id)).toEqual(['mock:document:edge']);
    expect(r.regressions[0]!.prev_observed_at).toBe(t);
    expect(r.blind.single_snapshot).toBe(1);
    expect(r.blind.scanned_rows).toBe(2);
  });
});

describe('same time', () => {
  test('observations at the same time form pairs in id order', async () => {
    const sql = await openTestDb();
    const t = now() - 1_000_000;
    await snap(sql, 'mock:document:tie', ['alice@x.com', 'bob@x.com'], t, 'obs-1');
    await snap(sql, 'mock:document:tie', ['alice@x.com'], t, 'obs-2');
    const r = await detectAccessRegressions(sql, { org_id: ORG });
    expect(r.regressions.map(x => x.lost)).toEqual([['bob@x.com']]);
  });
});

describe('affected memory count', () => {
  test('60 gives 60 — the example list has 5 (in id order)', async () => {
    const sql = await openTestDb();
    const RES = 'mock:document:blast';
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      const id = ulid(), t = now();
      await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
                  content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
                VALUES (${id}, ${ORG}, ${ORG}, ${'agent:a'}, 'semantic','session','fact', ${`fact ${i}`},
                        ${contentHash(`fact ${i}` + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [RES] });
      ids.push(id);
    }
    const t = now() - 1_000_000;
    await snap(sql, RES, ['alice@x.com', 'bob@x.com'], t);
    await snap(sql, RES, ['alice@x.com'], t + 100);
    const reg = (await detectAccessRegressions(sql, { org_id: ORG })).regressions[0]!;
    expect(reg.memories_affected).toBe(60);
    expect(reg.sample_memory_ids).toEqual([...ids].sort().slice(0, 5));
  });
});
