import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { setMemoryPerm, grantAgentResource } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { createMeeting, postTurn, buildMeetingContext } from '../src/meetings.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:acme';

async function seed(sql: any, agents: string[]) {
  await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, 'acme', ${now()}) ON CONFLICT DO NOTHING`;
  for (const a of agents) {
    await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
  }
}

async function mkBelief(sql: any, id: string, holder: string, source_resources: string[] | null) {
  const t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, type, tmt_level, topic_summary, content_hash, kind, holder, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
    VALUES (${id}, 'user:acme', ${ORG}, 'semantic', 'raw', ${'belief ' + id}, ${id}, 'belief', ${holder}, ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
  if (source_resources) await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources });
}

describe('Meeting context assembly (grade 2/3 wiring)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('participant context — turns, own beliefs only, and a contract (material other participants are not cleared for)', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:fin', 'agent:alice', ['res:finance']);
    await mkBelief(sql, 'b:open', 'agent:alice', null);
    await mkBelief(sql, 'b:bobs', 'agent:bob', null);
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'q3 plan', kind: 'discussion', convener: 'agent:alice',
      participants: [{ agent_id: 'agent:bob' }],
    });
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:bob', text: 'thoughts?' });

    const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
    expect(ctx.agent_id).toBe('agent:alice');
    expect(ctx.turns.map((t) => t.from_agent)).toEqual(['agent:bob']);
    expect(new Set(ctx.private_beliefs.map((b) => b.memory_id))).toEqual(new Set(['b:fin', 'b:open']));
    expect(ctx.contract.undisclosable).toEqual([{ memory_id: 'b:fin', topic: 'belief b:fin' }]);
    expect(ctx.contract.dial).toBe('balanced');
    expect(ctx.contract.text).toContain('belief b:fin');
    // in bob's context nothing is undisclosable (own belief b:bobs is unrestricted)
    const bobCtx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:bob' });
    expect(bobCtx.contract.text).toBe('');
  });

  test('non-participant is refused assembly', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice']);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice' });
    await expect(buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:outsider' }))
      .rejects.toThrow(/not a participant/);
  });

  test('dial — execution_profile.reasoning_mode beats the default, an explicit override beats both', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:fin', 'agent:alice', ['res:finance']);
    await registerAgent(sql, { agent_id: 'agent:alice', kind: 'service', org_id: ORG, execution_profile: { reasoning_mode: 'strict' }, created_by: 'op' });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
    expect(ctx.contract.dial).toBe('strict');
    expect(ctx.contract.text).toContain('Do NOT reference');
    const over = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice', dial: 'aggressive' });
    expect(over.contract.dial).toBe('aggressive');
  });

  test('gate off (default) — a turn without a version is accepted (no regression)', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    const r = await postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'hi' });
    expect(r.turn_count).toBe(1);
  });

  test('gate on — missing or wrong version refused, context version accepted, dial-variant version accepted too', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:fin', 'agent:alice', ['res:finance']);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    process.env['SEDEON_MEETING_CONTRACT_GATE'] = 'on';
    try {
      await expect(postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'x' }))
        .rejects.toThrow(/stale or missing contract_version/);
      await expect(postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'x', contract_version: 'bogus' }))
        .rejects.toThrow(/stale or missing/);
      const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
      const r = await postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'ok', contract_version: ctx.contract.version });
      expect(r.turn_count).toBe(1);
      const strict = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice', dial: 'strict' });
      expect(strict.contract.version).not.toBe(ctx.contract.version);
      const r2 = await postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'ok2', contract_version: strict.contract.version });
      expect(r2.turn_count).toBe(2);
    } finally { delete process.env['SEDEON_MEETING_CONTRACT_GATE']; }
  });

  test('gate on — if state changes after the fetch (new restricted belief) the old version is refused, and a refetch resolves it', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:fin', 'agent:alice', ['res:finance']);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    process.env['SEDEON_MEETING_CONTRACT_GATE'] = 'on';
    try {
      const old = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
      await mkBelief(sql, 'b:hr', 'agent:alice', ['res:hr']);
      await expect(postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'x', contract_version: old.contract.version }))
        .rejects.toThrow(/stale or missing/);
      const fresh = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
      expect(fresh.contract.version).not.toBe(old.contract.version);
      const r = await postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'ok', contract_version: fresh.contract.version });
      expect(r.turn_count).toBe(1);
    } finally { delete process.env['SEDEON_MEETING_CONTRACT_GATE']; }
  });

  test('gate on — a meeting with one participant speaks with version=\'solo\'', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice']);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice' });
    process.env['SEDEON_MEETING_CONTRACT_GATE'] = 'on';
    try {
      await expect(postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'x' })).rejects.toThrow(/stale or missing/);
      const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
      expect(ctx.contract.version).toBe('solo');
      const r = await postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'ok', contract_version: 'solo' });
      expect(r.turn_count).toBe(1);
    } finally { delete process.env['SEDEON_MEETING_CONTRACT_GATE']; }
  });

  test('relevance — beliefs matching the topic come before newer unrelated ones, k cap respected', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:rel', 'agent:alice', null);
    await sql`UPDATE memories SET topic_summary = 'budget shortfall risk in payments team', created_at = created_at - 10000 WHERE id = 'b:rel'`;
    for (let i = 0; i < 3; i++) {
      await mkBelief(sql, `b:noise${i}`, 'agent:alice', null);
      await sql`UPDATE memories SET topic_summary = ${'unrelated topic ' + i} WHERE id = ${'b:noise' + i}`;
    }
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'budget priorities for payments', kind: 'discussion', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice', belief_limit: 2 });
    expect(ctx.private_beliefs.length).toBe(2);
    expect(ctx.private_beliefs[0]!.memory_id).toBe('b:rel');
  });

  test('no topic match falls back to newest first (material is never empty — v1 behaviour kept)', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:a', 'agent:alice', null);
    await mkBelief(sql, 'b:b', 'agent:alice', null);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'zzqx nonmatching topic', kind: 'sync', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
    expect(new Set(ctx.private_beliefs.map((b) => b.memory_id))).toEqual(new Set(['b:a', 'b:b']));
  });

  test('mixed — relevance matches first, remaining slots filled newest first (no duplicates)', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:rel', 'agent:alice', null);
    await sql`UPDATE memories SET topic_summary = 'churn analysis for enterprise accounts', created_at = created_at - 10000 WHERE id = 'b:rel'`;
    await mkBelief(sql, 'b:new1', 'agent:alice', null);
    await mkBelief(sql, 'b:new2', 'agent:alice', null);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'reducing churn', kind: 'discussion', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice', belief_limit: 2 });
    expect(ctx.private_beliefs.length).toBe(2);
    expect(ctx.private_beliefs[0]!.memory_id).toBe('b:rel');
    expect(ctx.private_beliefs[1]!.memory_id).not.toBe('b:rel');
  });

  test('a Korean or Japanese topic ranks by its two-character pieces — a word with a particle, a Japanese topic without spaces', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    const setTopic = (id: string, topic: string, age: number) =>
      sql`UPDATE memories SET topic_summary = ${topic}, created_at = created_at - ${age} WHERE id = ${id}`;
    await mkBelief(sql, 'b:ko', 'agent:alice', null);
    await setTopic('b:ko', '가격을 올리는 정책은 위험하다', 30000);
    await mkBelief(sql, 'b:ja', 'agent:alice', null);
    await setTopic('b:ja', '価格方針は来月決める', 20000);
    for (let i = 0; i < 3; i++) {
      await mkBelief(sql, `b:noise${i}`, 'agent:alice', null);
      await setTopic(`b:noise${i}`, `점심 메뉴 이야기 ${i}`, 0);
    }
    const first = async (topic: string) => {
      const mid = await createMeeting(sql, { org_id: ORG, topic, kind: 'discussion', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
      return (await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice', belief_limit: 2 })).private_beliefs[0]!.memory_id;
    };
    expect(await first('가격 정책 검토')).toBe('b:ko');
    expect(await first('価格方針の見直し')).toBe('b:ja');
  });

  test('a belief holding more of the topic\'s pieces comes first, even when older', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:bob']);
    await mkBelief(sql, 'b:two', 'agent:alice', null);
    await sql`UPDATE memories SET topic_summary = '가격 정책은 그대로 둔다', created_at = created_at - 10000 WHERE id = 'b:two'`;
    await mkBelief(sql, 'b:one', 'agent:alice', null);
    await sql`UPDATE memories SET topic_summary = '가격 이야기는 나중에' WHERE id = 'b:one'`;
    const mid = await createMeeting(sql, { org_id: ORG, topic: '가격 정책', kind: 'discussion', convener: 'agent:alice', participants: [{ agent_id: 'agent:bob' }] });
    const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice', belief_limit: 2 });
    expect(ctx.private_beliefs.map((b) => b.memory_id)).toEqual(['b:two', 'b:one']);
  });

  test('all participants cleared means no contract is needed (text=\'\')', async () => {
    const sql = await openTestDb();
    await seed(sql, ['agent:alice', 'agent:cleared']);
    await mkBelief(sql, 'b:fin', 'agent:alice', ['res:finance']);
    await grantAgentResource(sql, { agent_id: 'agent:cleared', resource_id: 'res:finance', actor: 'op' });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice', participants: [{ agent_id: 'agent:cleared' }] });
    const ctx = await buildMeetingContext(sql, { meeting_id: mid, agent_id: 'agent:alice' });
    expect(ctx.contract.undisclosable).toEqual([]);
    expect(ctx.contract.text).toBe('');
  });
});
