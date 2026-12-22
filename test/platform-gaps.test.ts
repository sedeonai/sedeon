import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { reportGap, corroborateGap, triageGap, resolveGap, verifyGap, withdrawGap, listGaps, SIMILAR_THRESHOLD } from '../src/platform-gaps.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const QUAL = { blocked_capability: '정성 KR 충족 여부를 기록할 수 없다', missing_kind: 'field', missing: '정성 KR 충족 상태 필드',
  evidence: 'okr.list_krs 에 metric 없는 KR 의 충족 칸이 없다', tried: 'canon 에 적었다', blocks: 'O3 KR-A' };
const QUAL2 = { ...QUAL, blocked_capability: '정성 KR 판정 결과를 기록할 수 없다', missing: '정성 KR 판정 상태 필드', evidence: '같은 증상 — O4 KR3' };
const LEAK = { blocked_capability: '평문 누출 기록을 지우거나 정정할 수 없다', missing_kind: 'tool', missing: '평문 utterance 삭제·정정 도구',
  evidence: 'canon M3TY6GEB: forget/retract 도구가 tool-surface 에 없다', tried: '절차 없음', blocks: '공개 범위 규칙 준수' };

describe('platform gap — lifecycle and rules (functions)', () => {
  test('file → triage (gap, accepted) → resolve → organization verification · stage names · org on audit rows', async () => {
    const sql = await openTestDb();
    const ORG = `org:gap-life-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:a', 'agent:b']);
    const r = await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...LEAK });
    expect(r.filed).toBe(true);
    const id = (r as { gap: { id: string } }).gap.id;
    expect((await listGaps(sql, { org_id: ORG })).rows[0]!.stage).toBe('awaiting_triage');

    expect((await triageGap(sql, { gap_id: id, actor: 'user:operator', classification: 'platform_gap', disposition: 'accepted', note: '도구가 없다 — 만든다' })).stage).toBe('accepted_awaiting_fix');
    expect((await resolveGap(sql, { gap_id: id, actor: 'user:operator', note: 'memory.retract 추가(v1.4)' })).stage).toBe('resolved_awaiting_verification');
    const v = await verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:b', caps: [], outcome: 'verified', note: 'M3TS9531 을 retract 해 봤고 recall 에 안 나온다' });
    expect(v.stage).toBe('verified');
    expect(v.verified_by).toBe('agent:b');

    const trail = await sql<Array<{ org_id: string | null; meta_json: { action: string } }>>`
      SELECT org_id, meta_json FROM audit_log WHERE target_kind = 'platform_gap' AND target_id = ${id} ORDER BY ts, id`;
    expect(trail.map(t => t.meta_json.action)).toEqual(['report', 'triage', 'resolve', 'verify']);
    expect(trail.every(t => t.org_id === ORG)).toBe(true);
  });

  test('required fields · kind · the same resident and same content are not filed again while the gap is live', async () => {
    const sql = await openTestDb();
    const ORG = `org:gap-req-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:a']);
    await expect(reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...LEAK, tried: '  ' })).rejects.toThrow(/tried/);
    await expect(reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...LEAK, missing_kind: 'feature' })).rejects.toThrow(/missing_kind/);
    const first = await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...LEAK });
    const again = await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...LEAK, evidence: '다른 말로 또' });
    expect(again.filed).toBe(false);
    expect((again as { reason: string }).reason).toBe('duplicate_of_your_own');
    expect((again as { gap: { id: string } }).gap.id).toBe((first as { gap: { id: string } }).gap.id);
  });

  test('a similar live gap is shown instead of filing → corroborate or distinct_from', async () => {
    const sql = await openTestDb();
    const ORG = `org:gap-sim-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:c']);
    const [sim] = await sql<Array<{ s: number; d: number }>>`
      SELECT similarity(${`${QUAL.blocked_capability} ${QUAL.missing}`}, ${`${QUAL2.blocked_capability} ${QUAL2.missing}`}) AS s,
             similarity(${`${QUAL.blocked_capability} ${QUAL.missing}`}, ${`${LEAK.blocked_capability} ${LEAK.missing}`}) AS d`;
    expect(sim!.s).toBeGreaterThanOrEqual(SIMILAR_THRESHOLD);
    expect(sim!.d).toBeLessThan(SIMILAR_THRESHOLD);

    const a = await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...QUAL });
    const aid = (a as { gap: { id: string } }).gap.id;
    const b = await reportGap(sql, { org_id: ORG, filed_by: 'agent:b', ...QUAL2 });
    expect(b.filed).toBe(false);
    expect((b as { reason: string }).reason).toBe('similar_live_gaps');
    expect((b as { similar: Array<{ id: string }> }).similar.map(s => s.id)).toEqual([aid]);
    expect((await reportGap(sql, { org_id: ORG, filed_by: 'agent:b', ...LEAK })).filed).toBe(true);
    await expect(corroborateGap(sql, { gap_id: aid, org_id: ORG, agent_id: 'agent:a', evidence: 'x' })).rejects.toThrow(/you filed/);
    const cg = await corroborateGap(sql, { gap_id: aid, org_id: ORG, agent_id: 'agent:b', evidence: 'O4 KR3 에서도 같은 칸이 없다' });
    expect(cg.corroborations!.map(c => c.agent_id)).toEqual(['agent:b']);
    await expect(corroborateGap(sql, { gap_id: aid, org_id: ORG, agent_id: 'agent:b', evidence: 'y' })).rejects.toThrow(/already/);
    await expect(reportGap(sql, { org_id: ORG, filed_by: 'agent:c', ...QUAL2, distinct_from: aid })).rejects.toThrow(/distinct_reason/);
    const c = await reportGap(sql, { org_id: ORG, filed_by: 'agent:c', ...QUAL2, distinct_from: aid, distinct_reason: '판정 결과가 아니라 판정 근거 칸이 없다' });
    expect(c.filed).toBe(true);
    expect((c as { gap: { relation: string; related_gap_id: string } }).gap.relation).toBe('distinct_from');
  });

  test('triage separates classification from disposition · a refusal stays in the list with its reason · only refused gaps are re-reviewed on new evidence', async () => {
    const sql = await openTestDb();
    const ORG = `org:gap-tri-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:a']);
    const r = await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', blocked_capability: 'KR 을 반려할 수 없다', missing_kind: 'route',
      missing: 'KR 반려 경로', evidence: 'forbidden: okr:write', tried: '없음', blocks: 'O2 KR 정리' });
    const id = (r as { gap: { id: string } }).gap.id;
    await expect(triageGap(sql, { gap_id: id, actor: 'op', classification: 'authority_can_do', disposition: 'accepted', note: 'x' })).rejects.toThrow(/only for platform_gap/);
    await expect(triageGap(sql, { gap_id: id, actor: 'op', classification: 'platform_gap', note: 'x' })).rejects.toThrow(/disposition/);
    await expect(triageGap(sql, { gap_id: id, actor: 'op', classification: 'authority_can_do', note: '' })).rejects.toThrow(/note/);
    const t = await triageGap(sql, { gap_id: id, actor: 'op', classification: 'authority_can_do', note: 'Authority 가 반려할 수 있다 — 메시지로 요청' });
    expect(t.stage).toBe('not_a_platform_gap:authority_can_do');
    const listed = (await listGaps(sql, { org_id: ORG, stage: 'not_a_platform_gap' })).rows;
    expect(listed.map(g => [g.id, g.triage_note])).toEqual([[id, 'Authority 가 반려할 수 있다 — 메시지로 요청']]);
    await expect(resolveGap(sql, { gap_id: id, actor: 'op', note: 'x' })).rejects.toThrow(/accepted platform gap/);
    const live = await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...LEAK });
    await expect(reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...QUAL, re_review_of: (live as { gap: { id: string } }).gap.id })).rejects.toThrow(/declined/);
    const rr = await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', blocked_capability: 'KR 을 반려할 수 없다', missing_kind: 'field', missing: '반려 사유 칸',
      evidence: '새 증거: Authority 콘솔에도 반려 사유를 남길 칸이 없다', tried: 'Authority 에게 물었다', blocks: 'O2 KR 정리', re_review_of: id });
    expect((rr as { gap: { relation: string; related_gap_id: string } }).gap.related_gap_id).toBe(id);
  });

  test('verification only from resolved · reopened requires a reproduction note · accept again → resolve → verified · only the filer can withdraw', async () => {
    const sql = await openTestDb();
    const ORG = `org:gap-ver-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:a', 'agent:b']);
    const id = ((await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...LEAK })) as { gap: { id: string } }).gap.id;
    await expect(verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:b', caps: [], outcome: 'verified', note: 'x' })).rejects.toThrow(/resolved/);
    await triageGap(sql, { gap_id: id, actor: 'op', classification: 'platform_gap', disposition: 'accepted', note: '만든다' });
    await resolveGap(sql, { gap_id: id, actor: 'op', note: 'retract 추가' });
    await expect(verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:b', caps: [], outcome: 'reopened', note: ' ' })).rejects.toThrow(/note/);
    expect((await verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:b', caps: [], outcome: 'reopened', note: 'retract 를 불렀는데 recall 에 그대로 나온다' })).stage).toBe('reopened_awaiting_operator');
    await expect(triageGap(sql, { gap_id: id, actor: 'op', classification: 'org_can_do', note: 'x' })).rejects.toThrow(/reopened/);
    await triageGap(sql, { gap_id: id, actor: 'op', classification: 'platform_gap', disposition: 'accepted', note: '고친다' });
    await resolveGap(sql, { gap_id: id, actor: 'op', note: 'recall 필터 수정' });
    expect((await verifyGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:a', caps: [], outcome: 'verified', note: '다시 해 보니 안 나온다' })).stage).toBe('verified');
    await expect(withdrawGap(sql, { gap_id: id, org_id: ORG, agent_id: 'agent:a' })).rejects.toThrow(/verified/);

    const id2 = ((await reportGap(sql, { org_id: ORG, filed_by: 'agent:a', ...QUAL })) as { gap: { id: string } }).gap.id;
    await expect(withdrawGap(sql, { gap_id: id2, org_id: ORG, agent_id: 'agent:b' })).rejects.toThrow(/only the filer/);
    expect((await withdrawGap(sql, { gap_id: id2, org_id: ORG, agent_id: 'agent:a', note: '기존 경로를 찾았다' })).stage).toBe('withdrawn');
    await expect(verifyGap(sql, { gap_id: id2, org_id: 'org:other', agent_id: 'agent:x', caps: [], outcome: 'verified', note: 'x' })).rejects.toThrow(/not found/);
  });
});

describe('platform gap — surface (REST gate · two MCP modes)', () => {
  test('a resident files and views without a capability · triage and resolve are on the operations axis (admin:write) · a resident sees only its own org · both modes give the same answer', async () => {
    const sql = await openTestDb();
    const ORG = `org:gap-rest-${Date.now()}`;
    const OTHER = `org:gap-rest-other-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:resident', 'agent:peer']);
    await seedOrg(sql, OTHER, ['agent:far']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const tok = async (sub: string, caps: string[], org = ORG) => (await issueToken(sql, { sub, caps, org, privateKey })).token;
    const resident = await tok('agent:resident', ['memory:read']);
    const H = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
    const clients: Client[] = [];
    try {
      const rep = await (await fetch(`${base}/api/platform/gaps`, { method: 'POST', headers: H(resident), body: JSON.stringify(LEAK) })).json() as { filed: boolean; gap: { id: string } };
      expect(rep.filed).toBe(true);
      // A resident cannot triage · the authority axis (okr:write) cannot either · an operator (admin:write) can
      const tri = (t: string) => fetch(`${base}/api/platform/gaps/${rep.gap.id}/triage`, { method: 'POST', headers: H(t), body: JSON.stringify({ classification: 'platform_gap', disposition: 'accepted', note: '만든다' }) });
      expect((await tri(resident)).status).toBe(403);
      expect((await tri(await tok('user:authority', ['okr:write', 'okr:ratify']))).status).toBe(403);
      expect((await tri(await tok('user:operator', ['admin:write']))).status).toBe(200);
      await fetch(`${base}/api/platform/gaps`, { method: 'POST', headers: H(await tok('agent:far', ['memory:read'], OTHER)), body: JSON.stringify(QUAL) });
      const mine = await (await fetch(`${base}/api/platform/gaps`, { headers: H(resident) })).json() as { rows: Array<{ org_id: string }> };
      expect(mine.rows.every(r => r.org_id === ORG)).toBe(true);
      // A view across organizations is the platform organization's — on a server of two with none named, nobody's; another organization's admin, never.
      const opsOf = async (org: string, sub: string) => H(await tok(sub, ['admin:read', 'admin:write'], org));
      const across = async (path: string, org: string, sub: string) => {
        const r = await fetch(`${base}/api/platform/${path}?all_orgs=1`, { headers: await opsOf(org, sub) });
        return { status: r.status, body: await r.json() as { rows?: Array<{ org_id: string }>; error?: string } };
      };
      const unnamed = await across('gaps', ORG, 'user:operator');
      expect([unnamed.status, unnamed.body.error]).toEqual([403, expect.stringContaining('SEDEON_PLATFORM_ORG')]);
      const savedPlatform = process.env['SEDEON_PLATFORM_ORG'];
      process.env['SEDEON_PLATFORM_ORG'] = ORG;
      try {
        for (const path of ['gaps', 'guard-events']) {
          const other = await across(path, OTHER, 'agent:far');
          expect([other.status, other.body.error]).toEqual([403, expect.stringContaining(`only the platform organization (${ORG})`)]);
        }
        const all = await across('gaps', ORG, 'user:operator');
        expect(new Set(all.body.rows!.map(r => r.org_id))).toEqual(new Set([ORG, OTHER]));
        expect((await across('guard-events', ORG, 'user:operator')).status).toBe(200);
      } finally {
        if (savedPlatform === undefined) delete process.env['SEDEON_PLATFORM_ORG']; else process.env['SEDEON_PLATFORM_ORG'] = savedPlatform;
      }

      const peerTok = await tok('agent:peer', ['memory:read']);
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: peerTok, userId: ORG }], ['direct', { sql, apiToken: peerTok, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'gaps', version: '0' });
        await client.connect(ct); clients.push(client);
        const call = async (name: string, args: Record<string, unknown>) => {
          const r = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
          if (r.isError) throw new Error(r.content[0]!.text);
          return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
        };
        const listed = await call('platform.list_gaps', {}) as { rows: Array<{ id: string; stage: string }> };
        expect(listed.rows.find(r => r.id === rep.gap.id)!.stage, label).toBe('accepted_awaiting_fix');
        const sim = await call('platform.report_gap', { ...LEAK, blocked_capability: '평문 누출 기록을 지우거나 고칠 수 없다', evidence: `${label}: 같은 증상` });
        expect(sim['filed'], label).toBe(false);
        expect(sim['reason'], label).toBe('similar_live_gaps');
      }
      const server = await buildMcpServer({ sql, apiToken: peerTok, userId: ORG, publicKey });
      const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
      const c2 = new Client({ name: 'gaps2', version: '0' }); await c2.connect(ct); clients.push(c2);
      const ok = await c2.callTool({ name: 'platform.corroborate_gap', arguments: { gap_id: rep.gap.id, evidence: '나도 retract 를 찾지 못했다' } }) as { isError?: boolean };
      expect(ok.isError).toBeFalsy();
      const dup = await c2.callTool({ name: 'platform.corroborate_gap', arguments: { gap_id: rep.gap.id, evidence: '또' } }) as { isError?: boolean; content: Array<{ text: string }> };
      expect(dup.isError).toBe(true);
      expect(dup.content[0]!.text).toContain('already');
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
