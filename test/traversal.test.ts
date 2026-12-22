import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import {
  traverseLineage, canonProvenance, traverseSupersedes,
  meetingsReferencingMemory, relatedByCoOccurrence,
} from '../src/traversal.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(sql: DB, opts: {
  id?: string; user_id: string; topic: string;
  parent_id?: string | null; meta?: object | null;
}): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, topic_summary,
       parent_id, content_hash, created_at, valid_at, last_accessed,
       source_event_ids, storage_tier, meta_json)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session', 'fact', ${opts.topic},
       ${opts.parent_id ?? null}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only',
       ${opts.meta === null || opts.meta === undefined ? null : sql.json(opts.meta as never)})
  `;
  return id;
}

async function insertBelief(sql: DB, opts: {
  id?: string; user_id: string; parent_id: string; holder: string;
  topic: string; meta?: object | null;
}): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, topic_summary,
       parent_id, holder, content_hash, created_at, valid_at, last_accessed,
       source_event_ids, storage_tier, meta_json)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session', 'belief', ${opts.topic},
       ${opts.parent_id}, ${opts.holder}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only',
       ${opts.meta === null || opts.meta === undefined ? null : sql.json(opts.meta as never)})
  `;
  return id;
}

async function insertMeeting(sql: DB, opts: {
  id?: string; org_id: string; topic: string; chair: string;
  outcome?: string; closed_at?: number;
}): Promise<string> {
  const id = opts.id ?? `mtg_${ulid()}`;
  const t = now();
  await sql`
    INSERT INTO meetings
      (id, org_id, topic, kind, convener, chair, state, outcome, created_at, closed_at)
    VALUES
      (${id}, ${opts.org_id}, ${opts.topic}, 'decision',
       ${opts.chair}, ${opts.chair}, 'closed', ${opts.outcome ?? 'decided'},
       ${t}, ${opts.closed_at ?? t})
  `;
  return id;
}

describe('traverseLineage: parent_id', () => {
  test('single node — only itself when relations=[]', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const id = await insertFact(sql, { user_id: u, topic: 'lonely' });
    const result = await traverseLineage(sql, id, { relations: [] });
    expect(result.length).toBe(1);
    expect(result[0]!.id).toBe(id);
    expect(result[0]!.depth).toBe(0);
    expect(result[0]!.via).toBe('self');
  });

  test('D16: meeting_decided_belief alone still widens to the other canon beliefs of the same meeting', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMeeting(sql, { org_id: 'org:tv-d16', topic: 'decide', chair: 'agent:c' });
    const f = await insertFact(sql, { user_id: u, topic: 'base' });
    const a = await insertBelief(sql, { user_id: u, parent_id: f, holder: 'agent:c', topic: 'decision a', meta: { canon: true, meeting_id: mid, via: 'meeting' } });
    const b = await insertBelief(sql, { user_id: u, parent_id: f, holder: 'agent:c', topic: 'decision b', meta: { canon: true, meeting_id: mid, via: 'meeting' } });
    const result = await traverseLineage(sql, a, { relations: ['meeting_decided_belief'] });
    expect(result.map(n => [n.id, n.via])).toEqual([[a, 'self'], [b, 'meeting_decided_belief']]);
  });

  test('follows the parent chain', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const root = await insertFact(sql, { user_id: u, topic: 'root' });
    const mid = await insertFact(sql, { user_id: u, topic: 'mid', parent_id: root });
    const leaf = await insertFact(sql, { user_id: u, topic: 'leaf', parent_id: mid });

    const result = await traverseLineage(sql, leaf, { relations: ['parent_id'], maxDepth: 5 });
    const ids = result.map(n => n.id).sort();
    expect(ids).toContain(leaf);
    expect(ids).toContain(mid);
    expect(ids).toContain(root);
    expect(result.length).toBe(3);
  });

  test('maxDepth limit works', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const root = await insertFact(sql, { user_id: u, topic: 'r' });
    const mid = await insertFact(sql, { user_id: u, topic: 'm', parent_id: root });
    const leaf = await insertFact(sql, { user_id: u, topic: 'l', parent_id: mid });

    const result = await traverseLineage(sql, leaf, { relations: ['parent_id'], maxDepth: 1 });
    expect(result.length).toBe(2);
    expect(result.map(n => n.id).sort()).toEqual([leaf, mid].sort());
  });
});

describe('traverseSupersedes', () => {
  test('follows the superseded_by chain', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const fact = await insertFact(sql, { user_id: u, topic: 'fact' });
    const oldBelief = await insertBelief(sql, { user_id: u, parent_id: fact, holder: 'alice', topic: 'old' });
    const newBelief = await insertBelief(sql, { user_id: u, parent_id: fact, holder: 'alice', topic: 'new' });
    await sql`UPDATE memories SET superseded_by = ${newBelief}, invalid_at = ${now()} WHERE id = ${oldBelief}`;

    const result = await traverseSupersedes(sql, oldBelief);
    const ids = result.map(n => n.id);
    expect(ids).toContain(oldBelief);
    expect(ids).toContain(newBelief);
  });
});

