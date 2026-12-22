// suspend ⊥ resume are different caps, the reason's source of truth is the audit (agents holds only status), and neither a signal nor a request suspends automatically.
import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { ensureOrg } from '../src/perms.ts';
import { registerAgent, assertNotSuspended } from '../src/principals.ts';
import {
  suspendAgent, resumeAgent, requestSuspension, dismissSuspensionRequest,
  listSuspensionRequests, listSuspended, riskSignals, suspensionReview,
  SUSPEND_CAP, RESUME_CAP,
} from '../src/agent-suspension.ts';
import { decideIsolation } from '../src/member-isolation.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

async function seed(org: string, ids: string[]): Promise<Awaited<ReturnType<typeof openTestDb>>> {
  const sql = await openTestDb();
  await ensureOrg(sql, org, org);
  for (const id of ids) await registerAgent(sql, { agent_id: id, org_id: org, kind: 'service' });
  return sql;
}

describe('cap separation — suspend ⊥ resume', () => {
  test('the two caps differ and **both are on the governance axis**', () => {
    expect(SUSPEND_CAP).toBe('agent:suspend');
    expect(RESUME_CAP).toBe('agent:resume');
    expect(SUSPEND_CAP).not.toBe(RESUME_CAP);
    const s = read('src/server.ts');
    // The surface gates each on a **different** cap, strictly (hasGovCap) — with anyCap, admin:* would pass.
    const susp = s.slice(s.indexOf("app.post('/api/agents/:id/suspend'"));
    expect(susp.slice(0, 400)).toContain("hasGovCap(c, 'agent:suspend')");
    const res = s.slice(s.indexOf("app.post('/api/agents/:id/resume'"));
    expect(res.slice(0, 400)).toContain("hasGovCap(c, 'agent:resume')");
    expect(res.slice(0, 400)).not.toContain("'agent:suspend'");
  });

  test('the console uses the same axis too (with capOf the button exists and the API gives 403)', () => {
    const p = read('agent-web/src/SuspensionPage.tsx');
    expect(p).toContain("govCapOf(me, 'agent:suspend')");
    expect(p).toContain("govCapOf(me, 'agent:resume')");
    expect(p).not.toContain("capOf(me, 'agent:suspend')");
  });
});

describe('structural constraints — no self-release · reason required', () => {
  test('once suspended, sending and speaking are blocked (enforcement already existed)', async () => {
    const sql = await seed('org:as1', ['agent:bad', 'agent:officer']);
    await suspendAgent(sql, { agent_id: 'agent:bad', actor: 'agent:officer', reason: '반복 probe', org_id: 'org:as1' });
    await expect(assertNotSuspended(sql, 'agent:bad')).rejects.toThrow();
    await assertNotSuspended(sql, 'agent:officer');
  });

  test('a resident cannot release its own suspension (a hole that really existed)', async () => {
    const sql = await seed('org:as2', ['agent:bad', 'agent:officer', 'agent:reviewer', 'agent:second']);
    await suspendAgent(sql, { agent_id: 'agent:bad', actor: 'agent:officer', reason: 'probe', org_id: 'org:as2' });
    // assertNotSuspended blocks only sendMessage · postTurn — without this check, self-release would be possible over REST.
    await expect(resumeAgent(sql, { agent_id: 'agent:bad', actor: 'agent:bad', reason: '억울하다', org_id: 'org:as2' }))
      .rejects.toThrow(/cannot lift your own suspension/);
    // If the releaser is a resident it gets a second independent confirmation — until confirmed the suspension stays.
    const r = await resumeAgent(sql, { agent_id: 'agent:bad', actor: 'agent:reviewer', reason: '오탐으로 확인', org_id: 'org:as2' });
    expect(r.outcome).toBe('pending_confirmation');
    await expect(assertNotSuspended(sql, 'agent:bad')).rejects.toThrow();
    await decideIsolation(sql, { org_id: 'org:as2', actor: 'agent:second', actorCaps: ['agent:resume'], id: r.isolation.id, action: 'confirm' });
    await assertNotSuspended(sql, 'agent:bad');
  });

  test('a resident can neither suspend itself nor file a review request for itself', async () => {
    const sql = await seed('org:as3', ['agent:a']);
    await expect(suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:a', reason: 'x' })).rejects.toThrow(/cannot suspend yourself/);
    await expect(requestSuspension(sql, { org_id: 'org:as3', agent_id: 'agent:a', requested_by: 'agent:a', reason: 'x' }))
      .rejects.toThrow(/a request about yourself/);
  });

  test('a suspension, release, request or dismissal without a reason is refused', async () => {
    const sql = await seed('org:as4', ['agent:x', 'agent:o']);
    await expect(suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: '  ' })).rejects.toThrow(/reason required/);
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: 'ok', org_id: 'org:as4' });
    await expect(resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: '', org_id: 'org:as4' })).rejects.toThrow(/reason required/);
    await expect(requestSuspension(sql, { org_id: 'org:as4', agent_id: 'agent:x', requested_by: 'agent:o', reason: '' }))
      .rejects.toThrow(/reason required/);
  });

  test('an already suspended resident cannot be suspended again, and one that is not suspended cannot be released', async () => {
    const sql = await seed('org:as5', ['agent:x', 'agent:o']);
    await expect(resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: 'r', org_id: 'org:as5' })).rejects.toThrow(/is not suspended/);
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: 'r', org_id: 'org:as5' });
    await expect(suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: 'r', org_id: 'org:as5' })).rejects.toThrow(/already suspended/);
  });
});

