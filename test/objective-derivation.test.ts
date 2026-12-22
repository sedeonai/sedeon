import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { setObjective, setObjectiveStatus, proposeObjective, getObjectiveAlignmentView, getObjectiveDerivations } from '../src/okr.ts';
import { getObjectiveProposals } from '../src/planning.ts';
import { buildStewardPrompt } from '../src/planning-steward-lib.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

let n = 0;
async function freshOrg(sql: DB): Promise<string> {
  const org = `org:deriv-${Date.now()}-${n++}`;
  await seedOrg(sql, org, ['a']);
  return org;
}
const closed = async (sql: DB, org: string, ref: string, title: string) => {
  const id = await setObjective(sql, { org_id: org, objective_ref: ref, title, description: 'd' });
  await setObjectiveStatus(sql, org, ref, 'closed');
  return id;
};
const sources = async (sql: DB, org: string, id: string) =>
  (await getObjectiveDerivations(sql, org, id)).derived_from.map(d => d.source_objective_id).sort();

describe('lineage declaration — recording and reading', () => {
  test('declaring a derivation from a closed objective can be read in both directions — it is a different field from aligns_to', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const o2 = await closed(sql, org, 'O2', '운영 루프 1회 완결');
    const r = await proposeObjective(sql, { org_id: org, objective_ref: 'O3', title: 'O2가 남긴 두 과제', proposed_by: 'agent:b1',
      derived_from: [{ source_objective_id: o2, derivation_note: 'O2가 남긴 두 미해결 과제' }], mission_rationale: '자기 운영의 증거를 더한다' });
    expect(r.declarations).toBe('recorded');

    const v = (await getObjectiveAlignmentView(sql, org, r.id))!;
    expect(v.derived_from.map(d => [d.source_objective_id, d.derivation_note, d.declared_by])).toEqual([[o2, 'O2가 남긴 두 미해결 과제', 'agent:b1']]);
    expect(v.parents).toEqual([]);
    expect(v.objectives[o2]).toMatchObject({ objective_ref: 'O2', status: 'closed' });
    expect(v.objective.mission_rationale).toBe('자기 운영의 증거를 더한다');
    const back = (await getObjectiveAlignmentView(sql, org, o2))!;
    expect(back.derivatives.map(d => d.child_objective_id)).toEqual([r.id]);
  });

  test('set semantics — omitting keeps, a new array replaces, [] withdraws; old revisions stay as history', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const o2 = await closed(sql, org, 'O2', 'o2');
    const o5 = await closed(sql, org, 'O5', 'o5');
    const base = { org_id: org, objective_ref: 'O9', title: 't', proposed_by: 'agent:b1' };
    const { id } = await proposeObjective(sql, { ...base, derived_from: [{ source_objective_id: o2, derivation_note: 'n2' }] });
    expect((await proposeObjective(sql, { ...base, title: 't2' })).declarations).toBe('unchanged');
    expect(await sources(sql, org, id)).toEqual([o2]);
    // Replacement is by set — picking the latest revision per pair would leave rev1's O2 as current.
    await proposeObjective(sql, { ...base, title: 't3', derived_from: [{ source_objective_id: o5, derivation_note: 'n5' }] });
    expect(await sources(sql, org, id)).toEqual([o5]);
    await proposeObjective(sql, { ...base, title: 't4', derived_from: [] });
    expect(await sources(sql, org, id)).toEqual([]);
    const props = await getObjectiveProposals(sql, org);
    const p = props.find(x => x.id === id)!;
    expect(p.derived_from).toEqual([]);
    expect(p.derivation_history.map(h => [h.revision, h.derived_from.map(d => d.source_ref)])).toEqual([[0, ['O2']], [2, ['O5']]]);
    const never = await proposeObjective(sql, { org_id: org, objective_ref: 'O10', title: 'x' });
    expect((await getObjectiveProposals(sql, org)).find(x => x.id === never.id)!.derived_from).toBeNull();
  });

  test('an objective created after a rejection can be taken over when the same ref is proposed again', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const t0 = now();
    const o3 = await proposeObjective(sql, { org_id: org, objective_ref: 'O3', title: 'o3', ts: t0 });
    await setObjectiveStatus(sql, org, 'O3', 'rejected', t0 + 1, { reason: '범위가 넓다', actor: 'user:a' });
    const o5 = await proposeObjective(sql, { org_id: org, objective_ref: 'O5', title: 'o5', ts: t0 + 10 });   /* an objective created after O3 — the time guard compares the declaration time, not the creation time. */
    const r = await proposeObjective(sql, { org_id: org, objective_ref: 'O3', title: 'o3 v2', ts: t0 + 20,
      derived_from: [{ source_objective_id: o5.id, derivation_note: 'O5의 결과를 이어받는다' }] });
    expect(r.revised).toBe(true);
    expect(await sources(sql, org, o3.id)).toEqual([o5.id]);
  });

  test('the declaration of an endorsed or closed objective is frozen — it is not recorded, and the response says so', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const o2 = await closed(sql, org, 'O2', 'o2');
    const { id } = await proposeObjective(sql, { org_id: org, objective_ref: 'O3', title: 'o3' });
    await setObjectiveStatus(sql, org, 'O3', 'active');
    const r = await proposeObjective(sql, { org_id: org, objective_ref: 'O3', title: 'o3', derived_from: [{ source_objective_id: o2, derivation_note: '사후 해석' }] });
    expect(r.declarations).toBe('frozen');
    expect(await sources(sql, org, id)).toEqual([]);
    expect((await sql`SELECT count(*)::int AS c FROM objective_derivations WHERE child_objective_id = ${id}`)[0]!.c).toBe(0);
  });

  test('mission_rationale — omitting keeps it, an empty string is refused, and the old value stays in the revision history', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const base = { org_id: org, objective_ref: 'O1', title: 't' };
    const { id } = await proposeObjective(sql, { ...base, mission_rationale: '첫 설명' });
    await proposeObjective(sql, { ...base, title: 't2' });
    expect((await getObjectiveAlignmentView(sql, org, id))!.objective.mission_rationale).toBe('첫 설명');
    await proposeObjective(sql, { ...base, title: 't3', mission_rationale: '고친 설명' });
    expect((await getObjectiveAlignmentView(sql, org, id))!.objective.mission_rationale).toBe('고친 설명');
    await expect(proposeObjective(sql, { ...base, title: 't4', mission_rationale: '  ' })).rejects.toThrow(/mission_rationale/);
    const p = (await getObjectiveProposals(sql, org)).find(x => x.id === id)!;
    expect(p.revisions.map(v => v.mission_rationale)).toEqual(['첫 설명', '첫 설명']);
    expect(p.mission_rationale).toBe('고친 설명');
  });
});

