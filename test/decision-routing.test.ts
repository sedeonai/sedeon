import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, now, type DB } from '../src/db.ts';
import { proposeKR, claimKROutcome, decideKROutcome, listOpenKRClaims, getKROutcomeEvents } from '../src/okr.ts';
import { surfaceFor } from '../src/attention.ts';
import { routingHealth } from '../src/routing-health.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const B1 = 'agent:b1', B2 = 'agent:b2', RESIDENT_AUTH = 'agent:auth', HUMAN = 'user:boss';

async function activeKR(sql: DB, org: string, desc: string): Promise<string> {
  const kr = await proposeKR(sql, { relation: 'new', proposed_by: B1, org_id: org, objective_ref: 'O1', description: desc, kr_type: 'aspirational' });
  await sql`UPDATE key_results SET review_status = 'active' WHERE id = ${kr.id}`;
  return kr.id;
}
const claim = (sql: DB, org: string, kr_id: string, actor: string, outcome: 'satisfied' | 'not_satisfied' = 'satisfied') =>
  claimKROutcome(sql, { org_id: org, kr_id, outcome, evidence_kind: 'self_report', note: `${actor} 의 근거`, actor });

async function serve(sql: DB, ORG: string) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const tok = async (sub: string, caps: string[], org = ORG) => (await issueToken(sql, { sub, caps, org, privateKey })).token;
  const clients: Client[] = [];
  const mcp = async (sub: string, caps: string[]) => {
    const token = await tok(sub, caps);
    const out: Array<[string, Client]> = [];
    for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
      const server = await buildMcpServer(opts);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'dr', version: '0' });
      await client.connect(ct); clients.push(client); out.push([label, client]);
    }
    return out;
  };
  const stop = async () => { for (const c of clients) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  return { base, tok, mcp, stop };
}
type R = { content: Array<{ text: string }>; isError?: boolean };

