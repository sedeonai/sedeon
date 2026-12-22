import { test, expect, describe, afterAll, afterEach, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setGithubHttp, setCredentialProvider, type CredentialProvider } from '../src/adapters/github.ts';
import { createTransaction, invokeTransaction, verifyTransaction } from '../src/transactions.ts';
import { reviseRealityBelief, currentRealityBelief, type RealityObservation } from '../src/reality-belief.ts';

afterAll(async () => { await closeTestDb(); });
afterEach(() => { setGithubHttp(null); setCredentialProvider(null); });

const ORG = 'org:rb';
const tokenProvider = (tok: string | null): CredentialProvider => ({ async getToken() { return tok; } });

function mockGithub(getState: () => { status: number; state?: string }) {
  setGithubHttp(async (url, init) => {
    const method = init.method ?? 'GET';
    if (method === 'POST' && url.endsWith('/issues')) {
      return { status: 201, json: async () => ({ number: 7, node_id: 'I_node7', state: 'open' }) };
    }
    if (method === 'GET' && /\/issues\/\d+$/.test(url)) {
      const g = getState();
      return { status: g.status, json: async () => ({ state: g.state }) };
    }
    return { status: 404, json: async () => ({}) };
  });
}

const ISSUE_TXN = {
  org_id: ORG, adapter: 'github', action_kind: 'create_issue',
  params: { owner: 'o', repo: 'r', title: 'bug', body: 'desc' },
  expected: { field: 'state', equals: 'open' },
} as const;

describe('v2 #5 — RealityBeliefRevision', () => {
  beforeEach(async () => { await openTestDb(); });

  const obs = (ref: string, value: string, observed_at: number, observation_id?: string): RealityObservation =>
    ({ entity_ref: ref, field: 'state', value, observed_at, source: 'test', confidence: 0.9, observation_id });

  test('first observation = belief v1, re-observation (different value) = ACCEPT supersede, one anchor reused', async () => {
    const sql = await openTestDb();
    const ref = 'github:o/r#42';
    const r1 = await reviseRealityBelief(sql, ORG, obs(ref, 'open', 1000), { ts: 1000 });
    expect(r1.decision).toBe('ACCEPT');
    const cur1 = await currentRealityBelief(sql, ORG, ref);
    expect(cur1?.observed).toBe('open');

    const r2 = await reviseRealityBelief(sql, ORG, obs(ref, 'closed', 2000), { ts: 2000 });
    expect(r2.decision).toBe('ACCEPT');
    const cur2 = await currentRealityBelief(sql, ORG, ref);
    expect(cur2?.observed).toBe('closed');
    expect(r2.currentBeliefId).not.toBe(r1.currentBeliefId);

    const old = await sql<Array<{ invalid_at: number | null; superseded_by: string | null; belief_kind: string | null }>>`
      SELECT invalid_at, superseded_by, belief_kind FROM memories WHERE id = ${r1.currentBeliefId}`;
    expect(old[0]!.invalid_at).not.toBeNull();
    expect(old[0]!.superseded_by).toBe(r2.currentBeliefId);
    expect(old[0]!.belief_kind).toBe('REALITY_STATE');

    const anchors = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM memories
       WHERE org_id = ${ORG} AND kind = 'fact' AND meta_json -> 'reality' ->> 'entity_ref' = ${ref}`;
    expect(anchors[0]!.n).toBe(1);
  });

  test('verify match → REALITY_STATE belief = the observed current state', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub(() => ({ status: 200, state: 'open' }));
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const a = await verifyTransaction(sql, id, { ts: 2000 });
    expect(a.status).toBe('verified');
    const cur = await currentRealityBelief(sql, ORG, 'github:o/r#7');
    expect(cur?.observed).toBe('open');
  });

  test('mismatch → belief = the observed reality (closed), not expected (open)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub(() => ({ status: 200, state: 'closed' }));
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const a = await verifyTransaction(sql, id, { ts: 2000, maxAttempts: 1 });
    expect(a.status).toBe('failed');
    const cur = await currentRealityBelief(sql, ORG, 'github:o/r#7');
    expect(cur?.observed).toBe('closed');
  });

  test('unknown (not observed) → no reality belief is made', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub(() => ({ status: 500 }));
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const a = await verifyTransaction(sql, id, { ts: 2000, maxAttempts: 1 });
    expect(a.status).toBe('unknown');
    const cur = await currentRealityBelief(sql, ORG, 'github:o/r#7');
    expect(cur).toBeNull();
  });

  test('comparator: action.status is a projection of the reality belief (status ⟺ belief===expected)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));

    mockGithub(() => ({ status: 200, state: 'open' }));
    const ok = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, ok, { ts: 1000 });
    const aOk = await verifyTransaction(sql, ok, { ts: 2000 });
    const bOk = await currentRealityBelief(sql, ORG, 'github:o/r#7');
    expect(aOk.status === 'verified').toBe(bOk?.observed === ISSUE_TXN.expected.equals);

    setGithubHttp(null);
    mockGithub(() => ({ status: 200, state: 'closed' }));
    const bad = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, bad, { ts: 3000 });
    const aBad = await verifyTransaction(sql, bad, { ts: 4000, maxAttempts: 1 });
    const bBad = await currentRealityBelief(sql, ORG, 'github:o/r#7');
    expect(aBad.status === 'verified').toBe(bBad?.observed === ISSUE_TXN.expected.equals);
    expect(aBad.status).toBe('failed');
    expect(bBad?.observed).toBe('closed');
  });

  test('without org_id the belief is skipped (no regression)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub(() => ({ status: 200, state: 'open' }));
    const id = await createTransaction(sql, { ...ISSUE_TXN, org_id: undefined });
    await invokeTransaction(sql, id, { ts: 1000 });
    const a = await verifyTransaction(sql, id, { ts: 2000 });
    expect(a.status).toBe('verified');
    const beliefs = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM memories WHERE kind = 'belief' AND belief_kind = 'REALITY_STATE'`;
    expect(beliefs[0]!.n).toBe(0);
  });
});

