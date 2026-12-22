import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setGithubHttp, setCredentialProvider } from '../src/adapters/github.ts';
import { createTransaction, invokeTransaction, verifyTransaction } from '../src/transactions.ts';
import {
  recordVerification, getVerificationProjection, verificationHealth, verificationFreshnessMs,
  listStaleVerifications,
} from '../src/verification.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:og';
const REF = 'github:o/r#7';
const H = 3_600_000;

describe('Observation Governance — VerificationProjection', () => {
  beforeEach(async () => { await openTestDb(); });

  test('success updates last_success/value and resets consecutive_failures to 0', async () => {
    const sql = await openTestDb();
    await recordVerification(sql, { org_id: ORG, entity_ref: REF, field: 'state', outcome: 'success', value: 'open', ts: 1000 });
    const p = (await getVerificationProjection(sql, ORG, REF, 'state'))!;
    expect(p.last_success_at).toBe(1000);
    expect(p.last_value).toBe('open');
    expect(p.consecutive_failures).toBe(0);
    expect(p.last_outcome).toBe('success');
  });

  test('failure increments consecutive_failures but does *not* touch last_success (basis of self-correcting)', async () => {
    const sql = await openTestDb();
    await recordVerification(sql, { org_id: ORG, entity_ref: REF, field: 'state', outcome: 'success', value: 'open', ts: 1000 });
    await recordVerification(sql, { org_id: ORG, entity_ref: REF, field: 'state', outcome: 'failure', ts: 2000 });
    await recordVerification(sql, { org_id: ORG, entity_ref: REF, field: 'state', outcome: 'failure', ts: 3000 });
    const p = (await getVerificationProjection(sql, ORG, REF, 'state'))!;
    expect(p.consecutive_failures).toBe(2);
    expect(p.last_success_at).toBe(1000);
    expect(p.last_failure_at).toBe(3000);
    expect(p.last_outcome).toBe('failure');
  });

  test('a repeated success that is UNCHANGED raises freshness (still-fresh signal — tells 1 confirmation from 10)', async () => {
    const sql = await openTestDb();
    await recordVerification(sql, { org_id: ORG, entity_ref: REF, field: 'state', outcome: 'success', value: 'open', ts: 1000 });
    await recordVerification(sql, { org_id: ORG, entity_ref: REF, field: 'state', outcome: 'success', value: 'open', ts: 5000 });
    const p = (await getVerificationProjection(sql, ORG, REF, 'state'))!;
    expect(p.last_success_at).toBe(5000);
  });

  test('verificationHealth — unverified/fresh/stale (same window)', () => {
    const fresh = verificationFreshnessMs(REF);
    expect(fresh).toBe(H);
    expect(verificationHealth(null, 0, fresh)).toBe('unverified');
    const p = (t: number) => ({ org_id: ORG, entity_ref: REF, field: 'state', last_success_at: t, last_value: 'open', consecutive_failures: 0, last_failure_at: null, last_outcome: 'success' as const, updated_at: t });
    expect(verificationHealth(p(0), 50 * 60_000, fresh)).toBe('fresh');
    expect(verificationHealth(p(0), 3 * H, fresh)).toBe('stale');
  });

  test('an internal entity (freshness=null) is always fresh (staleness is meaningless)', () => {
    expect(verificationFreshnessMs('internal:foo')).toBeNull();
    const p = { org_id: ORG, entity_ref: 'internal:foo', field: 'x', last_success_at: 0, last_value: 'v', consecutive_failures: 0, last_failure_at: null, last_outcome: 'success' as const, updated_at: 0 };
    expect(verificationHealth(p, 999 * H, null)).toBe('fresh');
  });

  test('listStaleVerifications — a queryable projection (stale only, fresh excluded). It is not on the preamble surface (not first class)', async () => {
    const sql = await openTestDb();
    await recordVerification(sql, { org_id: ORG, entity_ref: 'github:o/r#1', field: 'state', outcome: 'success', value: 'open', ts: 1000 });
    await recordVerification(sql, { org_id: ORG, entity_ref: 'github:o/r#2', field: 'state', outcome: 'success', value: 'open', ts: 1000 });
    const nowFresh = 1000 + 50 * 60_000;
    const nowStale = 1000 + 3 * H;
    expect((await listStaleVerifications(sql, ORG, nowFresh)).length).toBe(0);
    const stale = await listStaleVerifications(sql, ORG, nowStale);
    expect(stale.length).toBe(2);
    expect(stale.map(s => s.entity_ref).sort()).toEqual(['github:o/r#1', 'github:o/r#2']);
  });

  test('unknown absorption — a belief made fresh by a success does not die to unknown on one observation failure, and goes unknown only after the window is exceeded', async () => {
    const sql = await openTestDb();
    setCredentialProvider({ async getToken() { return 'ghp_v7'; } });
    let observable = true;
    setGithubHttp(async (url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/issues')) return { status: 201, json: async () => ({ number: 7, node_id: 'I_7', state: 'open' }) };
      if (method === 'GET' && /\/issues\/\d+$/.test(url)) return observable ? { status: 200, json: async () => ({ state: 'open' }) } : { status: 404, json: async () => ({}) };
      return { status: 404, json: async () => ({}) };
    });
    // An observation of 'open' against expected=closed is a mismatch — verify does not finish and stays in verifying.
    const id = await createTransaction(sql, { org_id: ORG, adapter: 'github', action_kind: 'create_issue', params: { owner: 'o', repo: 'r', title: 't' }, expected: { field: 'state', equals: 'closed' } });
    await invokeTransaction(sql, id, { ts: 1000 });
    let a = await verifyTransaction(sql, id, { ts: 2000, maxAttempts: 2 });
    expect(a.status).toBe('verifying');
    observable = false;
    a = await verifyTransaction(sql, id, { ts: 3000, maxAttempts: 2 });
    expect(a.status).toBe('verifying');
    expect(a.last_error).toContain('still fresh');
    a = await verifyTransaction(sql, id, { ts: 2000 + 2 * H, maxAttempts: 2 });
    expect(a.status).toBe('unknown');
    setGithubHttp(null); setCredentialProvider(null);
  });
});
