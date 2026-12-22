import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { promoteToCanon, detectCanonConflicts } from '../src/org.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(sql: DB, opts: { id?: string; org_id: string; topic: string }): Promise<string> {
  const id = opts.id ?? ulid();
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

async function insertBelief(sql: DB, opts: {
  id?: string; org_id: string; parent_id: string; holder: string; topic: string;
}): Promise<string> {
  const id = opts.id ?? ulid();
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

describe('detectCanonConflicts', () => {
  test('memory without parent_id → empty array', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const f = await insertFact(sql, { org_id: org, topic: 'root' });
    const c = await detectCanonConflicts(sql, f);
    expect(c).toEqual([]);
  });

  test('a canon of another holder on the same parent returns a candidate', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    const aliceCanon = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'alice view' });
    await promoteToCanon(sql, aliceCanon, 'admin');

    const bobBelief = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'bob', topic: 'bob view' });
    const conflicts = await detectCanonConflicts(sql, bobBelief);
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]!.id).toBe(aliceCanon);
    expect(conflicts[0]!.holder).toBe('alice');
  });

  test('the same holder is not a conflict (superseded by the belief overlay principle)', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    const b1 = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'first' });
    await promoteToCanon(sql, b1, 'admin');
    const b2 = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'second' });
    const conflicts = await detectCanonConflicts(sql, b2);
    expect(conflicts).toEqual([]);
  });

  test('once the alive canon is invalidated it is not a conflict', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    const aliceCanon = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'alice' });
    await promoteToCanon(sql, aliceCanon, 'admin');
    await sql`UPDATE memories SET invalid_at = ${now()} WHERE id = ${aliceCanon}`;
    const bobBelief = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'bob', topic: 'bob' });
    const conflicts = await detectCanonConflicts(sql, bobBelief);
    expect(conflicts).toEqual([]);
  });
});

describe('promoteToCanon: audit + ESCALATE on conflict', () => {
  test('without a conflict there is no canon_conflict_detected audit, and promote works', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    const b = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'view' });
    const ok = await promoteToCanon(sql, b, 'admin');
    expect(ok).toBe(true);

    const audits = await sql<Array<{ reason: string | null }>>`
      SELECT reason FROM audit_log WHERE target_id = ${b} AND reason = 'canon_conflict_detected'
    `;
    expect(audits.length).toBe(0);
  });

  test('a detected conflict gives an audit and an ESCALATE message', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    const aliceCanon = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'alice canon' });
    await promoteToCanon(sql, aliceCanon, 'admin');

    const bobBelief = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'bob', topic: 'bob view' });
    const ok = await promoteToCanon(sql, bobBelief, 'chair1');
    expect(ok).toBe(true);

    const audits = await sql<Array<{ reason: string | null; meta_json: { conflict_canons?: string[]; conflict_holders?: string[] } | null }>>`
      SELECT reason, meta_json FROM audit_log
       WHERE target_id = ${bobBelief} AND reason = 'canon_conflict_detected'
    `;
    expect(audits.length).toBe(1);
    expect(audits[0]!.meta_json?.conflict_canons).toContain(aliceCanon);
    expect(audits[0]!.meta_json?.conflict_holders).toContain('alice');

    const msgs = await sql<Array<{ scope: string; subject: string | null; payload: { reason?: string; promoted_belief_id?: string; conflicting_canon_ids?: string[] } | null }>>`
      SELECT scope, subject, payload FROM messages
       WHERE to_agent = 'chair1' AND speech_act = 'ESCALATE' AND scope = 'meeting:suggest'
    `;
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.subject).toContain('Canon conflict');
    expect(msgs[0]!.payload?.reason).toBe('canon_conflict');
    expect(msgs[0]!.payload?.promoted_belief_id).toBe(bobBelief);
    expect(msgs[0]!.payload?.conflicting_canon_ids).toContain(aliceCanon);
  });

  test('the conflict notice is filed under the organization when the promoter is a member of it', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${org}, ${org}, ${now()}) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${org}, 'chair2', ${now()}) ON CONFLICT DO NOTHING`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    await promoteToCanon(sql, await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'alice canon' }), 'admin');
    expect(await promoteToCanon(sql, await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'bob', topic: 'bob view' }), 'chair2')).toBe(true);
    const msgs = await sql<Array<{ org_id: string | null }>>`
      SELECT org_id FROM messages WHERE to_agent = 'chair2' AND speech_act = 'ESCALATE' AND scope = 'meeting:suggest'`;
    expect([...msgs]).toEqual([{ org_id: org }]);
  });

  test('detectOnly=true — with a conflict it returns false and does not patch', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const fact = await insertFact(sql, { org_id: org, topic: 'fact' });
    const aliceCanon = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'alice', topic: 'a' });
    await promoteToCanon(sql, aliceCanon, 'admin');
    const bobBelief = await insertBelief(sql, { org_id: org, parent_id: fact, holder: 'bob', topic: 'b' });

    const ok = await promoteToCanon(sql, bobBelief, 'chair1', { detectOnly: true });
    expect(ok).toBe(false);

    const rows = await sql<Array<{ meta_json: { canon?: boolean } | null }>>`
      SELECT meta_json FROM memories WHERE id = ${bobBelief}
    `;
    expect(rows[0]!.meta_json?.canon).toBeUndefined();
  });
});