describe('Dormant Capture — audit of discarded observations is on by default', () => {
  const REF = 'github:o/r#dc';
  const mk = (value: string, observedAt: number, obsId?: string): RealityObservation => ({
    entity_ref: REF, field: 'state', value, observed_at: observedAt,
    source: 'action:github', confidence: 0.9, ...(obsId ? { observation_id: obsId } : {}),
  });
  const decisionsOf = async (sql: Awaited<ReturnType<typeof openTestDb>>, org: string) => {
    const rows = await sql<Array<{ decision: string; c: string }>>`
      SELECT meta_json->>'decision' AS decision, count(*)::text AS c
        FROM audit_log WHERE org_id = ${org} AND op = 'BELIEF_REVISION' AND target_id = ${REF}
       GROUP BY meta_json->>'decision'`;
    return Object.fromEntries(rows.map(r => [r.decision, Number(r.c)]));
  };

  beforeEach(() => { delete process.env['SEDEON_BELIEF_AUDIT']; });
  afterEach(() => { delete process.env['SEDEON_BELIEF_AUDIT']; });

  test('even without env only IGNORE_DUPLICATE/IGNORE_STALE are kept (ACCEPT and UNCHANGED stay silent)', async () => {
    const sql = await openTestDb();
    const org = 'org:dc1';
    expect((await reviseRealityBelief(sql, org, mk('open', 1000, 'wh-1'), { ts: 1000 })).decision).toBe('ACCEPT');
    expect((await reviseRealityBelief(sql, org, mk('open', 2000), { ts: 2000 })).decision).toBe('UNCHANGED');
    expect((await reviseRealityBelief(sql, org, mk('closed', 3000, 'wh-1'), { ts: 3000 })).decision).toBe('IGNORE_DUPLICATE');
    expect((await reviseRealityBelief(sql, org, mk('closed', 500), { ts: 4000 })).decision).toBe('IGNORE_STALE');

    expect(await decisionsOf(sql, org)).toEqual({ IGNORE_DUPLICATE: 1, IGNORE_STALE: 1 });
  });

  test('env=on records every decision (existing behavior), env=off is fully silent (escape hatch)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_BELIEF_AUDIT'] = 'on';
    const on = 'org:dc2on';
    await reviseRealityBelief(sql, on, mk('open', 1000, 'wh-1'), { ts: 1000 });
    await reviseRealityBelief(sql, on, mk('open', 2000), { ts: 2000 });
    await reviseRealityBelief(sql, on, mk('closed', 500), { ts: 3000 });
    expect(await decisionsOf(sql, on)).toEqual({ ACCEPT: 1, UNCHANGED: 1, IGNORE_STALE: 1 });

    process.env['SEDEON_BELIEF_AUDIT'] = 'off';
    const off = 'org:dc2off';
    await reviseRealityBelief(sql, off, mk('open', 1000, 'wh-1'), { ts: 1000 });
    await reviseRealityBelief(sql, off, mk('closed', 500), { ts: 2000 });
    expect(await decisionsOf(sql, off)).toEqual({});
  });

  test('an explicit opts.audit takes priority over env and the default (existing callers: no regression)', async () => {
    const sql = await openTestDb();
    const org = 'org:dc3';
    await reviseRealityBelief(sql, org, mk('open', 1000, 'wh-1'), { ts: 1000, audit: false });
    await reviseRealityBelief(sql, org, mk('closed', 500), { ts: 2000, audit: false });
    expect(await decisionsOf(sql, org)).toEqual({});

    const org2 = 'org:dc3b';
    await reviseRealityBelief(sql, org2, mk('open', 1000), { ts: 1000, audit: true });
    expect(await decisionsOf(sql, org2)).toEqual({ ACCEPT: 1 });
  });

  test('audit is only telemetry — belief semantics and comparator input are unchanged', async () => {
    const sql = await openTestDb();
    const org = 'org:dc4';
    await reviseRealityBelief(sql, org, mk('open', 1000, 'wh-1'), { ts: 1000 });
    await reviseRealityBelief(sql, org, mk('closed', 500), { ts: 2000 });
    const cur = await currentRealityBelief(sql, org, REF);
    expect(cur?.observed).toBe('open');
    const n = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM memories
       WHERE org_id = ${org} AND kind = 'belief' AND belief_kind = 'REALITY_STATE'`;
    expect(n[0]!.n).toBe(1);
  });
});
