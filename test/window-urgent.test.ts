import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember, audit } from '../src/perms.ts';
import { sendMessage, inbox } from '../src/messages.ts';
import { createMeeting } from '../src/meetings.ts';
import {
  createUrgentReport, respondUrgentReport, sweepUrgentLadder, sweepUrgentReports, urgentHistory,
  listUrgentReports, listUrgentReportsWindow, urgentListNote, urgentOpenFirst, urgentPinned, urgentPinnedCount, urgentPinNote,
  URGENT_SENDER, URGENT_PIN_RULE, URGENT_ACK_WINDOW_MS, URGENT_LIST_MAX_LIMIT, URGENT_LIST_DEFAULT_LIMIT, UrgentError,
} from '../src/urgent-reports.ts';
import { pullStopCord, decideStopCord, listStopCords, cordsForViewer, stopCordListNote, STOP_CORD_LIST_MAX_LIMIT, CordError } from '../src/stop-cords.ts';
import {
  listIsolations, listIsolationsWindow, isolationListNote, tokensIssuedBy, getIsolationDetail, IsolationError, ISSUANCE_ATTEMPTS_LIMIT,
} from '../src/member-isolation.ts';
import {
  suspendAgent, requestSuspension, listSuspended, suspensionReview, suspensionReviewWindow, listSuspensionRequestsWindow,
  riskSignalScan, RISK_SIGNAL_WINDOW_MS,
} from '../src/agent-suspension.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:wu';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[]; status?: 'active' | 'suspended'; org?: string; registeredIn?: string } = {}): Promise<void> {
  const t = now();
  const org = o.org ?? ORG;
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, ${o.status ?? 'active'}, ${o.registeredIn ?? org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = EXCLUDED.status, org_id = EXCLUDED.org_id`;
  await addOrgMember(sql, org, id);
}
async function fresh(o: { conv?: boolean } = {}): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human' });
  if (o.conv !== false) await member(sql, 'agent:conv', { caps: ['meeting:convene'] });
  await member(sql, 'agent:holder', { caps: ['agent:suspend', 'agent:resume'] });
  for (const a of ['agent:a', 'agent:b', 'agent:c']) await member(sql, a, { caps: ['messages:send'] });
  return sql;
}
async function msgRef(sql: DB, t: number): Promise<string> {
  return `message:${await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t, payload: { body: 'x' } })}`;
}
async function task(sql: DB, id: string, claimed_by: string): Promise<void> {
  const t = now();
  await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
            VALUES (${id}, ${ORG}, 'generic', ${`ref:${id}`}, 'claimed', ${claimed_by}, ${t}, ${t}, ${t})`;
}
type Pin = { id: string; key: number; subject: string | null; payload: Record<string, unknown> | null };
async function pinOrder(sql: DB, who: string): Promise<Pin[]> {
  const rows = await sql<Array<{ id: string; key: string | number; subject: string | null; payload: Record<string, unknown> | null }>>`
    SELECT id, subject, payload, ${urgentOpenFirst(sql)} AS key FROM messages
     WHERE to_agent = ${who} AND acked_at IS NULL
     ORDER BY ${urgentOpenFirst(sql)} DESC, ts ASC, id ASC`;
  return rows.map(r => ({ ...r, key: Number(r.key) }));
}
const reportIdOf = (p: Pin): string | undefined => (p.payload?.['urgent_report'] as { id?: string } | undefined)?.id;
async function code(p: Promise<unknown>): Promise<number | 'ok'> {
  try { await p; return 'ok'; } catch (e) { return (e as { status?: number }).status ?? -1; }
}

