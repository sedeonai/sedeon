import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, contentHash, type DB } from '../src/db.ts';
import { enqueueTask, claimTask, deliverTask, acceptTask, reclaimStaleTasks, completeTasksDeterministic, CLAIM_TIMEOUT_MS } from '../src/execqueue.ts';
import { setObjective } from '../src/okr.ts';
import { openObjectiveChallenge, decideObjectiveChallenge, generateMigrationPlan, setMigrationTaskDisposition, decideMigrationPlan, executeMigrationPlan } from '../src/objective-challenge.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-11-02T00:00:00Z');
type Row = { actor: string; op: string; target_id: string; org_id: string | null; meta_json: Record<string, unknown> | null };
const audits = (sql: DB, op: string, target?: string) => target
  ? sql<Row[]>`SELECT actor, op, target_id, org_id, meta_json FROM audit_log WHERE op = ${op} AND target_id = ${target} ORDER BY ts, id`
  : sql<Row[]>`SELECT actor, op, target_id, org_id, meta_json FROM audit_log WHERE op = ${op} ORDER BY ts, id`;

describe('audit of system task transitions', () => {
  test('reclaim — returned count = TASK_RECLAIMED count · previous holder and claim time are the values before the UPDATE · reclaim marker after rework', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rc-1';
    const a = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'rc-a', producer: 'agent:p' }, T);
    const b = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'rc-b', producer: 'agent:p' }, T);
    expect(await claimTask(sql, { id: a.id, worker_id: 'agent:w1', grants: { org_id: ORG }, ts: T })).not.toBeNull();
    expect(await claimTask(sql, { id: b.id, worker_id: 'agent:w2', grants: { org_id: ORG }, ts: T })).not.toBeNull();
    expect(await deliverTask(sql, { id: b.id, worker_id: 'agent:w2', output: 'x', ts: T + 1000 })).toBe(true);
    const RW = T + 2000;
    expect((await acceptTask(sql, { id: b.id, actor: 'agent:acc', decision: 'rework', note: '고칠 것', ts: RW })).ok).toBe(true);

    const AT = RW + CLAIM_TIMEOUT_MS + 1;
    const n = await reclaimStaleTasks(sql, { ts: AT });
    expect(n).toBe(2);
    const rows = await audits(sql, 'TASK_RECLAIMED');
    expect(rows.length).toBe(n);
    const by = Object.fromEntries(rows.map(r => [r.target_id, r]));
    expect(by[a.id]).toMatchObject({ actor: 'system:reclaim', org_id: ORG, meta_json: { prev_claimed_by: 'agent:w1', prev_claimed_at: T, after_rework: false, timeout_ms: CLAIM_TIMEOUT_MS } });
    expect(by[b.id]).toMatchObject({ actor: 'system:reclaim', org_id: ORG, meta_json: { prev_claimed_by: 'agent:w2', prev_claimed_at: RW, after_rework: true } });
    const st = await sql<Array<{ status: string; claimed_by: string | null }>>`SELECT status, claimed_by FROM execution_tasks WHERE id IN (${a.id}, ${b.id})`;
    expect(st.every(s => s.status === 'pending' && s.claimed_by === null)).toBe(true);
    expect(await reclaimStaleTasks(sql, { ts: AT + 1 })).toBe(0);
    expect((await audits(sql, 'TASK_RECLAIMED')).length).toBe(2);
  });

  test('deterministic auto-completion — returned count = TASK_AUTO_COMPLETED count · previous status and holder', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ac-1';
    const p = await enqueueTask(sql, { org_id: ORG, kind: 'recluster', ref: 'ac-r', mode: 'internal', slot: 0 }, T);
    const q = await enqueueTask(sql, { org_id: ORG, kind: 'recluster', ref: 'ac-r', mode: 'internal', slot: 1 }, T);
    await claimTask(sql, { id: q.id, worker_id: 'agent:w', grants: { org_id: ORG }, ts: T });
    const n = await completeTasksDeterministic(sql, { org_id: ORG, ref: 'ac-r', mode: 'internal' }, T + 5);
    expect(n).toBe(2);
    const rows = await audits(sql, 'TASK_AUTO_COMPLETED');
    expect(rows.length).toBe(n);
    const by = Object.fromEntries(rows.map(r => [r.target_id, r.meta_json]));
    expect(by[p.id]).toMatchObject({ ref: 'ac-r', mode: 'internal', prev_status: 'pending', prev_claimed_by: null });
    expect(by[q.id]).toMatchObject({ prev_status: 'claimed', prev_claimed_by: 'agent:w' });
    expect(rows.every(r => r.actor === 'system:auto-complete' && r.org_id === ORG)).toBe(true);
  });

  test('expiry when an objective revocation is carried out — TASK_EXPIRED · actor = executor · previous status', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ex-1';
    await seedOrg(sql, ORG, ['a']);
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: 'P', ts: T });
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'ex-t', producer: 'a', objective_id: objId, execution_purpose: 'OBJECTIVE' }, T);
    await claimTask(sql, { id: t.id, worker_id: 'agent:w', grants: { org_id: ORG }, ts: T });
    const ch = await openObjectiveChallenge(sql, { org_id: ORG, objective_id: objId, argument: '재고', opened_by: 'a', ts: T });
    await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'boss', ts: T });
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: ch.id });
    await setMigrationTaskDisposition(sql, { plan_id: plan.id, task_id: t.id, disposition: 'cancel' });
    await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'boss', ts: T });
    const res = await executeMigrationPlan(sql, { plan_id: plan.id, executed_by: 'boss', ts: T + 10 });
    expect(res.tasks_cancelled).toBe(1);
    const rows = await audits(sql, 'TASK_EXPIRED', t.id);
    expect([...rows]).toEqual([{ actor: 'boss', op: 'TASK_EXPIRED', target_id: t.id, org_id: ORG,
      meta_json: { migration_plan: plan.id, objective_id: objId, prev_status: 'claimed', prev_claimed_by: 'agent:w' } }]);
  });

  test('creation — one TASK_CREATED line · no audit when nothing is created because a live task with the same ref exists · extra field on the resident path', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cr-1';
    const r1 = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'cr-x', producer: 'agent:p' }, T);
    const r2 = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'cr-x', producer: 'agent:p' }, T + 1);
    expect(r2).toEqual({ id: r1.id, created: false });
    const r3 = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'cr-y' }, T + 2, { about: 'abc', about_matches: [r1.id] });
    const rows = await audits(sql, 'TASK_CREATED');
    expect(rows.map(r => r.target_id)).toEqual([r1.id, r3.id]);
    expect(rows[0]).toMatchObject({ actor: 'agent:p', org_id: ORG, meta_json: { ref: 'cr-x', kind: 'work', producer: 'agent:p' } });
    expect(rows[1]).toMatchObject({ actor: 'system:queue', meta_json: { ref: 'cr-y', producer: null, about: 'abc', about_matches: [r1.id] } });
  });
});

