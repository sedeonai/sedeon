import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { audit } from '../src/perms.ts';
import { getChangelog, formatChangelogAsNarrative, type ChangelogItem } from '../src/changelog.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertOrgMemory(sql: DB, opts: {
  id?: string; org_id: string; kind: 'mission' | 'okr'; topic: string;
}): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  // org memory is kind='fact' (default), with 'mission'/'okr' in meta_json.kind
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier,
       meta_json)
    VALUES
      (${id}, ${opts.org_id}, ${opts.org_id}, NULL, 'semantic', 'session',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only',
       ${sql.json({ kind: opts.kind } as never)})
  `;
  return id;
}

async function insertCanonBelief(sql: DB, opts: {
  id?: string; org_id: string; parent_id: string; holder: string;
  topic: string; meeting_id?: string;
}): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  const meta = {
    canon: true,
    canon_by: 'ceo',
    ...(opts.meeting_id ? { via: 'meeting', meeting_id: opts.meeting_id } : {}),
  };
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary,
       parent_id, content_hash, created_at, valid_at, last_accessed,
       source_event_ids, storage_tier, meta_json)
    VALUES
      (${id}, ${opts.org_id}, ${opts.org_id}, NULL, 'semantic', 'session', 'belief',
       ${opts.holder}, ${opts.topic},
       ${opts.parent_id}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only',
       ${sql.json(meta as never)})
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

describe('getChangelog: empty window', () => {
  test('no changes gives an empty array', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const result = await getChangelog(sql, { org_id: org, since: Date.now() - 1000 });
    expect(result).toEqual([]);
  });
});

describe('getChangelog: mission/okr', () => {
  test('mission change audit_log → mission_changed item', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    const mid = await insertOrgMemory(sql, { org_id: org, kind: 'mission', topic: 'be best company' });
    await audit(sql, { actor: 'ceo', op: 'WRITE', target_kind: 'memory', target_id: mid, ts: t0,
      meta: { org: 'mission' } });

    const result = await getChangelog(sql, { org_id: org, since: t0 - 1, until: t0 + 1 });
    expect(result.length).toBe(1);
    expect(result[0]!.kind).toBe('mission_changed');
    expect(result[0]!.actor).toBe('ceo');
    expect(result[0]!.title).toBe('be best company');
  });

  test('okr change + quarter meta', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    const oid = await insertOrgMemory(sql, { org_id: org, kind: 'okr', topic: 'Q3 growth' });
    await audit(sql, { actor: 'admin', op: 'WRITE', target_kind: 'memory', target_id: oid, ts: t0,
      meta: { org: 'okr', quarter: '2026-Q3' } });

    const result = await getChangelog(sql, { org_id: org, since: t0 - 1 });
    const okrItems = result.filter(i => i.kind === 'okr_changed');
    expect(okrItems.length).toBe(1);
    expect(okrItems[0]!.meta.quarter).toBe('2026-Q3');
  });

  test('changes of another org are filtered out', async () => {
    const sql = await openTestDb();
    const orgA = `org_a_${ulid()}`;
    const orgB = `org_b_${ulid()}`;
    const t0 = Date.now();
    const midA = await insertOrgMemory(sql, { org_id: orgA, kind: 'mission', topic: 'A mission' });
    const midB = await insertOrgMemory(sql, { org_id: orgB, kind: 'mission', topic: 'B mission' });
    await audit(sql, { actor: 'ceoA', op: 'WRITE', target_kind: 'memory', target_id: midA, ts: t0,
      meta: { org: 'mission' } });
    await audit(sql, { actor: 'ceoB', op: 'WRITE', target_kind: 'memory', target_id: midB, ts: t0,
      meta: { org: 'mission' } });

    const onlyA = await getChangelog(sql, { org_id: orgA, since: t0 - 1 });
    expect(onlyA.length).toBe(1);
    expect(onlyA[0]!.title).toBe('A mission');
  });
});

describe('getChangelog: canon', () => {
  test('canon_promoted with meeting context', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    const mid = await insertMeeting(sql, { org_id: org, topic: 'Q3 board', chair: 'ceo', closed_at: t0 });
    const fact = await insertOrgMemory(sql, { org_id: org, kind: 'mission', topic: 'root' });
    const canon = await insertCanonBelief(sql, {
      org_id: org, parent_id: fact, holder: 'counsel-bot',
      topic: 'all external comms require legal review', meeting_id: mid,
    });
    await audit(sql, { actor: 'ceo', op: 'WRITE', target_kind: 'memory', target_id: canon, ts: t0,
      meta: { canon: 'promote', via: 'meeting', meeting_id: mid } });

    const result = await getChangelog(sql, { org_id: org, since: t0 - 1 });
    const canonItems = result.filter(i => i.kind === 'canon_promoted');
    expect(canonItems.length).toBe(1);
    expect(canonItems[0]!.actor).toBe('ceo');
    expect(canonItems[0]!.meta.meeting_id).toBe(mid);
    expect(canonItems[0]!.meta.meeting_topic).toBe('Q3 board');
    expect(canonItems[0]!.meta.holder).toBe('counsel-bot');
  });

  test('canon_revoked is a separate kind', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    const fact = await insertOrgMemory(sql, { org_id: org, kind: 'mission', topic: 'r' });
    const canon = await insertCanonBelief(sql, {
      org_id: org, parent_id: fact, holder: 'alice', topic: 'c',
    });
    await audit(sql, { actor: 'admin', op: 'WRITE', target_kind: 'memory', target_id: canon, ts: t0,
      meta: { canon: 'revoke' } });

    const result = await getChangelog(sql, { org_id: org, since: t0 - 1 });
    const items = result.filter(i => i.kind === 'canon_revoked');
    expect(items.length).toBe(1);
  });
});

describe('getChangelog: meeting decided', () => {
  test('outcome=decided + closed_at in window', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    const mid = await insertMeeting(sql, {
      org_id: org, topic: 'strategy meeting', chair: 'ceo',
      outcome: 'decided', closed_at: t0,
    });
    const result = await getChangelog(sql, { org_id: org, since: t0 - 1 });
    const items = result.filter(i => i.kind === 'meeting_decided');
    expect(items.length).toBe(1);
    expect(items[0]!.target_id).toBe(mid);
    expect(items[0]!.title).toBe('strategy meeting');
    expect(items[0]!.actor).toBe('ceo');
  });

  test('excluded when outcome != decided', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    await insertMeeting(sql, {
      org_id: org, topic: 'dropped meeting', chair: 'ceo',
      outcome: 'dropped', closed_at: t0,
    });
    const result = await getChangelog(sql, { org_id: org, since: t0 - 1 });
    expect(result).toEqual([]);
  });
});

describe('getChangelog: filter + ordering', () => {
  test('the kinds filter works', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    const mid = await insertOrgMemory(sql, { org_id: org, kind: 'mission', topic: 'mission text' });
    await audit(sql, { actor: 'ceo', op: 'WRITE', target_kind: 'memory', target_id: mid, ts: t0,
      meta: { org: 'mission' } });
    await insertMeeting(sql, { org_id: org, topic: 'mt', chair: 'ceo', closed_at: t0 });

    const onlyMission = await getChangelog(sql, {
      org_id: org, since: t0 - 1, kinds: ['mission_changed'],
    });
    expect(onlyMission.length).toBe(1);
    expect(onlyMission[0]!.kind).toBe('mission_changed');
  });

  test('formatChangelogAsNarrative — empty window', () => {
    const since = Date.parse('2026-05-15T00:00:00Z');
    expect(formatChangelogAsNarrative(since, [])).toBe('Since 2026-05-15: no governance changes.');
  });

  test('formatChangelogAsNarrative — all 5 kinds', () => {
    const since = Date.parse('2026-05-15T00:00:00Z');
    const items: ChangelogItem[] = [
      {
        ts: Date.parse('2026-05-16T00:00:00Z'),
        kind: 'mission_changed', actor: 'ceo', target_id: 'm1',
        title: 'Be the best B2B platform',
        meta: {},
      },
      {
        ts: Date.parse('2026-05-17T00:00:00Z'),
        kind: 'okr_changed', actor: 'admin', target_id: 'o1',
        title: 'Q3 growth aggressive',
        meta: { quarter: '2026-Q3' },
      },
      {
        ts: Date.parse('2026-05-18T00:00:00Z'),
        kind: 'canon_promoted', actor: 'ceo', target_id: 'c1',
        title: 'External comms require legal review',
        meta: { holder: 'counsel-bot', meeting_id: 'mtg_xyz', meeting_topic: 'Q3 board' },
      },
      {
        ts: Date.parse('2026-05-19T00:00:00Z'),
        kind: 'canon_revoked', actor: 'admin', target_id: 'c2',
        title: 'Old canon text', meta: { confidential: true },
      },
      {
        ts: Date.parse('2026-05-20T00:00:00Z'),
        kind: 'meeting_decided', actor: 'alice', target_id: 'mtg_q3', title: 'Strategy meeting',
        meta: {},
      },
    ];
    const narrative = formatChangelogAsNarrative(since, items);
    expect(narrative).toContain('Since 2026-05-15:');
    expect(narrative).toContain('Mission "Be the best B2B platform" updated on 2026-05-16 by ceo');
    expect(narrative).toContain('OKR (2026-Q3) "Q3 growth aggressive" updated on 2026-05-17 by admin');
    expect(narrative).toContain('Canon "External comms require legal review" promoted on 2026-05-18 by ceo, from belief held by counsel-bot. Decided in meeting mtg_xyz ("Q3 board")');
    expect(narrative).toContain('Canon "Old canon text" revoked on 2026-05-19 by admin [confidential]');
    expect(narrative).toContain('Meeting "Strategy meeting" decided on 2026-05-20 (chair: alice)');
  });

  test('ts ASC ordering', async () => {
    const sql = await openTestDb();
    const org = `org_${ulid()}`;
    const t0 = Date.now();
    const mid = await insertOrgMemory(sql, { org_id: org, kind: 'mission', topic: 'first' });
    const oid = await insertOrgMemory(sql, { org_id: org, kind: 'okr', topic: 'second' });
    await audit(sql, { actor: 'a', op: 'WRITE', target_kind: 'memory', target_id: mid, ts: t0,
      meta: { org: 'mission' } });
    await audit(sql, { actor: 'a', op: 'WRITE', target_kind: 'memory', target_id: oid, ts: t0 + 100,
      meta: { org: 'okr' } });

    const result = await getChangelog(sql, { org_id: org, since: t0 - 1, until: t0 + 1000 });
    expect(result.length).toBe(2);
    expect(result[0]!.kind).toBe('mission_changed');
    expect(result[1]!.kind).toBe('okr_changed');
  });
});
