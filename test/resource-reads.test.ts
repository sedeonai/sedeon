import { describe, test, expect, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { setMemoryPerm, grantAgentResource, canAccess } from '../src/perms.ts';
import { recordResourceReads, resourcesReadBy, readUpperBound, readLogEnabled } from '../src/resource-reads.ts';
import { recall } from '../src/memory.ts';
import { disclose } from '../src/disclosure.ts';

let sql: DB;
const ORG = 'org:rr';
const A = 'agent:alice';
const B = 'agent:bob';
const FILE_A = 'google:document:fileA';
const FILE_B = 'google:document:fileB';

beforeEach(async () => { sql = await openTestDb(); });
afterAll(async () => { await closeTestDb(); });

async function mem(topic: string, sources: string[]): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
              content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${ORG}, ${ORG}, ${A}, 'semantic', 'session', 'fact', ${topic},
                    ${contentHash(topic + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: sources });
  return id;
}

describe('resource read log — recording', () => {
  test('on by default (SEDEON_READ_LOG=off is the only way to turn it off)', () => {
    const prev = process.env['SEDEON_READ_LOG'];
    delete process.env['SEDEON_READ_LOG'];
    expect(readLogEnabled()).toBe(true);
    process.env['SEDEON_READ_LOG'] = 'off';
    expect(readLogEnabled()).toBe(false);
    if (prev === undefined) delete process.env['SEDEON_READ_LOG']; else process.env['SEDEON_READ_LOG'] = prev;
  });

  test('one batch writes several lines', async () => {
    const n = await recordResourceReads(sql, {
      agent_id: A, org_id: ORG, site: 'recall',
      entries: [
        { resource_id: FILE_A, via: 'memory', memory_id: 'm1' },
        { resource_id: FILE_B, via: 'memory', memory_id: 'm2' },
      ],
    });
    expect(n).toBe(2);
    const rows = await resourcesReadBy(sql, { agent_id: A, org_id: ORG });
    expect(rows.map(r => r.resource_id).sort()).toEqual([FILE_A, FILE_B]);
    expect(rows.every(r => r.via === 'memory' && r.site === 'recall')).toBe(true);
  });

  test('duplicate resources within one read fold into one line', async () => {
    const n = await recordResourceReads(sql, {
      agent_id: A, org_id: ORG,
      entries: [
        { resource_id: FILE_A, via: 'memory', memory_id: 'm1' },
        { resource_id: FILE_A, via: 'memory', memory_id: 'm2' },
        { resource_id: FILE_A, via: 'content' },
      ],
    });
    expect(n).toBe(2);
  });

  test('empty input writes nothing', async () => {
    expect(await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [] })).toBe(0);
    expect((await resourcesReadBy(sql, { agent_id: A })).length).toBe(0);
  });

  test('off writes nothing', async () => {
    const prev = process.env['SEDEON_READ_LOG'];
    process.env['SEDEON_READ_LOG'] = 'off';
    const n = await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: FILE_A, via: 'memory' }] });
    if (prev === undefined) delete process.env['SEDEON_READ_LOG']; else process.env['SEDEON_READ_LOG'] = prev;
    expect(n).toBe(0);
    expect((await resourcesReadBy(sql, { agent_id: A })).length).toBe(0);
  });

  test('a recording failure does not break the read (it is observation, not a gate)', async () => {
    const bad = { resource_id: FILE_A, via: 'bogus' as unknown as 'memory' };
    const n = await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [bad] });
    expect(n).toBe(0);
  });
});

