import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember, audit } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import {
  createWakeIntent, claimWakeIntents, listWakeIntents, deferWakeIntents, describeWakeIntents, wakeStats, type WakeIntent,
} from '../src/wake-intents.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting, postTurn } from '../src/meetings.ts';
import { createUrgentReport } from '../src/urgent-reports.ts';
import { pullStopCord, decideStopCord, sweepStopCords, CORD_MAX_MS } from '../src/stop-cords.ts';
import { suspendAgent, resumeAgent } from '../src/agent-suspension.ts';
import { decideIsolation } from '../src/member-isolation.ts';
import { startServer } from '../src/server.ts';

const ROOT = new URL('../', import.meta.url).pathname;
afterAll(async () => { await closeTestDb(); });

const ORG = 'org:wx';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[] } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, ORG, id);
}
/** Human owner user:h · holder agent:holder (suspend · release) · release holder agent:r · residents agent:a/b. */
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human' });
  await member(sql, 'agent:holder', { caps: ['agent:suspend', 'agent:resume'] });
  await member(sql, 'agent:r', { caps: ['agent:resume'] });
  for (const a of ['agent:a', 'agent:b']) await member(sql, a, { caps: ['messages:send'] });
  return sql;
}
const W = (sql: DB, agent: string, source_id: string, t: number) =>
  createWakeIntent(sql, { org_id: ORG, agent_id: agent, reason: 'urgent_report', source_kind: 'urgent_report', source_id, t });
const intentsOf = async (sql: DB, agent: string): Promise<WakeIntent[]> =>
  (await listWakeIntents(sql, { org_id: ORG, agent_id: agent }));
const noticesTo = async (sql: DB, to: string): Promise<Array<{ subject: string; payload: Record<string, unknown> }>> =>
  [...await sql<Array<{ subject: string; payload: Record<string, unknown> }>>`
    SELECT subject, payload FROM messages WHERE to_agent = ${to} AND payload ? 'wake_deferred' ORDER BY ts, id`];

