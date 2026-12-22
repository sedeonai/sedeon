import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { enqueueJob, runJobs, listJobs, clearHandlersForTest, registerHandler } from '../src/jobs.ts';
import { makeOrgHeartbeatHandler, makeRefreshMetricsHandler, makeWatchdogScanHandler, makeAttentionScanHandler, makeAttentionTriageHandler, makeVerifyTransactionsHandler, makeExecuteResolutionsHandler, makeEmbedMemoriesHandler } from '../src/handlers.ts';
import { queryAudit } from '../src/perms.ts';
import { createTransaction, getAction } from '../src/transactions.ts';
import { createResolutionDecision } from '../src/resolutions.ts';
import { now } from '../src/db.ts';

// org_heartbeat emits embed_memories — keep it a stub so the real API is not called.
process.env['SEDEON_EMBEDDER'] = 'stub';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:heartbeat';

describe('Core OS v1 #2 — Heartbeat (emit-only orchestrator)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('tick only emits (enqueues) refresh_metrics and does not process it directly', async () => {
    const sql = await openTestDb();
    const tick = makeOrgHeartbeatHandler();
    await tick(sql, { org_id: ORG });

    const pending = await listJobs(sql, { state: 'pending', kind: 'refresh_metrics' });
    expect(pending.length).toBe(1);
    expect((pending[0]!.payload as unknown as { org_id: string }).org_id).toBe(ORG);
  });

  test('the tick trace is left in the audit log (HEARTBEAT) — the observation point for not dying silently', async () => {
    const sql = await openTestDb();
    const tick = makeOrgHeartbeatHandler();
    await tick(sql, { org_id: ORG });

    const hb = (await queryAudit(sql, { op: 'HEARTBEAT' })).filter(a => a.target_id === ORG);
    expect(hb.length).toBe(1);
    expect(hb[0]!.actor).toBe('system:heartbeat');
    const meta = hb[0]!.meta_json as { emitted: string[]; version: string };
    expect(meta.emitted).toContain('refresh_metrics');
    expect(meta.emitted).toContain('watchdog_scan');
    expect(meta.version).toBe('v1');
  });

  test('a duplicate tick on the same org emits refresh_metrics only once (idempotent — prevents a thundering herd)', async () => {
    const sql = await openTestDb();
    const tick = makeOrgHeartbeatHandler();
    await tick(sql, { org_id: ORG });
    await tick(sql, { org_id: ORG });

    const pending = await listJobs(sql, { state: 'pending', kind: 'refresh_metrics' });
    expect(pending.length).toBe(1);
    const hbs = (await queryAudit(sql, { op: 'HEARTBEAT' })).filter(a => a.target_id === ORG);
    expect(hbs.length).toBe(2);
    expect((hbs[1]!.meta_json as { emitted: string[] }).emitted).not.toContain('refresh_metrics');
  });

  test('a payload without org_id throws (a bad tick does not pass silently)', async () => {
    const sql = await openTestDb();
    const tick = makeOrgHeartbeatHandler();
    await expect(tick(sql, {})).rejects.toThrow(/org_heartbeat payload invalid/);
  });

  test('end-to-end circuit — an enqueued heartbeat is processed by the worker and the jobs it emitted are drained too', async () => {
    const sql = await openTestDb();
    clearHandlersForTest();
    registerHandler('org_heartbeat', makeOrgHeartbeatHandler());
    registerHandler('refresh_metrics', makeRefreshMetricsHandler());
    registerHandler('watchdog_scan', makeWatchdogScanHandler());
    registerHandler('attention_scan', makeAttentionScanHandler());
    registerHandler('attention_triage', makeAttentionTriageHandler());
    registerHandler('verify_transactions', makeVerifyTransactionsHandler());
    registerHandler('execute_resolutions', makeExecuteResolutionsHandler());
    // Register every job org_heartbeat emits — when it emits more, add them here (without a handler the job fails with 'no handler').
    registerHandler('embed_memories', makeEmbedMemoriesHandler());

    await enqueueJob(sql, 'org_heartbeat', { org_id: ORG }, 'cron');
    const r = await runJobs(sql, { limit: 10 });
    expect(r.failed).toBe(0);
    // org_heartbeat · refresh_metrics · embed_memories · watchdog_scan · verify_transactions · attention_scan
    //   · execute_resolutions · then attention_triage = 8
    expect(r.done).toBe(8);

    expect((await listJobs(sql, { state: 'pending' })).length).toBe(0);
  });

  // The previous beat's abandon must run before attention_scan — if late, the scan reopens the intent and triage opens the meeting again.
  test('a pending abandon runs before the scan → 0 reconvenings of the same intent (prevents duplicate decisions)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';   // failed always goes to a meeting — maximum pressure to be convened again
    try {
      clearHandlersForTest();
      registerHandler('org_heartbeat', makeOrgHeartbeatHandler());
      registerHandler('refresh_metrics', makeRefreshMetricsHandler());
      registerHandler('watchdog_scan', makeWatchdogScanHandler());
      registerHandler('attention_scan', makeAttentionScanHandler());
      registerHandler('attention_triage', makeAttentionTriageHandler());
      registerHandler('verify_transactions', makeVerifyTransactionsHandler());
      registerHandler('execute_resolutions', makeExecuteResolutionsHandler());
      registerHandler('embed_memories', makeEmbedMemoriesHandler());

      // Create the condition under which a meeting can be convened (convener) — only then is '0 convened' meaningful.
      await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, 'agent:a', ${now()}) ON CONFLICT DO NOTHING`;
      const aid = await createTransaction(sql, {
        org_id: ORG, adapter: 'github', action_kind: 'create_issue',
        params: { owner: 'o', repo: 'r', title: 't' }, expected: { field: 'state', equals: 'open' },
        intent_id: 'i-dup', created_by: 'external',
      });
      await sql`UPDATE actions SET status='failed', last_error='boom' WHERE id=${aid}`;
      await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-dup', resolution: 'abandon', decided_by: 'agent:a' });

      await enqueueJob(sql, 'org_heartbeat', { org_id: ORG }, 'cron');
      expect((await runJobs(sql, { limit: 50 })).failed).toBe(0);

      expect((await getAction(sql, aid))!.status).toBe('abandoned');
      expect((await sql`SELECT count(*)::int AS c FROM meetings WHERE org_id=${ORG} AND spawned_from='i-dup'`)[0]!.c).toBe(0);
      expect((await sql`SELECT count(*)::int AS c FROM attention_items WHERE org_id=${ORG} AND type='REALITY_TXN' AND state='open'`)[0]!.c).toBe(0);
      const rds = await sql<Array<{ status: string }>>`SELECT status FROM resolution_decisions WHERE intent_id='i-dup'`;
      expect(rds.length).toBe(1);
      expect(rds[0]!.status).toBe('executed');
    } finally {
      delete process.env['SEDEON_RESOLUTION_SELECTION'];
    }
  });
});
