import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { setMemoryPerm, grantAgentResource, revokeAgentResource, grantBeliefRead } from '../src/perms.ts';
import { believe } from '../src/memory.ts';
import { promoteToCanon } from '../src/org.ts';
import { sendMessage } from '../src/messages.ts';
import { disclose, declassify } from '../src/disclosure.ts';

afterAll(async () => { await closeTestDb(); });
const U = 'user:acme';
const RECV = 'agent:bob';

async function mkBelief(sql: any, id: string, source_resources: string[], hasPerm = true) {
  const t = now();
  await sql`INSERT INTO memories (id, user_id, type, tmt_level, topic_summary, content_hash, kind, holder, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
    VALUES (${id}, ${U}, 'semantic', 'raw', ${'belief ' + id}, ${id}, 'belief', 'alice', ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
  if (hasPerm) await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources });
}
const gate = (sql: any, memory_id: string, extra: object = {}) =>
  disclose(sql, { references: [{ memory_id }], receiver_agent_id: RECV, channel: 'belief_share', actor: 'alice', ...extra });

describe('Disclosure IFC grade 1 — deterministic gate', () => {
  beforeEach(async () => { await openTestDb(); });

  test('Reference Leakage — a receiver beyond ℛ(m) is denied', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    const r = await gate(sql, 'b:fin');
    expect(r.allowed).toBe(false);
    expect(r.denied[0]).toMatchObject({ memory_id: 'b:fin', reason: 'resource_not_granted' });
    expect(r.reference_confidence).toBe(1.0);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:finance', actor: 'op' });
    expect((await gate(sql, 'b:fin')).allowed).toBe(true);
  });

  test('Join Leakage — derived belief ℛ(m)={A,B} union; a receiver holding only A is denied', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:join', ['res:A', 'res:B']);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:A', actor: 'op' });
    const r = await gate(sql, 'b:join');
    expect(r.allowed).toBe(false);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:B', actor: 'op' });
    expect((await gate(sql, 'b:join')).allowed).toBe(true);
  });

  test('Declassification — the lowered derivative is visible and the original is not', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:orig', ['res:finance']);
    await mkBelief(sql, 'b:derived', []);
    expect((await gate(sql, 'b:orig')).allowed).toBe(false);
    expect((await gate(sql, 'b:derived')).allowed).toBe(true);
  });

  test('Revocation — after the grant is revoked the same disclose is denied (retroactive)', async () => {
    const sql = await openTestDb();
    const t = now();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:finance', actor: 'op', ts: t });
    expect((await gate(sql, 'b:fin', { t: t + 10 })).allowed).toBe(true);
    await revokeAgentResource(sql, { agent_id: RECV, resource_id: 'res:finance', actor: 'op', ts: t + 20 });
    expect((await gate(sql, 'b:fin', { t: t + 30 })).allowed).toBe(false);
  });

  test('Multi-owner — in a 2-owner belief, declassification by only one owner stays restricted', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:mo', ['res:finance', 'res:hr']);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:finance', actor: 'op' });
    expect((await gate(sql, 'b:mo')).allowed).toBe(false);
  });

  test('perm-less belief = unrestricted (recall semantics) → allow', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:internal', [], false);
    expect((await gate(sql, 'b:internal')).allowed).toBe(true);
  });

  test('observe=true records to disclosure_observations (both allow and deny)', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:ok', []);
    await gate(sql, 'b:fin', { observe: true, org_id: 'org:acme' });
    await gate(sql, 'b:ok', { observe: true, org_id: 'org:acme' });
    const rows = await sql`SELECT decision, reference_confidence, denied_json FROM disclosure_observations ORDER BY id`;
    expect(rows.length).toBe(2);
    expect(rows[0]!.decision).toBe('deny');
    expect(rows[0]!.reference_confidence).toBe(1);
    expect(rows[1]!.decision).toBe('allow');
  });

  async function mkFact(sql: any, id: string) {
    const t = now();
    await sql`INSERT INTO memories (id, user_id, type, tmt_level, topic_summary, content_hash, kind, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
      VALUES (${id}, ${U}, 'semantic', 'raw', ${'fact ' + id}, ${id}, 'fact', ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
  }

  test('believe(source_resources) → memory_perms recorded → the gate denies an uncleared receiver', async () => {
    const sql = await openTestDb();
    await mkFact(sql, 'f:rev');
    const b1 = await believe(sql, { user_id: U, holder: 'agent:alice', parent_id: 'f:rev', content: 'rev=3.1M', confidence: 0.9, source_resources: ['res:finance'] });
    expect((await gate(sql, b1)).allowed).toBe(false);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:finance', actor: 'op' });
    expect((await gate(sql, b1)).allowed).toBe(true);
  });

  test('supersede is not declassify — revising a restricted belief (without source) keeps the restriction (union inherited)', async () => {
    const sql = await openTestDb();
    await mkFact(sql, 'f:rev');
    await believe(sql, { user_id: U, holder: 'agent:alice', parent_id: 'f:rev', content: 'v1', confidence: 0.8, source_resources: ['res:finance'] });
    const b2 = await believe(sql, { user_id: U, holder: 'agent:alice', parent_id: 'f:rev', content: 'v2', confidence: 0.9 });
    expect((await gate(sql, b2)).allowed).toBe(false);
    const [perm] = await sql`SELECT source_resources_json AS sr FROM memory_perms WHERE memory_id = ${b2}`;
    expect(perm!.sr).toEqual(['res:finance']);
  });

  test('zero regression — with no source_resources and no previous perm, no perm row is written → perm-less allow', async () => {
    const sql = await openTestDb();
    await mkFact(sql, 'f:plain');
    const b = await believe(sql, { user_id: U, holder: 'agent:alice', parent_id: 'f:plain', content: 'plain', confidence: 0.7 });
    const perms = await sql`SELECT 1 FROM memory_perms WHERE memory_id = ${b}`;
    expect(perms.length).toBe(0);
    expect((await gate(sql, b)).allowed).toBe(true);
  });

  test('belief share — sharing a restricted belief with a viewer without clearance makes the gate block grantBeliefRead', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await expect(grantBeliefRead(sql, { belief_memory_id: 'b:fin', viewer_agent_id: RECV, actor: 'agent:alice' }))
      .rejects.toThrow(/belief_share denied/);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:finance', actor: 'op' });
    await grantBeliefRead(sql, { belief_memory_id: 'b:fin', viewer_agent_id: RECV, actor: 'agent:alice' });
    const rows = await sql`SELECT 1 FROM belief_perms WHERE belief_memory_id='b:fin' AND viewer_agent_id=${RECV} AND revoked_at IS NULL`;
    expect(rows.length).toBe(1);
    await mkBelief(sql, 'b:open', []);
    await grantBeliefRead(sql, { belief_memory_id: 'b:open', viewer_agent_id: RECV, actor: 'agent:alice' });
  });

  test('canon promote — a restricted belief is blocked from org broadcast (false) and observed / a perm-less one is promoted', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:restr', ['res:finance']);
    await mkBelief(sql, 'b:open', []);
    expect(await promoteToCanon(sql, 'b:restr', 'agent:alice')).toBe(false);
    const [obs] = await sql`SELECT decision FROM disclosure_observations WHERE channel='canon'`;
    expect(obs!.decision).toBe('deny');
    expect(await promoteToCanon(sql, 'b:open', 'agent:alice')).toBe(true);
  });

  test('message emission — when payload.belief_ids holds a restricted belief, sending to a recipient without clearance is blocked', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    const msg = (to: string, bids: string[]) => sendMessage(sql, { from_agent: 'agent:alice', to_agent: to, speech_act: 'INFORM', scope: 'team', payload: { belief_ids: bids } });
    await expect(msg(RECV, ['b:fin'])).rejects.toThrow(/disclosure denied/);
    await grantAgentResource(sql, { agent_id: RECV, resource_id: 'res:finance', actor: 'op' });
    expect(await msg(RECV, ['b:fin'])).toBeTruthy();
    await mkBelief(sql, 'b:open', []);
    expect(await msg('agent:carol', ['b:open'])).toBeTruthy();
  });

  test('declassify — mints a lowered derived belief (original unchanged + parent provenance)', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:orig', ['res:finance']);
    await grantAgentResource(sql, { agent_id: 'agent:alice', resource_id: 'res:finance', actor: 'op' });
    const derivedId = await declassify(sql, { belief_memory_id: 'b:orig', to_resources: [], actor: 'agent:alice' });
    expect(derivedId).toBeTruthy();
    expect((await gate(sql, 'b:orig')).allowed).toBe(false);
    expect((await gate(sql, derivedId)).allowed).toBe(true);
    const [o] = await sql`SELECT invalid_at FROM memories WHERE id='b:orig'`;
    expect(o!.invalid_at).toBeNull();
    const [d] = await sql`SELECT meta_json FROM memories WHERE id=${derivedId}`;
    expect(d!.meta_json.derived_from).toBe('b:orig');
  });

  test('declassify invariants — raising ℛ(m) is forbidden + a belief you cannot see is not allowed', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:orig', ['res:finance']);
    await grantAgentResource(sql, { agent_id: 'agent:alice', resource_id: 'res:finance', actor: 'op' });
    await expect(declassify(sql, { belief_memory_id: 'b:orig', to_resources: ['res:finance', 'res:secret'], actor: 'agent:alice' }))
      .rejects.toThrow(/can only lower|⊆/);
    await expect(declassify(sql, { belief_memory_id: 'b:orig', to_resources: [], actor: 'agent:nobody' }))
      .rejects.toThrow(/cannot declassify/);
  });

  test('on_block=redact — only the blocked belief is left out and the rest is sent', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await mkBelief(sql, 'b:open', []);
    const id = await sendMessage(sql, { from_agent: 'agent:alice', to_agent: RECV, speech_act: 'INFORM', scope: 'team', payload: { belief_ids: ['b:fin', 'b:open'], note: 'x' }, on_block: 'redact' });
    const [m] = await sql`SELECT payload FROM messages WHERE id = ${id}`;
    expect(m!.payload.belief_ids).toEqual(['b:open']);
    expect(m!.payload.note).toBe('x');
  });

  test('on_block=escalate — blocks and sends ESCALATE to the belief holder', async () => {
    const sql = await openTestDb();
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await expect(sendMessage(sql, { from_agent: 'agent:bob', to_agent: RECV, speech_act: 'INFORM', scope: 'team', payload: { belief_ids: ['b:fin'] }, on_block: 'escalate' }))
      .rejects.toThrow(/disclosure denied/);
    const esc = await sql`SELECT payload FROM messages WHERE speech_act='ESCALATE' AND to_agent='alice'`;
    expect(esc.length).toBe(1);
    expect(esc[0]!.payload.reason).toBe('disclosure_block');
  });

  test('on_block=escalate in an organization — the notice to the holder is filed under it when the holder is a member', async () => {
    const sql = await openTestDb();
    const ORG = 'org:dg1';
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
    for (const a of ['alice', RECV]) await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
    await mkBelief(sql, 'b:fin', ['res:finance']);
    await expect(sendMessage(sql, { from_agent: 'agent:carol', to_agent: RECV, org_id: ORG, speech_act: 'INFORM', scope: 'team', payload: { belief_ids: ['b:fin'] }, on_block: 'escalate' }))
      .rejects.toThrow(/disclosure denied/);
    const esc = await sql`SELECT org_id FROM messages WHERE speech_act='ESCALATE' AND to_agent='alice'`;
    expect(esc.map((e) => e.org_id)).toEqual([ORG]);
  });
});