describe('claim · defer · consume', () => {
  test('the runner claims only members it can run — an older human intent stays as it is', async () => {
    const sql = await fresh();
    const t = now();
    await W(sql, 'user:h', 'R1', t - 5000);
    await W(sql, 'agent:a', 'R1', t - 1000);
    const claim = await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, agent_ids: ['agent:a', 'agent:b'], t });
    expect(claim!.agent_id).toBe('agent:a');
    expect((await intentsOf(sql, 'user:h')).map(i => i.state)).toEqual(['pending']);
    expect(await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, agent_ids: ['agent:b'], t })).toBeNull();
    expect((await claimWakeIntents(sql, { executor: 'other', org_id: ORG, t }))!.agent_id).toBe('user:h');
  });

  test('when the budget prevents waking, it defers — does not discard · notifies the human owner only the first time it defers · shows in the wake stats', async () => {
    const sql = await fresh();
    const t = now();
    await W(sql, 'agent:a', 'R1', t - 3000);
    await W(sql, 'agent:a', 'R2', t - 2000);
    const d1 = await deferWakeIntents(sql, { org_id: ORG, agent_id: 'agent:a', executor: 'harness', note: 'budget 4/h used', t });
    expect([d1.deferred, d1.newly_deferred, d1.notified]).toEqual([2, 2, ['user:h']]);
    const rows = await intentsOf(sql, 'agent:a');
    expect(rows.map(i => [i.state, i.defer_count, i.deferred_at, i.deferred_by])).toEqual([
      ['pending', 1, t, 'harness'], ['pending', 1, t, 'harness'],
    ]);
    const [n1] = await noticesTo(sql, 'user:h');
    expect(n1!.subject).toBe('Waiting to run: agent:a');
    expect(String(n1!.payload['body'])).toContain('not dropped');
    expect(String(n1!.payload['body'])).toContain('budget 4/h used');
    const d2 = await deferWakeIntents(sql, { org_id: ORG, agent_id: 'agent:a', executor: 'harness', t: t + 1000 });
    expect([d2.deferred, d2.newly_deferred, d2.notified]).toEqual([2, 0, []]);
    expect((await intentsOf(sql, 'agent:a')).map(i => [i.defer_count, i.deferred_at])).toEqual([[2, t], [2, t]]);
    expect((await noticesTo(sql, 'user:h')).length).toBe(1);
    await W(sql, 'agent:a', 'R3', t + 1500);
    const d3 = await deferWakeIntents(sql, { org_id: ORG, agent_id: 'agent:a', executor: 'harness', t: t + 2000 });
    expect([d3.deferred, d3.newly_deferred]).toEqual([3, 1]);
    expect((await noticesTo(sql, 'user:h')).map(n => (n.payload['wake_deferred'] as { intent_ids: string[] }).intent_ids.length)).toEqual([2, 1]);
    let st = await wakeStats(sql, { org_id: ORG });
    expect([st.pending, st.deferred, st.deferred_waiting]).toEqual([3, 3, 3]);
    const c = await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, agent_ids: ['agent:a'], t: t + 3000 });
    expect(c!.intents.map(i => i.source_id)).toEqual(['R1', 'R2', 'R3']);
    st = await wakeStats(sql, { org_id: ORG });
    expect([st.pending, st.claimed, st.deferred, st.deferred_waiting]).toEqual([0, 3, 3, 0]);
  });

  test('consumption = the first action of the target after the claim — a sent message, also a meeting statement (a reply that leaves no audit row)', async () => {
    const sql = await fresh();
    const t0 = now();
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t0 - 10, payload: { body: 'before' } });
    await W(sql, 'agent:a', 'R1', t0);
    await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, agent_ids: ['agent:a'], t: t0 + 10 });
    expect((await intentsOf(sql, 'agent:a'))[0]!.state).toBe('claimed');
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t0 + 50, payload: { body: 'after' } });
    let [i] = await intentsOf(sql, 'agent:a');
    expect([i!.state, i!.consumed_at]).toEqual(['consumed', t0 + 50]);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'wake check', kind: 'discussion', convener: 'agent:holder', participants: [{ agent_id: 'agent:b', criticality: 'required' }], ts: t0 + 60 });
    await W(sql, 'agent:b', 'R2', t0 + 70);
    await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, agent_ids: ['agent:b'], t: t0 + 80 });
    const before = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM audit_log WHERE actor = 'agent:b'`;
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:b', text: 'my view', ts: t0 + 100 });
    const after = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM audit_log WHERE actor = 'agent:b'`;
    expect(after[0]!.n).toBe(before[0]!.n);
    [i] = await intentsOf(sql, 'agent:b');
    expect([i!.state, i!.consumed_at]).toEqual(['consumed', t0 + 100]);
    await W(sql, 'agent:a', 'R3', t0 + 200);
    await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, agent_ids: ['agent:a'], t: t0 + 210 });
    await audit(sql, { actor: 'agent:a', op: 'READ', target_kind: 'message', target_id: 'x', ts: t0 + 220, org_id: ORG });
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t0 + 230, payload: { body: 'later' } });
    const r3 = (await intentsOf(sql, 'agent:a')).find(x => x.source_id === 'R3')!;
    expect([r3.state, r3.consumed_at]).toEqual(['consumed', t0 + 220]);
  });

  test('the wake reason is built by the server from the source — urgent report · isolation · kind and id when the source row is missing', async () => {
    const sql = await fresh();
    await member(sql, 'agent:r', { caps: ['agent:resume', 'meeting:convene'] });   // convener = recipient of the urgent report
    const msg = await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'chat', org_id: ORG, payload: { body: 'x' } });
    const { report } = await createUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], reason: 'credentials leaked into a shared note\nsecond line', source_ref: `message:${msg}` });
    await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: 'probing', org_id: ORG });
    await createWakeIntent(sql, { org_id: ORG, agent_id: 'agent:r', reason: 'escalation', source_kind: 'nothing', source_id: 'X1', dedupe_key: 'escalation:nothing:X1:step2' });
    const lines = await describeWakeIntents(sql, await intentsOf(sql, 'agent:r'));
    expect(lines).toEqual([
      `urgent report ${report.id} (unassigned): credentials leaked into a shared note… [+12 chars — full text: urgent.list id=${report.id}] [urgent_report]`,
      expect.stringMatching(/^member isolation \S+ of agent:a \(active\) needs a decision — isolate \[escalation\]$/),
      'Escalated to you (step 2) — nothing X1 [escalation]',
    ]);
  });
});

