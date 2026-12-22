import { test, expect, describe, afterAll, afterEach, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setGithubHttp, setCredentialProvider, type CredentialProvider } from '../src/adapters/github.ts';
import { createTransaction, invokeTransaction, verifyTransaction, reconcileTransaction, getAction } from '../src/transactions.ts';
import { currentRealityBelief } from '../src/reality-belief.ts';
import { scanAttention } from '../src/attention.ts';
import { enqueueJob, runJobs, clearHandlersForTest, registerHandler } from '../src/jobs.ts';
import { makeOrgHeartbeatHandler, makeRefreshMetricsHandler, makeWatchdogScanHandler, makeAttentionScanHandler, makeAttentionTriageHandler, makeVerifyTransactionsHandler, makeExecuteResolutionsHandler, makeEmbedMemoriesHandler } from '../src/handlers.ts';

// The embedder is pinned to a stub — what is verified is the circuit, not a real embedding API.
process.env['SEDEON_EMBEDDER'] = 'stub';
import { now } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });
afterEach(() => { setGithubHttp(null); setCredentialProvider(null); });

const ORG = 'org:capstone';
const ENTITY = 'github:o/r#9';
const tokenProvider = (tok: string | null): CredentialProvider => ({ async getToken() { return tok; } });

const TXN = {
  org_id: ORG, adapter: 'github', action_kind: 'create_issue',
  params: { owner: 'o', repo: 'r', title: 'ship it', body: 'b' },
  expected: { field: 'state', equals: 'open' },
} as const;

function setStateMock(getState: () => string, onPatch: () => void) {
  setGithubHttp(async (url, init) => {
    const m = init.method ?? 'GET';
    if (m === 'POST' && url.endsWith('/issues')) return { status: 201, json: async () => ({ number: 9, node_id: 'I_9', state: 'open' }) };
    if (m === 'PATCH' && /\/issues\/\d+$/.test(url)) { onPatch(); return { status: 200, json: async () => ({ number: 9, node_id: 'I_9', state: getState() }) }; }
    if (m === 'GET' && /\/issues\/\d+$/.test(url)) return { status: 200, json: async () => ({ state: getState() }) };
    return { status: 404, json: async () => ({}) };
  });
}

async function beliefRevisionCount(sql: any, entityRef: string): Promise<number> {
  const r = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n
      FROM memories m JOIN memories a ON a.id = m.parent_id
     WHERE m.kind = 'belief' AND m.belief_kind = 'REALITY_STATE'
       AND a.meta_json -> 'reality' ->> 'entity_ref' = ${entityRef}`;
  return r[0]!.n;
}
async function openTxnAttention(sql: any): Promise<Array<{ meta_json: any }>> {
  return sql`SELECT meta_json FROM attention_items WHERE org_id=${ORG} AND type='REALITY_TXN' AND state<>'closed'`;
}

describe('Observed Reality Closure Proven (capstone, deterministic)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('observation failure → Belief revision → Attention → recovery → Belief re-revision → Attention resolved', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    let reality = 'closed';
    setStateMock(() => reality, () => { reality = 'open'; });

    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const a1 = await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000, maxAttempts: 1 });
    expect(a1.status).toBe('failed');

    expect(await beliefRevisionCount(sql, ENTITY)).toBe(1);
    expect((await currentRealityBelief(sql, ORG, ENTITY))?.observed).toBe('closed');

    await scanAttention(sql, ORG, { ts: 2_000_000 });
    const created = await openTxnAttention(sql);
    expect(created.length).toBe(1);
    expect(created[0]!.meta_json.believed).toBe('closed');
    expect(created[0]!.meta_json.expected).toBe('open');
    expect(created[0]!.meta_json.status).toBe('failed');

    const rec = await reconcileTransaction(sql, id, { ts: 2_100_000 });
    expect(rec.status).toBe('verified');

    expect(await beliefRevisionCount(sql, ENTITY)).toBe(2);
    expect((await currentRealityBelief(sql, ORG, ENTITY))?.observed).toBe('open');

    await scanAttention(sql, ORG, { ts: 3_000_000 });
    expect((await openTxnAttention(sql)).length).toBe(0);

    expect((await getAction(sql, id))!.status).toBe('failed');
  });

  test('the dogfood injection mechanism reaches the belief layer through unattended heartbeat runs (verifies the cheat was removed)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    setStateMock(() => 'closed', () => {});

    // Do not insert status=failed directly; plant verifying + receipt + a past invoked_at — the verify path must produce failed.
    const id = await createTransaction(sql, { ...TXN, created_by: 'external' });
    const ts = now();
    await sql`UPDATE actions SET status='verifying',
                receipt=${sql.json({ number: 9, node_id: 'I_9', state: 'closed' } as never)},
                correlation_id='I_9', invoked_at=${ts - 700_000} WHERE id=${id}`;

    clearHandlersForTest();
    registerHandler('org_heartbeat', makeOrgHeartbeatHandler());
    registerHandler('refresh_metrics', makeRefreshMetricsHandler());
    registerHandler('watchdog_scan', makeWatchdogScanHandler());
    registerHandler('attention_scan', makeAttentionScanHandler());
    registerHandler('attention_triage', makeAttentionTriageHandler());
    registerHandler('verify_transactions', makeVerifyTransactionsHandler());
    registerHandler('execute_resolutions', makeExecuteResolutionsHandler());
    registerHandler('embed_memories', makeEmbedMemoriesHandler());
    await enqueueJob(sql, 'org_heartbeat', { org_id: ORG }, 'cron');
    expect((await runJobs(sql, { limit: 50 })).failed).toBe(0);

    expect((await getAction(sql, id))!.status).toBe('failed');
    expect(await beliefRevisionCount(sql, ENTITY)).toBe(1);
    expect((await currentRealityBelief(sql, ORG, ENTITY))?.observed).toBe('closed');
    expect((await openTxnAttention(sql)).length).toBe(1);
  });

  test('invariant: unknown (not observed) does not revise the Belief', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    setGithubHttp(async (url, init) => {
      const m = init.method ?? 'GET';
      if (m === 'POST' && url.endsWith('/issues')) return { status: 201, json: async () => ({ number: 9, node_id: 'I_9', state: 'open' }) };
      if (m === 'GET' && /\/issues\/\d+$/.test(url)) return { status: 500, json: async () => ({}) };
      return { status: 404, json: async () => ({}) };
    });
    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const a = await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000, maxAttempts: 1 });
    expect(a.status).toBe('unknown');
    expect(await beliefRevisionCount(sql, ENTITY)).toBe(0);
    expect(await currentRealityBelief(sql, ORG, ENTITY)).toBeNull();
  });
});