describe('routing of pending verdicts', () => {
  test('a claim reaches the decider\'s default path — REST (verdict capability or operations only, organization-scoped) and the resident default response (only residents with the verdict capability, both modes)', async () => {
    const sql = await openTestDb();
    const ORG = `org:dr-a-${Date.now()}`, OTHER = `org:dr-a-other-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2, RESIDENT_AUTH, HUMAN]);
    await seedOrg(sql, OTHER, [HUMAN]);
    const kr = await activeKR(sql, ORG, 'O1 의 첫 KR — 판정 대기 시험');
    const c1 = await claim(sql, ORG, kr, B1);
    const open = await listOpenKRClaims(sql, ORG);
    expect(open.map(c => c.claim_id)).toEqual([c1.claim_id]);
    expect(open[0]!.current_decision).toBeNull();
    const t = await serve(sql, ORG);
    try {
      const get = async (token: string) => fetch(`${t.base}/api/planning/kr-claims/open`, { headers: { authorization: `Bearer ${token}` } });
      const human = await get(await t.tok(HUMAN, ['okr:write']));
      expect(human.status).toBe(200);
      expect(((await human.json()) as { claims: Array<{ claim_id: string }> }).claims.map(c => c.claim_id)).toEqual([c1.claim_id]);
      expect((await get(await t.tok(B2, ['memory:read', 'planning:propose']))).status).toBe(403);
      expect((await get(await t.tok(HUMAN, ['admin:*']))).status).toBe(200);
      expect((await get(await t.tok('user:op', ['admin:read']))).status).toBe(200);
      const other = await get(await t.tok(HUMAN, ['okr:write'], OTHER));
      expect(((await other.json()) as { claims: unknown[] }).claims).toEqual([]);

      for (const [label, c] of await t.mcp(RESIDENT_AUTH, ['memory:read', 'okr:ratify'])) {
        const out = JSON.parse(((await c.callTool({ name: 'planning.list_proposals', arguments: {} })) as R).content[0]!.text) as
          { proposals: unknown[]; awaiting_your_decision?: Array<{ claim_id: string; kind: string; by: string }>; awaiting_how?: string };
        expect(Array.isArray(out.proposals), label).toBe(true);
        expect(out.awaiting_your_decision?.map(x => x.claim_id), label).toEqual([c1.claim_id]);
        expect(out.awaiting_your_decision?.[0]?.kind, label).toBe('kr_outcome_claim');
        expect(out.awaiting_how, label).toContain('okr.decide_kr_outcome');
      }
      for (const [label, c] of await t.mcp(B2, ['memory:read', 'planning:propose'])) {
        const out = JSON.parse(((await c.callTool({ name: 'planning.list_proposals', arguments: {} })) as R).content[0]!.text) as { awaiting_your_decision?: unknown };
        expect(out.awaiting_your_decision, label).toBeUndefined();
      }
    } finally { await t.stop(); }
  });

  test('verdict conflict — refused if supersedes is missing or stale, a correct one amends (history kept), only one of two concurrent ones wins, and deciding one\'s own claim is forbidden', async () => {
    const sql = await openTestDb();
    const ORG = `org:dr-b-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2, HUMAN]);
    const kr = await activeKR(sql, ORG, 'O1 의 KR — 충돌 시험');
    const c1 = await claim(sql, ORG, kr, B1);
    const d1 = await decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: '첫 판정', actor: HUMAN, claim_id: c1.claim_id });
    expect(d1.superseded).toBeNull();
    expect(await listOpenKRClaims(sql, ORG)).toEqual([]);
    const c2 = await claim(sql, ORG, kr, B2, 'not_satisfied');
    expect((await listOpenKRClaims(sql, ORG))[0]!.current_decision?.id).toBe(d1.decision_id);
    // The current verdict must come at the start of the message — the api client truncates at 200 characters.
    await expect(decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'not_satisfied', note: '덮으려는 판정', actor: HUMAN, claim_id: c2.claim_id }))
      .rejects.toThrow(new RegExp(`^decision_conflict: current decision ${d1.decision_id}`));
    await expect(decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'not_satisfied', note: '낡은 지목', actor: HUMAN, claim_id: c2.claim_id, supersedes: 'BOGUS' }))
      .rejects.toThrow(/decision_conflict/);
    const d2 = await decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'not_satisfied', note: '정정', actor: HUMAN, claim_id: c2.claim_id, supersedes: d1.decision_id });
    expect(d2.superseded).toBe(d1.decision_id);
    const ev = (await getKROutcomeEvents(sql, ORG, kr)).filter(e => e.kind === 'decision');
    expect(ev.map(e => e.id).sort()).toEqual([d1.decision_id, d2.decision_id].sort());
    expect(ev.find(e => e.id === d2.decision_id)!.supersedes).toBe(d1.decision_id);
    // If another verdict slips in between the check and the record, it must be refused as a stale supersedes — without relying on timing, the test holds the KR row lock, starts the competing verdict, and commits another verdict in between.
    const c3 = await claim(sql, ORG, kr, B1);
    let contender!: Promise<string>;
    await sql.begin(async (tx) => {
      await tx`SELECT id FROM key_results WHERE id = ${kr} FOR UPDATE`;
      contender = decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: '경쟁', actor: HUMAN, claim_id: c3.claim_id, supersedes: d2.decision_id })
        .then(() => 'ok', (e: Error) => e.message);
      await new Promise(r => setTimeout(r, 300));
      const tOther = now() + 5;
      await tx`INSERT INTO kr_outcome_events (id, org_id, kr_id, kind, value, basis, note, actor, created_at, supersedes)
               VALUES (${ulid(tOther)}, ${ORG}, ${kr}, 'decision', 'satisfied', 'authority', '다른 판정자', 'user:other', ${tOther}, ${d2.decision_id})`;
      await tx`UPDATE key_results SET outcome_decided_at = ${tOther} WHERE id = ${kr}`;
    });
    expect(await contender).toMatch(/^decision_conflict: current decision \S+ \(satisfied, by user:other/);
    const mine = await claim(sql, ORG, kr, HUMAN);
    const cur = (await getKROutcomeEvents(sql, ORG, kr)).find(e => e.kind === 'decision')!;
    await expect(decideKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', note: '내 claim', actor: HUMAN, claim_id: mine.claim_id, supersedes: cur.id }))
      .rejects.toThrow(/^self_decision/);
  });

  test('surfaces — REST 409 (with the current verdict) and 403, MCP okr.decide_kr_outcome (only residents with the verdict capability, both modes)', async () => {
    const sql = await openTestDb();
    const ORG = `org:dr-b2-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2, RESIDENT_AUTH, HUMAN]);
    const kr = await activeKR(sql, ORG, 'O1 의 KR — 표면 시험');
    const c1 = await claim(sql, ORG, kr, B1);
    const t = await serve(sql, ORG);
    try {
      const human = await t.tok(HUMAN, ['okr:write']);
      const post = (body: Record<string, unknown>, token = human) => fetch(`${t.base}/api/planning/krs/${kr}/outcome`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const first = await post({ outcome: 'satisfied', note: '첫 판정', claim_id: c1.claim_id });
      expect(first.status).toBe(200);
      const d1 = (await first.json()) as { decision_id: string };
      const again = await post({ outcome: 'not_satisfied', note: '덮기' });
      expect(again.status).toBe(409);
      expect(((await again.json()) as { current: { id: string } }).current.id).toBe(d1.decision_id);
      // A verdict belongs to the authority axis — admin:* only allows viewing and is not verdict authority.
      expect((await post({ outcome: 'not_satisfied', note: 'admin', supersedes: d1.decision_id }, await t.tok('user:op', ['admin:*']))).status).toBe(403);
      const selfClaim = await claim(sql, ORG, kr, HUMAN);
      expect((await post({ outcome: 'satisfied', note: '자기', claim_id: selfClaim.claim_id, supersedes: d1.decision_id })).status).toBe(403);

      const c2 = await claim(sql, ORG, kr, B2, 'not_satisfied');
      let current = d1.decision_id;
      for (const [label, c] of await t.mcp(RESIDENT_AUTH, ['memory:read', 'okr:ratify'])) {
        const conflict = (await c.callTool({ name: 'okr.decide_kr_outcome', arguments: { kr_id: kr, outcome: 'not_satisfied', note: `${label} 덮기`, claim_id: c2.claim_id } })) as R;
        expect(conflict.isError, label).toBe(true);
        expect(conflict.content[0]!.text, label).toContain(`current decision ${current}`);
        const ok = (await c.callTool({ name: 'okr.decide_kr_outcome', arguments: { kr_id: kr, outcome: 'not_satisfied', note: `${label} 정정`, claim_id: c2.claim_id, supersedes: current } })) as R;
        expect(ok.isError, `${label}: ${ok.content[0]!.text}`).toBeFalsy();
        expect(ok.content[0]!.text, label).toContain(`corrects the earlier decision ${current}`);
        current = /decision (\S+) on KR/.exec(ok.content[0]!.text)![1]!;
      }
      for (const [label, c] of await t.mcp(B2, ['memory:read', 'planning:propose'])) {
        const r = (await c.callTool({ name: 'okr.decide_kr_outcome', arguments: { kr_id: kr, outcome: 'satisfied', note: 'x', supersedes: current } })) as R;
        expect(r.isError, label).toBe(true);
        expect(r.content[0]!.text, label).toContain('forbidden');
      }
    } finally { await t.stop(); }
  });

  test('attention names the real surface, and routing health', async () => {
    expect(surfaceFor('NEW_PROPOSAL', 'kr')).toBe('planning');
    expect(surfaceFor('NEW_PROPOSAL', 'review_request')).toBe('planning');
    expect(surfaceFor('REVIEW_REQUIRED', 'execution_task')).toBe('acceptance');
    expect(surfaceFor('REVIEW_REQUIRED', 'objective_review')).toBe('planning');
    expect(surfaceFor('WATCHDOG', 'job')).toBe('operator');
    expect(surfaceFor('CAPABILITY_GAP', 'execution_task')).toBe('unassigned');
    expect(surfaceFor('OFF_TRACK', 'kr')).toBe('unassigned');

    const sql = await openTestDb();
    const ORG = `org:dr-d-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, HUMAN]);
    const kr = await activeKR(sql, ORG, 'O1 의 KR — 계측 시험');
    await claim(sql, ORG, kr, B1);
    const t0 = now() - 7_200_000;
    await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, meta_json, created_at, updated_at)
              VALUES (${ulid()}, ${ORG}, 'CAPABILITY_GAP', 'execution_task', 'task-x', 1.5, 'triaged', 'unassigned', ${t0}, ${t0}, ${sql.json({})}, ${t0}, ${t0})`;
    const h = await routingHealth(sql, ORG);
    const claims = h.kinds.find(k => k.kind === 'kr_outcome_claim')!;
    expect(claims.open_count).toBe(1);
    expect(claims.oldest_open_age_ms).not.toBeNull();
    expect(claims.last_resolution_at).toBeNull();
    const un = h.kinds.find(k => k.kind === 'attention:unassigned')!;
    expect(un.unassigned_count).toBe(1);
    expect(h.unassigned.map(u => u.ref_id)).toEqual(['task-x']);
    expect(h.unassigned[0]!.age_ms).toBeGreaterThanOrEqual(7_000_000);
    const t = await serve(sql, ORG);
    try {
      const get = async (token: string) => fetch(`${t.base}/api/routing/health`, { headers: { authorization: `Bearer ${token}` } });
      expect((await get(await t.tok(HUMAN, ['okr:write']))).status).toBe(200);
      expect((await get(await t.tok(B1, ['memory:read', 'planning:propose']))).status).toBe(403);
    } finally { await t.stop(); }
  });
});
