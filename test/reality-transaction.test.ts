import { test, expect, describe, afterAll, beforeEach, afterEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setGithubHttp, setCredentialProvider, type CredentialProvider } from '../src/adapters/github.ts';
import { createTransaction, invokeTransaction, verifyTransaction, inverseTransaction, abandonTransaction, reconcileTransaction, getAction, evaluateCriterion, criterionTarget, observeEntityState, ADAPTER_IDENTITY } from '../src/transactions.ts';
import { scanAttention } from '../src/attention.ts';

afterAll(async () => { await closeTestDb(); });
afterEach(() => { setGithubHttp(null); setCredentialProvider(null); });

const ORG = 'org:txn';
const tokenProvider = (tok: string | null): CredentialProvider => ({ async getToken() { return tok; } });

function mockGithub(cfg: { createStatus?: number; created?: unknown; getState?: () => { status: number; state?: string } }) {
  const calls: Array<{ url: string; method: string; auth?: string }> = [];
  setGithubHttp(async (url, init) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, auth: init.headers['Authorization'] });
    if (method === 'POST' && url.endsWith('/issues')) {
      return { status: cfg.createStatus ?? 201, json: async () => cfg.created ?? { number: 7, node_id: 'I_node7', state: 'open' } };
    }
    if (method === 'GET' && /\/issues\/\d+$/.test(url)) {
      const g = cfg.getState ? cfg.getState() : { status: 200, state: 'open' };
      return { status: g.status, json: async () => ({ state: g.state }) };
    }
    return { status: 404, json: async () => ({}) };
  });
  return calls;
}

const ISSUE_TXN = {
  org_id: ORG, adapter: 'github', action_kind: 'create_issue',
  params: { owner: 'o', repo: 'r', title: 'bug', body: 'desc' },
  expected: { field: 'state', equals: 'open' },
} as const;

describe('Reality Transaction — lifecycle (R9)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('create → pending, ExpectedObservation is stored before invoke', async () => {
    const sql = await openTestDb();
    const id = await createTransaction(sql, ISSUE_TXN);
    const a = (await getAction(sql, id))!;
    expect(a.status).toBe('pending');
    expect(a.expected).toEqual({ field: 'state', equals: 'open' });
    expect(a.receipt).toBeNull();
  });

  test('invoke → verifying, ActionReceipt + correlation (node_id) stored', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    const calls = mockGithub({});
    const id = await createTransaction(sql, ISSUE_TXN);
    const a = await invokeTransaction(sql, id, { ts: 1000 });
    expect(a.status).toBe('verifying');
    expect(a.receipt).toMatchObject({ number: 7, node_id: 'I_node7' });
    expect(a.correlation_id).toBe('I_node7');
    expect(a.invoked_at).toBe(1000);
    expect(calls[0]!.auth).toBe('Bearer ghp_w');
  });

  test('verify match → verified (happy-path closed loop)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 200, state: 'open' }) });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const a = await verifyTransaction(sql, id, { ts: 2000 });
    expect(a.status).toBe('verified');
    expect(a.verified_at).toBe(2000);
    expect(a.attempts).toBe(1);
  });

  test('invoke without a token → failed (write enforces auth)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider(null));
    mockGithub({});
    const id = await createTransaction(sql, ISSUE_TXN);
    const a = await invokeTransaction(sql, id);
    expect(a.status).toBe('failed');
    expect(a.last_error).toContain('create_issue returned null');
  });

  test('invoke is idempotent — the second call is a no-op (prevents a duplicate issue)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    const calls = mockGithub({});
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await invokeTransaction(sql, id, { ts: 1001 });
    const posts = calls.filter(c => c.method === 'POST');
    expect(posts.length).toBe(1);
  });

  test('verify state machine — unobserved stays verifying, exhausted → unknown (not the same as failed)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 404 }) });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    let a = await verifyTransaction(sql, id, { ts: 1100, maxAttempts: 3 });
    expect(a.status).toBe('verifying'); expect(a.attempts).toBe(1);
    a = await verifyTransaction(sql, id, { ts: 1200, maxAttempts: 3 });
    expect(a.status).toBe('verifying');
    a = await verifyTransaction(sql, id, { ts: 1300, maxAttempts: 3 });
    expect(a.status).toBe('unknown');
    expect(a.last_error).toContain('ambiguous commit');
  });

  test('verify observed but differs from expected → failed (distinct from unknown)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 200, state: 'closed' }) });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const a = await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    expect(a.status).toBe('failed');
    expect(a.last_error).toContain('state mismatch');
  });

  test('unknown → converges to verified through Recover Observation (reality recovery)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    let recovered = false;
    mockGithub({ getState: () => (recovered ? { status: 200, state: 'open' } : { status: 404 }) });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    let a = await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    expect(a.status).toBe('unknown');
    a = await verifyTransaction(sql, id, { ts: 1000 + 800_000 });
    expect(a.status).toBe('unknown');
    recovered = true;
    a = await verifyTransaction(sql, id, { ts: 1000 + 900_000 });
    expect(a.status).toBe('verified');
  });

  test('unknown → observation recovered but mismatching converges to failed', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    let recovered = false;
    mockGithub({ getState: () => (recovered ? { status: 200, state: 'closed' } : { status: 404 }) });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    recovered = true;
    const a = await verifyTransaction(sql, id, { ts: 1000 + 900_000 });
    expect(a.status).toBe('failed');
    expect(a.last_error).toContain('recovered to known');
  });

  test('unobserved, then observed on the next attempt → verified (eventual consistency recovery)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    let seen = 0;
    mockGithub({ getState: () => (++seen >= 2 ? { status: 200, state: 'open' } : { status: 404 }) });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    let a = await verifyTransaction(sql, id, { ts: 1100 });
    expect(a.status).toBe('verifying');
    a = await verifyTransaction(sql, id, { ts: 1200 });
    expect(a.status).toBe('verified');
  });
});

