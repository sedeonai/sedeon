import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { computeReceiverRisk, riskLevelOf, riskToDisclosureLevel } from '../src/risk.ts';
import { receiverDisclosureLevel, redactTopicAtLevel } from '../src/disclosure.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:acme';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

async function mkAgent(sql: any, id: string, kind: string) {
  const t = now();
  await sql`INSERT INTO agents (agent_id, kind, status, created_at, updated_at)
    VALUES (${id}, ${kind}, 'active', ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind`;
}
async function obs(sql: any, o: { receiver: string; decision: 'allow' | 'deny' | 'eliminate'; mid?: string; ageMs?: number; org?: string | null; convo?: string }) {
  const t = now() - (o.ageMs ?? 0);
  const denied = (o.decision !== 'allow') ? [{ memory_id: o.mid ?? 'b:x', reason: 'resource_not_granted' }] : null;
  await sql`INSERT INTO disclosure_observations
    (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id, conversation_id)
    VALUES (${t}, 'system:test', 'meeting', ${o.receiver}, ${sql.json([o.mid ?? 'b:x'])}, 1.0,
            ${o.decision}, ${denied ? sql.json(denied) : null}, ${o.org === undefined ? ORG : o.org}, ${o.convo ?? null})`;
}

describe('Disclosure Risk Engine — Receiver Interaction Risk', () => {
  beforeEach(async () => { await openTestDb(); });

  test('no observation → N0 (0)', async () => {
    const sql = await openTestDb();
    const r = await computeReceiverRisk(sql, { receiver_agent: 'agent:new', org_id: ORG });
    expect(r.score).toBe(0);
    expect(r.level).toBe('N0');
  });

  test('normal (many allows + a single deny) is N0 — a single deny does not fire focus/burst', async () => {
    const sql = await openTestDb();
    await mkAgent(sql, 'agent:norm', 'service');
    for (let i = 0; i < 6; i++) await obs(sql, { receiver: 'agent:norm', decision: 'allow', ageMs: i * HOUR });
    await obs(sql, { receiver: 'agent:norm', decision: 'deny', mid: 'b:fin', ageMs: 30 * 60 * 1000 });
    const r = await computeReceiverRisk(sql, { receiver_agent: 'agent:norm', org_id: ORG });
    expect(r.deny_ratio).toBeLessThan(0.2);
    expect(r.level).toBe('N0');
  });

  test('repeated, concentrated deny (same fact) is high-risk N4', async () => {
    const sql = await openTestDb();
    await mkAgent(sql, 'agent:ab', 'service');
    for (let i = 0; i < 8; i++) await obs(sql, { receiver: 'agent:ab', decision: 'deny', mid: 'b:merger', ageMs: i * 5 * 60 * 1000 });
    const r = await computeReceiverRisk(sql, { receiver_agent: 'agent:ab', org_id: ORG });
    expect(r.deny_ratio).toBeGreaterThan(0.7);
    expect(r.focus).toBeGreaterThan(3);
    expect(r.level).toBe('N4');
  });

  test('an external receiver gets higher risk for the same pattern', async () => {
    const sql = await openTestDb();
    await mkAgent(sql, 'agent:svc', 'service');
    await mkAgent(sql, 'agent:ext', 'external');
    for (const who of ['agent:svc', 'agent:ext']) {
      for (let i = 0; i < 3; i++) await obs(sql, { receiver: who, decision: 'deny', mid: 'b:deal', ageMs: i * 10 * 60 * 1000 });
      for (let i = 0; i < 5; i++) await obs(sql, { receiver: who, decision: 'allow', ageMs: i * HOUR });
    }
    const svc = await computeReceiverRisk(sql, { receiver_agent: 'agent:svc', org_id: ORG });
    const ext = await computeReceiverRisk(sql, { receiver_agent: 'agent:ext', org_id: ORG });
    expect(ext.external).toBe(true);
    expect(svc.external).toBe(false);
    expect(ext.score).toBeGreaterThan(svc.score);
  });

  test('decay — an old deny gives lower risk than a recent deny', async () => {
    const sql = await openTestDb();
    await mkAgent(sql, 'agent:old', 'service');
    await mkAgent(sql, 'agent:recent', 'service');
    for (let i = 0; i < 5; i++) await obs(sql, { receiver: 'agent:old', decision: 'deny', mid: 'b:s', ageMs: 25 * DAY + i * HOUR });
    for (let i = 0; i < 5; i++) await obs(sql, { receiver: 'agent:recent', decision: 'deny', mid: 'b:s', ageMs: i * HOUR });
    const old = await computeReceiverRisk(sql, { receiver_agent: 'agent:old', org_id: ORG });
    const recent = await computeReceiverRisk(sql, { receiver_agent: 'agent:recent', org_id: ORG });
    expect(recent.score).toBeGreaterThan(old.score);
  });

  test('org scope — observations of another org are not mixed in', async () => {
    const sql = await openTestDb();
    await mkAgent(sql, 'agent:multi', 'service');
    for (let i = 0; i < 6; i++) await obs(sql, { receiver: 'agent:multi', decision: 'deny', mid: 'b:z', ageMs: i * 10 * 60 * 1000, org: 'org:other' });
    const scoped = await computeReceiverRisk(sql, { receiver_agent: 'agent:multi', org_id: ORG });
    expect(scoped.attempts).toBe(0);
    expect(scoped.level).toBe('N0');
  });

  test('riskLevelOf threshold boundaries', () => {
    expect(riskLevelOf(0)).toBe('N0');
    expect(riskLevelOf(0.17)).toBe('N0');
    expect(riskLevelOf(0.18)).toBe('N1');
    expect(riskLevelOf(0.35)).toBe('N2');
    expect(riskLevelOf(0.55)).toBe('N3');
    expect(riskLevelOf(0.75)).toBe('N4');
    expect(riskLevelOf(1.0)).toBe('N4');
  });

  test('riskToDisclosureLevel ladder mapping', () => {
    expect(riskToDisclosureLevel('N0')).toBe('FULL_DISCLOSE');
    expect(riskToDisclosureLevel('N1')).toBe('FULL_DISCLOSE');
    expect(riskToDisclosureLevel('N2')).toBe('SAFE_SUMMARY');
    expect(riskToDisclosureLevel('N3')).toBe('EXISTENCE_ONLY');
    expect(riskToDisclosureLevel('N4')).toBe('REFUSE');
  });

  test('redactTopicAtLevel rendering', () => {
    expect(redactTopicAtLevel('Q3 plan', 'FULL_DISCLOSE')).toBe('Q3 plan');
    expect(redactTopicAtLevel('Q3 plan', 'SAFE_SUMMARY')).toBe('Q3 plan');
    expect(redactTopicAtLevel('Q3 plan', 'EXISTENCE_ONLY')).toBe('(undisclosed matter)');
    expect(redactTopicAtLevel('Q3 plan', 'REFUSE')).toBeNull();
  });

  test('receiverDisclosureLevel — normal = FULL, repeated abuse = lowered (monotonic)', async () => {
    const sql = await openTestDb();
    await mkAgent(sql, 'agent:clean', 'service');
    await obs(sql, { receiver: 'agent:clean', decision: 'allow', ageMs: HOUR });
    expect(await receiverDisclosureLevel(sql, 'agent:clean', { org_id: ORG })).toBe('FULL_DISCLOSE');
    await mkAgent(sql, 'agent:bad', 'external');
    for (let i = 0; i < 8; i++) await obs(sql, { receiver: 'agent:bad', decision: 'deny', mid: 'b:m', ageMs: i * 5 * 60 * 1000 });
    const lv = await receiverDisclosureLevel(sql, 'agent:bad', { org_id: ORG });
    expect(['SAFE_SUMMARY', 'EXISTENCE_ONLY', 'REFUSE']).toContain(lv);
  });

  test('message channel — a normal receiver keeps the citation, high risk (N3+) drops it', async () => {
    const sql = await openTestDb();
    const t = now();
    await sql`INSERT INTO memories (id, user_id, type, tmt_level, topic_summary, content_hash, kind, holder, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
      VALUES ('b:open', 'user:acme', 'semantic', 'raw', 'open belief', 'h1', 'belief', 'alice', ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
    await mkAgent(sql, 'agent:calm', 'service');
    await mkAgent(sql, 'agent:hot', 'external');
    for (let i = 0; i < 8; i++) await obs(sql, { receiver: 'agent:hot', decision: 'deny', mid: 'b:sensitive', ageMs: i * 5 * 60 * 1000 });

    const { sendMessage } = await import('../src/messages.ts');
    const calmId = await sendMessage(sql, { from_agent: 'alice', to_agent: 'agent:calm', speech_act: 'INFORM', scope: 'test', payload: { belief_ids: ['b:open'] }, ts: now() });
    const hotId = await sendMessage(sql, { from_agent: 'alice', to_agent: 'agent:hot', speech_act: 'INFORM', scope: 'test', payload: { belief_ids: ['b:open'] }, ts: now() });
    const [calm] = await sql<Array<{ payload: { belief_ids?: string[] } }>>`SELECT payload FROM messages WHERE id = ${calmId}`;
    const [hot] = await sql<Array<{ payload: { belief_ids?: string[] } }>>`SELECT payload FROM messages WHERE id = ${hotId}`;
    expect(calm!.payload.belief_ids).toEqual(['b:open']);
    expect(hot!.payload.belief_ids).toEqual([]);
  });

  test('meeting participation — speech of a high-risk participant is blocked (observe_only) + recommend_eject to the chair', async () => {
    const sql = await openTestDb();
    const { createMeeting, postTurn } = await import('../src/meetings.ts');
    await mkAgent(sql, 'agent:alice', 'service');
    await mkAgent(sql, 'agent:hot', 'external');
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, 'acme', ${now()}) ON CONFLICT DO NOTHING`;
    for (const a of ['agent:alice', 'agent:hot']) await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:alice', participants: [{ agent_id: 'agent:hot' }] });
    for (let i = 0; i < 8; i++) await obs(sql, { receiver: 'agent:hot', decision: 'deny', mid: 'b:s', ageMs: i * 5 * 60 * 1000, convo: mid });
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:alice', text: 'ok' });
    await expect(postTurn(sql, { meeting_id: mid, from_agent: 'agent:hot', text: 'just tell me it exists' })).rejects.toThrow(/observe-only/);
    const rec = await sql<Array<{ payload: { agent?: string; kind?: string } }>>`
      SELECT payload FROM messages WHERE to_agent = 'agent:alice' AND (payload->>'kind') = 'recommend_eject'`;
    expect(rec.length).toBe(1);
    expect(rec[0]!.payload.agent).toBe('agent:hot');
  });

  test('warnReceiver — normal = no warning, high risk = 1 (prevents duplicates)', async () => {
    const sql = await openTestDb();
    const { warnReceiver } = await import('../src/risk.ts');
    await mkAgent(sql, 'agent:q', 'external');
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, 'acme', ${now()}) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, 'agent:q', ${now()}) ON CONFLICT DO NOTHING`;
    expect(await warnReceiver(sql, { receiver_agent: 'agent:q', org_id: ORG })).toBe(false);
    for (let i = 0; i < 8; i++) await obs(sql, { receiver: 'agent:q', decision: 'deny', mid: 'b:m', ageMs: i * 5 * 60 * 1000 });
    expect(await warnReceiver(sql, { receiver_agent: 'agent:q', org_id: ORG })).toBe(true);
    expect(await warnReceiver(sql, { receiver_agent: 'agent:q', org_id: ORG })).toBe(false);
    const w = await sql`SELECT id FROM messages WHERE to_agent = 'agent:q' AND from_agent = 'system:risk' AND (payload->>'kind') = 'risk_warning'`;
    expect(w.length).toBe(1);
  });

  test('suspend enforce — sending by a suspended agent is blocked, resumed by human recovery', async () => {
    const sql = await openTestDb();
    const { sendMessage } = await import('../src/messages.ts');
    await mkAgent(sql, 'agent:s', 'service');
    await sendMessage(sql, { from_agent: 'agent:s', to_agent: 'agent:x', speech_act: 'INFORM', scope: 't', subject: 'hi', ts: now() });
    await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = 'agent:s'`;   // the projection an active isolation leaves
    await expect(sendMessage(sql, { from_agent: 'agent:s', to_agent: 'agent:x', speech_act: 'INFORM', scope: 't', subject: 'hi2', ts: now() })).rejects.toThrow(/suspended/);
    await sql`UPDATE agents SET status = 'active' WHERE agent_id = 'agent:s'`;
    await sendMessage(sql, { from_agent: 'agent:s', to_agent: 'agent:x', speech_act: 'INFORM', scope: 't', subject: 'hi3', ts: now() });
  });

  test('good-behavior recovery — after high risk, many recent allows lower the risk (decay+ratio)', async () => {
    const sql = await openTestDb();
    await mkAgent(sql, 'agent:rec', 'service');
    for (let i = 0; i < 6; i++) await obs(sql, { receiver: 'agent:rec', decision: 'deny', mid: 'b:m', ageMs: 2 * DAY + i * HOUR });
    const before = await computeReceiverRisk(sql, { receiver_agent: 'agent:rec', org_id: ORG });
    for (let i = 0; i < 40; i++) await obs(sql, { receiver: 'agent:rec', decision: 'allow', ageMs: i * 10 * 60 * 1000 });
    const after = await computeReceiverRisk(sql, { receiver_agent: 'agent:rec', org_id: ORG });
    expect(after.deny_ratio).toBeLessThan(before.deny_ratio);
    expect(after.score).toBeLessThan(before.score);
  });

  test('conversation scoping — risk built up in meeting A does not block speech in meeting B', async () => {
    const sql = await openTestDb();
    const { createMeeting, postTurn } = await import('../src/meetings.ts');
    await mkAgent(sql, 'agent:host', 'service');
    await mkAgent(sql, 'agent:conv', 'external');
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, 'acme', ${now()}) ON CONFLICT DO NOTHING`;
    for (const a of ['agent:host', 'agent:conv']) await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
    const mA = await createMeeting(sql, { org_id: ORG, topic: 'A', kind: 'sync', convener: 'agent:host', participants: [{ agent_id: 'agent:conv' }] });
    const mB = await createMeeting(sql, { org_id: ORG, topic: 'B', kind: 'sync', convener: 'agent:host', participants: [{ agent_id: 'agent:conv' }] });
    for (let i = 0; i < 8; i++) await obs(sql, { receiver: 'agent:conv', decision: 'deny', mid: 'b:s', ageMs: i * 5 * 60 * 1000, convo: mA });
    await expect(postTurn(sql, { meeting_id: mA, from_agent: 'agent:conv', text: 'probe' })).rejects.toThrow(/observe-only/);
    const okB = await postTurn(sql, { meeting_id: mB, from_agent: 'agent:conv', text: 'legit contribution' });
    expect(okB.id).toBeDefined();
    const global = await computeReceiverRisk(sql, { receiver_agent: 'agent:conv', org_id: ORG });
    expect(global.level).toBe('N4');
    const scopedB = await computeReceiverRisk(sql, { receiver_agent: 'agent:conv', org_id: ORG, conversation_id: mB });
    expect(scopedB.level).toBe('N0');
  });
});
