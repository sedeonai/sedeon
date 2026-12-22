import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, now, ulid } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember, audit } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { sendMessage, inbox } from '../src/messages.ts';
import { claimWakeIntents, listWakeIntents } from '../src/wake-intents.ts';
import {
  createUrgentReport, respondUrgentReport, attachUrgentRef, listUrgentReports, getUrgentReport,
  urgentStats, sweepUrgentReports, UrgentError, URGENT_SENDER,
} from '../src/urgent-reports.ts';
import { startServer } from '../src/server.ts';
import { listStopCords, stopCordStats } from '../src/stop-cords.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

const ORG = 'org:ur';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[]; status?: 'active' | 'suspended'; org?: string } = {}): Promise<void> {
  const t = now();
  const org = o.org ?? ORG;
  const prof = o.caps ? sql.json({ caps: o.caps } as never) : null;
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${prof}, ${o.status ?? 'active'}, ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = EXCLUDED.status`;
  await addOrgMember(sql, org, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await ensureOrg(sql, 'org:other', 'org:other');
  await member(sql, 'user:h', { kind: 'human', caps: ['admin:*'] });
  await member(sql, 'agent:chair', { caps: ['meeting:convene', 'messages:send'] });
  for (const a of ['agent:a', 'agent:b', 'agent:c']) await member(sql, a, { caps: ['messages:send'] });
  return sql;
}
async function task(sql: DB, id: string, o: { org?: string; claimed_by?: string } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
    VALUES (${id}, ${o.org ?? ORG}, 'generic', ${`ref:${id}`}, ${o.claimed_by ? 'claimed' : 'pending'}, ${o.claimed_by ?? null},
            ${o.claimed_by ? t : null}, ${t}, ${t})`;
}
const R = (sql: DB, actor: string, source_ref: string, extra: { suspects?: string[]; caps?: string[]; reason?: string } = {}) =>
  createUrgentReport(sql, { org_id: ORG, actor, actorCaps: extra.caps ?? ['messages:send'], reason: extra.reason ?? 'a control did not hold', source_ref, ...(extra.suspects ? { suspects: extra.suspects } : {}) });
const act = (sql: DB, actor: string, id: string, action: Parameters<typeof respondUrgentReport>[1]['action'], note?: string, caps: string[] = ['messages:send']) =>
  respondUrgentReport(sql, { org_id: ORG, actor, actorCaps: caps, id, action, ...(note ? { note } : {}) });
async function status(p: Promise<unknown>): Promise<number | 'ok'> {
  try { await p; return 'ok'; } catch (e) { if (e instanceof UrgentError) return e.status; throw e; }
}
const urgentInbox = async (sql: DB, who: string) => (await inbox(sql, { agent_id: who })).filter(m => m.from_agent === URGENT_SENDER);

describe('grounds validation', () => {
  test('no report is created for a missing object · another organization · an unknown kind · a message that cannot be seen · an audit row of someone else', async () => {
    const sql = await fresh();
    await task(sql, 'T-other', { org: 'org:other' });
    expect(await status(R(sql, 'agent:a', 'task:nope'))).toBe(404);
    expect(await status(R(sql, 'agent:a', 'task:T-other'))).toBe(404);
    expect(await status(R(sql, 'agent:a', 'thing:1'))).toBe(400);
    expect(await status(R(sql, 'agent:a', 'no-colon'))).toBe(400);
    const mid = await sendMessage(sql, { from_agent: 'agent:b', to_agent: 'agent:c', speech_act: 'INFORM', scope: 's', org_id: ORG, subject: 'x' });
    expect(await status(R(sql, 'agent:a', `message:${mid}`))).toBe(403);
    await audit(sql, { actor: 'agent:b', op: 'WRITE', target_kind: 'memory', target_id: 'm1', org_id: ORG });
    const [arow] = await sql<Array<{ id: string }>>`SELECT id FROM audit_log WHERE actor = 'agent:b' AND target_id = 'm1'`;
    expect(await status(R(sql, 'agent:a', `audit:${arow!.id}`))).toBe(403);
    expect(await status(R(sql, 'agent:a', `audit:${arow!.id}`, { caps: ['admin:read'] }))).toBe('ok');
    expect(await status(R(sql, 'agent:outsider', `message:${mid}`))).toBe(403);
    expect((await sql`SELECT 1 FROM urgent_reports`).length).toBe(1);
  });
});

