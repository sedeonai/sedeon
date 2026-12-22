import { waitFor } from './_wait.ts';
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { setMemoryPerm, grantAgentResource, revokeAgentResource } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { stripUndisclosable } from '../src/disclosure.ts';
import { makeBriefingHandler } from '../src/handlers.ts';

afterAll(async () => { await closeTestDb(); });
const U = 'user:acme';

async function mkBelief(sql: any, id: string, source_resources: string[], hasPerm = true) {
  const t = now();
  await sql`INSERT INTO memories (id, user_id, type, tmt_level, topic_summary, content_hash, kind, holder, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
    VALUES (${id}, ${U}, 'semantic', 'raw', ${'belief ' + id}, ${id}, 'belief', 'alice', ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
  if (hasPerm) await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources });
}

describe('Disclosure IFC grade 2 — Input strip (Eliminated)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('restricted is removed, perm-less passes (zero regression), order is preserved', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:open', [], false);
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:free', []);
    const r = await stripUndisclosable(sql, {
      memory_ids: ['b:open', 'b:fin', 'b:free'], receiver_agent_ids: ['agent:bob'],
      channel: 'briefing', actor: 'system:test',
    });
    expect(r.allowed).toEqual(['b:open', 'b:free']);
    expect(r.eliminated).toEqual([{ memory_id: 'b:fin', receiver_agent_id: 'agent:bob', reason: 'resource_not_granted' }]);
  });

  test('∀ receiver — if even one lacks clearance, the belief is removed from the shared input (per-belief universal check)', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await grantAgentResource(sql, { agent_id: 'agent:cleared', resource_id: 'res:finance', actor: 'op' });
    const solo = await stripUndisclosable(sql, {
      memory_ids: ['b:fin'], receiver_agent_ids: ['agent:cleared'], channel: 'meeting', actor: 'system:test',
    });
    expect(solo.allowed).toEqual(['b:fin']);
    const mixed = await stripUndisclosable(sql, {
      memory_ids: ['b:fin'], receiver_agent_ids: ['agent:cleared', 'agent:bob'], channel: 'meeting', actor: 'system:test',
    });
    expect(mixed.allowed).toEqual([]);
    expect(mixed.eliminated).toEqual([{ memory_id: 'b:fin', receiver_agent_id: 'agent:bob', reason: 'resource_not_granted' }]);
  });

  test('observe — records decision=eliminate per receiver only when something was eliminated (confidence 1.0)', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:open', [], false);
    await stripUndisclosable(sql, { memory_ids: ['b:open'], receiver_agent_ids: ['agent:bob'], channel: 'briefing', actor: 'system:test', observe: true });
    expect((await sql`SELECT 1 FROM disclosure_observations`).length).toBe(0);
    await stripUndisclosable(sql, { memory_ids: ['b:open', 'b:fin'], receiver_agent_ids: ['agent:bob'], channel: 'briefing', actor: 'system:test', observe: true, org_id: 'org:acme' });
    const rows = await sql`SELECT channel, receiver_agent_id, decision, reference_confidence, denied_json, org_id FROM disclosure_observations`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.decision).toBe('eliminate');
    expect(rows[0]!.channel).toBe('briefing');
    expect(rows[0]!.receiver_agent_id).toBe('agent:bob');
    expect(rows[0]!.reference_confidence).toBe(1);
    expect(rows[0]!.denied_json[0].memory_id).toBe('b:fin');
  });

  test('revocation — re-checked at delivery time, so a revoke after sending also removes retroactively', async () => {
    const sql = await openTestDb();
    const t = now();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await grantAgentResource(sql, { agent_id: 'agent:bob', resource_id: 'res:finance', actor: 'op', ts: t });
    expect((await stripUndisclosable(sql, { memory_ids: ['b:fin'], receiver_agent_ids: ['agent:bob'], channel: 'briefing', actor: 'system:test', t: t + 10 })).allowed).toEqual(['b:fin']);
    await revokeAgentResource(sql, { agent_id: 'agent:bob', resource_id: 'res:finance', actor: 'op', ts: t + 20 });
    const after = await stripUndisclosable(sql, { memory_ids: ['b:fin'], receiver_agent_ids: ['agent:bob'], channel: 'briefing', actor: 'system:test', t: t + 30 });
    expect(after.allowed).toEqual([]);
  });

  test('briefing integration — a belief that passed at send time is removed from the briefing text after revoke', async () => {
    const sql = await openTestDb();
    const t = now();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:open', [], false);
    await grantAgentResource(sql, { agent_id: 'agent:bob', resource_id: 'res:finance', actor: 'op', ts: t - 100 });
    await sendMessage(sql, {
      from_agent: 'alice', to_agent: 'agent:bob', speech_act: 'INFORM', scope: 'test',
      subject: 'finance update', payload: { belief_ids: ['b:fin', 'b:open'] }, ts: t,
    });
    await revokeAgentResource(sql, { agent_id: 'agent:bob', resource_id: 'res:finance', actor: 'op', ts: t + 1 });
    // What is awaited is the clock, not an event — the briefing handler evaluates with an internal now(), so the wall clock must pass the revoke time.
    await waitFor(() => now() > t + 1, { label: 'wall clock passed the revoke time' });
    await makeBriefingHandler()(sql, { user_id: U, agent_id: 'agent:bob', since: t - 1000 });
    const [ep] = await sql`
      SELECT compiled_truth, raw_dialogue FROM memories
      WHERE agent_id = 'agent:bob' AND kind = 'fact' AND topic_summary LIKE 'Daily briefing%'`;
    const text = `${ep?.compiled_truth ?? ''}\n${ep?.raw_dialogue ?? ''}`;
    expect(text).toContain('belief b:open');
    expect(text).not.toContain('belief b:fin');
    const obs = await sql`SELECT decision, channel FROM disclosure_observations WHERE channel = 'briefing'`;
    expect(obs.length).toBe(1);
    expect(obs[0]!.decision).toBe('eliminate');
  });
});
