import { test, expect, describe, afterAll, afterEach, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  scanAttention, triageAttention, computeScore, upsertAttentionItem, isMeetingEligible,
  loadPriorityPolicy, DEFAULT_PRIORITY_POLICY, type PriorityPolicy,
  loadResolutionPolicy, DEFAULT_RESOLUTION_POLICY,
} from '../src/attention.ts';
import { MEETING_AUTOCONVENE_CAP, createMeeting, spawnDecisionMeeting } from '../src/meetings.ts';
import { setOrgMemory } from '../src/org.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:attn';
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function seedOffTrackKR(sql: SQL, id: string, target: number, current: number, kr_type = 'committed') {
  const mid = 'm-' + id;
  await sql`INSERT INTO metrics (id, org_id, name, unit, current_value, observed_at, status, created_at, updated_at)
            VALUES (${mid}, ${ORG}, ${'metric ' + id}, 'count', ${current}, ${now()}, 'active', ${now()}, ${now()})`;
  await sql`INSERT INTO key_results (id, org_id, objective_ref, description, metric_id, target, direction, baseline, status, kr_type, created_at, updated_at)
            VALUES (${id}, ${ORG}, 'O1', ${'KR ' + id}, ${mid}, ${target}, 'increase', 0, 'metric_backed', ${kr_type}, ${now()}, ${now()})`;
}
async function seedFailedJob(sql: SQL, id: string) {
  await sql`INSERT INTO jobs (id, kind, payload, state, triggered_by, created_at, started_at, finished_at, error)
            VALUES (${id}, 'refresh_metrics', ${sql.json({ org_id: ORG })}, 'failed', 'cron', ${now()}, ${now()}, ${now()}, 'boom')`;
}
async function addMember(sql: SQL, agent_id: string) {
  await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${agent_id}, ${now()}) ON CONFLICT DO NOTHING`;
}

describe('Core OS v1 #4 — Attention Runtime', () => {
  beforeEach(async () => { await openTestDb(); });

  test('scan — loads an off-track KR (progress<0.5) as an OFF_TRACK item', async () => {
    const sql = await openTestDb();
    await seedOffTrackKR(sql, 'kr-low', 100, 10);
    await seedOffTrackKR(sql, 'kr-ok', 100, 90);
    const r = await scanAttention(sql, ORG);
    expect(r.created).toBe(1);
    const items = await sql`SELECT * FROM attention_items WHERE org_id = ${ORG} AND type = 'OFF_TRACK'`;
    expect(items.length).toBe(1);
    expect(items[0]!.ref_id).toBe('kr-low');
  });

  test('idempotent — scanning the same off-track twice leaves one open item', async () => {
    const sql = await openTestDb();
    await seedOffTrackKR(sql, 'kr-x', 100, 10);
    await scanAttention(sql, ORG);
    const r2 = await scanAttention(sql, ORG);
    expect(r2.created).toBe(0);
    const items = await sql`SELECT * FROM attention_items WHERE org_id = ${ORG} AND state = 'open'`;
    expect(items.length).toBe(1);
  });

  test('scan — loads a failed watchdog job as a WATCHDOG item', async () => {
    const sql = await openTestDb();
    await seedFailedJob(sql, 'j-fail');
    const r = await scanAttention(sql, ORG);
    expect(r.created).toBe(1);
    const items = await sql`SELECT * FROM attention_items WHERE type = 'WATCHDOG'`;
    expect(items[0]!.ref_id).toBe('j-fail');
  });

  test('computeScore — as age grows without bound, so does the score (prevents starvation)', () => {
    const item = { meta_json: { severity: 0.1, confidence: 0.1 }, first_seen: 0 };
    const young = computeScore(item, DEFAULT_PRIORITY_POLICY, 1000);
    const old = computeScore(item, DEFAULT_PRIORITY_POLICY, DEFAULT_PRIORITY_POLICY.age_ref_ms * 100);
    expect(old).toBeGreaterThan(young);
    expect(old).toBeGreaterThan(DEFAULT_PRIORITY_POLICY.meeting_threshold);
  });

  test('triage — a high-score item with org members automatically convenes a meeting (consumer=meeting)', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-hot', severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    const r = await triageAttention(sql, ORG);
    expect(r.to_meeting).toBe(1);
    const item = (await sql`SELECT * FROM attention_items WHERE ref_id = 'kr-hot'`)[0]!;
    expect(item.state).toBe('consumed');
    expect(item.consumer).toBe('meeting');
    expect(item.meta_json.meeting_id).toBeTruthy();
    const meetings = await sql`SELECT * FROM meetings WHERE org_id = ${ORG}`;
    expect(meetings.length).toBe(1);
  });

  test('concurrent-open cap — a beat opens meetings only up to the cap; the rest stay open and come in score order on the next beat', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    const t = now();
    for (let i = 0; i < 10; i++) {
      await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: `kr-burst-${i}`, severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, t - i * 3600_000);
    }
    const r1 = await triageAttention(sql, ORG, { ts: t });
    expect(r1.to_meeting).toBe(3);
    expect(r1.deferred).toBe(7);
    expect((await sql`SELECT count(*)::int AS c FROM meetings WHERE org_id = ${ORG}`)[0]!.c).toBe(3);
    const got = (await sql<Array<{ spawned_from: string }>>`SELECT spawned_from FROM meetings WHERE org_id = ${ORG} ORDER BY spawned_from`).map(m => m.spawned_from);
    expect(got).toEqual(['kr-burst-7', 'kr-burst-8', 'kr-burst-9']);
    expect((await sql`SELECT count(*)::int AS c FROM attention_items WHERE org_id = ${ORG} AND state = 'open'`)[0]!.c).toBe(7);
    const r2 = await triageAttention(sql, ORG, { ts: t + 60_000 });
    expect(r2.to_meeting).toBe(0);
    expect(r2.deferred).toBe(7);
    await sql`UPDATE meetings SET state = 'closed', closed_at = ${t} WHERE org_id = ${ORG} AND spawned_from = 'kr-burst-9'`;
    const r3 = await triageAttention(sql, ORG, { ts: t + 120_000 });
    expect(r3.to_meeting).toBe(1);
    expect((await sql<Array<{ spawned_from: string }>>`SELECT spawned_from FROM meetings WHERE org_id = ${ORG} AND state <> 'closed' ORDER BY spawned_from`).map(m => m.spawned_from))
      .toEqual(['kr-burst-6', 'kr-burst-7', 'kr-burst-8']);
  });

  test('D3: decision meetings split off by hand do not count against the cap on auto-convened meetings', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    await addMember(sql, 'agent:peer');
    const src = await createMeeting(sql, { org_id: ORG, kind: 'discussion', convener: 'agent:lead', topic: 'pricing', participants: [{ agent_id: 'agent:peer' }] });
    for (let i = 0; i < 3; i++) await spawnDecisionMeeting(sql, { source_meeting_id: src, actor: 'agent:lead', topic: `decide ${i}` });
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-d3', severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    const r = await triageAttention(sql, ORG);
    expect([r.to_meeting, r.deferred]).toEqual([1, 0]);
    expect((await sql`SELECT 1 FROM meetings WHERE org_id = ${ORG} AND spawned_from = 'kr-d3'`).length).toBe(1);
  });

  test('triage — with no org members no meeting opens and ATTENTION_IGNORED is audited (not silently dropped)', async () => {
    const sql = await openTestDb();
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-nomember', severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    const r = await triageAttention(sql, ORG);
    expect(r.to_meeting).toBe(1);
    expect((await sql`SELECT * FROM meetings`).length).toBe(0);
    const alerts = (await queryAudit(sql, { op: 'ATTENTION_IGNORED' })).filter(a => a.target_id === ORG);
    expect(alerts.length).toBe(1);
  });

  test('once the cap is reached for the same ref no more open, and MEETING_LOOP_CAPPED is recorded', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    const REF = 'kr-loop';
    // Build the state where meetings were already opened up to the cap (3) and all closed — the existing dedup cannot see this.
    for (let i = 0; i < MEETING_AUTOCONVENE_CAP; i++) {
      await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, turn_count, spawned_from, created_at)
                VALUES (${'mt-' + i}, ${ORG}, ${'Stalled action: x'}, 'decision', 'agent:lead', 'agent:lead',
                        'closed', 'decided', 0, ${REF}, ${now()})`;
    }
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: REF, severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    await triageAttention(sql, ORG);

    expect((await sql`SELECT id FROM meetings WHERE org_id = ${ORG} AND spawned_from = ${REF}`).length).toBe(MEETING_AUTOCONVENE_CAP);
    // The target is the ref itself — with the org as target we could not ask per ref whether it was already recorded, so records would pile up every beat.
    const capped = (await queryAudit(sql, { op: 'MEETING_LOOP_CAPPED' })).filter(a => a.target_id === REF);
    expect(capped.length).toBe(1);
    expect(capped[0]!.target_kind).toBe('kr');
    expect((capped[0]!.meta_json as { ref_id?: string }).ref_id).toBe(REF);
    // The item closes — otherwise the next beat makes the same judgement again
    const item = (await sql`SELECT * FROM attention_items WHERE ref_id = ${REF}`)[0]!;
    expect(item.state).toBe('consumed');
    expect(item.consumer).toBe('meeting_capped');
  });

  test('the cap signal is recorded once per ref even when beats repeat', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    const REF = 'kr-loop-repeat';
    for (let i = 0; i < MEETING_AUTOCONVENE_CAP; i++) {
      await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, turn_count, spawned_from, created_at)
                VALUES (${'mtr-' + i}, ${ORG}, 'x', 'decision', 'agent:lead', 'agent:lead',
                        'closed', 'decided', 0, ${REF}, ${now()})`;
    }
    // The upsert's ON CONFLICT revives a consumed item as open, so the same ref reaches the cap branch again every beat — the record must still be written once.
    for (let i = 0; i < 3; i++) {
      await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: REF, severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
      await triageAttention(sql, ORG);
    }
    const capped = (await queryAudit(sql, { op: 'MEETING_LOOP_CAPPED' })).filter(a => a.target_id === REF);
    expect(capped.length).toBe(1);
    expect((await sql`SELECT id FROM meetings WHERE org_id = ${ORG} AND spawned_from = ${REF}`).length).toBe(MEETING_AUTOCONVENE_CAP);
  });

  test('below the cap meetings open as usual (the cap does not block the normal path)', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    const REF = 'kr-under';
    await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, turn_count, spawned_from, created_at)
              VALUES ('mt-u1', ${ORG}, 'x', 'decision', 'agent:lead', 'agent:lead', 'closed', 'decided', 0, ${REF}, ${now()})`;
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: REF, severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    await triageAttention(sql, ORG);
    expect((await sql`SELECT id FROM meetings WHERE org_id = ${ORG} AND spawned_from = ${REF}`).length).toBe(2);
    expect((await queryAudit(sql, { op: 'MEETING_LOOP_CAPPED' })).length).toBe(0);
  });

  test('other refs are not affected by the cap', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    for (let i = 0; i < MEETING_AUTOCONVENE_CAP; i++) {
      await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, turn_count, spawned_from, created_at)
                VALUES (${'mt-o' + i}, ${ORG}, 'x', 'decision', 'agent:lead', 'agent:lead', 'closed', 'decided', 0, 'kr-other', ${now()})`;
    }
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-fresh', severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    await triageAttention(sql, ORG);
    expect((await sql`SELECT id FROM meetings WHERE org_id = ${ORG} AND spawned_from = 'kr-fresh'`).length).toBe(1);
  });

  test('triage — a low score goes to briefing or is held (stays open and is re-evaluated)', async () => {
    const sql = await openTestDb();
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-mild', severity: 0.1, confidence: 0.1 }, now());
    const r = await triageAttention(sql, ORG);
    expect(r.to_meeting).toBe(0);
    expect(r.to_briefing + r.held).toBe(1);
  });

  test('end of starvation — even a very old weak item eventually goes to a meeting (age passes the threshold)', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    const old = now() - DEFAULT_PRIORITY_POLICY.age_ref_ms * 100;
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-old', severity: 0.1, confidence: 0.1, meta: { kr_type: 'committed' } }, old);
    const r = await triageAttention(sql, ORG);
    expect(r.to_meeting).toBe(1);
  });

  test('priority_policy — loaded from governance memory, default when absent', async () => {
    const sql = await openTestDb();
    expect(await loadPriorityPolicy(sql, ORG)).toEqual(DEFAULT_PRIORITY_POLICY);
    const custom: PriorityPolicy = { ...DEFAULT_PRIORITY_POLICY, meeting_threshold: 0.99 };
    await setOrgMemory(sql, { user_id: ORG, org_id: ORG, kind: 'priority_policy', content: JSON.stringify(custom), ts: now() });
    const loaded = await loadPriorityPolicy(sql, ORG);
    expect(loaded.meeting_threshold).toBe(0.99);
  });

  test('automatic convening sets deadline and spawned_from, and never convenes twice for the same ref_id (dedup)', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-dup', severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    const r1 = await triageAttention(sql, ORG);
    expect(r1.to_meeting).toBe(1);
    const m1 = await sql`SELECT * FROM meetings WHERE org_id = ${ORG}`;
    expect(m1.length).toBe(1);
    expect(m1[0]!.spawned_from).toBe('kr-dup');
    expect(Number(m1[0]!.deadline)).toBeGreaterThan(0);

    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-dup', severity: 1, confidence: 1, meta: { kr_type: 'committed' } }, now());
    await triageAttention(sql, ORG);
    const m2 = await sql`SELECT * FROM meetings WHERE org_id = ${ORG}`;
    expect(m2.length).toBe(1);
    const item = (await sql`SELECT * FROM attention_items WHERE ref_id = 'kr-dup' AND state = 'consumed' ORDER BY updated_at DESC LIMIT 1`)[0]!;
    expect(item.consumer).toBe('meeting_pending');
  });

  test('Event→Issue — re-detection re-opens a triaged/consumed issue (first_seen is kept, so age accumulates)', async () => {
    const sql = await openTestDb();
    const t0 = now();
    await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-issue', severity: 0.8, confidence: 1 }, t0);
    await sql`UPDATE attention_items SET state = 'triaged' WHERE org_id = ${ORG} AND ref_id = 'kr-issue'`;
    const r = await upsertAttentionItem(sql, ORG, { type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-issue', severity: 0.9, confidence: 1 }, t0 + 50_000);
    expect(r.created).toBe(false);
    const items = await sql`SELECT * FROM attention_items WHERE org_id = ${ORG} AND ref_id = 'kr-issue'`;
    expect(items.length).toBe(1);
    expect(items[0]!.state).toBe('open');
    expect(Number(items[0]!.first_seen)).toBe(t0);
  });

  test('Issue resolution — when the condition disappears scan closes it (only unresolved issues stay alive)', async () => {
    const sql = await openTestDb();
    await seedOffTrackKR(sql, 'kr-recover', 100, 10);
    await scanAttention(sql, ORG);
    expect((await sql`SELECT state FROM attention_items WHERE ref_id='kr-recover'`)[0]!.state).toBe('open');
    await sql`UPDATE metrics SET current_value = 80 WHERE id = 'm-kr-recover'`;
    const r = await scanAttention(sql, ORG);
    expect(r.resolved).toBeGreaterThanOrEqual(1);
    expect((await sql`SELECT state FROM attention_items WHERE ref_id='kr-recover'`)[0]!.state).toBe('closed');
  });
});

describe('Core OS v1 #2 — meeting eligibility seam (kr_type)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('OFF_TRACK is eligible only for committed; aspirational/learning are excluded and the other types are eligible', () => {
    const off = (kr_type?: string) => ({ type: 'OFF_TRACK' as const, meta_json: kr_type ? { kr_type } : {} });
    expect(isMeetingEligible(off('committed'))).toBe(true);
    expect(isMeetingEligible(off('aspirational'))).toBe(false);
    expect(isMeetingEligible(off('learning'))).toBe(false);
    expect(isMeetingEligible({ type: 'WATCHDOG', meta_json: {} })).toBe(true);
    expect(isMeetingEligible({ type: 'REALITY_TXN', meta_json: {} })).toBe(true);
    expect(isMeetingEligible({ type: 'STALE_ACTION', meta_json: {} })).toBe(true);
  });

  test('an aspirational off-track convenes no meeting (briefing); only committed does', async () => {
    const sql = await openTestDb();
    await addMember(sql, 'agent:lead');
    await seedOffTrackKR(sql, 'kr-asp', 100, 1, 'aspirational');
    await seedOffTrackKR(sql, 'kr-com', 100, 1, 'committed');
    await scanAttention(sql, ORG);
    const r = await triageAttention(sql, ORG);
    expect(r.to_meeting).toBe(1);
    const meetings = await sql`SELECT spawned_from FROM meetings WHERE org_id = ${ORG}`;
    expect(meetings.length).toBe(1);
    expect(meetings[0]!.spawned_from).toBe('kr-com');
    // An aspirational item is not consumed by a meeting — no responsible party is assigned yet, so it is 'unassigned'.
    const asp = (await sql`SELECT consumer FROM attention_items WHERE ref_id = 'kr-asp'`)[0]!;
    expect(asp.consumer).not.toBe('meeting');
    expect(asp.consumer).toBe('unassigned');
  });
});

describe('Resolution selection (REALITY_TXN only)', () => {
  const RORG = 'org:resel';
  beforeEach(async () => { await openTestDb(); delete process.env['SEDEON_RESOLUTION_SELECTION']; });
  afterEach(() => { delete process.env['SEDEON_RESOLUTION_SELECTION']; });

  async function member(sql: SQL) {
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${RORG}, ${RORG}, ${now()}) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${RORG}, 'agent:a', ${now()}) ON CONFLICT DO NOTHING`;
  }
  // Give a low severity so the score falls below briefing — to show that it still becomes a meeting by type-awareness.
  async function lowScoreRealityTxn(sql: SQL, intent: string, status: 'failed' | 'unknown') {
    await upsertAttentionItem(sql, RORG, {
      type: 'REALITY_TXN', ref_kind: 'intent', ref_id: intent, severity: 0.1, confidence: 1,
      meta: { status, action_kind: 'create_issue' },
    }, now());
  }

  test('gate off — a failed REALITY_TXN follows the current score routing (no candidate)', async () => {
    const sql = await openTestDb();
    await member(sql);
    await lowScoreRealityTxn(sql, 'i-off', 'failed');
    const r = await triageAttention(sql, RORG);
    expect(r.to_meeting).toBe(0);
    const it = (await sql`SELECT * FROM attention_items WHERE ref_id='i-off'`)[0]!;
    expect(it.meta_json.resolution_candidates).toBeUndefined();
  });

  test('gate on — a failed REALITY_TXN becomes a meeting with a candidate attached even at a low score (resolves type-blindness)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';
    await member(sql);
    await lowScoreRealityTxn(sql, 'i-fail', 'failed');
    const r = await triageAttention(sql, RORG);
    expect(r.to_meeting).toBe(1);
    const it = (await sql`SELECT * FROM attention_items WHERE ref_id='i-fail'`)[0]!;
    expect(it.consumer).toBe('meeting');
    expect(it.meta_json.resolution_candidates).toEqual(['reconcile', 'abandon', 'meeting']);
    expect(it.meta_json.meeting_id).toBeTruthy();
  });

  test('gate on — unknown is not intercepted (yields to Recover Observation; current routing, no candidate)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';
    await member(sql);
    await lowScoreRealityTxn(sql, 'i-unk', 'unknown');
    const r = await triageAttention(sql, RORG);
    expect(r.to_meeting).toBe(0);
    const it = (await sql`SELECT * FROM attention_items WHERE ref_id='i-unk'`)[0]!;
    expect(it.meta_json.resolution_candidates).toBeUndefined();
  });

  test('gate on — the meeting topic includes status and action_kind', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';
    await member(sql);
    await lowScoreRealityTxn(sql, 'i-topic', 'failed');
    await triageAttention(sql, RORG);
    const m = (await sql`SELECT topic FROM meetings WHERE spawned_from='i-topic'`)[0]!;
    expect(m.topic).toContain('failed');
    expect(m.topic).toContain('create_issue');
  });

  test('safety — attaching a candidate is pure metadata; triage does not mutate actions automatically', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';
    await member(sql);
    await lowScoreRealityTxn(sql, 'i-r11', 'failed');
    await triageAttention(sql, RORG);
    const n = (await sql`SELECT count(*)::int AS c FROM actions WHERE org_id=${RORG}`)[0]!;
    expect(n.c).toBe(0);
  });

  test('gate on — OFF_TRACK is not type-aware (current score routing, no candidate)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';
    await member(sql);
    await upsertAttentionItem(sql, RORG, {
      type: 'OFF_TRACK', ref_kind: 'kr', ref_id: 'kr-x', severity: 0.1, confidence: 1, meta: { description: 'x' },
    }, now());
    const r = await triageAttention(sql, RORG);
    expect(r.to_meeting).toBe(0);
    const it = (await sql`SELECT * FROM attention_items WHERE ref_id='kr-x'`)[0]!;
    expect(it.meta_json.resolution_candidates).toBeUndefined();
  });

  test('loadResolutionPolicy — the seed value when present, DEFAULT otherwise', async () => {
    const sql = await openTestDb();
    expect(await loadResolutionPolicy(sql, RORG)).toEqual(DEFAULT_RESOLUTION_POLICY);
    await setOrgMemory(sql, {
      user_id: RORG, org_id: RORG, kind: 'resolution_policy',
      content: JSON.stringify({ ...DEFAULT_RESOLUTION_POLICY, candidates_failed: ['abandon', 'meeting'] }),
    });
    const p = await loadResolutionPolicy(sql, RORG);
    expect(p.candidates_failed).toEqual(['abandon', 'meeting']);
  });

  test('corrupt JSON → DEFAULT fallback (the circuit does not stop)', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: RORG, org_id: RORG, kind: 'resolution_policy', content: 'not json{' });
    expect(await loadResolutionPolicy(sql, RORG)).toEqual(DEFAULT_RESOLUTION_POLICY);
  });
});