describe('lineage declaration — shape guard (blocks only the shape, not the truth)', () => {
  test('a missing note, a duplicate, another org, an unknown id and a future source are refused, and nothing is written', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const other = await freshOrg(sql);
    const o2 = await closed(sql, org, 'O2', 'o2');
    const ox = await closed(sql, other, 'OX', 'ox');
    const t = now();
    const future = await setObjective(sql, { org_id: org, objective_ref: 'OF', title: 'f', description: 'd' });
    await sql`UPDATE objectives SET created_at = ${t + 100_000} WHERE id = ${future}`;
    const bad: Array<[Array<{ source_objective_id: string; derivation_note: string }>, RegExp]> = [
      [[{ source_objective_id: o2, derivation_note: ' ' }], /derivation_note/],
      [[{ source_objective_id: o2, derivation_note: 'a' }, { source_objective_id: o2, derivation_note: 'b' }], /twice/],
      [[{ source_objective_id: ox, derivation_note: 'n' }], /not found/],
      [[{ source_objective_id: 'nope', derivation_note: 'n' }], /not found/],
      [[{ source_objective_id: future, derivation_note: 'n' }], /after this declaration/],
    ];
    for (const [derived_from, re] of bad) {
      await expect(proposeObjective(sql, { org_id: org, objective_ref: 'O3', title: 'o3', ts: t, derived_from })).rejects.toThrow(re);
    }
    // Validation comes before writing — a failed proposal must not leave an objective row.
    expect((await sql`SELECT count(*)::int AS c FROM objectives WHERE org_id = ${org} AND objective_ref = 'O3'`)[0]!.c).toBe(0);
  });

  test('self-reference and cycles are blocked by a separate invariant, not by time', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const a = await proposeObjective(sql, { org_id: org, objective_ref: 'A', title: 'a' });
    const b = await proposeObjective(sql, { org_id: org, objective_ref: 'B', title: 'b', derived_from: [{ source_objective_id: a.id, derivation_note: 'A 에서' }] });
    const c = await proposeObjective(sql, { org_id: org, objective_ref: 'C', title: 'c', derived_from: [{ source_objective_id: b.id, derivation_note: 'B 에서' }] });
    await expect(proposeObjective(sql, { org_id: org, objective_ref: 'A', title: 'a2', derived_from: [{ source_objective_id: c.id, derivation_note: 'C 에서' }] })).rejects.toThrow(/cycle/);
    await expect(proposeObjective(sql, { org_id: org, objective_ref: 'A', title: 'a2', derived_from: [{ source_objective_id: a.id, derivation_note: '나' }] })).rejects.toThrow(/itself/);
    expect((await sql`SELECT revision FROM objectives WHERE id = ${a.id}`)[0]!.revision).toBe(0);
    // A cycle looks only at the current set — once B withdraws its declaration, the same declaration is no longer a cycle.
    await proposeObjective(sql, { org_id: org, objective_ref: 'B', title: 'b2', derived_from: [] });
    const ok = await proposeObjective(sql, { org_id: org, objective_ref: 'A', title: 'a3', derived_from: [{ source_objective_id: c.id, derivation_note: 'C 에서' }] });
    expect(ok.declarations).toBe('recorded');
  });
});

