import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { computeChairProfile } from '../src/chair-profile.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:acme';
let seq = 0;
const uid = (p: string) => `${p}${++seq}`;

async function mkMeeting(sql: any, o: { id: string; chair: string; kind?: string; outcome: string | null; created: number; closed: number | null }) {
  await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, turn_count, created_at, closed_at)
    VALUES (${o.id}, ${ORG}, 'topic', ${o.kind ?? 'decision'}, ${o.chair}, ${o.chair}, 'closed', ${o.outcome}, 0, ${o.created}, ${o.closed})`;
}
async function auditRow(sql: any, o: { op: string; target_kind: string; target_id: string; actor: string; meta?: unknown }) {
  await sql`INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, meta_json, org_id)
    VALUES (${uid('a')}, ${now()}, ${o.actor}, ${o.op}, ${o.target_kind}, ${o.target_id}, ${o.meta ? sql.json(o.meta) : null}, ${ORG})`;
}
async function turn(sql: any, mid: string, speaker: string) {
  await sql`INSERT INTO messages (id, ts, from_agent, to_agent, cc_agents, speech_act, scope, org_id, meeting_id)
    VALUES (${uid('m')}, ${now()}, ${speaker}, ${mid}, ${[]}, 'INFORM', ${'meeting:' + mid}, ${ORG}, ${mid})`;
}
async function mkBelief(sql: any, id: string, o: { created: number; invalid_at?: number; uncanon_at?: number }) {
  await sql`INSERT INTO memories (id, user_id, type, tmt_level, topic_summary, content_hash, kind, created_at, valid_at, last_accessed, source_event_ids, meta_json, invalid_at)
    VALUES (${id}, 'user:acme', 'semantic', 'raw', 'decided', ${id}, 'belief', ${o.created}, ${o.created}, ${o.created}, ${sql.json([])},
            ${o.uncanon_at !== undefined ? sql.json({ canon: false, uncanon_at: o.uncanon_at }) : null}, ${o.invalid_at ?? null})`;
}
async function mkDecision(sql: any, o: { meeting_id: string; chair: string; refs: string[]; at: number }) {
  await sql`INSERT INTO meeting_decisions (meeting_id, org_id, chair, decision_type, decision_refs, participants, outcome_refs, created_at)
    VALUES (${o.meeting_id}, ${ORG}, ${o.chair}, 'decision', ${sql.json(o.refs)}, ${sql.json([o.chair])}, ${null}, ${o.at})`;
}

describe('Chair Operational Profile — audit projection(View)', () => {
  beforeEach(async () => { await openTestDb(); seq = 0; });

  test('a chair with no observations = empty profile (meetings 0)', async () => {
    const sql = await openTestDb();
    const p = await computeChairProfile(sql, 'agent:new', { org_id: ORG });
    expect(p.meetings).toBe(0);
    expect(p.completion_rate).toBe(0);
    expect(p.decisions).toBe(0);
    expect(p.rollback_rate).toBeNull();                // not measured — different from 0 (never overturned)
  });

  test('good chair — everything closed properly (completion 1.0, false_close/deadlock/rollback 0)', async () => {
    const sql = await openTestDb();
    const t = now();
    await mkMeeting(sql, { id: 'mtg:g1', chair: 'agent:good', outcome: 'decided', created: t - 2000, closed: t - 1000 });
    await mkMeeting(sql, { id: 'mtg:g2', chair: 'agent:good', outcome: 'findings_captured', created: t - 2000, closed: t - 1500 });
    for (const mid of ['mtg:g1', 'mtg:g2']) { await turn(sql, mid, 'agent:good'); await turn(sql, mid, 'agent:bob'); }
    await mkBelief(sql, 'b:g-keep', { created: t - 1500 });
    await mkDecision(sql, { meeting_id: 'mtg:g1', chair: 'agent:good', refs: ['b:g-keep'], at: t - 1000 });
    const p = await computeChairProfile(sql, 'agent:good', { org_id: ORG });
    expect(p.meetings).toBe(2);
    expect(p.completion_rate).toBe(1);
    expect(p.false_close_rate).toBe(0);
    expect(p.deadlock_rate).toBe(0);
    expect(p.decisions).toBe(1);
    expect(p.rollback_rate).toBe(0);
    expect(p.breadth).toBe(2);
    expect(p.latency_ms).toBeGreaterThan(0);
  });

  test('bad chair — dropped (false_close), deadlock and rollback are caught', async () => {
    const sql = await openTestDb();
    const t = now();
    await mkMeeting(sql, { id: 'mtg:b1', chair: 'agent:bad', outcome: 'decided', created: t - 3000, closed: t - 2000 });
    await mkMeeting(sql, { id: 'mtg:b2', chair: 'agent:bad', outcome: 'dropped', created: t - 3000, closed: t - 2900 });
    await mkMeeting(sql, { id: 'mtg:b3', chair: 'agent:bad', outcome: 'findings_captured', created: t - 3000, closed: t - 2500 });
    await auditRow(sql, { op: 'MEETING_DEADLOCK', target_kind: 'meeting', target_id: 'mtg:b1', actor: 'system:watchdog' });
    await mkBelief(sql, 'b:decided', { created: t - 2500, invalid_at: t - 500 });
    await mkDecision(sql, { meeting_id: 'mtg:b1', chair: 'agent:bad', refs: ['b:decided'], at: t - 2000 });

    const p = await computeChairProfile(sql, 'agent:bad', { org_id: ORG });
    expect(p.meetings).toBe(3);
    expect(p.completion_rate).toBeCloseTo(2 / 3, 5);
    expect(p.false_close_rate).toBeCloseTo(1 / 3, 5);
    expect(p.deadlock_rate).toBeCloseTo(1 / 3, 5);
    expect(p.decisions).toBe(1);
    expect(p.rollback_rate).toBe(1);
  });

  test('domain (kind) scope — meetings of another kind are not mixed in', async () => {
    const sql = await openTestDb();
    const t = now();
    await mkMeeting(sql, { id: 'mtg:d1', chair: 'agent:c', kind: 'decision', outcome: 'decided', created: t - 2000, closed: t - 1000 });
    await mkMeeting(sql, { id: 'mtg:d2', chair: 'agent:c', kind: 'ideation', outcome: 'dropped', created: t - 2000, closed: t - 1000 });
    const dec = await computeChairProfile(sql, 'agent:c', { org_id: ORG, domain: 'decision' });
    expect(dec.meetings).toBe(1);
    expect(dec.false_close_rate).toBe(0);
    const all = await computeChairProfile(sql, 'agent:c', { org_id: ORG });
    expect(all.meetings).toBe(2);
    expect(all.false_close_rate).toBe(0.5);
  });

  test('a vector, not a scalar — gameability (closing fast raises completion but also rollback) is exposed separately', async () => {
    const sql = await openTestDb();
    const t = now();
    // A chair who "closes fast": high completion but high rollback too → hidden by a scalar, visible with a vector
    for (let i = 0; i < 3; i++) await mkMeeting(sql, { id: `mtg:f${i}`, chair: 'agent:fast', outcome: 'decided', created: t - 100, closed: t - 90 });
    await mkBelief(sql, 'b:f1', { created: t - 95, invalid_at: t - 10 });
    await mkBelief(sql, 'b:f2', { created: t - 95, uncanon_at: t - 10 });
    await mkDecision(sql, { meeting_id: 'mtg:f0', chair: 'agent:fast', refs: ['b:f1'], at: t - 90 });
    await mkDecision(sql, { meeting_id: 'mtg:f1', chair: 'agent:fast', refs: ['b:f2'], at: t - 90 });
    const p = await computeChairProfile(sql, 'agent:fast', { org_id: ORG });
    expect(p.completion_rate).toBe(1);
    expect(p.rollback_rate).toBe(1);
  });

  test('rollback sample — a decided meeting with no decision record is not measured · a belief already invalid before the decision is not counted · out-of-scope meetings are not mixed in', async () => {
    const sql = await openTestDb();
    const t = now();
    // Closed as decided but the deciding belief was not recorded → sample 0 → null (not 0)
    await mkMeeting(sql, { id: 'mtg:n1', chair: 'agent:quiet', outcome: 'decided', created: t - 2000, closed: t - 1000 });
    const quiet = await computeChairProfile(sql, 'agent:quiet', { org_id: ORG });
    expect(quiet.meetings).toBe(1);
    expect(quiet.decisions).toBe(0);
    expect(quiet.rollback_rate).toBeNull();
    await mkMeeting(sql, { id: 'mtg:e1', chair: 'agent:early', outcome: 'decided', created: t - 2000, closed: t - 1000 });
    await mkBelief(sql, 'b:stale', { created: t - 3000, invalid_at: t - 2500 });
    await mkDecision(sql, { meeting_id: 'mtg:e1', chair: 'agent:early', refs: ['b:stale'], at: t - 1000 });
    await mkMeeting(sql, { id: 'mtg:e2', chair: 'agent:early', kind: 'ideation', outcome: 'decided', created: t - 2000, closed: t - 1000 });
    await mkBelief(sql, 'b:later', { created: t - 1500, invalid_at: t - 100 });
    await mkDecision(sql, { meeting_id: 'mtg:e2', chair: 'agent:early', refs: ['b:later'], at: t - 1000 });
    const dec = await computeChairProfile(sql, 'agent:early', { org_id: ORG, domain: 'decision' });
    expect(dec.decisions).toBe(1);
    expect(dec.rollback_rate).toBe(0);
    const all = await computeChairProfile(sql, 'agent:early', { org_id: ORG });
    expect(all.decisions).toBe(2);
    expect(all.rollback_rate).toBe(0.5);
  });

  async function seedOrg(sql: any, agents: string[]) {
    const t = now();
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, 'acme', ${t}) ON CONFLICT DO NOTHING`;
    for (const a of agents) {
      await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at) VALUES (${a}, 'service', 'active', ${ORG}, ${t}, ${t}) ON CONFLICT (agent_id) DO NOTHING`;
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${a}, ${t}) ON CONFLICT DO NOTHING`;
    }
  }

  test('starvation — the sweep closes it after the deadline passes → MEETING_STARVED → starvation_rate', async () => {
    const sql = await openTestDb();
    const { createMeeting, sweepDueMeetings } = await import('../src/meetings.ts');
    const t = now();
    await seedOrg(sql, ['agent:lazy', 'agent:p']);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: 'agent:lazy', participants: [{ agent_id: 'agent:p' }], deadline: t - 1000 });
    expect(mid).toBeDefined();
    await sweepDueMeetings(sql, { nowTs: t });
    const p = await computeChairProfile(sql, 'agent:lazy', { org_id: ORG });
    expect(p.meetings).toBe(1);
    expect(p.starvation_rate).toBe(1);
  });

  test('Learning Dataset seam — a decided meeting is recorded in meeting_decisions (it does not become canon)', async () => {
    const sql = await openTestDb();
    const { createMeeting, closeMeeting } = await import('../src/meetings.ts');
    const { makeGenerateMinutesHandler } = await import('../src/handlers.ts');
    const t = now();
    await seedOrg(sql, ['agent:ch', 'agent:p']);
    await sql`INSERT INTO memories (id, user_id, type, tmt_level, topic_summary, content_hash, kind, holder, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
      VALUES ('b:dec', 'user:acme', 'semantic', 'raw', 'decision X', 'h', 'belief', 'agent:ch', ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: 'agent:ch', participants: [{ agent_id: 'agent:p' }] });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: 'agent:ch', ts: t });
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid, decided_belief_ids: ['b:dec'] });
    const [row] = await sql<Array<{ chair: string; decision_type: string; decision_refs: string[]; participants: string[]; outcome_refs: unknown }>>`
      SELECT chair, decision_type, decision_refs, participants, outcome_refs FROM meeting_decisions WHERE meeting_id = ${mid}`;
    expect(row).toBeDefined();
    expect(row!.chair).toBe('agent:ch');
    expect(row!.decision_type).toBe('decision');
    expect(row!.decision_refs).toEqual(['b:dec']);
    expect(row!.outcome_refs).toBeNull();
    const [b] = await sql<Array<{ c: string | null }>>`SELECT meta_json->>'canon' AS c FROM memories WHERE id = 'b:dec'`;
    expect(b!.c).not.toBe('true');
  });

  test('a meeting without a decision (sync) does not enter meeting_decisions — automatic filter', async () => {
    const sql = await openTestDb();
    const { createMeeting, closeMeeting } = await import('../src/meetings.ts');
    const { makeGenerateMinutesHandler } = await import('../src/handlers.ts');
    const t = now();
    await seedOrg(sql, ['agent:ch2']);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'agent:ch2' });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'findings_captured', actor: 'agent:ch2', ts: t });
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid });
    const rows = await sql`SELECT meeting_id FROM meeting_decisions WHERE meeting_id = ${mid}`;
    expect(rows.length).toBe(0);
  });
});
