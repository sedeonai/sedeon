import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { remember, compress, believe, recall, writeBriefingEpisode } from '../src/memory.ts';
import { consolidateObservations } from '../src/observe.ts';
import { setMemoryPerm, inheritPerms, grantAgentResource, revokeAgentResource } from '../src/perms.ts';
import { proposeCanon } from '../src/org.ts';
import { registerLLMProvider, unregisterLLMProvider } from '../src/llm-provider.ts';

afterAll(async () => { await closeTestDb(); });

async function mem(sql: DB, u: string, text: string, kind: 'fact' | 'belief' = 'fact'): Promise<string> {
  const id = ulid(); const t = Date.now() - 3_600_000;
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, content_hash, source_event_ids,
                          storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${u}, ${u}, 'agent:w', 'episodic', 'session', ${text}, ${text}, ${contentHash(id)}, ${sql.json([])},
            'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', ${kind})`;
  return id;
}
const permsOf = async (sql: DB, id: string) => (await sql<Array<{ sr: string[]; ca: string[]; iso: string }>>`
  SELECT source_resources_json AS sr, contributor_agents_json AS ca, isolation_scope AS iso FROM memory_perms WHERE memory_id = ${id}`)[0] ?? null;
const U = () => `org:dperm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

describe('source restrictions of derived memory', () => {
  test('inheritPerms — union · isolated wins · writes nothing when the parents have no restriction', async () => {
    const sql = await openTestDb();
    const u = U();
    const [p1, p2, p3, c1, c2] = [await mem(sql, u, 'p1'), await mem(sql, u, 'p2'), await mem(sql, u, 'p3'), await mem(sql, u, 'c1'), await mem(sql, u, 'c2')];
    await setMemoryPerm(sql, { memory_id: p1, contributor_agents: ['agent:x'], source_resources: ['gdoc:a'] });
    await setMemoryPerm(sql, { memory_id: p2, contributor_agents: [], source_resources: ['gdoc:b', 'gdoc:a'], isolation_scope: 'isolated' });
    expect(await sql.begin(async (tx) => inheritPerms(tx, { child_id: c1, parent_ids: [p1, p2, p3] }))).toBe(true);
    expect(await permsOf(sql, c1)).toEqual({ sr: ['gdoc:a', 'gdoc:b'], ca: ['agent:x'], iso: 'isolated' });
    expect(await sql.begin(async (tx) => inheritPerms(tx, { child_id: c2, parent_ids: [p3] }))).toBe(false);
    expect(await permsOf(sql, c2)).toBeNull();
  });

  test('compress — the passage carries the source restriction · extracted facts inherit it · permission is computed at read time (grant → visible · revoke → hidden — the copy is unchanged)', async () => {
    const sql = await openTestDb();
    registerLLMProvider({ name: 'p-dperm', capabilities: ['chat', 'json'], defaultBaseUrl: 'https://example.invalid/v1',
      async chat() { return { content: JSON.stringify({ facts: [
        { speaker: 'user', text: 'The salary band for engineers is 9 to 11 thousand.' },
        { speaker: 'user', text: 'The salary band review happens every March.' }] }), citedUrls: [] }; } });
    try {
      const u = U(), plain = U();
      for (const who of [u, plain]) {
        await remember(sql, 'We reviewed the engineer salary band: 9 to 11 thousand, reviewed every March.', { user_id: who, agent_id: 'agent:w', session_id: `${who}-s1` });
      }
      await compress(sql, { user_id: u, extract_facts: true, source_resources: ['gdoc:salary'],
        fact_extractor: { provider: 'p-dperm', model: 'm', config: { apiKey: 'k' } } });
      await compress(sql, { user_id: plain, extract_facts: true,
        fact_extractor: { provider: 'p-dperm', model: 'm', config: { apiKey: 'k' } } });
      const rows = await sql<Array<{ id: string; unit: string; parent_id: string | null; user_id: string }>>`
        SELECT id, unit, parent_id, user_id FROM memories WHERE user_id IN (${u}, ${plain}) ORDER BY unit`;
      const passage = rows.find(r => r.user_id === u && r.unit === 'passage')!;
      const facts = rows.filter(r => r.user_id === u && r.unit === 'fact');
      expect(facts.length).toBe(2);
      expect((await permsOf(sql, passage.id))?.sr).toEqual(['gdoc:salary']);
      for (const f of facts) {
        expect(f.parent_id).toBe(passage.id);
        expect((await permsOf(sql, f.id))?.sr, 'the fact inherits the source of the raw text').toEqual(['gdoc:salary']);
      }
      for (const r of rows.filter(x => x.user_id === plain)) expect(await permsOf(sql, r.id), r.unit).toBeNull();

      const seen = async () => (await recall(sql, { user_id: u, org_id: u, query: 'salary band', unit: 'fact', limit: 10, viewer_agent_id: 'agent:a' })).length;
      const before = JSON.stringify(await Promise.all(facts.map(f => permsOf(sql, f.id))));
      expect(await seen(), 'no permission').toBe(0);
      await grantAgentResource(sql, { agent_id: 'agent:a', resource_id: 'gdoc:salary', actor: u });
      expect(await seen(), 'after gaining permission on the raw text').toBe(2);
      await revokeAgentResource(sql, { agent_id: 'agent:a', resource_id: 'gdoc:salary', actor: u });
      expect(await seen(), 'after revocation').toBe(0);
      expect(JSON.stringify(await Promise.all(facts.map(f => permsOf(sql, f.id)))), 'the copy does not change when sharing changes (nothing needs fixing)').toBe(before);
    } finally { unregisterLLMProvider('p-dperm'); }
  });

  test('observation adoption — inherits the restriction of the belief it replaces (monotonic widening, same as believe()) · does not replace canon', async () => {
    const sql = await openTestDb();
    const u = U();
    const p = await mem(sql, u, 'vendor shortlist');
    const b1 = await believe(sql, { user_id: u, holder: 'agent:o', parent_id: p, content: 'the shortlist leans on incumbents', confidence: 0.6, source_resources: ['gdoc:x'] });
    await remember(sql, 'observed: incumbents again on the list', { user_id: u, agent_id: 'agent:o', kind: 'observation', meta: { observe_parent: p } });
    const r1 = await consolidateObservations(sql, { user_id: u, agent_id: 'agent:o', parent_id: p });
    expect(r1.belief_id).toBeTruthy();
    expect((await permsOf(sql, r1.belief_id!))?.sr, 'inherits the source of the replaced belief').toEqual(['gdoc:x']);
    const [old] = await sql<Array<{ invalid_at: string | null; superseded_by: string | null }>>`SELECT invalid_at, superseded_by FROM memories WHERE id = ${b1}`;
    expect(old!.invalid_at).not.toBeNull();
    expect(old!.superseded_by).toBe(r1.belief_id);
    // Even for the same (parent, holder), observation adoption does not silently invalidate canon.
    const c = await believe(sql, { user_id: u, holder: 'agent:o2', parent_id: p, content: 'incumbents are preferred by policy', confidence: 0.8 });
    await proposeCanon(sql, c, 'agent:o2');
    await remember(sql, 'observed: the policy memo mentions incumbents', { user_id: u, agent_id: 'agent:o2', kind: 'observation', meta: { observe_parent: p } });
    const r2 = await consolidateObservations(sql, { user_id: u, agent_id: 'agent:o2', parent_id: p });
    expect(r2.belief_id).toBeTruthy();
    const [cr] = await sql<Array<{ invalid_at: string | null }>>`SELECT invalid_at FROM memories WHERE id = ${c}`;
    expect(cr!.invalid_at, 'canon is unchanged').toBeNull();
  });

  test('briefing and meeting minutes — inherit the restriction of the cited belief · no restriction when nothing is cited', async () => {
    const sql = await openTestDb();
    const u = U();
    const p = await mem(sql, u, 'merger notes');
    const rb = await believe(sql, { user_id: u, holder: 'agent:h', parent_id: p, content: 'the merger closes in Q3', confidence: 0.7, source_resources: ['gdoc:merger'] });
    const brief = await writeBriefingEpisode(sql, { user_id: u, agent_id: 'agent:h', markdown: `- belief: the merger closes in Q3`, derived_from: [rb] });
    expect((await permsOf(sql, brief))?.sr).toEqual(['gdoc:merger']);
    const plainBrief = await writeBriefingEpisode(sql, { user_id: u, agent_id: 'agent:h', markdown: '- nothing restricted' });
    expect(await permsOf(sql, plainBrief)).toBeNull();
    const { createMeeting, postTurn, closeMeeting } = await import('../src/meetings.ts');
    const { makeGenerateMinutesHandler } = await import('../src/handlers.ts');
    const { seedOrg } = await import('./adversarial/_helpers.ts');
    await seedOrg(sql, u, ['agent:h', 'agent:p']);
    const mid = await createMeeting(sql, { org_id: u, topic: 'merger timing', kind: 'decision', convener: 'agent:h', participants: [{ agent_id: 'agent:p' }] });
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:h', text: 'I think the merger closes in Q3.', used_belief_ids: [rb] });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'findings_captured', actor: 'agent:h', ts: now() });
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid });
    const [minutes] = await sql<Array<{ id: string }>>`SELECT id FROM memories WHERE meta_json->>'meeting_id' = ${mid} AND meta_json->>'kind' = 'meeting_minutes'`;
    expect(minutes, 'the minutes were created').toBeDefined();
    expect((await permsOf(sql, minutes!.id))?.sr, 'the minutes inherit the source of the cited belief').toEqual(['gdoc:merger']);
  });

  test('no in-place modification — rewriting with a different value, DB UPDATE and DELETE of a live memory are blocked · the same value and memory-deletion CASCADE are allowed', async () => {
    const sql = await openTestDb();
    const u = U();
    const m = await mem(sql, u, 'restricted note');
    await setMemoryPerm(sql, { memory_id: m, contributor_agents: [], source_resources: ['gdoc:z'] });
    await setMemoryPerm(sql, { memory_id: m, contributor_agents: [], source_resources: ['gdoc:z'] });
    // Do not pass a postgres.js query object straight to rejects — it is a lazily executed object that bun holds on to, spinning at 100% CPU. Wrap it in an async function.
    const errOf = async (f: () => Promise<unknown>): Promise<string> => { try { await f(); return ''; } catch (e) { return (e as Error).message; } };
    expect(await errOf(() => setMemoryPerm(sql, { memory_id: m, contributor_agents: [], source_resources: [] }))).toMatch(/write-once/);
    expect(await errOf(async () => { await sql`UPDATE memory_perms SET source_resources_json = '[]'::jsonb WHERE memory_id = ${m}`; })).toMatch(/write-once/);
    expect(await errOf(async () => { await sql`UPDATE memory_perms SET isolation_scope = 'isolated' WHERE memory_id = ${m}`; })).toMatch(/write-once/);
    expect(await errOf(async () => { await sql`UPDATE memory_perms SET isolation_scope = isolation_scope WHERE memory_id = ${m}`; })).toBe('');
    expect(await errOf(async () => { await sql`DELETE FROM memory_perms WHERE memory_id = ${m}`; })).toMatch(/write-once/);
    expect((await permsOf(sql, m))?.sr).toEqual(['gdoc:z']);
    await sql`DELETE FROM memories WHERE id = ${m}`;
    expect(await permsOf(sql, m)).toBeNull();
  });
});