function statefulMock() {
  const calls: Array<{ method: string; url: string }> = [];
  const issue = { state: 'open' };
  setGithubHttp(async (url, init) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url });
    if (method === 'POST' && url.endsWith('/issues')) return { status: 201, json: async () => ({ number: 9, node_id: 'I_9', state: 'open' }) };
    if (method === 'PATCH' && /\/issues\/\d+$/.test(url)) { issue.state = 'closed'; return { status: 200, json: async () => ({ number: 9, node_id: 'I_9', state: 'closed' }) }; }
    if (method === 'GET' && /\/issues\/\d+$/.test(url)) return { status: 200, json: async () => ({ state: issue.state }) };
    return { status: 404, json: async () => ({}) };
  });
  return { calls, issue };
}

describe('Inverse Transaction + Reality Unknown (R10)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('verified create → invert (close) → inverse verified, original compensated', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    const { calls } = statefulMock();
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1100 });
    expect((await getAction(sql, id))!.status).toBe('verified');

    const inv = await inverseTransaction(sql, id, { ts: 2000 });
    expect(inv.status).toBe('verified');
    expect(inv.action_kind).toBe('close_issue');
    expect(inv.inverts).toBe(id);
    expect((await getAction(sql, id))!.status).toBe('compensated');
    expect(calls.some(c => c.method === 'PATCH')).toBe(true);
  });

  test('Observe-first — PATCH skipped when already closed', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    const { calls, issue } = statefulMock();
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1100 });
    issue.state = 'closed';
    const before = calls.filter(c => c.method === 'PATCH').length;
    const inv = await inverseTransaction(sql, id, { ts: 2000 });
    expect(inv.status).toBe('verified');
    expect(calls.filter(c => c.method === 'PATCH').length).toBe(before);
    expect((await getAction(sql, id))!.status).toBe('compensated');
  });

  test('invert is forbidden for unknown reality (invariant: unknown is never mutated)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 404 }) });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    expect((await getAction(sql, id))!.status).toBe('unknown');
    await expect(inverseTransaction(sql, id, { ts: 2000 })).rejects.toThrow('unknown');
  });

  test('invert is forbidden unless verified', async () => {
    const sql = await openTestDb();
    const id = await createTransaction(sql, ISSUE_TXN);
    await expect(inverseTransaction(sql, id)).rejects.toThrow('only verified');
  });
});