describe('inbox pinning', () => {
  test('only the newest notice per (recipient, report) goes to the front — old notices go behind other mail (not deleted), and return to their place when closed', async () => {
    const sql = await fresh();
    const t = now();
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'user:h', speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t - 100, subject: 'ordinary', payload: { body: 'hi' } });
    const r = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'a control failed', source_ref: await msgRef(sql, t - 50), t })).report;
    // escalation ladder — convening authority (step 1) → human owner ×3 (steps 2~4). user:h gets the first notice + three escalations = four.
    for (let k = 1; k <= 4; k++) await sweepUrgentLadder(sql, { t: t + k * URGENT_ACK_WINDOW_MS });
    const order = await pinOrder(sql, 'user:h');
    expect(order.filter(p => reportIdOf(p) === r.id).length).toBe(4);
    expect((order[0]!.payload!['escalation'] as { level: number }).level).toBe(4);
    expect(order[0]!.key).toBe(20_000_000_000_000 + r.created_at);
    expect([order[1]!.subject, order[1]!.key]).toEqual(['ordinary', 0]);
    expect(order.slice(2).map(p => p.key)).toEqual([-1, -1, -1]);
    expect(await urgentPinnedCount(sql, { agent_id: 'user:h' })).toBe(1);
    const [n] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE to_agent = 'user:h' AND ${urgentPinned(sql)}`;
    expect(n!.n).toBe(1);
    const box = await inbox(sql, { agent_id: 'user:h', limit: 2 });
    expect(box.map(m => m.subject)).toEqual([order[0]!.subject, 'ordinary']);
    await respondUrgentReport(sql, { org_id: ORG, actor: 'user:h', actorCaps: [], id: r.id, action: 'resolve', note: 'fixed' });
    const after = await pinOrder(sql, 'user:h');
    expect(after.map(p => p.key)).toEqual([0, 0, -1, -1, -1]);
    expect(after[0]!.subject).toBe('ordinary');
    expect(await urgentPinnedCount(sql, { agent_id: 'user:h' })).toBe(0);
  });

  test('pinned items are in order of need — reports nobody has taken first, newer reports first within them · even when pinned items exceed the cap, the new event is the first line', async () => {
    const sql = await fresh({ conv: false });
    const t0 = now() - 100_000;
    const ids: string[] = [];
    for (let i = 0; i < 22; i++) {
      ids.push((await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: `incident ${i}`, source_ref: await msgRef(sql, t0 + i * 10 - 1), t: t0 + i * 10 })).report.id);
    }
    expect(await urgentPinnedCount(sql, { agent_id: 'user:h' })).toBe(22);
    const box = await inbox(sql, { agent_id: 'user:h', limit: 20 });
    expect(box.map(m => (m.payload as { urgent_report: { id: string } }).urgent_report.id)).toEqual([...ids].reverse().slice(0, 20));
    await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:c', actorCaps: [], id: ids[21]!, action: 'take' });
    const order = await pinOrder(sql, 'user:h');
    expect(reportIdOf(order[0]!)).toBe(ids[20]);
    expect(reportIdOf(order[21]!)).toBe(ids[21]);
    expect(order[21]!.key).toBe(10_000_000_000_000 + t0 + 210);
  });

  test('stop cord notices · pulls with an unconfirmed target stand apart from notices of the same report · a forged payload is not pinned', async () => {
    const sql = await fresh();
    await task(sql, 'T-wu3', 'agent:b');
    const r = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'hold this task', source_ref: 'task:T-wu3' })).report;
    const pulled = await pullStopCord(sql, { org_id: ORG, actor: 'agent:c', report_id: r.id, target_kind: 'task', target_id: 'T-wu3' });
    expect(pulled.outcome).toBe('pulled');
    expect(await urgentPinnedCount(sql, { agent_id: 'user:h' })).toBe(2);
    const t = now();
    await sql`INSERT INTO agent_credentials (id, org_id, agent_id, adapter, kind, enc, status, expires_at, created_at, created_by)
              VALUES ('C-wu3', ${ORG}, NULL, 'fake', 'raw_token', 'not-a-real-envelope', 'active', ${t + 86_400_000}, ${t}, 'user:h')`;
    const r2 = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'shared credential misuse', source_ref: 'credential:C-wu3' })).report;
    const und = await pullStopCord(sql, { org_id: ORG, actor: 'agent:c', report_id: r2.id, target_kind: 'credential', target_id: 'C-wu3' });
    expect(und.outcome).toBe('undetermined');
    const mine = (await pinOrder(sql, 'user:h')).filter(p => reportIdOf(p) === r2.id);
    expect(mine.length).toBe(2);
    expect(mine.every(p => p.key > 0)).toBe(true);
    expect(mine.some(p => (p.payload?.['stop_cord_attempt'] as { target?: string } | undefined)?.target === 'credential:C-wu3')).toBe(true);
    // if the sender is not system:urgent it is not pinned — a forged payload cannot get pinned.
    await sendMessage(sql, { from_agent: 'agent:c', to_agent: 'user:h', speech_act: 'REQUEST', scope: 's', org_id: ORG, subject: 'forged', payload: { urgent_report: { id: r.id } } });
    expect((await pinOrder(sql, 'user:h')).find(p => p.subject === 'forged')!.key).toBe(0);
  });

  test('the pinned count = the pinned items really visible in the inbox — resolved meeting notices that the inbox hides are not counted', async () => {
    const sql = await fresh();
    const r = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'contain this', source_ref: await msgRef(sql, now() - 1) })).report;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'contain', kind: 'decision', convener: 'agent:conv', participants: [{ agent_id: 'agent:b' }] });
    await sendMessage(sql, {
      from_agent: URGENT_SENDER, to_agent: 'user:h', speech_act: 'ESCALATE', scope: `meeting:${mid}`, org_id: ORG, subject: 'Urgent meeting — unanswered call',
      payload: { urgent_report: { id: r.id, state: r.state }, meeting_call_escalation: { meeting_id: mid, call_key: 'K-wu3b', callees: ['agent:b'], level: 1 }, body: 'speak' },
    });
    const visiblePinned = async (): Promise<number> => {
      const ids = (await inbox(sql, { agent_id: 'user:h', limit: 100 })).map(m => m.id);
      const [x] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE id = ANY(${ids}) AND ${urgentPinned(sql)}`;
      return x!.n;
    };
    const before = await urgentPinnedCount(sql, { agent_id: 'user:h' });
    expect(before).toBe(2);
    expect(before).toBe(await visiblePinned());
    await sql`UPDATE meetings SET state = 'closed', closed_at = ${now()} WHERE id = ${mid}`;       // when the meeting closes the call escalation is resolved — the inbox hides it
    const after = await urgentPinnedCount(sql, { agent_id: 'user:h' });
    expect(after).toBe(await visiblePinned());
    expect(after).toBeLessThan(before);
  });

  test('the notice body states the real rule · a marker on a truncated title · a line with the pinned count', async () => {
    const sql = await fresh();
    const r = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: `${'y'.repeat(120)}\nsecond line`, source_ref: await msgRef(sql, now() - 1) })).report;
    const [m] = await sql<Array<{ subject: string; payload: { body: string } }>>`
      SELECT subject, payload FROM messages WHERE from_agent = ${URGENT_SENDER} AND to_agent = 'user:h' AND payload->'urgent_report'->>'id' = ${r.id}`;
    expect(m!.payload.body).toContain(URGENT_PIN_RULE);
    expect(m!.payload.body).not.toContain('stays at the top');
    expect(m!.subject).toBe(`Urgent report: ${'y'.repeat(100)}…`);
    expect([urgentPinNote(0), urgentPinNote(1), urgentPinNote(3)]).toEqual([null, '1 open urgent notice listed first', '3 open urgent notices listed first']);
  });
});

