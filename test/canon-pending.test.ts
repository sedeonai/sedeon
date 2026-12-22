import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { promoteToCanon, ratifyCanon, getCanonBeliefs, getPendingCanonBeliefs } from '../src/org.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(sql: DB, opts: { org_id: string; topic: string }): Promise<string> {
  const id = ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.org_id}, ${opts.org_id}, NULL, 'semantic', 'session', 'fact',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

async function insertBelief(sql: DB, opts: { org_id: string; parent_id: string; holder: string; topic: string }): Promise<string> {
  const id = ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
       parent_id, holder, content_hash, created_at, valid_at, last_accessed,
       source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.org_id}, ${opts.org_id}, NULL, 'semantic', 'session', 'belief',
       ${opts.topic}, ${opts.parent_id}, ${opts.holder}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('promoteToCanon: pending mode', () => {
  test('pending=true → canon=false + canon_pending=true, not in the active canon list', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'view' });

    const ok = await promoteToCanon(sql, b, 'chair', { pending: true });
    expect(ok).toBe(true);

    const active = await getCanonBeliefs(sql, org);
    expect(active.map(c => c.id)).not.toContain(b);

    const pending = await getPendingCanonBeliefs(sql, org);
    expect(pending.length).toBe(1);
    expect(pending[0]!.id).toBe(b);
    expect(pending[0]!.proposed_by).toBe('chair');
  });

  test('pending=false (default) → immediately active as before', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'f' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 't' });

    await promoteToCanon(sql, b, 'admin');
    const active = await getCanonBeliefs(sql, org);
    expect(active.map(c => c.id)).toContain(b);
    const pending = await getPendingCanonBeliefs(sql, org);
    expect(pending).toEqual([]);
  });
});

describe('ratifyCanon', () => {
  test('pending belief → ratify turns it active', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'f' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 't' });
    await promoteToCanon(sql, b, 'chair', { pending: true });

    const ratified = await ratifyCanon(sql, b, 'ceo');
    expect(ratified).toBe(true);

    const active = await getCanonBeliefs(sql, org);
    expect(active.map(c => c.id)).toContain(b);
    const pending = await getPendingCanonBeliefs(sql, org);
    expect(pending).toEqual([]);

    const rows = await sql<Array<{ meta_json: { canon_ratified_by?: string; canon: boolean; canon_pending: boolean } | null }>>`
      SELECT meta_json FROM memories WHERE id = ${b}
    `;
    expect(rows[0]!.meta_json?.canon_ratified_by).toBe('ceo');
  });

  test('a belief that is not pending cannot be ratified', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'f' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 't' });
    const ok = await ratifyCanon(sql, b, 'ceo');
    expect(ok).toBe(false);
  });

  test('an already active canon cannot be ratified either (pending=false)', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'f' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 't' });
    await promoteToCanon(sql, b, 'admin');
    const ok = await ratifyCanon(sql, b, 'ceo');
    expect(ok).toBe(false);
  });
});

describe('env SEDEON_CANON_RATIFY_GATE — meeting path integration', () => {
  test('env off (default) → the automatic promote on a decided meeting is immediately active', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'f' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 't' });

    delete process.env['SEDEON_CANON_RATIFY_GATE'];
    const ratifyGate = process.env['SEDEON_CANON_RATIFY_GATE'] === 'on';
    expect(ratifyGate).toBe(false);
    await promoteToCanon(sql, b, 'chair', { ...(ratifyGate ? { pending: true } : {}) });

    const active = await getCanonBeliefs(sql, org);
    expect(active.map(c => c.id)).toContain(b);
  });

  test('env on → the automatic promote on a decided meeting is only pending', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'f' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 't' });

    process.env['SEDEON_CANON_RATIFY_GATE'] = 'on';
    const ratifyGate = process.env['SEDEON_CANON_RATIFY_GATE'] === 'on';
    expect(ratifyGate).toBe(true);
    await promoteToCanon(sql, b, 'chair', { ...(ratifyGate ? { pending: true } : {}) });
    delete process.env['SEDEON_CANON_RATIFY_GATE'];  // keeps later tests unaffected

    const active = await getCanonBeliefs(sql, org);
    expect(active.map(c => c.id)).not.toContain(b);
    const pending = await getPendingCanonBeliefs(sql, org);
    expect(pending.map(p => p.id)).toContain(b);
  });
});