describe('Reality Transaction → Attention integration (external)', () => {
  beforeEach(async () => { await openTestDb(); });
  const ATT_ORG = 'org:txn-att';
  const TXN = { ...ISSUE_TXN, org_id: ATT_ORG };

  async function attItems(sql: any, type: string) {
    return sql`SELECT meta_json FROM attention_items WHERE org_id=${ATT_ORG} AND type=${type} AND state<>'closed'`;
  }

  test('failed transaction → scanAttention loads REALITY_TXN (severity 0.9)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 200, state: 'closed' }) });
    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    expect((await getAction(sql, id))!.status).toBe('failed');

    await scanAttention(sql, ATT_ORG, { ts: 2_000_000 });
    const items = await attItems(sql, 'REALITY_TXN');
    expect(items.length).toBe(1);
    expect(items[0].meta_json.severity).toBe(0.9);
    expect(items[0].meta_json.status).toBe('failed');
  });

  test('REALITY_TXN attention is derived from belief-vs-expected (meta exposes believed/expected)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 200, state: 'closed' }) });
    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });

    await scanAttention(sql, ATT_ORG, { ts: 2_000_000 });
    const items = await attItems(sql, 'REALITY_TXN');
    expect(items.length).toBe(1);
    const m = items[0].meta_json;
    expect(m.status).toBe('failed');
    expect(m.entity_ref).toBe('github:o/r#7');
    expect(m.expected).toBe('open');
    expect(m.believed).toBe('closed');
  });

  test('unknown transaction → REALITY_TXN(severity 0.6, Ambiguous Commit)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 404 }) });
    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    expect((await getAction(sql, id))!.status).toBe('unknown');

    await scanAttention(sql, ATT_ORG, { ts: 2_000_000 });
    const items = await attItems(sql, 'REALITY_TXN');
    expect(items.length).toBe(1);
    expect(items[0].meta_json.severity).toBe(0.6);
    expect(items[0].meta_json.status).toBe('unknown');
  });

  test('a verified transaction makes no attention', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 200, state: 'open' }) });
    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1100 });
    expect((await getAction(sql, id))!.status).toBe('verified');

    await scanAttention(sql, ATT_ORG, { ts: 2_000_000 });
    expect((await attItems(sql, 'REALITY_TXN')).length).toBe(0);
  });

  test('failed → abandon (decision) → abandoned terminal, attention closes automatically (the permanent nag ends)', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 200, state: 'closed' }) });
    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    await scanAttention(sql, ATT_ORG, { ts: 2_000_000 });
    expect((await attItems(sql, 'REALITY_TXN')).length).toBe(1);

    const a = await abandonTransaction(sql, id, { reason: 'reality 수용', actor: 'agent:lead' });
    expect(a.status).toBe('abandoned');

    await scanAttention(sql, ATT_ORG, { ts: 3_000_000 });
    expect((await attItems(sql, 'REALITY_TXN')).length).toBe(0);
  });

  test('abandon is forbidden for verified/pending (failed and unknown only)', async () => {
    const sql = await openTestDb();
    const id = await createTransaction(sql, TXN);
    await expect(abandonTransaction(sql, id)).rejects.toThrow('only failed/unknown');
  });

  test('failed attempt → retry of the same intent verified → intent incident closed, failed kept in history', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));

    let ok = false;
    mockGithub({ getState: () => (ok ? { status: 200, state: 'open' } : { status: 200, state: 'closed' }) });
    const a1 = await createTransaction(sql, TXN);
    await invokeTransaction(sql, a1, { ts: 1000 });
    await verifyTransaction(sql, a1, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    const intent = (await getAction(sql, a1))!.intent_id!;
    expect((await getAction(sql, a1))!.status).toBe('failed');
    await scanAttention(sql, ATT_ORG, { ts: 2_000_000 });
    expect((await attItems(sql, 'REALITY_TXN')).length).toBe(1);

    ok = true;
    const a2 = await createTransaction(sql, { ...TXN, intent_id: intent });
    await invokeTransaction(sql, a2, { ts: 2_100_000 });
    await verifyTransaction(sql, a2, { ts: 2_200_000 });
    expect((await getAction(sql, a2))!.status).toBe('verified');
    expect((await getAction(sql, a2))!.intent_id).toBe(intent);

    await scanAttention(sql, ATT_ORG, { ts: 3_000_000 });
    expect((await attItems(sql, 'REALITY_TXN')).length).toBe(0);
    expect((await getAction(sql, a1))!.status).toBe('failed');
  });

  test('failed (closed) → reconcile (reopen) → resolved with the same issue# (no duplicate), intent incident closed', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    let reopened = false;
    const calls = setStateMock(() => (reopened ? 'open' : 'closed'), () => { reopened = true; });

    const a1 = await createTransaction(sql, TXN);
    await invokeTransaction(sql, a1, { ts: 1000 });
    await verifyTransaction(sql, a1, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    expect((await getAction(sql, a1))!.status).toBe('failed');
    const issueNum = (await getAction(sql, a1))!.receipt!['number'];

    const rec = await reconcileTransaction(sql, a1, { ts: 2_000_000 });
    expect(rec.status).toBe('verified');
    expect(rec.action_kind).toBe('reopen_issue');
    expect(rec.params['number']).toBe(issueNum);
    expect(rec.intent_id).toBe((await getAction(sql, a1))!.intent_id);
    expect(calls.posts).toBe(1);

    await scanAttention(sql, ATT_ORG, { ts: 3_000_000 });
    expect((await attItems(sql, 'REALITY_TXN')).length).toBe(0);
    expect((await getAction(sql, a1))!.status).toBe('failed');
  });

  test('unknown cannot be reconciled (no mutation — recover observation first), failed only', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_w'));
    mockGithub({ getState: () => ({ status: 404 }) });
    const id = await createTransaction(sql, TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    await verifyTransaction(sql, id, { ts: 1000 + 700_000, timeoutMs: 600_000 });
    expect((await getAction(sql, id))!.status).toBe('unknown');
    await expect(reconcileTransaction(sql, id)).rejects.toThrow('only failed');
  });

  test('evaluateCriterion = deterministic StateCriterion evaluation, compatible with stored {field,equals} (no kind)', () => {
    expect(evaluateCriterion({ field: 'state', equals: 'open' }, 'open')).toBe(true);
    expect(evaluateCriterion({ field: 'state', equals: 'open' }, 'closed')).toBe(false);
    expect(evaluateCriterion({ kind: 'state', field: 'state', equals: 'closed' }, 'closed')).toBe(true);
    expect(criterionTarget({ field: 'state', equals: 'open' })).toBe('open');
  });
});

