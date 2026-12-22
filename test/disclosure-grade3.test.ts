import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { setMemoryPerm, grantAgentResource } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting, postTurn } from '../src/meetings.ts';
import { buildDisclosureContract, recordOpaqueEmission, listDisclosureObservations } from '../src/disclosure.ts';

afterAll(async () => { await closeTestDb(); });
const U = 'user:acme';

async function mkBelief(sql: any, id: string, source_resources: string[], hasPerm = true) {
  const t = now();
  await sql`INSERT INTO memories (id, user_id, type, tmt_level, topic_summary, content_hash, kind, holder, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
    VALUES (${id}, ${U}, 'semantic', 'raw', ${'belief ' + id}, ${id}, 'belief', 'alice', ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
  if (hasPerm) await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources });
}

describe('Disclosure IFC grade 3 — Contract + Opaque audit', () => {
  beforeEach(async () => { await openTestDb(); });

  test('Contract — undisclosable computation (Thinking Visibility) + dial norm + version determinism', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:open', [], false);
    const c1 = await buildDisclosureContract(sql, {
      speaker_agent_id: 'agent:alice', receiver_agent_ids: ['agent:bob'],
      memory_ids: ['b:fin', 'b:open'], channel: 'meeting',
    });
    expect(c1.dial).toBe('balanced');
    expect(c1.undisclosable).toEqual([{ memory_id: 'b:fin', topic: 'belief b:fin' }]);
    expect(c1.text).toContain('belief b:fin');
    expect(c1.text).toContain('do NOT disclose specifics');
    expect(c1.text).toContain('used_belief_ids');
    const c2 = await buildDisclosureContract(sql, {
      speaker_agent_id: 'agent:alice', receiver_agent_ids: ['agent:bob'],
      memory_ids: ['b:fin', 'b:open'], channel: 'meeting',
    });
    expect(c2.version).toBe(c1.version);
    const strict = await buildDisclosureContract(sql, {
      speaker_agent_id: 'agent:alice', receiver_agent_ids: ['agent:bob'],
      memory_ids: ['b:fin', 'b:open'], channel: 'meeting', dial: 'strict',
    });
    expect(strict.version).not.toBe(c1.version);
    expect(strict.text).toContain('Do NOT reference these topics');
  });

  test('Contract — when every receiver has clearance there is no undisclosable → text=\'\' (no injection needed)', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await grantAgentResource(sql, { agent_id: 'agent:bob', resource_id: 'res:finance', actor: 'op' });
    const c = await buildDisclosureContract(sql, {
      speaker_agent_id: 'agent:alice', receiver_agent_ids: ['agent:bob'],
      memory_ids: ['b:fin'], channel: 'meeting',
    });
    expect(c.undisclosable).toEqual([]);
    expect(c.text).toBe('');
  });

  test('recordOpaqueEmission — confidence 0 + reported items without clearance are flagged', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:open', [], false);
    const r = await recordOpaqueEmission(sql, {
      actor: 'agent:alice', receiver_agent_ids: ['agent:bob'], channel: 'meeting',
      used_memory_ids: ['b:fin', 'b:open'], message_id: 'msg:1', contract_version: 'v123', org_id: 'org:acme',
    });
    expect(r.flagged).toEqual([{ memory_id: 'b:fin', receiver_agent_id: 'agent:bob', reason: 'resource_not_granted' }]);
    const rows = await sql`SELECT * FROM disclosure_observations`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.reference_confidence).toBe(0);
    expect(rows[0]!.decision).toBe('allow');
    expect(rows[0]!.message_id).toBe('msg:1');
    expect(rows[0]!.contract_version).toBe('v123');
    expect(rows[0]!.denied_json[0].memory_id).toBe('b:fin');
  });

  test('sendMessage free text + self-reported used_belief_ids → recorded, and sending is not blocked', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    const id = await sendMessage(sql, {
      from_agent: 'agent:alice', to_agent: 'agent:bob', speech_act: 'INFORM', scope: 'test',
      subject: 'q3 outlook', payload: { body: 'Q3 looks tight.', used_belief_ids: ['b:fin'], contract_version: 'v9' },
    });
    expect(id).toBeTruthy();
    const obs = await listDisclosureObservations(sql, { channel: 'message', opaque_only: true });
    expect(obs.length).toBe(1);
    expect(obs[0]!.message_id).toBe(id);
    expect(obs[0]!.contract_version).toBe('v9');
    expect(obs[0]!.denied_json?.[0]?.memory_id).toBe('b:fin');
  });

  test('postTurn used_belief_ids → Opaque record per attendee, excluding the speaker', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await sql`INSERT INTO orgs (id, name, created_at) VALUES ('org:acme', 'acme', ${now()}) ON CONFLICT DO NOTHING`;
    for (const a of ['agent:alice', 'agent:bob', 'agent:carol']) {
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES ('org:acme', ${a}, ${now()}) ON CONFLICT DO NOTHING`;
    }
    const mid = await createMeeting(sql, {
      org_id: 'org:acme', topic: 'budget', kind: 'decision', convener: 'agent:alice',
      participants: [{ agent_id: 'agent:bob' }, { agent_id: 'agent:carol' }],
    });
    await postTurn(sql, {
      meeting_id: mid, from_agent: 'agent:alice', text: 'we should trim spend',
      used_belief_ids: ['b:fin'], contract_version: 'vT',
    });
    const obs = await listDisclosureObservations(sql, { channel: 'meeting', opaque_only: true });
    expect(obs.length).toBe(2);
    expect(new Set(obs.map((o) => o.receiver_agent_id))).toEqual(new Set(['agent:bob', 'agent:carol']));
    expect(obs.every((o) => o.contract_version === 'vT')).toBe(true);
  });

  test('review surface — flagged_only/decision filters', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:open', [], false);
    await grantAgentResource(sql, { agent_id: 'agent:cleared', resource_id: 'res:finance', actor: 'op' });
    await recordOpaqueEmission(sql, { actor: 'a', receiver_agent_ids: ['agent:cleared'], channel: 'message', used_memory_ids: ['b:fin'] });
    await recordOpaqueEmission(sql, { actor: 'a', receiver_agent_ids: ['agent:bob'], channel: 'message', used_memory_ids: ['b:fin'] });
    expect((await listDisclosureObservations(sql, {})).length).toBe(2);
    const flagged = await listDisclosureObservations(sql, { flagged_only: true });
    expect(flagged.length).toBe(1);
    expect(flagged[0]!.receiver_agent_id).toBe('agent:bob');
  });
});