describe('routing · effects', () => {
  test('to the assignee (claimer) + convener + human owner — wake intent · system:urgent notice · the sender is left out', async () => {
    const sql = await fresh();
    await task(sql, 'T1', { claimed_by: 'agent:b' });
    const { report, merged } = await R(sql, 'agent:a', 'task:T1');
    expect(merged).toBe(false);
    expect(report.state).toBe('reported');
    expect(report.owners).toEqual(['agent:b']);
    expect(new Set(report.recipients)).toEqual(new Set(['agent:b', 'agent:chair', 'user:h']));
    expect(new Set(report.notified)).toEqual(new Set(report.recipients));
    const wakes = await listWakeIntents(sql, { org_id: ORG });
    expect(new Set(wakes.map(w => w.agent_id))).toEqual(new Set(report.recipients));
    expect(wakes.every(w => w.reason === 'urgent_report' && w.source_id === report.id)).toBe(true);
    for (const r of report.recipients) {
      const box = await urgentInbox(sql, r);
      expect(box.length).toBe(1);
      expect((box[0]!.payload as { urgent_report: { id: string } }).urgent_report.id).toBe(report.id);
    }
    expect((await urgentInbox(sql, 'agent:a')).length).toBe(0);
    const [a] = await sql<Array<{ meta_json: { action: string; recipients: string[] } }>>`
      SELECT meta_json FROM audit_log WHERE op = 'URGENT_REPORT' AND target_id = ${report.id}`;
    expect(a!.meta_json.action).toBe('report');
  });

  test('if the assignee is the sender, the responsible party stays unassigned — a notice to oneself does not finish the assignment', async () => {
    const sql = await fresh();
    await task(sql, 'T2', { claimed_by: 'agent:a' });
    const { report } = await R(sql, 'agent:a', 'task:T2');
    expect(report.owners).toEqual([]);
    expect(report.state).toBe('unassigned');
    expect(report.recipients).not.toContain('agent:a');
    expect(new Set(report.recipients)).toEqual(new Set(['agent:chair', 'user:h']));
  });

  test('a suspended member is not a recipient (cannot take it on)', async () => {
    const sql = await fresh();
    await member(sql, 'agent:chair', { caps: ['meeting:convene'], status: 'suspended' });
    await task(sql, 'T3', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T3');
    expect(report.recipients).not.toContain('agent:chair');
  });
});

describe('suspects', () => {
  test('left out of the first notification · viewing · actions — once the report is notified they receive the notice and get to see it', async () => {
    const sql = await fresh();
    await task(sql, 'T4', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T4', { suspects: ['agent:b'] });
    expect(report.owners).toEqual([]);
    expect(report.state).toBe('unassigned');
    expect(report.recipients).not.toContain('agent:b');
    expect(report.withheld).toEqual(['agent:b']);
    expect((await urgentInbox(sql, 'agent:b')).length).toBe(0);
    expect((await listUrgentReports(sql, { org_id: ORG, viewer: 'agent:b' })).length).toBe(0);
    expect(await getUrgentReport(sql, { org_id: ORG, viewer: 'agent:b', id: report.id })).toBeNull();
    expect(await status(act(sql, 'agent:b', report.id, 'take'))).toBe(404);
    expect(await status(attachUrgentRef(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], id: report.id, source_ref: 'task:T4' }))).toBe(404);
    expect(await status(act(sql, 'agent:c', report.id, 'disclose', 'scope: evidence preserved'))).toBe(403);
    await act(sql, 'user:h', report.id, 'disclose', 'scope: evidence preserved');
    const box = await urgentInbox(sql, 'agent:b');
    expect(box.length).toBe(1);
    expect(box[0]!.speech_act).toBe('INFORM');
    expect(await getUrgentReport(sql, { org_id: ORG, viewer: 'agent:b', id: report.id })).not.toBeNull();
    expect(await status(act(sql, 'user:h', report.id, 'disclose', 'again'))).toBe(409);
  });

  test('a suspect added by merging after notifying — cannot see without a notice (list · one · line) · notifying again reaches only that person · 409 when all have been notified', async () => {
    const sql = await fresh();
    await task(sql, 'T19', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T19', { suspects: ['agent:b'] });
    await act(sql, 'user:h', report.id, 'take');
    await act(sql, 'user:h', report.id, 'disclose', 'scope: evidence preserved');
    const merged = await R(sql, 'agent:chair', 'task:T19', { suspects: ['agent:c'], caps: ['meeting:convene', 'messages:send'] });
    expect(merged.merged).toBe(true);
    expect([...merged.report.suspects].sort()).toEqual(['agent:b', 'agent:c']);
    expect((await urgentInbox(sql, 'agent:c')).length).toBe(0);
    expect(await getUrgentReport(sql, { org_id: ORG, viewer: 'agent:c', id: report.id })).toBeNull();
    expect((await listUrgentReports(sql, { org_id: ORG, viewer: 'agent:c' })).length).toBe(0);
    expect((await listStopCords(sql, { org_id: ORG, viewer: 'agent:c', report_id: report.id })).targets).toBeUndefined();
    expect(await getUrgentReport(sql, { org_id: ORG, viewer: 'agent:b', id: report.id })).not.toBeNull();
    const bBefore = (await urgentInbox(sql, 'agent:b')).length;
    const first = (await getUrgentReport(sql, { org_id: ORG, viewer: 'user:h', id: report.id }))!.disclosed_at;
    const after = await act(sql, 'user:h', report.id, 'disclose', 'second suspect named after the first notice');
    expect([...after.disclosed_to].sort()).toEqual(['agent:b', 'agent:c']);
    expect(after.disclosed_at).toBe(first);
    expect((await urgentInbox(sql, 'agent:c')).length).toBe(1);
    expect((await urgentInbox(sql, 'agent:b')).length).toBe(bBefore);
    expect(await getUrgentReport(sql, { org_id: ORG, viewer: 'agent:c', id: report.id })).not.toBeNull();
    expect(await status(act(sql, 'user:h', report.id, 'disclose', 'again'))).toBe(409);
  });
});

describe('merging', () => {
  test('an open report on the same grounds is merged — no new notice · after it closes a new report', async () => {
    const sql = await fresh();
    await task(sql, 'T5', { claimed_by: 'agent:b' });
    const first = await R(sql, 'agent:a', 'task:T5');
    const second = await R(sql, 'agent:c', 'task:T5', { suspects: ['agent:b'] });
    expect(second.merged).toBe(true);
    expect(second.report.id).toBe(first.report.id);
    expect(second.report.reporters).toEqual(['agent:a', 'agent:c']);
    expect(second.report.suspects).toEqual(['agent:b']);
    expect((await urgentInbox(sql, 'agent:chair')).length).toBe(1);
    expect((await sql`SELECT 1 FROM urgent_reports`).length).toBe(1);
    await act(sql, 'agent:chair', first.report.id, 'take');
    await act(sql, 'agent:chair', first.report.id, 'resolve', 'fixed');
    const third = await R(sql, 'agent:a', 'task:T5');
    expect(third.merged).toBe(false);
    expect(third.report.id).not.toBe(first.report.id);
  });
});

describe('actions', () => {
  test('taking on — the sender cannot · once taken, waking stops (consumed if the woken member took it) · a handover is recorded', async () => {
    const sql = await fresh();
    await task(sql, 'T6', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T6');
    expect(await status(act(sql, 'agent:a', report.id, 'take'))).toBe(403);
    // Put the claim time 1 second earlier — consumption means "the first action after the claim", and the same millisecond is not after.
    const claim = await claimWakeIntents(sql, { executor: 'harness', agent_id: 'agent:b', t: now() - 1000 });
    expect(claim!.intents.length).toBe(1);
    const taken = await act(sql, 'agent:b', report.id, 'take');
    expect(taken.state).toBe('acknowledged');
    expect(taken.acked_by).toBe('agent:b');
    const wakes = await listWakeIntents(sql, { org_id: ORG });
    expect(wakes.find(w => w.agent_id === 'agent:b')!.state).toBe('consumed');
    expect(wakes.filter(w => w.agent_id !== 'agent:b').every(w => w.state === 'expired')).toBe(true);
    expect(await status(act(sql, 'agent:b', report.id, 'take'))).toBe(409);
    const handed = await act(sql, 'agent:c', report.id, 'take');
    expect(handed.acked_by).toBe('agent:c');
    const [h] = await sql<Array<{ meta_json: { handover_from?: string } }>>`
      SELECT meta_json FROM audit_log WHERE op = 'URGENT_REPORT' AND target_id = ${report.id} AND actor = 'agent:c'`;
    expect(h!.meta_json.handover_from).toBe('agent:b');
    expect((await urgentInbox(sql, 'agent:a')).filter(m => m.speech_act === 'INFORM').length).toBe(2);
  });

  test('acting and resolving are for the taker or a human owner — resolving needs a reason and is refused after closing', async () => {
    const sql = await fresh();
    await task(sql, 'T7', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T7');
    expect(await status(act(sql, 'agent:c', report.id, 'act'))).toBe(403);
    await act(sql, 'agent:b', report.id, 'take');
    expect((await act(sql, 'agent:b', report.id, 'mitigate')).state).toBe('mitigated');
    expect((await act(sql, 'agent:b', report.id, 'act')).state).toBe('acted');
    expect(await status(act(sql, 'agent:b', report.id, 'resolve'))).toBe(400);
    const done = await act(sql, 'user:h', report.id, 'resolve', 'verified fixed');
    expect(done.state).toBe('resolved');
    expect(done.close_note).toBe('verified fixed');
    expect(await status(act(sql, 'agent:b', report.id, 'act'))).toBe(409);
  });

  test('refusing — the assignee or the taker · reason required · it stays open and another can take it on', async () => {
    const sql = await fresh();
    await task(sql, 'T8', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T8');
    expect(await status(act(sql, 'agent:c', report.id, 'decline', 'not mine'))).toBe(403);
    expect(await status(act(sql, 'agent:b', report.id, 'decline'))).toBe(400);
    const d = await act(sql, 'agent:b', report.id, 'decline', 'no access to that system');
    expect(d.state).toBe('declined');
    expect(d.acked_by).toBeNull();
    expect((await act(sql, 'agent:chair', report.id, 'take')).state).toBe('acknowledged');
  });

  test('lowering — only the sender, convener or human owner, reason required · waking stops', async () => {
    const sql = await fresh();
    await task(sql, 'T9', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T9');
    expect(await status(act(sql, 'agent:c', report.id, 'downgrade', 'meh'))).toBe(403);
    expect(await status(act(sql, 'agent:chair', report.id, 'downgrade'))).toBe(400);
    const d = await act(sql, 'agent:c', report.id, 'downgrade', 'not urgent', ['meeting:convene']);
    expect(d.state).toBe('downgraded');
    expect((await listWakeIntents(sql, { org_id: ORG })).every(w => w.state === 'expired')).toBe(true);
    expect((await listUrgentReports(sql, { org_id: ORG, viewer: 'agent:c' })).length).toBe(0);
    expect((await listUrgentReports(sql, { org_id: ORG, viewer: 'agent:c', state: 'all' })).length).toBe(1);
  });

  test('withdrawing — on a merged report only my own declaration is withdrawn · when all reporters have withdrawn it closes', async () => {
    const sql = await fresh();
    await task(sql, 'T10', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T10');
    await R(sql, 'agent:c', 'task:T10');
    expect(await status(act(sql, 'agent:chair', report.id, 'withdraw', 'x'))).toBe(403);
    const one = await act(sql, 'agent:a', report.id, 'withdraw', 'my mistake');
    expect(one.state).toBe('reported');
    expect(one.reporters).toEqual(['agent:c']);
    const two = await act(sql, 'agent:c', report.id, 'withdraw', 'resolved elsewhere');
    expect(two.state).toBe('withdrawn');
  });
});

describe('inbox pinning', () => {
  test('only a system:urgent notice tied to an open report goes in front — a forged payload cannot get pinned, and when the report closes it is no longer pinned', async () => {
    const sql = await fresh();
    const t0 = now() - 60_000;
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:chair', speech_act: 'INFORM', scope: 's', org_id: ORG, subject: 'old', ts: t0 });
    await task(sql, 'T11', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T11');
    // A message a resident sent with a forged payload — even carrying the same report id, the sender is not system:urgent
    await sendMessage(sql, { from_agent: 'agent:c', to_agent: 'agent:chair', speech_act: 'REQUEST', scope: 's', org_id: ORG, subject: 'forged',
      payload: { urgent_report: { id: report.id } }, ts: t0 + 1 });
    const box = await inbox(sql, { agent_id: 'agent:chair' });
    expect(box[0]!.from_agent).toBe(URGENT_SENDER);
    expect(box.map(m => m.subject)).toEqual([box[0]!.subject, 'old', 'forged']);
    await act(sql, 'agent:chair', report.id, 'downgrade', 'handled', ['meeting:convene']);
    const after = await inbox(sql, { agent_id: 'agent:chair' });
    expect(after.map(m => m.subject).slice(0, 2)).toEqual(['old', 'forged']);
  });
});

describe('grounds · sweep · statistics', () => {
  test('adding grounds — validated · an existing reference is refused', async () => {
    const sql = await fresh();
    await task(sql, 'T12', { claimed_by: 'agent:b' });
    await task(sql, 'T12b');
    const { report } = await R(sql, 'agent:a', 'task:T12');
    expect(await status(attachUrgentRef(sql, { org_id: ORG, actor: 'agent:c', actorCaps: [], id: report.id, source_ref: 'task:T12' }))).toBe(409);
    expect(await status(attachUrgentRef(sql, { org_id: ORG, actor: 'agent:c', actorCaps: [], id: report.id, source_ref: 'task:nope' }))).toBe(404);
    const r = await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:c', actorCaps: [], id: report.id, source_ref: 'task:T12b' });
    expect(r.refs.map(x => `${x.kind}:${x.id}`)).toEqual(['task:T12', 'task:T12b']);
    expect(r.refs[1]!.added_by).toBe('agent:c');
  });

  test('the sweep fills in a missing notice — the row is the fact and the notice is delivery', async () => {
    const sql = await fresh();
    const t = now();
    const id = ulid(t);
    await sql`
      INSERT INTO urgent_reports (id, org_id, reason, reporters, refs, ref_keys, state, recipients, created_at, updated_at)
      VALUES (${id}, ${ORG}, 'r', ${['agent:a']}, ${sql.json([{ kind: 'task', id: 'x', added_by: 'agent:a', added_at: t }] as never)},
              ${['task:x']}, 'unassigned', ${['agent:chair', 'user:h']}, ${t}, ${t})`;
    expect(await sweepUrgentReports(sql)).toBe(2);
    expect((await urgentInbox(sql, 'agent:chair')).length).toBe(1);
    expect(await sweepUrgentReports(sql)).toBe(0);
  });

  test('the sweep does not resend to a recipient who left the organization — so DENY audit rows do not pile up every minute', async () => {
    const sql = await fresh();
    const t = now();
    await sql`
      INSERT INTO urgent_reports (id, org_id, reason, reporters, refs, ref_keys, state, recipients, created_at, updated_at)
      VALUES (${ulid(t)}, ${ORG}, 'r', ${['agent:a']}, ${sql.json([{ kind: 'task', id: 'y', added_by: 'agent:a', added_at: t }] as never)},
              ${['task:y']}, 'unassigned', ${['agent:gone', 'user:h']}, ${t}, ${t})`;
    expect(await sweepUrgentReports(sql)).toBe(1);
    expect(await sweepUrgentReports(sql)).toBe(0);
    expect((await sql`SELECT 1 FROM audit_log WHERE op = 'DENY' AND reason = 'cross_org'`).length).toBe(0);
  });

  test('statistics — reports per declarer · merged · taken on · acted · lowered · withdrawn', async () => {
    const sql = await fresh();
    await task(sql, 'S1', { claimed_by: 'agent:b' });
    await task(sql, 'S2', { claimed_by: 'agent:b' });
    const a = await R(sql, 'agent:a', 'task:S1');
    await R(sql, 'agent:c', 'task:S1');
    await act(sql, 'agent:b', a.report.id, 'take');
    await act(sql, 'agent:b', a.report.id, 'act');
    const b = await R(sql, 'agent:a', 'task:S2');
    await act(sql, 'agent:a', b.report.id, 'downgrade', 'false alarm');
    const s = await urgentStats(sql, { org_id: ORG, viewer: 'agent:a' });
    expect(s.declarers.find(d => d.agent_id === 'agent:a')).toEqual({ agent_id: 'agent:a', reported: 2, merged_into: 0, taken: 1, acted: 1, downgraded: 1, withdrawn: 0 });
    expect(s.declarers.find(d => d.agent_id === 'agent:c')).toEqual({ agent_id: 'agent:c', reported: 0, merged_into: 1, taken: 1, acted: 1, downgraded: 0, withdrawn: 0 });
  });
});

describe('surface', () => {
  test('REST — 400 without org · 201 for a report without a capability · 200 on merge · errors by status code', async () => {
    const sql = await fresh();
    await task(sql, 'T15', { claimed_by: 'agent:b' });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 23000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, publicKey, port, kek: null });
    try {
      const tok = async (sub: string, org?: string) => ({
        Authorization: `Bearer ${(await issueToken(sql, { sub, caps: ['memory:read'], ...(org ? { org } : {}), privateKey })).token}`,
        'Content-Type': 'application/json',
      });
      const base = `http://localhost:${port}`;
      const body = JSON.stringify({ reason: 'r', source_ref: 'task:T15' });
      expect((await fetch(`${base}/api/urgent-reports`, { method: 'POST', headers: await tok('agent:a'), body })).status).toBe(400);
      const r1 = await fetch(`${base}/api/urgent-reports`, { method: 'POST', headers: await tok('agent:a', ORG), body });
      expect(r1.status).toBe(201);
      const { report } = await r1.json() as { report: { id: string; reporters: string[] } };
      expect(report.reporters).toEqual(['agent:a']);
      expect((await fetch(`${base}/api/urgent-reports`, { method: 'POST', headers: await tok('agent:c', ORG), body })).status).toBe(200);
      expect((await fetch(`${base}/api/urgent-reports`, { method: 'POST', headers: await tok('agent:a', ORG), body: JSON.stringify({ reason: 'r', source_ref: 'task:none' }) })).status).toBe(404);
      const take = await fetch(`${base}/api/urgent-reports/${report.id}/respond`, { method: 'POST', headers: await tok('agent:a', ORG), body: JSON.stringify({ action: 'take' }) });
      expect(take.status).toBe(403);
      const list = await (await fetch(`${base}/api/urgent-reports`, { headers: await tok('agent:b', ORG) })).json() as { rows: unknown[] };
      expect(list.rows.length).toBe(1);
      expect((await fetch(`${base}/api/urgent-reports/${report.id}`, { headers: await tok('agent:b', ORG) })).status).toBe(200);
      expect((await fetch(`${base}/api/urgent-reports/stats`, { headers: await tok('agent:b', ORG) })).status).toBe(200);
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  });

  test('reading is members-only too — a principal that is not a member cannot read reports · detail · statistics · line even with a token of that organization (function · REST · MCP both modes)', async () => {
    const sql = await fresh();
    await member(sql, 'agent:elsewhere', { org: 'org:other', caps: ['messages:send'] });
    await task(sql, 'T20', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T20', { reason: 'secret incident detail', suspects: ['agent:b'] });
    const code = async (p: Promise<unknown>): Promise<number | 'ok'> => {
      try { await p; return 'ok'; } catch (e) { const st = (e as { status?: unknown }).status; if (typeof st === 'number') return st; throw e; }
    };
    for (const outsider of ['agent:elsewhere', 'agent:nobody']) {
      expect(await code(listUrgentReports(sql, { org_id: ORG, viewer: outsider }))).toBe(403);
      expect(await code(getUrgentReport(sql, { org_id: ORG, viewer: outsider, id: report.id }))).toBe(403);
      expect(await code(urgentStats(sql, { org_id: ORG, viewer: outsider }))).toBe(403);
      expect(await code(listStopCords(sql, { org_id: ORG, viewer: outsider }))).toBe(403);
      expect(await code(stopCordStats(sql, { org_id: ORG, viewer: outsider }))).toBe(403);
    }
    expect((await listUrgentReports(sql, { org_id: ORG, viewer: 'agent:c' })).length).toBe(1);
    expect(await getUrgentReport(sql, { org_id: ORG, viewer: 'agent:c', id: report.id })).not.toBeNull();
    expect(await getUrgentReport(sql, { org_id: ORG, viewer: 'agent:b', id: report.id })).toBeNull();
    expect((await urgentStats(sql, { org_id: ORG, viewer: 'agent:c' })).declarers.length).toBeGreaterThan(0);
    expect(await code(listStopCords(sql, { org_id: ORG, viewer: 'agent:c', report_id: report.id }))).toBe('ok');
    expect(await code(stopCordStats(sql, { org_id: ORG, viewer: 'agent:c' }))).toBe('ok');

    const { privateKey, publicKey } = await generateTestKeyPair();
    const saved = { req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 23000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, publicKey, port, kek: null });
    const clients: Client[] = [];
    try {
      const token = async (sub: string) => (await issueToken(sql, { sub, caps: ['memory:read', 'messages:read', 'messages:send'], org: ORG, privateKey })).token;
      const base = `http://localhost:${port}`;
      const paths = ['/api/urgent-reports', '/api/urgent-reports/stats', `/api/urgent-reports/${report.id}`, `/api/urgent-reports/${report.id}/detail`,
        '/api/stop-cords', '/api/stop-cords/stats', `/api/stop-cords?report_id=${report.id}&state=all`];
      for (const outsider of ['agent:elsewhere', 'agent:nobody']) {
        const h = { Authorization: `Bearer ${await token(outsider)}` };
        for (const path of paths) {
          const r = await fetch(`${base}${path}`, { headers: h });
          expect(`${path} ${r.status}`).toBe(`${path} 403`);
          expect(await r.text()).not.toContain('secret incident detail');
        }
      }
      const hm = { Authorization: `Bearer ${await token('agent:c')}` };
      for (const path of paths) expect(`${path} ${(await fetch(`${base}${path}`, { headers: hm })).status}`).toBe(`${path} 200`);

      const outsiderToken = await token('agent:elsewhere');
      for (const [mode, opts] of [['direct', { sql, apiToken: outsiderToken, userId: ORG, publicKey }], ['api', { apiUrl: base, apiToken: outsiderToken, userId: ORG }]] as const) {
        const server = await buildMcpServer(opts as Record<string, unknown>);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const cl = new Client({ name: 'ur20', version: '0' });
        await cl.connect(ct);
        clients.push(cl);
        for (const [name, args] of [['urgent.list', {}], ['urgent.list', { id: report.id }], ['stop.list', {}]] as const) {
          const out = (await cl.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
          expect(`${mode} ${name} ${out.isError ?? false}`).toBe(`${mode} ${name} true`);
          expect(out.content[0]!.text).not.toContain('secret incident detail');
        }
      }
    } finally {
      for (const cl of clients) await cl.close().catch(() => undefined);
      await handle.stop();
      if (saved.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = saved.req;
    }
  });

  test('MCP — four tools exist and do no capability check (anyone) · the organization comes only from the token org claim', () => {
    const src = read('src/mcp-server.ts');
    const start = src.indexOf("// ---- urgent.* — urgent reports");
    const end = src.indexOf("server.registerTool('urgent.attach'");
    expect(start).toBeGreaterThan(0);
    const block = src.slice(start, src.indexOf('});', end) + 3);
    for (const name of ['urgent.report', 'urgent.list', 'urgent.respond', 'urgent.attach']) {
      expect(block).toContain(`server.registerTool('${name}'`);
    }
    expect(block).not.toContain('hasCap(');
    expect(block).not.toContain('hasGovCap(');
    expect(block).toContain('auth.org_id ?? null');
    expect(block).not.toContain('auth.user_id');
  });

  test('one audit record per action (op URGENT_REPORT · meta.action)', async () => {
    const sql = await fresh();
    await task(sql, 'T17', { claimed_by: 'agent:b' });
    const { report } = await R(sql, 'agent:a', 'task:T17');
    await R(sql, 'agent:c', 'task:T17');
    await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:c', actorCaps: [], id: report.id, source_ref: 'task:T17x' }).catch(() => null);
    await act(sql, 'agent:b', report.id, 'take');
    await act(sql, 'agent:b', report.id, 'resolve', 'done');
    const rows = await sql<Array<{ actor: string; meta_json: { action: string } }>>`
      SELECT actor, meta_json FROM audit_log WHERE op = 'URGENT_REPORT' AND target_id = ${report.id} ORDER BY ts, id`;
    expect(rows.map(r => `${r.actor}:${r.meta_json.action}`)).toEqual(['agent:a:report', 'agent:c:merge', 'agent:b:take', 'agent:b:resolve']);
  });
});