describe('NEW_PROPOSAL — a pending human decision enters the attention queue', () => {
  beforeEach(async () => { await openTestDb(); });
  const O = 'org:attn-prop';
  const mkObjective = async (sql: SQL, id: string, ref: string, status: string): Promise<void> => {
    await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, created_at, updated_at)
              VALUES (${id}, ${O}, ${ref}, ${'T ' + ref}, ${status}, ${now()}, ${now()})`;
  };

  test('a proposed objective and a proposed KR of an active objective are loaded · a rejected one is not', async () => {
    const sql = await openTestDb();
    await mkObjective(sql, 'o-pending', 'O1', 'proposed');
    await mkObjective(sql, 'o-active', 'O2', 'active');
    await mkObjective(sql, 'o-rejected', 'O3', 'rejected');
    await sql`INSERT INTO key_results (id, org_id, objective_id, objective_ref, description, status, kr_type, review_status, created_at, updated_at)
              VALUES ('kr-wait', ${O}, 'o-active', 'O2', '대기 중인 KR', 'metric_backed', 'learning', 'proposed', ${now()}, ${now()})`;
    await scanAttention(sql, O);
    const items = await sql<Array<{ ref_kind: string; ref_id: string }>>`
      SELECT ref_kind, ref_id FROM attention_items WHERE org_id = ${O} AND type = 'NEW_PROPOSAL' ORDER BY ref_id`;
    expect(items.map(i => i.ref_id)).toEqual(['kr-wait', 'o-pending']);
    expect(items.find(i => i.ref_id === 'kr-wait')!.ref_kind).toBe('kr');
  });

  test('a KR of a proposed objective is also loaded · a KR of a rejected/closed objective is not', async () => {
    const sql = await openTestDb();
    await mkObjective(sql, 'o-prop', 'O1', 'proposed');
    await mkObjective(sql, 'o-rej', 'O2', 'rejected');
    await mkObjective(sql, 'o-closed', 'O3', 'closed');
    for (const [id, obj] of [['kr-under-proposed', 'o-prop'], ['kr-under-rejected', 'o-rej'], ['kr-under-closed', 'o-closed']]) {
      await sql`INSERT INTO key_results (id, org_id, objective_id, objective_ref, description, status, kr_type, review_status, created_at, updated_at)
                VALUES (${id!}, ${O}, ${obj!}, 'O?', ${'KR ' + id!}, 'metric_backed', 'committed', 'proposed', ${now()}, ${now()})`;
    }
    await scanAttention(sql, O);
    const krs = await sql<Array<{ ref_id: string }>>`
      SELECT ref_id FROM attention_items WHERE org_id = ${O} AND type = 'NEW_PROPOSAL' AND ref_kind = 'kr'`;
    expect(krs.map(k => k.ref_id)).toEqual(['kr-under-proposed']);
  });

  test('closes once decided (ratify/reject) — it must leave the queue to leave the view', async () => {
    const sql = await openTestDb();
    await mkObjective(sql, 'o-p', 'O1', 'proposed');
    await scanAttention(sql, O);
    expect((await sql`SELECT 1 FROM attention_items WHERE org_id = ${O} AND type = 'NEW_PROPOSAL' AND state <> 'closed'`).length).toBe(1);
    await sql`UPDATE objectives SET status = 'active' WHERE id = 'o-p'`;
    const r = await scanAttention(sql, O);
    expect(r.resolved).toBeGreaterThanOrEqual(1);
    expect((await sql`SELECT 1 FROM attention_items WHERE org_id = ${O} AND type = 'NEW_PROPOSAL' AND state <> 'closed'`).length).toBe(0);
  });

  test('not a meeting subject — a human decision cannot be settled by the organization gathering', () => {
    expect(isMeetingEligible({ type: 'NEW_PROPOSAL', meta_json: {} })).toBe(false);
  });

  test('triage routes it to planning — the place that reads it must be a real consumer', async () => {
    const sql = await openTestDb();
    await mkObjective(sql, 'o-p', 'O1', 'proposed');
    await scanAttention(sql, O);
    await triageAttention(sql, O);
    const [it] = await sql<Array<{ consumer: string }>>`
      SELECT consumer FROM attention_items WHERE org_id = ${O} AND type = 'NEW_PROPOSAL'`;
    expect(it!.consumer).toBe('planning');
  });
});