describe('lineage declaration — surface', () => {
  test('the steward prompt takes the declaration as "a claim to verify"', () => {
    const { user } = buildStewardPrompt({ objective_ref: 'O3', title: 't', mission_rationale: '증거를 더한다',
      derived_from: [{ source_objective_id: 'x', source_ref: 'O2', source_title: '운영 루프', derivation_note: '남은 두 과제' }] }, 'm');
    expect(user).toContain('O2 (운영 루프): 남은 두 과제');
    expect(user).toMatch(/CLAIMS to check/);
    expect(user).toMatch(/a CLAIM to check, not a verdict\): 증거를 더한다/);
    expect(buildStewardPrompt({ objective_ref: 'O3', title: 't' }, 'm').user).not.toMatch(/derives from|CLAIM/);
  });

  test('REST and MCP modes — omission and withdrawal are told apart, a guard violation is 400, and a freeze is reported', async () => {
    const sql = await openTestDb();
    const org = await freshOrg(sql);
    const o2 = await closed(sql, org, 'O2', 'o2');
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: 'agent:resident', caps: ['memory:read', 'planning:propose'], org, privateKey })).token;
    const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const post = (body: unknown) => fetch(`${base}/api/planning/objectives/propose`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    const clients: Array<{ close: () => Promise<void> }> = [];
    try {
      const r1 = await (await post({ objective_ref: 'R1', title: 'r', derived_from: [{ source_objective_id: o2, derivation_note: 'n' }] })).json() as { id: string; declarations: string };
      expect(r1.declarations).toBe('recorded');
      await post({ objective_ref: 'R1', title: 'r2' });
      expect(await sources(sql, org, r1.id)).toEqual([o2]);
      await post({ objective_ref: 'R1', title: 'r3', derived_from: [] });
      expect(await sources(sql, org, r1.id)).toEqual([]);
      expect((await post({ objective_ref: 'R2', title: 'r', derived_from: [{ source_objective_id: o2, derivation_note: '' }] })).status).toBe(400);
      expect((await post({ objective_ref: 'R2', title: 'r', derived_from: 'O2' })).status).toBe(400);
      // declared_by is the token's sub — not a value the caller claims.
      expect((await getObjectiveDerivations(sql, org, (await (await post({ objective_ref: 'R3', title: 'r', derived_from: [{ source_objective_id: o2, derivation_note: 'n' }] })).json() as { id: string }).id)).derived_from[0]!.declared_by).toBe('agent:resident');

      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: org }], ['direct', { sql, apiToken: token, userId: org, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'deriv-test', version: '0' });
        await client.connect(ct);
        clients.push(client);
        const call = async (name: string, args: Record<string, unknown>) =>
          await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
        const ref = `M-${label}`;
        const out = await call('planning.propose_objective', { objective_ref: ref, title: 't', mission_rationale: 'm',
          derived_from: [{ source_objective_id: o2, derivation_note: '이어받음' }] });
        expect(out.isError, `${label}: ${out.content[0]!.text}`).toBeFalsy();
        expect(out.content[0]!.text, label).toContain('declarations recorded');
        const id = /\[([0-9A-Z]+)\]/.exec(out.content[0]!.text)![1]!;
        const al = JSON.parse((await call('okr.get_alignment', { objective_id: id })).content[0]!.text) as { derived_from: Array<{ source_objective_id: string }>; objective: { mission_rationale: string } };
        expect(al.derived_from.map(d => d.source_objective_id), label).toEqual([o2]);
        expect(al.objective.mission_rationale, label).toBe('m');
        await setObjectiveStatus(sql, org, ref, 'active');
        const frozen = await call('planning.propose_objective', { objective_ref: ref, title: 't', derived_from: [] });
        expect(frozen.content[0]!.text, label).toContain('NOT recorded');
        expect(await sources(sql, org, id), label).toEqual([o2]);
        const bad = await call('planning.propose_objective', { objective_ref: `${ref}-x`, title: 't', derived_from: [{ source_objective_id: 'nope', derivation_note: 'n' }] });
        expect(bad.isError, label).toBe(true);
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
