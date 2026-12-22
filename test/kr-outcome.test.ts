import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { proposeKR, ratifyKR, listKRs, reportKRExecution, claimKROutcome, decideKROutcome, getKROutcomeEvents } from '../src/okr.ts';
import { openObjectiveReview, authorObjectiveReview, validateObjectiveReview, getObjectiveReviewById, computeJudgedOutcome, getPlanningMemoryItems } from '../src/objective-review.ts';
import { recordResourceWrites } from '../src/resource-writes.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

let n = 0;
async function activeKR(sql: DB, org: string, ref: string, desc: string): Promise<string> {
  const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: org, objective_ref: ref, description: desc, kr_type: 'learning' });
  expect(await ratifyKR(sql, kr.id, { org_id: org })).toBe(true);
  return kr.id;
}
async function fresh(): Promise<{ sql: DB; ORG: string }> {
  const sql = await openTestDb();
  const ORG = `org:kro-${Date.now()}-${n++}`;
  await seedOrg(sql, ORG, ['agent:b1', 'user:auth']);
  return { sql, ORG };
}
const row = async (sql: DB, org: string, id: string) => (await listKRs(sql, org)).find(k => k.id === id)!;

describe('KR satisfaction — write rules', () => {
  test('completed is not satisfied — execution state does not change satisfaction', async () => {
    const { sql, ORG } = await fresh();
    const kr = await activeKR(sql, ORG, 'O1', '외부 문서 3개를 조사한다');
    await reportKRExecution(sql, { org_id: ORG, kr_id: kr, state: 'completed', actor: 'agent:b1' });
    const r = await row(sql, ORG, kr);
    expect(r.execution_state).toBe('completed');
    expect(r.outcome_state).toBe('unknown');
    expect(r.outcome_basis).toBeNull();
  });

  test('a claim is not a verdict · a resource written by the organization is downgraded to self_report · no record counts as external (not an upgrade)', async () => {
    const { sql, ORG } = await fresh();
    const kr = await activeKR(sql, ORG, 'O1', 'k');
    await recordResourceWrites(sql, { agent_id: 'agent:b1', org_id: ORG, entries: [{ resource_id: 'google:document:OURS', kind: 'append' }] });
    await expect(claimKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', evidence_kind: 'external_evidence', note: 'n', actor: 'agent:b1' })).rejects.toThrow(/evidence_ref/);
    const ours = await claimKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', evidence_kind: 'external_evidence', evidence_ref: 'google:document:OURS', note: '우리 문서', actor: 'agent:b1' });
    expect(ours).toMatchObject({ evidence_kind: 'self_report', demoted: true });
    const theirs = await claimKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', evidence_kind: 'external_evidence', evidence_ref: 'https://vendor.example/report', note: '외부 보고서', actor: 'agent:b1' });
    expect(theirs).toMatchObject({ evidence_kind: 'external_evidence', demoted: false });
    const r = await row(sql, ORG, kr);
    expect(r.outcome_state).toBe('unknown');                                   // a claim does not change the KR
    expect(r.open_claims.map(c => [c.evidence_kind, c.demoted_from])).toEqual([['external_evidence', null], ['self_report', 'external_evidence']]);
  });

  test('a verdict cannot exceed the evidence grade of the claim it cites · without a claim it is authority · a note is required · system_derived is not allowed', async () => {
    const { sql, ORG } = await fresh();
    const kr = await activeKR(sql, ORG, 'O1', 'k');
    await recordResourceWrites(sql, { agent_id: 'agent:b1', org_id: ORG, entries: [{ resource_id: 'google:document:OURS', kind: 'create' }] });
    const self = await claimKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', evidence_kind: 'self_report', note: '내가 했다', actor: 'agent:b1' });
    await expect(decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: 'n', actor: 'user:auth', claim_id: self.claim_id, basis: 'external_evidence' })).rejects.toThrow(/basis_exceeds_claim/);
    await expect(decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: 'n', actor: 'user:auth', claim_id: self.claim_id, basis: 'authority' })).rejects.toThrow(/basis_exceeds_claim/);
    await expect(decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: ' ', actor: 'user:auth' })).rejects.toThrow(/note/);
    await expect(decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: 'n', actor: 'user:auth', basis: 'system_derived' })).rejects.toThrow(/system_derived/);
    const first = await decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: '자기보고로 인정', actor: 'user:auth', claim_id: self.claim_id });
    expect(first.basis).toBe('self_report');
    let r = await row(sql, ORG, kr);
    expect(r).toMatchObject({ outcome_state: 'satisfied', outcome_basis: 'self_report', outcome_decided_by: 'user:auth' });
    expect(r.open_claims).toEqual([]);
    // when a verdict exists, a new verdict points to the previous one with supersedes — the three below correct the previous verdict in turn.
    // external evidence without a claim is still downgraded when the resource was written by the organization.
    const second = await decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: 'n', actor: 'user:auth', basis: 'external_evidence', evidence_ref: 'google:document:OURS', supersedes: first.decision_id });
    expect(second.basis).toBe('self_report');
    const third = await decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: '내 판단', actor: 'user:auth', supersedes: second.decision_id });
    expect(third.basis).toBe('authority');
    await decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'unknown', note: '근거 재검토', actor: 'user:auth', supersedes: third.decision_id });
    r = await row(sql, ORG, kr);
    expect(r).toMatchObject({ outcome_state: 'unknown', outcome_basis: null });
    expect((await getKROutcomeEvents(sql, ORG, kr)).filter(e => e.kind === 'decision').length).toBe(4);
  });

  test('a proposed KR has no execution or satisfaction · another org\'s KR is the same as absent', async () => {
    const { sql, ORG } = await fresh();
    const proposed = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: 'p', kr_type: 'learning' });
    await expect(reportKRExecution(sql, { org_id: ORG, kr_id: proposed.id, state: 'in_progress', actor: 'agent:b1' })).rejects.toThrow(/kr_not_in_force/);
    const other = await fresh();
    const theirs = await activeKR(other.sql, other.ORG, 'O1', 't');
    await expect(claimKROutcome(sql, { org_id: ORG, kr_id: theirs, outcome: 'satisfied', evidence_kind: 'self_report', note: 'n', actor: 'agent:b1' })).rejects.toThrow(/kr_not_found/);
  });
});