describe('open report list window', () => {
  test('total (including the viewing rule for suspects) · those with no one in charge first, oldest first · through to the end by cursor · the cap states the value applied', async () => {
    const sql = await fresh();
    const t0 = now() - 50_000;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: `r${i}`, source_ref: await msgRef(sql, t0 + i * 10 - 1), t: t0 + i * 10 })).report.id);
    await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:c', actorCaps: [], id: ids[1]!, action: 'take' });
    await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'about c', source_ref: await msgRef(sql, t0 + 100), suspects: ['agent:c'], t: t0 + 101 });

    const p1 = await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c', state: 'open', limit: 2 });
    expect(p1.window).toEqual({ shown: 2, total: 5, omitted: 3, more: true, limit: 2, order: 'reports nobody has taken first, then oldest first' });
    expect(p1.rows.map(r => r.id)).toEqual([ids[0]!, ids[2]!]);
    expect(urgentListNote(p1.window, 'open', p1.next_cursor)).toContain('showing 2 of 5 open urgent reports (reports nobody has taken first, then oldest first) — 3 not shown; pass cursor=');
    const seen = [...p1.rows.map(r => r.id)];
    let cur = p1.next_cursor;
    let pages = 1;
    while (cur) {
      const p = await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c', state: 'open', limit: 2, cursor: cur });
      expect(p.window.order).toContain('continuing after the cursor');
      expect(p.window.total).toBe(5 - seen.length);
      seen.push(...p.rows.map(r => r.id));
      cur = p.next_cursor;
      if (++pages > 5) throw new Error('cursor did not end');
    }
    expect(seen).toEqual([ids[0]!, ids[2]!, ids[3]!, ids[4]!, ids[1]!]);
    expect((await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'user:h' })).window.total).toBe(6);
    await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], id: ids[4]!, action: 'withdraw', note: 'mistake' });
    const all = await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c', state: 'all' });
    expect(all.window.order).toBe('newest first');
    expect(all.rows.map(r => r.id)).toEqual([...ids].reverse());
    expect((await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c' })).window.total).toBe(4);
    expect((await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c', limit: 1000 })).window.limit).toBe(URGENT_LIST_MAX_LIMIT);
    expect((await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c', limit: Number('x') })).window.limit).toBe(URGENT_LIST_DEFAULT_LIMIT);
    expect(await code(listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c', cursor: 'not-a-cursor' }))).toBe(400);
    expect(await code(listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:outsider' }))).toBe(403);
    expect((await listUrgentReports(sql, { org_id: ORG, viewer: 'agent:c' })).map(r => r.id)).toEqual([ids[0]!, ids[2]!, ids[3]!, ids[1]!]);
    const done = await listUrgentReportsWindow(sql, { org_id: ORG, viewer: 'agent:c' });
    expect(urgentListNote(done.window, 'open', done.next_cursor)).toBe('4 open urgent reports (all shown · reports nobody has taken first, then oldest first)');
    expect(new UrgentError('x', 400).status).toBe(400);
  });
});

describe('history · hidden records of the cord', () => {
  test('a pull with an unconfirmed target is in the report history · an unanswered extension request is on the cord (after a decision, only new requests)', async () => {
    const sql = await fresh();
    const t = now();
    await sql`INSERT INTO agent_credentials (id, org_id, agent_id, adapter, kind, enc, status, expires_at, created_at, created_by)
              VALUES ('C-wu6', ${ORG}, NULL, 'fake', 'raw_token', 'not-a-real-envelope', 'active', ${t + 86_400_000}, ${t}, 'user:h')`;
    const r = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'shared credential', source_ref: 'credential:C-wu6' })).report;
    await pullStopCord(sql, { org_id: ORG, actor: 'agent:c', report_id: r.id, target_kind: 'credential', target_id: 'C-wu6' });
    const h = (await urgentHistory(sql, { org_id: ORG, id: r.id })).find(e => e.action === 'stop_cord_undetermined')!;
    expect(h.actor).toBe('agent:c');
    expect(h.note).toContain('tried to hold credential:C-wu6; not held: shared observer credential');
    expect(h.detail['target']).toBe('credential:C-wu6');

    await task(sql, 'T-wu6', 'agent:b');
    const r2 = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'hold', source_ref: 'task:T-wu6' })).report;
    const c = (await pullStopCord(sql, { org_id: ORG, actor: 'agent:c', report_id: r2.id, target_kind: 'task', target_id: 'T-wu6' })).cord!;
    const reqs = async () => (await cordsForViewer(sql, { org_id: ORG, viewer: 'user:h', viewerCaps: [], report: r2 })).rows.find(x => x.id === c.id)!.extension_requests;
    expect(await reqs()).toEqual([]);
    expect((await pullStopCord(sql, { org_id: ORG, actor: 'agent:a', report_id: r2.id, target_kind: 'task', target_id: 'T-wu6', t: now() + 5 })).outcome).toBe('extension_requested');
    expect((await reqs()).map(x => [x.actor, x.live])).toEqual([['agent:a', true]]);
    await decideStopCord(sql, { org_id: ORG, actor: 'agent:holder', actorCaps: ['agent:suspend'], id: c.id, action: 'confirm', t: now() + 10 });
    expect(await reqs()).toEqual([]);
    await pullStopCord(sql, { org_id: ORG, actor: 'agent:c', report_id: r2.id, target_kind: 'task', target_id: 'T-wu6', t: now() + 20 });
    expect((await reqs()).map(x => x.actor)).toEqual(['agent:c']);
    expect((await cordsForViewer(sql, { org_id: ORG, viewer: 'user:h', viewerCaps: [], report: r2 })).window.total).toBe(1);
  });
});