describe('surface', () => {
  test('REST — agent_ids of a claim · wake reason · defer (permission · organization · input)', async () => {
    const sql = await fresh();
    const t = now();
    await W(sql, 'user:h', 'R0', t - 9000);
    await W(sql, 'agent:a', 'R1', t);
    await W(sql, 'agent:b', 'R2', t);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 25000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, publicKey, port, kek: null });
    try {
      const tok = async (caps: string[]) => ({ Authorization: `Bearer ${(await issueToken(sql, { sub: 'agent:exec', caps, org: ORG, privateKey })).token}`, 'Content-Type': 'application/json' });
      const base = `http://localhost:${port}`;
      const post = async (path: string, body: unknown, caps = ['wake:claim']) => fetch(`${base}${path}`, { method: 'POST', headers: await tok(caps), body: JSON.stringify(body) });
      expect((await post('/api/wake-intents/claim', { agent_ids: 'agent:a' })).status).toBe(400);
      const r = await post('/api/wake-intents/claim', { agent_ids: ['agent:a'] });
      const { claim } = await r.json() as { claim: { agent_id: string; brief: string[] } };
      expect(claim.agent_id).toBe('agent:a');
      expect(claim.brief).toEqual(['urgent_report R1 [urgent_report]']);
      expect((await post('/api/wake-intents/defer', { agent_id: 'agent:b' }, ['memory:read'])).status).toBe(403);
      expect((await post('/api/wake-intents/defer', {})).status).toBe(400);
      const d = await post('/api/wake-intents/defer', { agent_id: 'agent:b', note: 'over budget' });
      expect(d.status).toBe(200);
      expect(await d.json()).toEqual({ deferred: 1, newly_deferred: 1, notified: ['user:h'] });
      expect((await intentsOf(sql, 'agent:b'))[0]!.deferred_by).toBe('agent:exec');
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  });

  test('CLI — wake claim --agents carries the wake reason, and wake defer defers', async () => {
    const sql = await fresh();
    const t = now();
    await W(sql, 'user:h', 'R0', t - 9000);
    await W(sql, 'agent:a', 'R1', t);
    await W(sql, 'agent:b', 'R2', t);
    const cli = (...args: string[]) => Bun.spawnSync({
      cmd: ['bun', 'run', 'src/cli.ts', 'wake', ...args, '--json'], cwd: ROOT,
      env: { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']! },
    });
    const c = cli('claim', '--executor', 'harness', '--org', ORG, '--agents', 'agent:a,agent:b');
    expect(c.exitCode, c.stderr.toString()).toBe(0);
    const claim = JSON.parse(c.stdout.toString()) as { agent_id: string; brief: string[] };
    expect([claim.agent_id, claim.brief]).toEqual(['agent:a', ['urgent_report R1 [urgent_report]']]);
    const d = cli('defer', '--executor', 'harness', '--org', ORG, '--agent', 'agent:b', '--note', 'backing off');
    expect(d.exitCode, d.stderr.toString()).toBe(0);
    expect(JSON.parse(d.stdout.toString())).toEqual({ deferred: 1, newly_deferred: 1, notified: ['user:h'] });
  });
});

