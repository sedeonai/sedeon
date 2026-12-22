import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { createUrgentReport } from '../src/urgent-reports.ts';
import {
  createWakeIntent, claimWakeIntents, expireWakeIntents, listWakeIntents, listWakeIntentsWindow, wakeListNote, countWakeIntents,
  pendingWakeAgents, describeWakeIntents, wakeStats, WAKE_LIST_MAX_LIMIT, WAKE_STALL_CLAIMS,
} from '../src/wake-intents.ts';
import { listGaps, stageOf, gapListNote, GAP_LIST_MAX_LIMIT, GAP_LIST_DEFAULT_LIMIT } from '../src/platform-gaps.ts';
import { listAnomalies, listAnomaliesWindow, anomalyListNote } from '../src/anomaly.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:ww';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; status?: 'active' | 'suspended'; registeredIn?: string; join?: boolean } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, NULL, ${o.status ?? 'active'}, ${o.registeredIn ?? ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, status = EXCLUDED.status, org_id = EXCLUDED.org_id`;
  if (o.join !== false) await addOrgMember(sql, ORG, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human' });
  for (const a of ['agent:a', 'agent:b']) await member(sql, a);
  return sql;
}
const W = (sql: DB, agent: string, source_id: string, t: number) =>
  createWakeIntent(sql, { org_id: ORG, agent_id: agent, reason: 'urgent_report', source_kind: 'urgent_report', source_id, t });
async function throws(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) { return (e as Error).message; }
}

describe('wake intents', () => {
  test('the default is the intents waiting now (oldest first) — waiting intents show even when old history fills the cap · history is newest first · all puts waiting first · count · cursor', async () => {
    const sql = await fresh();
    const t = now() - 10_000;
    for (let i = 1; i <= 3; i++) {
      await W(sql, 'agent:a', `R${i}`, t + i);
      await expireWakeIntents(sql, { org_id: ORG, source_kind: 'urgent_report', source_id: `R${i}`, t: t + 50 });
    }
    await W(sql, 'agent:a', 'R4', t + 100);
    await W(sql, 'agent:b', 'R5', t + 200);
    const open = await listWakeIntentsWindow(sql, { org_id: ORG });
    expect([open.state, open.rows.map(i => i.source_id)]).toEqual(['open', ['R4', 'R5']]);
    expect(open.window).toEqual({ shown: 2, total: 2, omitted: 0, more: false, limit: 200, order: 'oldest first (the order executors claim in)' });
    expect(wakeListNote(open)).toBe('2 pending or claimed wake intents (all shown · oldest first (the order executors claim in))');
    const all1 = await listWakeIntentsWindow(sql, { org_id: ORG, state: 'all', limit: 2 });
    expect(all1.rows.map(i => i.source_id)).toEqual(['R5', 'R4']);
    expect(all1.window).toEqual({ shown: 2, total: 5, omitted: 3, more: true, limit: 2, order: 'pending and claimed first, then newest first' });
    expect(wakeListNote(all1)).toContain('showing 2 of 5 wake intents');
    const all2 = await listWakeIntentsWindow(sql, { org_id: ORG, state: 'all', limit: 2, cursor: all1.next_cursor! });
    const all3 = await listWakeIntentsWindow(sql, { org_id: ORG, state: 'all', limit: 2, cursor: all2.next_cursor! });
    expect([...all2.rows, ...all3.rows].map(i => i.source_id)).toEqual(['R3', 'R2', 'R1']);
    expect(all3.next_cursor).toBeNull();
    expect((await listWakeIntentsWindow(sql, { org_id: ORG, state: 'expired' })).rows.map(i => i.source_id)).toEqual(['R3', 'R2', 'R1']);
    expect((await listWakeIntentsWindow(sql, { org_id: ORG, state: 'all', limit: 5000 })).window.limit).toBe(WAKE_LIST_MAX_LIMIT);
    expect(await throws(listWakeIntentsWindow(sql, { org_id: ORG, state: 'nope' as never }))).toContain("unknown state 'nope'");
    expect(await throws(listWakeIntentsWindow(sql, { org_id: ORG, cursor: 'x' }))).toContain('cursor');
    expect(await countWakeIntents(sql, { org_id: ORG, state: 'pending' })).toBe(2);
    expect(await countWakeIntents(sql, { org_id: ORG, agent_id: 'agent:a', state: 'expired' })).toBe(3);
    expect((await listWakeIntents(sql, { org_id: ORG, agent_ids: ['agent:b'] })).map(i => i.source_id)).toEqual(['R5']);
  });

  test('the residents to defer are picked by SQL — 205 old waiting intents of a human do not hide the intents of residents', async () => {
    const sql = await fresh();
    const t = now() - 100_000;
    await sql`
      INSERT INTO wake_intents (id, org_id, agent_id, reason, source_kind, source_id, dedupe_key, state, created_at)
      SELECT 'WI-h-' || lpad(g::text, 3, '0'), ${ORG}, 'user:h', 'urgent_report', 'urgent_report', 'U' || g, 'urgent_report:urgent_report:U' || g, 'pending', ${t}::bigint + g
        FROM generate_series(1, 205) g`;
    await W(sql, 'agent:a', 'R-resident', now());
    const residents = ['agent:a', 'agent:b'];
    expect((await listWakeIntents(sql, { org_id: ORG, state: 'pending' })).filter(i => residents.includes(i.agent_id))).toEqual([]);
    expect(await pendingWakeAgents(sql, { org_id: ORG, agent_ids: residents })).toEqual(['agent:a']);
    expect(await pendingWakeAgents(sql, { org_id: ORG })).toEqual(['user:h', 'agent:a']);
    expect(await countWakeIntents(sql, { org_id: ORG, agent_id: 'user:h', state: 'pending' })).toBe(205);
  });

  test('intents of a suspended member · a non-member registered in another organization are not claimed (held) — when the suspension is lifted they are picked up again', async () => {
    const sql = await fresh();
    await member(sql, 'agent:s', { status: 'suspended' });
    await ensureOrg(sql, 'org:else', 'org:else');
    await member(sql, 'agent:z', { registeredIn: 'org:else', join: false });
    const t = now() - 60_000;
    await W(sql, 'agent:s', 'R-s', t);
    await W(sql, 'agent:z', 'R-z', t + 1);
    await W(sql, 'agent:a', 'R-a', t + 2);
    await W(sql, 'agent:ghost', 'R-g', t + 3);         // a principal with no registration row — nothing to judge by, so it is left as it is
    const c1 = await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, t: t + 10 });
    expect(c1!.agent_id).toBe('agent:a');
    const c2 = await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, t: t + 11 });
    expect(c2!.agent_id).toBe('agent:ghost');
    expect(await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, t: t + 12 })).toBeNull();
    expect((await listWakeIntents(sql, { org_id: ORG, agent_ids: ['agent:s', 'agent:z'] })).map(i => i.state)).toEqual(['pending', 'pending']);
    await sql`UPDATE agents SET status = 'active' WHERE agent_id = 'agent:s'`;
    expect((await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, t: t + 13 }))!.agent_id).toBe('agent:s');
  });

  test(`an intent that ended ${WAKE_STALL_CLAIMS} times without a trace is stalled — it is claimed no more so another resident is picked, and the human owner is told once · stats · it expires when the source closes`, async () => {
    const sql = await fresh();
    const t = now() + 1000;                              // after the join audit (actor = member) — so that row is not read as "the first action after the wake"
    const stuck = await W(sql, 'agent:a', 'R-stuck', t);
    expect((await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, lease_ms: 1000, t: t + 10 }))!.agent_id).toBe('agent:a');
    expect((await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, lease_ms: 1000, t: t + 2000 }))!.intents[0]!.claim_count).toBe(2);
    await W(sql, 'agent:b', 'R-other', t + 3000);
    const c = await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, t: t + 4000 });           // default lease — so it is not picked up again below
    expect(c!.agent_id).toBe('agent:b');
    const notices = async () => [...await sql<Array<{ to_agent: string; payload: { wake_stalled: { agent_id: string; intent_ids: string[]; claims: number } } }>>`
      SELECT to_agent, payload FROM messages WHERE payload ? 'wake_stalled' ORDER BY ts, id`];
    expect((await notices()).map(n => [n.to_agent, n.payload.wake_stalled.agent_id, n.payload.wake_stalled.intent_ids, n.payload.wake_stalled.claims]))
      .toEqual([['user:h', 'agent:a', [stuck.id], WAKE_STALL_CLAIMS]]);
    expect(await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, t: t + 9000 })).toBeNull();
    expect((await notices()).length).toBe(1);
    expect((await wakeStats(sql, { org_id: ORG, t: t + 9000 })).stalled).toBe(1);
    expect(await expireWakeIntents(sql, { org_id: ORG, source_kind: 'urgent_report', source_id: 'R-stuck', t: t + 9500 })).toBe(1);
    expect((await wakeStats(sql, { org_id: ORG, t: t + 9600 })).stalled).toBe(0);
  });

  test('wake reason — when the reason is truncated or there are more lines, a marker and the tool to read the full text · when everything fits, as it is', async () => {
    const sql = await fresh();
    const msg = async () => `message:${await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'chat', org_id: ORG, payload: { body: 'x' } })}`;
    const two = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'first line\nsecond line', source_ref: await msg() })).report;
    const long = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'x'.repeat(200), source_ref: await msg() })).report;
    const short = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'short reason', source_ref: await msg() })).report;
    const lines = await describeWakeIntents(sql, await listWakeIntents(sql, { org_id: ORG, agent_id: 'user:h' }));
    expect(lines).toEqual([
      `urgent report ${two.id} (unassigned): first line… [+12 chars — full text: urgent.list id=${two.id}] [urgent_report]`,
      `urgent report ${long.id} (unassigned): ${'x'.repeat(160)}… [+40 chars — full text: urgent.list id=${long.id}] [urgent_report]`,
      `urgent report ${short.id} (unassigned): short reason [urgent_report]`,
    ]);
  });
});

describe('platform gap · anomaly', () => {
  async function gap(sql: DB, id: string, o: { state: string; classification?: string | null; disposition?: string | null; updated_at: number }): Promise<void> {
    await sql`INSERT INTO platform_gaps (id, org_id, filed_by, blocked_capability, missing_kind, missing, evidence, tried, blocks, content_hash,
                                         state, classification, disposition, created_at, updated_at)
              VALUES (${id}, ${ORG}, 'agent:a', 'cap', 'tool', 'm', 'e', 't', 'b', ${`h-${id}`}, ${o.state}, ${o.classification ?? null}, ${o.disposition ?? null},
                      ${o.updated_at}, ${o.updated_at})`;
  }

  test('stage filtering is in SQL — an old awaiting_triage outside the latest 500 also shows · count · cursor · cap report', async () => {
    const sql = await fresh();
    const t = now();
    await gap(sql, 'G-old-open', { state: 'open', updated_at: t - 1_000_000_000 });
    await sql`INSERT INTO platform_gaps (id, org_id, filed_by, blocked_capability, missing_kind, missing, evidence, tried, blocks, content_hash, state, created_at, updated_at)
              SELECT 'G-v-' || lpad(g::text, 3, '0'), ${ORG}, 'agent:a', 'cap', 'tool', 'm', 'e', 't', 'b', 'hv' || g, 'verified', ${t}::bigint - g, ${t}::bigint - g
                FROM generate_series(1, 505) g`;
    const triage = await listGaps(sql, { org_id: ORG, stage: 'awaiting_triage' });
    expect([triage.rows.map(g => g.id), triage.more, triage.window.total]).toEqual([['G-old-open'], false, 1]);
    const v1 = await listGaps(sql, { org_id: ORG, stage: 'verified', limit: 50 });
    expect(v1.window).toEqual({ shown: 50, total: 505, omitted: 455, more: true, limit: 50, order: 'most recently updated first' });
    const v2 = await listGaps(sql, { org_id: ORG, stage: 'verified', limit: 50, cursor: v1.next_cursor! });
    expect(new Set([...v1.rows, ...v2.rows].map(g => g.id)).size).toBe(100);
    expect(v2.window.total).toBe(455);
    expect((await listGaps(sql, { org_id: ORG })).window.total).toBe(506);
    expect((await listGaps(sql, { org_id: ORG, limit: 500 })).window.limit).toBe(GAP_LIST_MAX_LIMIT);
    expect((await listGaps(sql, { org_id: ORG, limit: Number('x') })).window.limit).toBe(GAP_LIST_DEFAULT_LIMIT);
    expect(gapListNote(v1.window, 'verified', v1.next_cursor)).toContain('showing 50 of 505 platform gaps at stage verified (most recently updated first) — 455 not shown; pass cursor=');
    expect(await throws(listGaps(sql, { org_id: ORG, cursor: '@@' }))).toContain('cursor');
  });

  test('the stage computed by SQL = stageOf — every combination of state · classification · disposition · prefix stage (not_a_platform_gap)', async () => {
    const sql = await fresh();
    const t = now();
    const combos: Array<{ state: string; classification: string | null; disposition: string | null }> = [];
    for (const state of ['open', 'reopened', 'resolved', 'verified', 'withdrawn']) combos.push({ state, classification: null, disposition: null });
    for (const classification of [null, 'authority_can_do', 'org_can_do', 'duplicate', 'platform_gap', 'indeterminate']) {
      for (const disposition of [null, 'accepted', 'wont_fix']) combos.push({ state: 'triaged', classification, disposition });
    }
    for (const [i, c] of combos.entries()) await gap(sql, `G-c-${String(i).padStart(2, '0')}`, { ...c, updated_at: t - i });
    const all = (await listGaps(sql, { org_id: ORG, limit: 50 })).rows;
    expect(all.length).toBe(combos.length);
    const stages = [...new Set(all.map(g => g.stage!)), 'not_a_platform_gap', 'nothing_like_this'];
    for (const s of stages) {
      const want = all.filter(g => g.stage === s || g.stage!.startsWith(`${s}:`)).map(g => g.id).sort();
      const got = (await listGaps(sql, { org_id: ORG, stage: s, limit: 50 })).rows.map(g => g.id).sort();
      expect({ s, got }).toEqual({ s, got: want });
    }
    expect(all.every(g => g.stage === stageOf(g))).toBe(true);
  });

  test('anomaly list window — total · cursor · the same time is decided by id', async () => {
    const sql = await fresh();
    const t = now();
    for (const [id, ts] of [['A-1', t - 30], ['A-2', t - 20], ['A-3', t - 20]] as const) {
      await sql`INSERT INTO anomalies (id, org_id, parent_id, detected_at, updated_at, state) VALUES (${id}, ${ORG}, 'p', ${ts}, ${ts}, 'suspected')`;
    }
    const p1 = await listAnomaliesWindow(sql, { org_id: ORG, limit: 2 });
    expect(p1.rows.map(a => a.id)).toEqual(['A-3', 'A-2']);
    expect(p1.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'most recently updated first' });
    expect(anomalyListNote(p1.window, p1.next_cursor)).toContain('showing 2 of 3 anomaly cases');
    const p2 = await listAnomaliesWindow(sql, { org_id: ORG, limit: 2, cursor: p1.next_cursor! });
    expect([p2.rows.map(a => a.id), p2.next_cursor]).toEqual([['A-1'], null]);
    expect((await listAnomalies(sql, { org_id: ORG })).map(a => a.id)).toEqual(['A-3', 'A-2', 'A-1']);
    expect(await throws(listAnomaliesWindow(sql, { org_id: ORG, cursor: 'nope' }))).toContain('cursor');
  });
});
