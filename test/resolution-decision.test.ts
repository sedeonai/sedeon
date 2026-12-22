import { test, expect, describe, afterAll, beforeEach, afterEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { createResolutionDecision, executeResolutions, ratifyResolution, rejectResolution } from '../src/resolutions.ts';
import { createTransaction } from '../src/transactions.ts';
import { scanAttention, triageAttention } from '../src/attention.ts';
import { queryAudit } from '../src/perms.ts';
import { setGithubHttp, setCredentialProvider, type CredentialProvider } from '../src/adapters/github.ts';

afterAll(async () => { await closeTestDb(); });
afterEach(() => { setGithubHttp(null); setCredentialProvider(null); delete process.env['SEDEON_RESOLUTION_EXECUTE_GATE']; });
const ORG = 'org:resdec';
type SQL = Awaited<ReturnType<typeof openTestDb>>;
const tokenProvider = (tok: string | null): CredentialProvider => ({ async getToken() { return tok; } });

async function seedFailedIntent(sql: SQL, intent: string): Promise<string> {
  const id = await createTransaction(sql, {
    org_id: ORG, adapter: 'github', action_kind: 'create_issue',
    params: { owner: 'o', repo: 'r', title: 't' }, expected: { field: 'state', equals: 'open' },
    intent_id: intent, created_by: 'agent:a',
  });
  await sql`UPDATE actions SET status = 'failed', last_error = 'boom' WHERE id = ${id}`;
  return id;
}

async function seedFailedWithReceipt(sql: SQL, intent: string, num = 7): Promise<string> {
  const id = await createTransaction(sql, {
    org_id: ORG, adapter: 'github', action_kind: 'create_issue',
    params: { owner: 'o', repo: 'r', title: 't', number: num }, expected: { field: 'state', equals: 'open' },
    intent_id: intent, created_by: 'agent:a',
  });
  await sql`UPDATE actions SET status='failed', last_error='observed closed',
              receipt=${sql.json({ number: num, node_id: `I_${num}`, state: 'closed' } as never)}, correlation_id=${`I_${num}`}
            WHERE id=${id}`;
  return id;
}

function mockIssue(initial: string, opts: { patchFails?: boolean } = {}) {
  const calls = { get: 0, patch: 0 };
  let state = initial;
  setCredentialProvider(tokenProvider('ghp_w'));
  setGithubHttp(async (url, init) => {
    const method = init.method ?? 'GET';
    if (method === 'PATCH' && /\/issues\/\d+$/.test(url)) {
      calls.patch++;
      if (opts.patchFails) return { status: 500, json: async () => ({}) };
      const body = JSON.parse((init.body as string) ?? '{}');
      state = body.state ?? state;
      return { status: 200, json: async () => ({ number: 7, node_id: 'I_7', state }) };
    }
    if (method === 'GET' && /\/issues\/\d+$/.test(url)) {
      calls.get++;
      return { status: 200, json: async () => ({ state }) };
    }
    return { status: 404, json: async () => ({}) };
  });
  return { calls, current: () => state };
}

describe('Resolution Selection v1 — Resolution Decision', () => {
  beforeEach(async () => { await openTestDb(); });

  test('createResolutionDecision — pending object + RESOLUTION_DECIDED audit', async () => {
    const sql = await openTestDb();
    await seedFailedIntent(sql, 'i-1');
    const id = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-1', resolution: 'abandon', meeting_id: 'm-1', decided_by: 'agent:chair' });
    const rd = (await sql`SELECT * FROM resolution_decisions WHERE id = ${id}`)[0]!;
    expect(rd.status).toBe('pending');
    expect(rd.resolution).toBe('abandon');
    expect(rd.intent_id).toBe('i-1');
    const a = await queryAudit(sql, { op: 'RESOLUTION_DECIDED' });
    expect(a.length).toBe(1);
  });

  test('executeResolutions — abandon runs automatically → the failed action of the intent is abandoned + decision executed', async () => {
    const sql = await openTestDb();
    const actionId = await seedFailedIntent(sql, 'i-2');
    const id = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-2', resolution: 'abandon', decided_by: 'agent:chair' });
    const r = await executeResolutions(sql, ORG);
    expect(r.executed).toBe(1);
    expect((await sql`SELECT status FROM actions WHERE id = ${actionId}`)[0]!.status).toBe('abandoned');
    expect((await sql`SELECT status FROM resolution_decisions WHERE id = ${id}`)[0]!.status).toBe('executed');
    expect((await queryAudit(sql, { op: 'RESOLUTION_EXECUTED' })).length).toBe(1);
  });

  test('after abandon runs, the REALITY_TXN attention is no longer picked up (incident closed)', async () => {
    const sql = await openTestDb();
    await seedFailedIntent(sql, 'i-3');
    await scanAttention(sql, ORG);
    expect((await sql`SELECT count(*)::int AS c FROM attention_items WHERE org_id=${ORG} AND type='REALITY_TXN' AND state='open'`)[0]!.c).toBe(1);
    await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-3', resolution: 'abandon' });
    await executeResolutions(sql, ORG);
    await scanAttention(sql, ORG);
    expect((await sql`SELECT count(*)::int AS c FROM attention_items WHERE org_id=${ORG} AND type='REALITY_TXN' AND state='open'`)[0]!.c).toBe(0);
  });

  test('reconcile/inverse do not run automatically (wait at the external-mutation gate, stay pending)', async () => {
    const sql = await openTestDb();
    const actionId = await seedFailedIntent(sql, 'i-4');
    await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-4', resolution: 'reconcile', target_action_id: actionId });
    const r = await executeResolutions(sql, ORG);
    expect(r.executed).toBe(0);
    expect(r.deferred).toBe(1);
    expect((await sql`SELECT status FROM actions WHERE id = ${actionId}`)[0]!.status).toBe('failed');
    expect((await sql`SELECT status FROM resolution_decisions WHERE intent_id='i-4'`)[0]!.status).toBe('pending');
  });

  test('idempotent — calling executeResolutions twice executes once (an already executed one is not rerun)', async () => {
    const sql = await openTestDb();
    await seedFailedIntent(sql, 'i-5');
    await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-5', resolution: 'abandon' });
    await executeResolutions(sql, ORG);
    const r2 = await executeResolutions(sql, ORG);
    expect(r2.executed).toBe(0);
    expect((await queryAudit(sql, { op: 'RESOLUTION_EXECUTED' })).length).toBe(1);
  });

  test('full circuit — failed → meeting (candidate) → abandon decision → automatic execution → incident closed', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';
    try {
      await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, 'agent:a', ${now()}) ON CONFLICT DO NOTHING`;
      await seedFailedIntent(sql, 'i-circuit');

      await scanAttention(sql, ORG);
      await triageAttention(sql, ORG);
      const item = (await sql`SELECT * FROM attention_items WHERE ref_id='i-circuit'`)[0]!;
      expect(item.consumer).toBe('meeting');
      expect(item.meta_json.resolution_candidates).toEqual(['reconcile', 'abandon', 'meeting']);
      const meetingId = item.meta_json.meeting_id as string;
      expect(meetingId).toBeTruthy();

      await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-circuit', resolution: 'abandon', meeting_id: meetingId, decided_by: 'agent:a' });
      expect((await executeResolutions(sql, ORG)).executed).toBe(1);
      await scanAttention(sql, ORG);
      expect((await sql`SELECT count(*)::int AS c FROM attention_items WHERE org_id=${ORG} AND type='REALITY_TXN' AND state='open'`)[0]!.c).toBe(0);
      expect((await queryAudit(sql, { op: 'RESOLUTION_DECIDED' })).length).toBe(1);
      expect((await queryAudit(sql, { op: 'RESOLUTION_EXECUTED' })).length).toBe(1);
    } finally {
      delete process.env['SEDEON_RESOLUTION_SELECTION'];
    }
  });

  test('a pending reconcile blocks re-convening — triage makes no new meeting and marks processing', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_SELECTION'] = 'on';
    try {
      await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, 'agent:a', ${now()}) ON CONFLICT DO NOTHING`;
      const actionId = await seedFailedIntent(sql, 'i-recon');

      await scanAttention(sql, ORG);
      await triageAttention(sql, ORG);
      expect((await sql`SELECT count(*)::int AS c FROM meetings WHERE org_id=${ORG} AND spawned_from='i-recon'`)[0]!.c).toBe(1);

      await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-recon', resolution: 'reconcile', target_action_id: actionId, decided_by: 'agent:a' });
      expect((await executeResolutions(sql, ORG)).executed).toBe(0);

      await sql`UPDATE meetings SET state='closed', closed_at=${now()} WHERE org_id=${ORG} AND spawned_from='i-recon'`;

      await scanAttention(sql, ORG);
      const r = await triageAttention(sql, ORG);

      expect((await sql`SELECT count(*)::int AS c FROM meetings WHERE org_id=${ORG} AND spawned_from='i-recon'`)[0]!.c).toBe(1);
      expect(r.processing).toBe(1);
      const item = (await sql`SELECT * FROM attention_items WHERE ref_id='i-recon'`)[0]!;
      expect(item.consumer).toBe('processing');
      expect(item.state).toBe('consumed');
      expect((await sql`SELECT count(*)::int AS c FROM resolution_decisions WHERE intent_id='i-recon'`)[0]!.c).toBe(1);
    } finally {
      delete process.env['SEDEON_RESOLUTION_SELECTION'];
    }
  });

  test('ratifyResolution — pending reconcile → approved (self_ratified=false, another actor) / abandon and non-pending are no-ops', async () => {
    const sql = await openTestDb();
    const aid = await seedFailedWithReceipt(sql, 'i-r8');
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r8', resolution: 'reconcile', target_action_id: aid, decided_by: 'agent:chair' });
    expect(await ratifyResolution(sql, rid, { actor: 'agent:ops' })).toBe(true);
    const rd = (await sql`SELECT * FROM resolution_decisions WHERE id=${rid}`)[0]!;
    expect(rd.status).toBe('approved');
    expect(rd.approved_by).toBe('agent:ops');
    expect(rd.self_ratified).toBe(false);
    expect((await queryAudit(sql, { op: 'RESOLUTION_RATIFIED' })).length).toBe(1);
    expect(await ratifyResolution(sql, rid, { actor: 'agent:ops' })).toBe(false);
    const abId = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r8b', resolution: 'abandon' });
    expect(await ratifyResolution(sql, abId, { actor: 'agent:ops' })).toBe(false);
  });

  test('gate on + approved reconcile → execute (reopen) → executed, new attempt verified, intent closed', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_EXECUTE_GATE'] = 'on';
    const m = mockIssue('closed');
    const aid = await seedFailedWithReceipt(sql, 'i-r9');
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r9', resolution: 'reconcile', target_action_id: aid, decided_by: 'agent:chair' });
    await ratifyResolution(sql, rid, { actor: 'agent:ops' });
    const r = await executeResolutions(sql, ORG);
    expect(r.executed).toBe(1);
    expect(m.calls.patch).toBe(1);
    expect((await sql`SELECT status FROM resolution_decisions WHERE id=${rid}`)[0]!.status).toBe('executed');
    const rec = (await sql`SELECT * FROM actions WHERE intent_id='i-r9' AND action_kind='reopen_issue'`)[0]!;
    expect(rec.status).toBe('verified');
    await scanAttention(sql, ORG);
    expect((await sql`SELECT count(*)::int AS c FROM attention_items WHERE org_id=${ORG} AND type='REALITY_TXN' AND state='open'`)[0]!.c).toBe(0);
    expect((await queryAudit(sql, { op: 'RESOLUTION_EXECUTED' })).length).toBe(1);
  });

  test('gate on + reopen PATCH fails → executed (invoke was tried) but the new attempt is failed = a new incident (no retry budget)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_EXECUTE_GATE'] = 'on';
    const m = mockIssue('closed', { patchFails: true });
    const aid = await seedFailedWithReceipt(sql, 'i-r10');
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r10', resolution: 'reconcile', target_action_id: aid, decided_by: 'agent:chair' });
    await ratifyResolution(sql, rid, { actor: 'agent:ops' });
    const r = await executeResolutions(sql, ORG);
    expect(r.executed).toBe(1);
    expect(m.calls.patch).toBe(1);
    expect((await sql`SELECT status FROM resolution_decisions WHERE id=${rid}`)[0]!.status).toBe('executed');
    const rec = (await sql`SELECT status FROM actions WHERE intent_id='i-r10' AND action_kind='reopen_issue'`)[0]!;
    expect(rec.status).toBe('failed');
    await scanAttention(sql, ORG);
    expect((await sql`SELECT count(*)::int AS c FROM attention_items WHERE org_id=${ORG} AND type='REALITY_TXN' AND state='open'`)[0]!.c).toBe(1);
  });

  test('observe-before-mutate — when reality is already the goal (open) → invalidated (zero mutation)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_EXECUTE_GATE'] = 'on';
    const m = mockIssue('open');
    const aid = await seedFailedWithReceipt(sql, 'i-r11');
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r11', resolution: 'reconcile', target_action_id: aid, decided_by: 'agent:chair' });
    await ratifyResolution(sql, rid, { actor: 'agent:ops' });
    const r = await executeResolutions(sql, ORG);
    expect(r.executed).toBe(0);
    expect(r.invalidated).toBe(1);
    expect(m.calls.patch).toBe(0);
    expect((await sql`SELECT status FROM resolution_decisions WHERE id=${rid}`)[0]!.status).toBe('invalidated');
    expect((await queryAudit(sql, { op: 'RESOLUTION_INVALIDATED' })).length).toBe(1);
  });

  test('self-approve allowed + self_ratified=true observed (not forcibly refused, a governance signal)', async () => {
    const sql = await openTestDb();
    const aid = await seedFailedWithReceipt(sql, 'i-r12');
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r12', resolution: 'reconcile', target_action_id: aid, decided_by: 'agent:chair' });
    expect(await ratifyResolution(sql, rid, { actor: 'agent:chair' })).toBe(true);
    const rd = (await sql`SELECT * FROM resolution_decisions WHERE id=${rid}`)[0]!;
    expect(rd.status).toBe('approved');
    expect(rd.self_ratified).toBe(true);
    expect((await queryAudit(sql, { op: 'RESOLUTION_RATIFIED' }))[0]!.meta_json as Record<string, unknown>).toMatchObject({ self_ratified: true });
  });

  test('rejectResolution — pending/approved → cancelled (zero external mutation)', async () => {
    const sql = await openTestDb();
    const aid = await seedFailedWithReceipt(sql, 'i-r13');
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r13', resolution: 'reconcile', target_action_id: aid, decided_by: 'agent:chair' });
    expect(await rejectResolution(sql, rid, { actor: 'agent:ops', reason: 'too risky' })).toBe(true);
    expect((await sql`SELECT status FROM resolution_decisions WHERE id=${rid}`)[0]!.status).toBe('cancelled');
    expect((await queryAudit(sql, { op: 'RESOLUTION_REJECTED' })).length).toBe(1);
    expect(await rejectResolution(sql, rid, { actor: 'agent:ops' })).toBe(false);
  });

  test('without target_action_id it is derived from the intent — reconcile reopens the failed attempt (the meeting does not know the action id)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_RESOLUTION_EXECUTE_GATE'] = 'on';
    const m = mockIssue('closed');
    const aid = await seedFailedWithReceipt(sql, 'i-r15');
    // only the intent was set, without target_action_id — the target action must be found from the intent.
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r15', resolution: 'reconcile', decided_by: 'agent:chair' });
    await ratifyResolution(sql, rid, { actor: 'agent:ops' });
    const r = await executeResolutions(sql, ORG);
    expect(r.executed).toBe(1);
    expect(r.invalidated).toBe(0);
    expect(m.calls.patch).toBe(1);
    expect((await sql`SELECT status FROM resolution_decisions WHERE id=${rid}`)[0]!.status).toBe('executed');
    expect((await sql`SELECT status FROM actions WHERE intent_id='i-r15' AND action_kind='reopen_issue'`)[0]!.status).toBe('verified');
    void aid;
  });

  test('gate off (default) → an approved reconcile is not executed either (no regression, zero external mutation)', async () => {
    const sql = await openTestDb();
    const m = mockIssue('closed');
    const aid = await seedFailedWithReceipt(sql, 'i-r14');
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-r14', resolution: 'reconcile', target_action_id: aid, decided_by: 'agent:chair' });
    await ratifyResolution(sql, rid, { actor: 'agent:ops' });
    const r = await executeResolutions(sql, ORG);
    expect(r.executed).toBe(0);
    expect(r.deferred).toBe(1);
    expect(m.calls.patch).toBe(0);
    expect((await sql`SELECT status FROM resolution_decisions WHERE id=${rid}`)[0]!.status).toBe('approved');
  });

  async function seedProcessingIncident(sql: SQL, intent: string, firstSeen: number) {
    await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, created_at, updated_at)
              VALUES (${'ai-' + intent}, ${ORG}, 'REALITY_TXN', 'intent', ${intent}, 0.9, 'consumed', 'processing', ${firstSeen}, ${firstSeen}, ${firstSeen}, ${firstSeen})`;
  }

  test('listPendingApprovals — projects a pending reconcile as a work object with age_ms', async () => {
    const { listPendingApprovals } = await import('../src/resolutions.ts');
    const sql = await openTestDb();
    const t0 = now() - 3_000;
    await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-pv1', resolution: 'reconcile', decided_by: 'agent:c', ts: t0 });
    const views = await listPendingApprovals(sql, ORG);
    expect(views.length).toBe(1);
    expect(views[0]!.intent_id).toBe('i-pv1');
    expect(views[0]!.age_ms).toBeGreaterThanOrEqual(3_000);
    expect(views[0]!.stranded).toBe(false);
  });

  test('stranded flag — an incident that is processing (consumed) is marked stranded', async () => {
    const { listPendingApprovals, approvalHealthSummary } = await import('../src/resolutions.ts');
    const sql = await openTestDb();
    const t0 = now() - 10_000;
    await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-pv2', resolution: 'reconcile', decided_by: 'agent:c', ts: t0 });
    await seedProcessingIncident(sql, 'i-pv2', t0);
    const views = await listPendingApprovals(sql, ORG);
    expect(views[0]!.stranded).toBe(true);

    const h = await approvalHealthSummary(sql, ORG);
    expect(h.pending).toBe(1);
    expect(h.stranded).toBe(1);
    expect(h.oldest_age_ms).toBeGreaterThanOrEqual(10_000);
  });

  test('abandon/executed are not in the approval queue (the projection is exactly limited)', async () => {
    const { listPendingApprovals } = await import('../src/resolutions.ts');
    const sql = await openTestDb();
    await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-ab', resolution: 'abandon', decided_by: 'agent:c' });
    const rid = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-ex', resolution: 'reconcile', decided_by: 'agent:c' });
    await sql`UPDATE resolution_decisions SET status='executed' WHERE id=${rid}`;
    const views = await listPendingApprovals(sql, ORG);
    expect(views.length).toBe(0);
  });
});