async function belief(sql: DB, org: string, text: string): Promise<string> {
  const id = ulid(), t = Date.now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, compiled_truth,
                                  content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${org}, ${org}, 'agent:p', 'semantic', 'persona', 'belief', 'agent:p', ${text}, ${text},
                    ${contentHash(text + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

describe('audit of direct canon events = REST audit', () => {
  test('propose · adopt · supersede · revoke — the audit (actor, op, meta, org) is the same in both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:cad-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:p', 'agent:q']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const tokP = (await issueToken(sql, { sub: 'agent:p', caps: ['canon:propose', 'memory:read'], org: ORG, privateKey })).token;
    const tokQ = (await issueToken(sql, { sub: 'agent:q', caps: ['canon:promote', 'canon:revoke', 'memory:read'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    const mk = async (opts: Parameters<typeof buildMcpServer>[0]) => {
      const server = await buildMcpServer(opts);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const c = new Client({ name: 'cad', version: '0' }); await c.connect(ct); clients.push(c); return c;
    };
    const call = async (c: Client, name: string, args: Record<string, unknown>) => {
      const r = await c.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
      expect(r.isError, `${name}: ${r.content[0]!.text}`).toBeFalsy();
    };
    const trail = async (ids: string[]) => (await sql<Row[]>`SELECT actor, op, target_id, org_id, meta_json FROM audit_log
        WHERE op = 'WRITE' AND target_kind = 'memory' AND target_id = ANY(${ids}) AND meta_json ? 'canon' ORDER BY ts, id`)
      .map(r => ({ ...r, target_id: ids.indexOf(r.target_id), meta_json: r.meta_json?.['superseded_by'] ? { ...r.meta_json, superseded_by: ids.indexOf(String(r.meta_json['superseded_by'])) } : r.meta_json }));
    try {
      const out: Record<string, unknown> = {};
      for (const [label, mode] of [['api', { apiUrl: base }], ['direct', { sql, publicKey }]] as const) {
        const P = await mk({ ...mode, apiToken: tokP, userId: ORG } as never), Q = await mk({ ...mode, apiToken: tokQ, userId: ORG } as never);
        const [x, y] = [await belief(sql, ORG, `전제 ${label} 1`), await belief(sql, ORG, `전제 ${label} 2`)];
        await call(P, 'canon.propose', { memory_id: x, falsification_condition: 'f' });
        await call(Q, 'canon.adopt', { memory_id: x });
        await call(P, 'canon.propose', { memory_id: y, falsification_condition: 'f' });
        await call(Q, 'canon.supersede', { old_id: x, new_id: y });
        await call(Q, 'canon.revoke', { memory_id: y });
        out[label] = await trail([x, y]);
      }
      expect((out['direct'] as unknown[]).length).toBe(5);
      expect(out['direct']).toEqual(out['api']);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
