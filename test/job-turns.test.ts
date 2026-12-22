import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { registerAgent } from '../src/principals.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { enqueueJob, runJobs, claimNextJob, registerHandler, clearHandlersForTest } from '../src/jobs.ts';

// The job runner gives turns to shares — an organization (or the tenant), a subject in it, and a job kind. One subject's backlog of
// compression jobs (one per fresh session id) does not hold back another organization's heartbeat or another member's compression.

const ORG_A = 'org:job-turns-a';
const ORG_B = 'org:job-turns-b';
const AG_A = 'agent:job-turns-a';     // org A — writes into 25 fresh sessions
const AG_C = 'agent:job-turns-c';     // org A — writes once
const AG_B = 'agent:job-turns-b';     // org B
const N = 25;

const saved: Record<string, string | undefined> = {};
for (const k of ['SEDEON_TRIGGER_TURN_MODULO', 'SEDEON_API_REQUIRE_TOKEN', 'SEDEON_REQUIRE_ORG_CLAIM', 'SEDEON_OBSERVE_GATE']) saved[k] = process.env[k];
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  clearHandlersForTest();
  await closeTestDb();
});

async function seed(sql: DB, org: string, agent: string) {
  await ensureOrg(sql, org, org);
  await addOrgMember(sql, org, agent, 'system:test');
  await registerAgent(sql, { agent_id: agent, org_id: org });
}

describe('the job runner gives turns', () => {
  test('a subject writing into fresh sessions does not hold back another organization\'s heartbeat or another member\'s compression', async () => {
    delete process.env['SEDEON_TRIGGER_TURN_MODULO'];   // the default install compresses after every utterance
    delete process.env['SEDEON_OBSERVE_GATE'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    process.env['SEDEON_REQUIRE_ORG_CLAIM'] = 'on';
    clearHandlersForTest();
    const sql = await openTestDb();
    await seed(sql, ORG_A, AG_A);
    await addOrgMember(sql, ORG_A, AG_C, 'system:test');
    await registerAgent(sql, { agent_id: AG_C, org_id: ORG_A });
    await seed(sql, ORG_B, AG_B);
    const keys = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0, periodic: { intervalMs: 0 } });
    const base = `http://localhost:${handle.server.port}`;
    const tok = async (sub: string) => (await issueToken(sql, { sub, caps: ['memory:read', 'memory:write'], org: ORG_A, privateKey: keys.privateKey, ttl_sec: 3600 })).token;
    const write = async (t: string, session_id: string) => {
      const r = await fetch(`${base}/api/memories`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'x', session_id }) });
      expect(r.status).toBe(200);
    };
    try {
      const TA = await tok(AG_A);
      const TC = await tok(AG_C);
      for (let i = 0; i < N; i++) await write(TA, `a${i}`);
      await write(TC, 'c0');
      await enqueueJob(sql, 'org_heartbeat', { org_id: ORG_A }, 'cron');
      await enqueueJob(sql, 'org_heartbeat', { org_id: ORG_B }, 'cron');
      const pending = (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM jobs WHERE state = 'pending'`)[0]!.n;
      expect(pending).toBe(N + 1 + 2);

      const order: string[] = [];
      registerHandler('consolidate_session', (_s, p) => { const q = p as { agent_id: string; session_id: string }; order.push(`${q.agent_id}/${q.session_id}`); });
      registerHandler('org_heartbeat', (_s, p) => { order.push(`heartbeat/${(p as { org_id: string }).org_id}`); });

      // One run of the job runner as the periodic loop starts it takes a tenth of A's backlog.
      expect(await runJobs(sql, { limit: 10 })).toMatchObject({ claimed: 10, done: 10, failed: 0 });
      // The first round gives every share one job — the shares in the order of their oldest pending job.
      expect(order.slice(0, 4)).toEqual([`${AG_A}/a0`, `${AG_C}/c0`, `heartbeat/${ORG_A}`, `heartbeat/${ORG_B}`]);
      // Then only A's share has jobs left, oldest first.
      expect(order.slice(4)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map((s) => `${AG_A}/${s}`));
    } finally {
      await handle.stop();
    }
  }, 60_000);

  test('within the shares, turns take one job each; a plain claim is still the oldest pending job of the server', async () => {
    clearHandlersForTest();
    const sql = await openTestDb();
    const p = (agent: string, s: string) => ({ user_id: 'org:job-turns-x', agent_id: agent, session_id: s });
    const a1 = await enqueueJob(sql, 'consolidate_session', p('agent:x1', 's1'), 'manual');
    const a2 = await enqueueJob(sql, 'consolidate_session', p('agent:x1', 's2'), 'manual');
    const b1 = await enqueueJob(sql, 'consolidate_session', p('agent:x2', 's1'), 'manual');

    // claimNextJob without a turn: enqueue order.
    const plain = [await claimNextJob(sql), await claimNextJob(sql), await claimNextJob(sql)].map((j) => j?.id);
    expect(plain).toEqual([a1.id, a2.id, b1.id]);

    const sql2 = await openTestDb();
    const c1 = await enqueueJob(sql2, 'consolidate_session', p('agent:x1', 's1'), 'manual');
    const c2 = await enqueueJob(sql2, 'consolidate_session', p('agent:x1', 's2'), 'manual');
    const d1 = await enqueueJob(sql2, 'consolidate_session', p('agent:x2', 's1'), 'manual');
    const ran: string[] = [];
    registerHandler('consolidate_session', (_s, q) => { const v = q as { agent_id: string; session_id: string }; ran.push(`${v.agent_id}/${v.session_id}`); });
    expect(await runJobs(sql2)).toMatchObject({ claimed: 3, done: 3 });
    expect(ran).toEqual(['agent:x1/s1', 'agent:x2/s1', 'agent:x1/s2']);
    const states = await sql2<Array<{ id: string; state: string }>>`SELECT id, state FROM jobs WHERE id IN (${c1.id}, ${c2.id}, ${d1.id})`;
    expect(states.every((r) => r.state === 'done')).toBe(true);
  });
});