describe('canonProvenance', () => {
  test('a non-canon memory → null', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const f = await insertFact(sql, { user_id: u, topic: 'not canon' });
    const result = await canonProvenance(sql, f);
    expect(result).toBeNull();
  });

  test('canon + meeting → meeting info + participants', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const org = `org_${ulid()}`;
    const mid = await insertMeeting(sql, { org_id: org, topic: 'Q3 strategy', chair: 'ceo' });
    await sql`
      INSERT INTO meeting_participants (meeting_id, agent_id, role, criticality)
      VALUES (${mid}, 'ceo', 'chair', 'required'),
             (${mid}, 'alice', 'participant', 'required'),
             (${mid}, 'bob', 'participant', 'optional')
    `;

    const fact = await insertFact(sql, { user_id: u, topic: 'root fact' });
    const canon = await insertBelief(sql, {
      user_id: u, parent_id: fact, holder: 'counsel-bot', topic: 'legal review required',
      meta: { canon: true, canon_by: 'ceo', via: 'meeting', meeting_id: mid },
    });

    const result = await canonProvenance(sql, canon);
    expect(result).not.toBeNull();
    expect(result!.canon.id).toBe(canon);
    expect(result!.canon.is_canon).toBe(true);
    expect(result!.canon.canon_by).toBe('ceo');
    expect(result!.meeting).not.toBeNull();
    expect(result!.meeting!.id).toBe(mid);
    expect(result!.meeting!.title).toBe('Q3 strategy');
    expect(result!.meeting!.chair).toBe('ceo');
    expect(result!.participants.length).toBe(3);
    expect(result!.parent_chain.length).toBe(1);
    expect(result!.parent_chain[0]!.id).toBe(fact);
  });

  test('canon without a meeting → meeting null + parent chain only', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const fact = await insertFact(sql, { user_id: u, topic: 'root' });
    const canon = await insertBelief(sql, {
      user_id: u, parent_id: fact, holder: 'alice', topic: 'manual canon',
      meta: { canon: true, canon_by: 'admin' },
    });
    const result = await canonProvenance(sql, canon);
    expect(result).not.toBeNull();
    expect(result!.meeting).toBeNull();
    expect(result!.participants).toEqual([]);
    expect(result!.parent_chain.length).toBe(1);
  });
});

describe('meetingsReferencingMemory', () => {
  test('canon source — meta_json.via=meeting direct link', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const org = `org_${ulid()}`;
    const mid = await insertMeeting(sql, { org_id: org, topic: 'board', chair: 'ceo' });
    const fact = await insertFact(sql, { user_id: u, topic: 'f' });
    const canon = await insertBelief(sql, {
      user_id: u, parent_id: fact, holder: 'alice', topic: 'c',
      meta: { canon: true, via: 'meeting', meeting_id: mid },
    });

    const refs = await meetingsReferencingMemory(sql, canon);
    expect(refs.length).toBeGreaterThanOrEqual(1);
    const canonRef = refs.find(r => r.reason === 'canon_source');
    expect(canonRef).toBeDefined();
    expect(canonRef!.meeting_id).toBe(mid);
  });

  test('a memory with no links → empty array', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const f = await insertFact(sql, { user_id: u, topic: 'orphan' });
    const refs = await meetingsReferencingMemory(sql, f);
    expect(refs).toEqual([]);
  });
});

describe('relatedByCoOccurrence', () => {
  test('decay weight on parent chain nodes', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const root = await insertFact(sql, { user_id: u, topic: 'r' });
    const mid = await insertFact(sql, { user_id: u, topic: 'm', parent_id: root });
    const leaf = await insertFact(sql, { user_id: u, topic: 'l', parent_id: mid });

    const result = await relatedByCoOccurrence(sql, leaf, { depth: 5, decay: 0.5 });
    expect(result.length).toBe(2);
    expect(result[0]!.memory_id).toBe(mid);
    expect(result[1]!.memory_id).toBe(root);
    expect(result[0]!.weight).toBeCloseTo(0.5, 3);
    expect(result[1]!.weight).toBeCloseTo(0.25, 3);
  });

  test('limit applies', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const root = await insertFact(sql, { user_id: u, topic: 'r' });
    const mid = await insertFact(sql, { user_id: u, topic: 'm', parent_id: root });
    const leaf = await insertFact(sql, { user_id: u, topic: 'l', parent_id: mid });

    const result = await relatedByCoOccurrence(sql, leaf, { depth: 5, decay: 0.5, limit: 1 });
    expect(result.length).toBe(1);
    expect(result[0]!.memory_id).toBe(mid);
  });
});