describe('the source of truth for the reason is the audit — agents has only status', () => {
  test('the `agents` table has no suspended_reason/by/at columns', async () => {
    const sql = await openTestDb();
    const cols = (await sql<Array<{ column_name: string }>>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'agents'`).map(c => c.column_name);
    // status is the current state; who and why have the audit as source of truth — do not mix them.
    for (const forbidden of ['suspended_reason', 'suspended_by', 'suspended_at']) {
      expect(cols, `${forbidden} appeared — the audit is the source of truth for the reason`).not.toContain(forbidden);
    }
    expect(cols).toContain('status');
  });

  test('suspensions and releases are kept in the audit with a reason, and the list reads the reason from there', async () => {
    const sql = await seed('org:as6', ['agent:x', 'agent:o']);
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: '재무 문서 반복 probe', org_id: 'org:as6' });
    const listed = await listSuspended(sql, { org_id: 'org:as6' });
    expect(listed.map(l => l.agent_id)).toEqual(['agent:x']);
    expect(listed[0]!.reason).toContain('반복 probe');
    expect(listed[0]!.suspended_by).toBe('agent:o');
    const ops = (await sql<Array<{ op: string; reason: string | null }>>`
      SELECT op, reason FROM audit_log WHERE target_id = 'agent:x' AND op LIKE 'AGENT_%' ORDER BY ts`);
    expect(ops.map(o => o.op)).toEqual(['AGENT_SUSPENDED']);
    await registerAgent(sql, { agent_id: 'agent:o2', org_id: 'org:as6', kind: 'human' });
    expect((await resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:o2', reason: '오탐', org_id: 'org:as6' })).outcome).toBe('released');
    const after = (await sql<Array<{ op: string }>>`
      SELECT op FROM audit_log WHERE target_id = 'agent:x' AND op LIKE 'AGENT_%' ORDER BY ts`).map(o => o.op);
    expect(after).toEqual(['AGENT_SUSPENDED', 'AGENT_RESUMED']);
    expect((await listSuspended(sql, { org_id: 'org:as6' })).length).toBe(0);
  });

  test('D1: a status set to suspended after a lifted suspension does not show the lifted one\'s reason · actor · time', async () => {
    const sql = await seed('org:as6b', ['agent:x', 'agent:o']);
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:o', reason: 'lifted reason', org_id: 'org:as6b' });
    await registerAgent(sql, { agent_id: 'agent:o2', org_id: 'org:as6b', kind: 'human' });
    expect((await resumeAgent(sql, { agent_id: 'agent:x', actor: 'agent:o2', reason: 'false alarm', org_id: 'org:as6b' })).outcome).toBe('released');
    await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = 'agent:x'`;   // a suspension with no event, as before isolation records
    const [row] = await listSuspended(sql, { org_id: 'org:as6b' });
    expect(row!.agent_id).toBe('agent:x');
    expect([row!.reason, row!.suspended_by, row!.suspended_at]).toEqual([null, null, null]);
  });
});

describe('the three lists are different facts · no automatic suspension', () => {
  test('a review request **suspends nothing**', async () => {
    const sql = await seed('org:as7', ['agent:x', 'agent:o']);
    await requestSuspension(sql, { org_id: 'org:as7', agent_id: 'agent:x', requested_by: 'agent:o', reason: '비용 폭주' });
    await assertNotSuspended(sql, 'agent:x');
    expect((await listSuspended(sql, { org_id: 'org:as7' })).length).toBe(0);
  });

  test('a reason outside the risk ladder and its evidence are preserved (what a system signal cannot carry)', async () => {
    const sql = await seed('org:as8', ['agent:x', 'agent:o']);
    const r = await requestSuspension(sql, {
      org_id: 'org:as8', agent_id: 'agent:x', requested_by: 'agent:o',
      reason: '같은 task 7회 연속 실패', evidence: [{ kind: 'task', ref: 'T-12', note: 'rework 4회' }],
    });
    expect(r.request.evidence).toEqual([{ kind: 'task', ref: 'T-12', note: 'rework 4회' }]);
    const rows = await listSuspensionRequests(sql, { org_id: 'org:as8', state: 'pending' });
    expect(rows[0]!.reason).toContain('7회');
  });

  test('only one pending request per resident (no endless duplicates)', async () => {
    const sql = await seed('org:as9', ['agent:x', 'agent:o']);
    const a = await requestSuspension(sql, { org_id: 'org:as9', agent_id: 'agent:x', requested_by: 'agent:o', reason: '1차' });
    const b = await requestSuspension(sql, { org_id: 'org:as9', agent_id: 'agent:x', requested_by: 'agent:o2', reason: '2차' });
    expect(b.deduped).toBe(true);
    expect(b.request.id).toBe(a.request.id);
  });

  test('"not suspending" is also a verdict and needs a reason', async () => {
    const sql = await seed('org:as10', ['agent:x', 'agent:o']);
    const r = await requestSuspension(sql, { org_id: 'org:as10', agent_id: 'agent:x', requested_by: 'agent:o', reason: '의심' });
    await expect(dismissSuspensionRequest(sql, { request_id: r.request.id, decided_by: 'agent:auth', note: ' ', org_id: 'org:as10' }))
      .rejects.toThrow(/note required/);
    const out = await dismissSuspensionRequest(sql, { request_id: r.request.id, decided_by: 'agent:auth', note: '정상 업무로 확인', org_id: 'org:as10' });
    expect(out.state).toBe('dismissed');
    expect(out.decision_note).toContain('정상 업무');
  });

  test('suspending on the basis of a request closes that request', async () => {
    const sql = await seed('org:as11', ['agent:x', 'agent:o']);
    const r = await requestSuspension(sql, { org_id: 'org:as11', agent_id: 'agent:x', requested_by: 'agent:o', reason: '의심' });
    await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:auth', reason: '확인됨', org_id: 'org:as11', request_id: r.request.id });
    expect((await listSuspensionRequests(sql, { org_id: 'org:as11', state: 'pending' })).length).toBe(0);
    expect((await listSuspensionRequests(sql, { org_id: 'org:as11', state: 'actioned' })).length).toBe(1);
  });

  test('a signal is an observation, not a candidate — even when risky, it does not suspend automatically', async () => {
    const sql = await seed('org:as12', ['agent:probe', 'agent:o']);
    const t = now();
    for (let i = 0; i < 12; i++) {
      await sql`INSERT INTO disclosure_observations (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
                VALUES (${t - i * 1000}, 'agent:o', 'briefing', 'agent:probe', ${sql.json([])}, 1.0, 'deny', ${sql.json([{ memory_id: 'm', reason: 'r' }])}, 'org:as12')`;
    }
    const sig = await riskSignals(sql, { org_id: 'org:as12', min_level: 'N1', t });
    expect(sig.some(s => s.agent_id === 'agent:probe')).toBe(true);
    expect(sig.find(s => s.agent_id === 'agent:probe')!.denied).toBe(12);
    await assertNotSuspended(sql, 'agent:probe');
    const rv = await suspensionReview(sql, { org_id: 'org:as12', t });
    expect(rv.suspended.length).toBe(0);
    expect(rv.requests.length).toBe(0);
  });

  test('the review screen gives the three lists **separately**', async () => {
    const sql = await seed('org:as13', ['agent:x', 'agent:o']);
    await requestSuspension(sql, { org_id: 'org:as13', agent_id: 'agent:x', requested_by: 'agent:o', reason: '의심' });
    await suspendAgent(sql, { agent_id: 'agent:o', actor: 'agent:auth', reason: '별건', org_id: 'org:as13' });
    const rv = await suspensionReview(sql, { org_id: 'org:as13' });
    expect(Object.keys(rv).sort()).toEqual(['requests', 'signals', 'suspended']);
    expect(rv.requests.map(r => r.agent_id)).toEqual(['agent:x']);
    expect(rv.suspended.map(s => s.agent_id)).toEqual(['agent:o']);
    expect(rv).not.toHaveProperty('candidates');
  });
});