describe('retrospective — measurement (outcome) and verdict (judged_outcome) are separate', () => {
  test('computeJudgedOutcome — concludes only when every KR is judged', () => {
    const k = (s: string, b: string | null = 'authority') => ({ outcome_state: s, outcome_basis: s === 'unknown' ? null : b });
    expect(computeJudgedOutcome([]).judged_outcome).toBe('unjudged');
    expect(computeJudgedOutcome([k('satisfied'), k('unknown')]).judged_outcome).toBe('unjudged');
    expect(computeJudgedOutcome([k('satisfied'), k('satisfied', 'self_report')])).toEqual({ judged_outcome: 'satisfied', judged: { satisfied: 2, not_satisfied: 0, unknown: 0, by_basis: { authority: 1, self_report: 1 } } });
    expect(computeJudgedOutcome([k('not_satisfied')]).judged_outcome).toBe('not_satisfied');
    expect(computeJudgedOutcome([k('satisfied'), k('not_satisfied')]).judged_outcome).toBe('mixed');
  });

  test('unmeasured and judged satisfied stand together — updated by the verdict at the time of finalization', async () => {
    const { sql, ORG } = await fresh();
    const k1 = await activeKR(sql, ORG, 'O7', 'k1');
    const k2 = await activeKR(sql, ORG, 'O7', 'k2');
    const objective_id = (await sql<Array<{ objective_id: string }>>`SELECT objective_id FROM key_results WHERE id = ${k1}`)[0]!.objective_id;
    await decideKROutcome(sql, { org_id: ORG, kr_id: k1, outcome: 'satisfied', note: 'n', actor: 'user:auth' });
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id });
    expect(rev.outcome).toBe('unmeasured');
    expect(rev.judged_outcome).toBe('unjudged');
    const c = await claimKROutcome(sql, { org_id: ORG, kr_id: k2, outcome: 'satisfied', evidence_kind: 'external_evidence', evidence_ref: 'https://ext.example/x', note: 'n', actor: 'agent:b1' });
    await decideKROutcome(sql, { org_id: ORG, kr_id: k2, outcome: 'satisfied', note: 'n', actor: 'user:auth', claim_id: c.claim_id });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: 'e', lessons: ['l'], authored_by: 'agent:b1' });
    expect(await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'user:auth' })).toBe(true);
    const after = (await getObjectiveReviewById(sql, rev.id))!;
    expect(after.outcome).toBe('unmeasured');
    expect(after.judged_outcome).toBe('satisfied');
    expect((after.outcome_detail as unknown as { judged: { by_basis: Record<string, number> } }).judged.by_basis).toEqual({ authority: 1, external_evidence: 1 });
    expect((await getPlanningMemoryItems(sql, { org_id: ORG })).map(m => [m.outcome, m.judged_outcome])).toEqual([['unmeasured', 'satisfied']]);
  });
});