describe('sweep of missing notices', () => {
  test('50 old open reports whose recipients cannot be reached do not starve the missing notices of a new report', async () => {
    const sql = await fresh();
    await member(sql, 'agent:gone', { status: 'suspended' });
    const t = now();
    // a recipient suspended before the first notice — stays out of notified (visible in the row)
    await sql`
      INSERT INTO urgent_reports (id, org_id, reason, reporters, state, recipients, notified, created_at, updated_at)
      SELECT 'U-stuck-' || lpad(g::text, 3, '0'), ${ORG}, 'old', ARRAY['agent:a'], 'unassigned', ARRAY['agent:gone'], '{}',
             ${t - 100_000}::bigint + g, ${t - 100_000}::bigint + g
        FROM generate_series(1, 55) g`;
    await sql`
      INSERT INTO urgent_reports (id, org_id, reason, reporters, state, recipients, notified, created_at, updated_at)
      VALUES ('U-new', ${ORG}, 'first notice failed', ARRAY['agent:a'], 'unassigned', ARRAY['user:h'], '{}', ${t}, ${t})`;
    expect(await sweepUrgentReports(sql, { t: t + 1 })).toBe(1);
    const [r] = await sql<Array<{ notified: string[] }>>`SELECT notified FROM urgent_reports WHERE id = 'U-new'`;
    expect(r!.notified).toEqual(['user:h']);
    const [stuck] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM urgent_reports WHERE id LIKE 'U-stuck-%' AND notified = '{}'`;
    expect(stuck!.n).toBe(55);
    await sql`UPDATE agents SET status = 'active' WHERE agent_id = 'agent:gone'`;
    expect(await sweepUrgentReports(sql, { t: t + 2 })).toBe(50);
  });
});

describe('stop cord list window', () => {
  test('total (including the viewing rule for suspects) · newest first · cursor · cap report · a note line', async () => {
    const sql = await fresh();
    const cords: string[] = [];
    for (const [i, sus] of [[1, undefined], [2, undefined], [3, ['agent:b']]] as const) {
      await task(sql, `T-wu8-${i}`, 'agent:b');
      const r = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: `hold ${i}`, source_ref: `task:T-wu8-${i}`, ...(sus ? { suspects: [...sus] } : {}) })).report;
      cords.push((await pullStopCord(sql, { org_id: ORG, actor: 'agent:c', report_id: r.id, target_kind: 'task', target_id: `T-wu8-${i}`, t: now() + i })).cord!.id);
    }
    const p1 = await listStopCords(sql, { org_id: ORG, viewer: 'user:h', limit: 2 });
    expect(p1.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'newest first' });
    expect(p1.rows.map(c => c.id)).toEqual([cords[2]!, cords[1]!]);
    expect(stopCordListNote(p1.window, 'active', p1.next_cursor)).toContain('showing 2 of 3 active stop cords (newest first) — 1 not shown; pass cursor=');
    const p2 = await listStopCords(sql, { org_id: ORG, viewer: 'user:h', limit: 2, cursor: p1.next_cursor! });
    expect([p2.rows.map(c => c.id), p2.window.total, p2.next_cursor]).toEqual([[cords[0]!], 1, null]);
    expect((await listStopCords(sql, { org_id: ORG, viewer: 'agent:b' })).window.total).toBe(2);
    expect((await listStopCords(sql, { org_id: ORG, viewer: 'user:h', limit: 500 })).window.limit).toBe(STOP_CORD_LIST_MAX_LIMIT);
    expect(await code(listStopCords(sql, { org_id: ORG, viewer: 'user:h', cursor: 'zz' }))).toBe(400);
    expect(new CordError('x', 400).status).toBe(400);
  });
});

describe('isolation list · lineage', () => {
  async function iso(sql: DB, id: string, agent: string, state: 'active' | 'released', t: number): Promise<void> {
    await sql`INSERT INTO member_isolations (id, org_id, agent_id, mask, state, executors, reason, last_reviewed_at, created_at, updated_at)
              VALUES (${id}, ${ORG}, ${agent}, ${['*']}, ${state}, ${['agent:holder']}, 'r', ${t}, ${t}, ${t})`;
  }

  test('active ones first (an old active one does not sink below released isolations) · total · cursor · the issuance attempt window of the detail', async () => {
    const sql = await fresh();
    const t = now();
    await iso(sql, 'I-old-active', 'agent:x1', 'active', t - 100_000);
    for (let i = 2; i <= 4; i++) await iso(sql, `I-rel-${i}`, `agent:x${i}`, 'released', t - 1000 + i);
    const p1 = await listIsolationsWindow(sql, { org_id: ORG, limit: 2 });
    expect(p1.window).toEqual({ shown: 2, total: 4, omitted: 2, more: true, limit: 2, order: 'active first, then newest first' });
    expect(p1.rows.map(r => r.id)).toEqual(['I-old-active', 'I-rel-4']);
    const p2 = await listIsolationsWindow(sql, { org_id: ORG, limit: 2, cursor: p1.next_cursor! });
    expect([p2.rows.map(r => r.id), p2.next_cursor]).toEqual([['I-rel-3', 'I-rel-2'], null]);
    expect((await listIsolations(sql, { org_id: ORG, limit: 1 }))[0]!.id).toBe('I-old-active');
    expect(isolationListNote(p1.window, undefined, p1.next_cursor)).toContain('showing 2 of 4 member isolations (active first, then newest first) — 2 not shown');
    expect(await code(listIsolationsWindow(sql, { org_id: ORG, cursor: 'bad' }))).toBe(400);
    expect(new IsolationError('x', 400).status).toBe(400);
    const det = (await getIsolationDetail(sql, { org_id: ORG, id: 'I-old-active' }))!;
    expect(det.issuance_attempts_window).toEqual({ shown: 0, total: 0, omitted: 0, more: false, limit: ISSUANCE_ATTEMPTS_LIMIT, order: 'newest first' });
  });

  test('even eight successive issuances with the received token keep the lineage visible to the end (before, it stopped without a marker at depth 6)', async () => {
    const sql = await fresh();
    const t = now();
    const exp = Math.floor(t / 1000) + 3600;
    let prev: string | null = null;
    for (let d = 1; d <= 8; d++) {
      const jti = `J-wu10-${d}`;
      await audit(sql, {
        actor: d === 1 ? 'agent:t' : `agent:s${d - 1}`, op: 'TOKEN_ISSUED', target_kind: 'token', target_id: jti, ts: t - 10_000 + d,
        meta: { sub: `agent:s${d}`, exp, iss: 'sedeon-auth', issuer_kind: 'member', ...(prev ? { issuer_jti: prev } : {}) },
      });
      prev = jti;
    }
    const issued = await tokensIssuedBy(sql, 'agent:t', t);
    expect(issued.lineage.map(x => x.depth)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(issued.lineage.every(x => x.live)).toBe(true);
    expect(issued.truncated).toBeNull();
    await sql`INSERT INTO member_isolations (id, org_id, agent_id, mask, state, executors, reason, last_reviewed_at, created_at, updated_at)
              VALUES ('I-wu10', ${ORG}, 'agent:t', ${['*']}, 'active', ${['agent:holder']}, 'r', ${t}, ${t}, ${t})`;
    const det = (await getIsolationDetail(sql, { org_id: ORG, id: 'I-wu10', t }))!;
    expect(det.review_tokens.map(x => x.jti)).toContain('J-wu10-8');
    expect(det.lineage_truncated).toBeNull();
  });
});

describe('suspension review', () => {
  test('a partial isolation is also visible where the decision is made (isolation viewing rule) · organization scope = members · total of requests · window of signals · threshold · number left out', async () => {
    const sql = await fresh();
    await ensureOrg(sql, 'org:else', 'org:else');
    // registered in another organization but a member of this one — an old suspension with no isolation row
    await member(sql, 'agent:x', { registeredIn: 'org:else' });
    await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = 'agent:x'`;
    await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: 'claims tasks it cannot finish', org_id: ORG, mask: ['task:claim'] });
    await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: 'probing', org_id: ORG });
    const plain = await listSuspended(sql, { org_id: ORG });
    expect(plain.map(s => [s.agent_id, s.kind])).toEqual([['agent:b', 'suspended'], ['agent:x', 'suspended']]);
    expect(plain.find(s => s.agent_id === 'agent:x')!.isolation).toBeNull();
    const withPartial = await listSuspended(sql, { org_id: ORG, include_partial: true });
    const a = withPartial.find(s => s.agent_id === 'agent:a')!;
    expect([a.kind, a.mask, a.suspended_by, a.reason]).toEqual(['partial', ['task:claim'], 'agent:holder', 'claims tasks it cannot finish']);
    expect(a.isolation!.id).toBeTruthy();
    const owner = await suspensionReviewWindow(sql, { org_id: ORG, viewer: { agent_id: 'user:h', caps: [] } });
    expect([owner.partial_isolations, owner.suspended.map(s => s.agent_id)]).toEqual(['included', ['agent:a', 'agent:b', 'agent:x']]);
    expect((await suspensionReviewWindow(sql, { org_id: ORG, operator: true })).partial_isolations).toBe('included');
    const resident = await suspensionReviewWindow(sql, { org_id: ORG, viewer: { agent_id: 'agent:c', caps: ['memory:read'] } });
    expect([resident.partial_isolations, resident.suspended.map(s => s.agent_id)]).toEqual(['hidden', ['agent:b', 'agent:x']]);
    for (const who of ['agent:c', 'agent:holder', 'agent:conv']) await requestSuspension(sql, { org_id: ORG, agent_id: who, requested_by: 'user:h', reason: 'review' });
    const rv = await suspensionReviewWindow(sql, { org_id: ORG, requests_limit: 2 });
    expect(rv.requests.length).toBe(2);
    expect(rv.requests_window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'newest first' });
    expect((await listSuspensionRequestsWindow(sql, { org_id: ORG, state: 'pending' })).window.total).toBe(3);
    await sql`INSERT INTO disclosure_observations (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
              VALUES (${now()}, 'agent:c', 'briefing', 'agent:c', ${sql.json([])}, 1.0, 'allow', NULL, ${ORG})`;
    const scan = await riskSignalScan(sql, { org_id: ORG });
    expect([scan.signals, scan.scope]).toEqual([[], { window_ms: RISK_SIGNAL_WINDOW_MS, min_level: 'N3', observed: 1, below_threshold: 1 }]);
    expect((await suspensionReviewWindow(sql, { org_id: ORG })).signals_scope.below_threshold).toBe(1);
    expect(Object.keys(await suspensionReview(sql, { org_id: ORG })).sort()).toEqual(['requests', 'signals', 'suspended']);
  });
});