describe('Adapter Identity Contract (layer 1: declaration)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('the github contract is registered and states the key observe trusts and the unused invariant id', () => {
    const c = ADAPTER_IDENTITY['github'];
    expect(c).toBeDefined();
    expect(c!.observe_key).toBe('issues.number');
    expect(c!.stable).toBe(true);
    expect(c!.immutable_id).toBe('node_id');
    expect(c!.basis).toContain('transfer');
  });

  test('an adapter without a contract does not observe (registration precedes observation)', async () => {
    const sql = await openTestDb();
    expect(ADAPTER_IDENTITY['jira']).toBeUndefined();
    const a = {
      id: 'x', org_id: ORG, adapter: 'jira', action_kind: 'create_issue',
      params: { owner: 'o', repo: 'r', number: 7 }, expected: { field: 'state', equals: 'open' },
      status: 'verifying', receipt: { number: 7 }, correlation_id: null, attempts: 0,
    } as unknown as Parameters<typeof observeEntityState>[0];
    expect(await observeEntityState(a)).toBeNull();
    void sql;
  });

  test('known gap: correlation_id is stored but observation does not check it — passes even for another entity', async () => {
    const sql = await openTestDb();
    setCredentialProvider(tokenProvider('ghp_x'));
    setGithubHttp(async (url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/issues')) {
        return { status: 201, json: async () => ({ number: 7, node_id: 'I_node7', state: 'open' }) };
      }
      // even for another entity (node_id mismatch) observeIssue parses only state, so observation succeeds — there is no correlation check yet.
      if (method === 'GET' && /\/issues\/\d+$/.test(url)) {
        return { status: 200, json: async () => ({ state: 'open', node_id: 'I_SOMEONE_ELSE' }) };
      }
      return { status: 404, json: async () => ({}) };
    });
    const id = await createTransaction(sql, ISSUE_TXN);
    await invokeTransaction(sql, id, { ts: 1000 });
    const stored = await getAction(sql, id);
    expect(stored?.correlation_id).toBe('I_node7');

    const a = await verifyTransaction(sql, id, { ts: 2000 });
    expect(a.status).toBe('verified');
    // once a correlation check is implemented this expectation must become 'unknown' (observation invalid).
  });
});

function setStateMock(getState: () => string, onPatch: () => void) {
  const calls = { posts: 0, patches: 0, gets: 0 };
  setGithubHttp(async (url, init) => {
    const m = init.method ?? 'GET';
    if (m === 'POST' && url.endsWith('/issues')) { calls.posts++; return { status: 201, json: async () => ({ number: 9, node_id: 'I_9', state: 'open' }) }; }
    if (m === 'PATCH' && /\/issues\/\d+$/.test(url)) { calls.patches++; onPatch(); return { status: 200, json: async () => ({ number: 9, node_id: 'I_9', state: getState() }) }; }
    if (m === 'GET' && /\/issues\/\d+$/.test(url)) { calls.gets++; return { status: 200, json: async () => ({ state: getState() }) }; }
    return { status: 404, json: async () => ({}) };
  });
  return calls;
}