describe('surface', () => {
  test('a resident can only execute and claim (both MCP modes) · verdicts only through the Authority REST · the list carries three axes', async () => {
    const { sql, ORG } = await fresh();
    const kr = await activeKR(sql, ORG, 'O1', 'k');
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const resident = (await issueToken(sql, { sub: 'agent:b1', caps: ['planning:propose', 'memory:read'], org: ORG, privateKey })).token;
    const auth = (await issueToken(sql, { sub: 'user:auth', caps: ['okr:write'], org: ORG, privateKey })).token;
    const admin = (await issueToken(sql, { sub: 'ops', caps: ['admin:*'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: resident, userId: ORG }], ['direct', { sql, apiToken: resident, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'kro', version: '0' });
        await client.connect(ct); clients.push(client);
        const call = async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
        const ex = await call('okr.report_kr_execution', { kr_id: kr, state: 'in_progress' });
        expect(ex.isError, `${label}: ${ex.content[0]!.text}`).toBeFalsy();
        const cl = await call('okr.claim_kr_outcome', { kr_id: kr, outcome: 'satisfied', evidence_kind: 'self_report', note: `${label} 근거` });
        expect(cl.isError, `${label}: ${cl.content[0]!.text}`).toBeFalsy();
        expect(cl.content[0]!.text, label).toContain('unchanged until the Authority decides');
        const list = JSON.parse((await call('okr.list_krs', {})).content[0]!.text) as unknown;
        const krs = (Array.isArray(list) ? list : (list as { krs: unknown[] }).krs) as Array<{ id: string; execution_state: string; outcome_state: string; open_claims: unknown[] }>;
        const me = krs.find(k => k.id === kr)!;
        expect(me, label).toMatchObject({ execution_state: 'in_progress', outcome_state: 'unknown' });
        expect(me.open_claims.length, label).toBeGreaterThan(0);
      }
      const decide = (tok: string, body: unknown) => fetch(`${base}/api/planning/krs/${kr}/outcome`, { method: 'POST',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await decide(resident, { outcome: 'satisfied', note: 'n' })).status).toBe(403);
      expect((await decide(admin, { outcome: 'satisfied', note: 'n' })).status).toBe(403);   // an operator is not the organization's authority
      const claimId = (await getKROutcomeEvents(sql, ORG, kr)).find(e => e.kind === 'claim')!.id;
      expect((await decide(auth, { outcome: 'satisfied', note: 'n', claim_id: claimId, basis: 'external_evidence' })).status).toBe(409);
      const ok = await decide(auth, { outcome: 'satisfied', note: '인정', claim_id: claimId });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { basis: string }).basis).toBe('self_report');
      const ev = await (await fetch(`${base}/api/planning/krs/${kr}/outcome-events`, { headers: { authorization: `Bearer ${auth}` } })).json() as { events: Array<{ kind: string }> };
      expect(ev.events.map(e => e.kind)).toContain('decision');
      expect((await fetch(`${base}/api/planning/krs/${kr}/outcome-events`, { headers: { authorization: `Bearer ${resident}` } })).status).toBe(403);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