describe('resource read log — passing the gate is recorded', () => {
  test('canAccess ALLOW returns the ℛ(m) it passed (does not write)', async () => {
    const id = await mem('budget', [FILE_A]);
    await grantAgentResource(sql, { agent_id: A, resource_id: FILE_A, actor: 'admin' });
    const acc = await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: A });
    expect(acc.allowed).toBe(true);
    expect(acc.cleared).toEqual([FILE_A]);
    expect((await resourcesReadBy(sql, { agent_id: A })).length).toBe(0);
  });

  test('DENY has no cleared (what was not obtained does not enter the upper bound)', async () => {
    const id = await mem('budget', [FILE_A]);
    const acc = await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: B });
    expect(acc.allowed).toBe(false);
    expect(acc.cleared).toBeUndefined();
  });

  test('an unrestricted memory has an empty cleared and does not raise the upper bound', async () => {
    const id = await mem('public note', []);
    const acc = await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: B });
    expect(acc.allowed).toBe(true);
    expect(acc.cleared).toBeUndefined();
  });

  test('recall leaves the resources it passed in the read log', async () => {
    const id = await mem('quarterly budget figures', [FILE_A]);
    await grantAgentResource(sql, { agent_id: A, resource_id: FILE_A, actor: 'admin' });
    const prevAcl = process.env['SEDEON_FACT_ACL'];
    process.env['SEDEON_FACT_ACL'] = 'on';
    try {
      const out = await recall(sql, { user_id: ORG, query: 'quarterly budget', viewer_agent_id: A, limit: 10 });
      expect(out.some(r => r.id === id)).toBe(true);
    } finally {
      if (prevAcl === undefined) delete process.env['SEDEON_FACT_ACL']; else process.env['SEDEON_FACT_ACL'] = prevAcl;
    }
    const bound = await readUpperBound(sql, { agent_id: A, org_id: ORG });
    expect(bound.has(FILE_A)).toBe(true);
    const rows = await resourcesReadBy(sql, { agent_id: A, org_id: ORG });
    expect(rows[0]!.site).toBe('recall');
    expect(rows[0]!.memory_id).toBe(id);
  });

  test('a blocked resident does not raise the upper bound (no leak, no record)', async () => {
    await mem('quarterly budget figures', [FILE_A]);
    const prevAcl = process.env['SEDEON_FACT_ACL'];
    process.env['SEDEON_FACT_ACL'] = 'on';
    try {
      await recall(sql, { user_id: ORG, query: 'quarterly budget', viewer_agent_id: B, limit: 10 });
    } finally {
      if (prevAcl === undefined) delete process.env['SEDEON_FACT_ACL']; else process.env['SEDEON_FACT_ACL'] = prevAcl;
    }
    expect((await readUpperBound(sql, { agent_id: B, org_id: ORG })).size).toBe(0);
  });

  test('disclose raises the upper bound **only when delivery actually happens**', async () => {
    const ok = await mem('shared fact', [FILE_A]);
    const blocked = await mem('secret fact', [FILE_B]);
    await grantAgentResource(sql, { agent_id: B, resource_id: FILE_A, actor: 'admin' });
    // if even one is blocked, allowed=false → the receiver gets nothing → the upper bound does not grow either.
    const r1 = await disclose(sql, { references: [{ memory_id: ok }, { memory_id: blocked }], receiver_agent_id: B, channel: 'test', actor: A });
    expect(r1.allowed).toBe(false);
    expect((await readUpperBound(sql, { agent_id: B, org_id: ORG })).size).toBe(0);
    const r2 = await disclose(sql, { references: [{ memory_id: ok }], receiver_agent_id: B, channel: 'test', actor: A });
    expect(r2.allowed).toBe(true);
    const bound = await readUpperBound(sql, { agent_id: B, org_id: ORG });
    expect([...bound]).toEqual([FILE_A]);
  });
});

describe('resource read log — reading side', () => {
  test('the window is set by the caller — the store does not know policy', async () => {
    const t0 = now();
    await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: FILE_A, via: 'content' }], t: t0 - 100_000 });
    await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: FILE_B, via: 'content' }], t: t0 });
    expect((await readUpperBound(sql, { agent_id: A, org_id: ORG })).size).toBe(2);
    const recent = await readUpperBound(sql, { agent_id: A, org_id: ORG, since: t0 - 1000 });
    expect([...recent]).toEqual([FILE_B]);
  });

  test('scopes by tenant', async () => {
    await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: FILE_A, via: 'content' }] });
    await recordResourceReads(sql, { agent_id: A, org_id: 'org:other', entries: [{ resource_id: FILE_B, via: 'content' }] });
    expect([...(await readUpperBound(sql, { agent_id: A, org_id: ORG }))]).toEqual([FILE_A]);
  });

  test('via can filter evidence strength (content is stronger than memory)', async () => {
    await recordResourceReads(sql, {
      agent_id: A, org_id: ORG,
      entries: [{ resource_id: FILE_A, via: 'content' }, { resource_id: FILE_B, via: 'memory', memory_id: 'm1' }],
    });
    const direct = await resourcesReadBy(sql, { agent_id: A, org_id: ORG, via: 'content' });
    expect(direct.map(r => r.resource_id)).toEqual([FILE_A]);
  });

  test('append-only — reading the same resource again adds a line (no overwrite)', async () => {
    const t0 = now();
    await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: FILE_A, via: 'content' }], t: t0 });
    await recordResourceReads(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: FILE_A, via: 'content' }], t: t0 + 5000 });
    const rows = await resourcesReadBy(sql, { agent_id: A, org_id: ORG });
    expect(rows.length).toBe(2);
    expect(rows[0]!.read_at).toBeGreaterThan(rows[1]!.read_at);
  });
});

describe('resource read log — what it deliberately does not hold', () => {
  test('the table has no content hash, version or policy columns', async () => {
    const cols = await sql<Array<{ column_name: string }>>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'resource_reads'`;
    const names = cols.map(c => c.column_name).sort();
    // tagging is per resource and version is another axis (freshness) — no window or policy value columns.
    for (const forbidden of ['content_hash', 'version', 'revision_id', 'window_seconds', 'policy', 'ttl']) {
      expect(names).not.toContain(forbidden);
    }
    // extension_install_id is not a version of the resource but the install version of the code that made the read (install row id | 'builtin' | NULL) — a different axis from the ban above.
    expect(names).toEqual(['agent_id', 'extension_install_id', 'id', 'memory_id', 'org_id', 'read_at', 'resource_id', 'site', 'via']);
  });

  test('via accepts only two values', async () => {
    const id = ulid();
    let threw = false;
    try {
      await sql`INSERT INTO resource_reads (id, agent_id, resource_id, via, read_at)
                VALUES (${id}, ${A}, ${FILE_A}, 'guessed', ${now()})`;
    } catch { threw = true; }
    expect(threw).toBe(true);
  });
});
