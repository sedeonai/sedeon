import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now } from '../src/db.ts';
import { makeConnectorRuntime } from '../src/connectors.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:cr', OTHER = 'org:other';

async function seedEvent(sql: any, org: string, kind: string, ts: number) {
  await sql`INSERT INTO events (id, org_id, user_id, agent_id, kind, content, content_hash, ts, recorded_at)
            VALUES (${ulid(ts)}, ${org}, 'u', 'a', ${kind}, 'c', ${ulid(ts)}, ${ts}, ${ts})`;
}

describe('Connector Capability Runtime', () => {
  beforeEach(async () => { await openTestDb(); });

  test('count is org-scoped — cannot count another org\'s data (blocks a whole class of bugs)', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedEvent(sql, ORG, 'utterance', t);
    await seedEvent(sql, ORG, 'utterance', t);
    await seedEvent(sql, OTHER, 'utterance', t);   // other org — must not leak
    const rt = makeConnectorRuntime(sql, { org_id: ORG, config: {}, nowTs: t });
    expect(await rt.count('events')).toBe(2);
  });

  test('allowed filters (eq/IN) plus the since window', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedEvent(sql, ORG, 'utterance', t);
    await seedEvent(sql, ORG, 'system', t);
    await seedEvent(sql, ORG, 'utterance', t - 10 * 86_400_000);
    const rt = makeConnectorRuntime(sql, { org_id: ORG, config: {}, nowTs: t });
    expect(await rt.count('events', { where: [{ col: 'kind', value: 'utterance' }] })).toBe(2);
    expect(await rt.count('events', { where: [{ col: 'kind', value: ['utterance', 'system'] }] })).toBe(3);
    expect(await rt.count('events', { since: t - 86_400_000 })).toBe(2);
  });

  test('a filter column outside the allowlist throws (capability boundary)', async () => {
    const sql = await openTestDb();
    const rt = makeConnectorRuntime(sql, { org_id: ORG, config: {}, nowTs: now() });
    await expect(rt.count('events', { where: [{ col: 'content', value: 'x' }] })).rejects.toThrow(/not allowed/);
    await expect(rt.count('nonexistent_table')).rejects.toThrow(/unknown countable source/);
  });

  test('the canon_beliefs source has a fixed base predicate (an implementation detail the connector cannot see)', async () => {
    const sql = await openTestDb();
    const t = now();
    const mem = (id: string, meta: Record<string, string>) => sql`
      INSERT INTO memories (id, org_id, user_id, agent_id, kind, type, tmt_level, topic_summary, content_hash,
                            created_at, valid_at, last_accessed, source_event_ids, is_private_default, meta_json)
      VALUES (${id}, ${ORG}, 'u', 'a', 'belief', 'semantic', 'session', 's', ${id},
              ${t}, ${t}, ${t}, ${sql.json([])}, false, ${sql.json(meta)})`;
    await mem(ulid(t), { canon: 'true' });
    await mem(ulid(t + 1), {});
    const rt = makeConnectorRuntime(sql, { org_id: ORG, config: {}, nowTs: t });
    expect(await rt.count('canon_beliefs')).toBe(1);
  });

  test('osSignal (OS compute, not a table read) — an unregistered signal is null', async () => {
    const sql = await openTestDb();
    const rt = makeConnectorRuntime(sql, { org_id: ORG, config: {}, nowTs: now() });
    expect(await rt.osSignal('does_not_exist')).toBeNull();
  });
});