describe('expiry when the source is resolved', () => {
  test('stop cord — the intent made to point at that cord expires on a decision (acknowledgement) and on period expiry', async () => {
    const sql = await fresh();
    const t = now();
    await sql`
      INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
      VALUES ('task-1', ${ORG}, 'generic', 'ref:task-1', 'claimed', 'agent:a', ${t}, ${t}, ${t}),
             ('task-2', ${ORG}, 'generic', 'ref:task-2', 'claimed', 'agent:a', ${t}, ${t}, ${t})`;
    const r1 = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], reason: 'bad writes', source_ref: 'task:task-1' })).report;
    const c1 = (await pullStopCord(sql, { org_id: ORG, actor: 'agent:b', report_id: r1.id, target_kind: 'task', target_id: 'task-1' })).cord!;
    const cordIntents = async (id: string) => (await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_kind === 'stop_cord' && i.source_id === id);
    expect((await cordIntents(c1.id)).length).toBeGreaterThan(0);
    expect(new Set((await cordIntents(c1.id)).map(i => i.state))).toEqual(new Set(['pending']));
    await decideStopCord(sql, { org_id: ORG, actor: 'agent:holder', actorCaps: ['agent:suspend'], id: c1.id, action: 'confirm' });
    expect(new Set((await cordIntents(c1.id)).map(i => i.state))).toEqual(new Set(['expired']));
    const r2 = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], reason: 'more bad writes', source_ref: 'task:task-2' })).report;
    const c2 = (await pullStopCord(sql, { org_id: ORG, actor: 'agent:b', report_id: r2.id, target_kind: 'task', target_id: 'task-2', t })).cord!;
    expect(new Set((await cordIntents(c2.id)).map(i => i.state))).toEqual(new Set(['pending']));
    expect(await sweepStopCords(sql, { t: t + CORD_MAX_MS + 1 })).toBe(2);
    expect(new Set((await cordIntents(c2.id)).map(i => i.state))).toEqual(new Set(['expired']));
  });

  test('isolation — expires on release request · acknowledgement · review, and the intent newly made by the same decision (acknowledgement request) remains', async () => {
    const sql = await fresh();
    const isoOf = async (agent: string): Promise<string> =>
      (await sql<Array<{ id: string }>>`SELECT id FROM member_isolations WHERE agent_id = ${agent} ORDER BY created_at DESC LIMIT 1`)[0]!.id;
    const wakesOf = async (isoId: string) => (await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_kind === 'member_isolation' && i.source_id === isoId);
    const pick = (rows: WakeIntent[], state: string) => rows.filter(i => i.state === state).map(i => i.agent_id).sort();
    await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: 'probing', org_id: ORG });
    const a = await isoOf('agent:a');
    expect(pick(await wakesOf(a), 'pending')).toEqual(['agent:r', 'user:h']);
    const res = await resumeAgent(sql, { agent_id: 'agent:a', actor: 'agent:r', reason: 'false alarm', org_id: ORG });
    expect(res.outcome).toBe('pending_confirmation');
    let rows = await wakesOf(a);
    expect(pick(rows, 'expired')).toEqual(['agent:r', 'user:h']);
    expect(pick(rows, 'pending')).toEqual(['user:h']);
    // Acknowledgement works only through the capability — a human owner without it is refused.
    await expect(decideIsolation(sql, { org_id: ORG, actor: 'user:h', actorCaps: [], id: a, action: 'confirm' })).rejects.toThrow(/requires agent:resume/);
    await member(sql, 'user:h', { kind: 'human', caps: ['agent:resume'] });
    await decideIsolation(sql, { org_id: ORG, actor: 'user:h', actorCaps: ['agent:resume'], id: a, action: 'confirm' });
    rows = await wakesOf(a);
    expect(pick(rows, 'pending')).toEqual([]);
    await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: 'probing', org_id: ORG });
    const b = await isoOf('agent:b');
    await decideIsolation(sql, { org_id: ORG, actor: 'agent:r', actorCaps: ['agent:resume'], id: b, action: 'review', note: 'still probing' });
    expect(pick(await wakesOf(b), 'expired')).toEqual(['agent:r', 'user:h']);
    expect(pick(await wakesOf(b), 'pending')).toEqual([]);
  });
});
