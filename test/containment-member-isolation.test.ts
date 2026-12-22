import { test, expect, describe, afterAll } from 'bun:test';
import { SignJWT } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken, verifyToken, tokenStanding, cutOffSubjectTokens } from '../src/auth.ts';
import { suspendAgent, resumeAgent, listSuspended } from '../src/agent-suspension.ts';
import {
  decideIsolation, sweepIsolations, emergencyDecision, getIsolationDetail, activeIsolationOf, IsolationError,
  ISOLATION_REVIEW_MS, ISOLATION_ESCALATE_MS, CONTAINMENT_ACTOR,
} from '../src/member-isolation.ts';
import {
  createProcessBackend, registerBackend, unregisterBackend, superviseStandingAgents, setAgentStanding, type StandingAgent,
} from '../src/execution-backend.ts';
import { registerAgent } from '../src/principals.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startServer } from '../src/server.ts';
import { CONTROL_REPORTER } from '../src/urgent-reports.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:is';
const H = 3_600_000;
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[] } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, ORG, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human' });
  await member(sql, 'agent:holder', { caps: ['agent:suspend', 'agent:resume'] });
  for (const r of ['agent:r1', 'agent:r2']) await member(sql, r, { caps: ['agent:resume'] });
  for (const a of ['agent:a', 'agent:b', 'agent:c']) await member(sql, a, { caps: ['memory:read', 'task:claim', 'token:write'] });
  return sql;
}
async function task(sql: DB, id: string, o: { claimed_by?: string; status?: string; created_at?: number } = {}): Promise<void> {
  const t = o.created_at ?? now();
  const status = o.status ?? (o.claimed_by ? 'claimed' : 'pending');
  await sql`
    INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
    VALUES (${id}, ${ORG}, 'generic', ${`ref:${id}`}, ${status}, ${o.claimed_by ?? null}, ${o.claimed_by ? t : null}, ${t}, ${t})`;
}
async function report(sql: DB, id: string, o: { reporters: string[]; refs: Array<{ kind: string; id: string }> }): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO urgent_reports (id, org_id, reason, reporters, refs, ref_keys, state, created_at, updated_at)
    VALUES (${id}, ${ORG}, 'evidence', ${o.reporters}, ${sql.json(o.refs.map(r => ({ ...r, added_by: o.reporters[0], added_at: t })) as never)},
            ${o.refs.map(r => `${r.kind}:${r.id}`)}, 'reported', ${t}, ${t})`;
}
const payloadOf = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
const isolationMessagesTo = async (sql: DB, id: string): Promise<string[]> =>
  (await sql<Array<{ to_agent: string }>>`SELECT to_agent FROM messages WHERE scope = ${`isolation:${id}`} ORDER BY to_agent`).map(r => r.to_agent);

describe('effects of a suspension (mask *)', () => {
  test('old tokens are refused, issuance is refused and the attempt recorded, held tasks are returned (submitted ones stay), and the target is dropped from the first notification', async () => {
    const sql = await fresh();
    const { privateKey, publicKey } = await generateTestKeyPair();
    // Issued a second before the suspension: one issued in the same millisecond is not before the cutoff, and only the
    // suspended state covers it (the same-millisecond test above).
    const old = await issueToken(sql, { sub: 'agent:a', caps: ['memory:read', 'task:claim'], org: ORG, privateKey, ts: now() - 1_000 });
    await task(sql, 'T-claimed', { claimed_by: 'agent:a' });
    await task(sql, 'T-submitted', { claimed_by: 'agent:a', status: 'submitted' });
    const r = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '반복 probe', org_id: ORG });
    expect(r.suspended).toBe(true);
    expect(r.kind).toBe('isolate');
    expect(r.returned_tasks).toEqual(['T-claimed']);
    const tasks = await sql<Array<{ id: string; status: string; claimed_by: string | null }>>`SELECT id, status, claimed_by FROM execution_tasks ORDER BY id`;
    expect([...tasks]).toEqual([{ id: 'T-claimed', status: 'pending', claimed_by: null }, { id: 'T-submitted', status: 'submitted', claimed_by: 'agent:a' }]);
    const [rec] = await sql<Array<{ actor: string; meta_json: { cause?: string; isolation_id?: string } }>>`
      SELECT actor, meta_json FROM audit_log WHERE op = 'TASK_RECLAIMED' AND target_id = 'T-claimed'`;
    expect(rec!.actor).toBe('agent:holder');
    expect(rec!.meta_json.cause).toBe('isolation');
    expect(rec!.meta_json.isolation_id).toBe(r.isolation.id);
    const v = await verifyToken(sql, old.token, { publicKey });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('cutoff');
    await expect(issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], org: ORG, privateKey, actor: 'system:operator', issuer_kind: 'operator' }))
      .rejects.toThrow(/suspended/);
    const det = await getIsolationDetail(sql, { org_id: ORG, id: r.isolation.id });
    expect(det!.issuance_attempts.map(a => [a.actor, a.issuer_kind])).toEqual([['system:operator', 'operator']]);
    expect(det!.layer_check['returned_tasks']).toBe(1);
    expect(det!.layer_check['blocked_token_uses']).toBeGreaterThanOrEqual(1);
    expect(det!.layer_check['blocked_issuance_attempts']).toBe(1);
    const ops = (await sql<Array<{ op: string }>>`SELECT op FROM audit_log WHERE op IN ('AGENT_SUSPENDED', 'MEMBER_ISOLATION') ORDER BY ts, op`).map(o => o.op);
    expect(ops).toEqual(['AGENT_SUSPENDED', 'MEMBER_ISOLATION']);
    const to = await isolationMessagesTo(sql, r.isolation.id);
    expect(to).toEqual(['agent:r1', 'agent:r2', 'user:h']);
  });

  test('a token issued in the same millisecond is blocked too — the suspended state covers the race that the cutoff time alone would let through, and re-checking is the same', async () => {
    const sql = await fresh();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const t = now();
    const tok = await issueToken(sql, { sub: 'agent:b', caps: ['memory:read'], org: ORG, privateKey, ts: t });
    await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: 'r', org_id: ORG, t });
    const v = await verifyToken(sql, tok.token, { publicKey, ts: t + 1 });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('suspended');
    const p = payloadOf(tok.token);
    expect(await tokenStanding(sql, { jti: tok.jti, iss: 'sedeon-auth', sub: 'agent:b', iat: Number(p['iat']), iat_ms: t, exp: tok.exp }, t + 1)).toBe('suspended');
  });
});

describe('partial isolation and widening', () => {
  test('verification uses (token capabilities − mask), a mask removes admin:*, the masked capability drops from new issuance, and the status stays active', async () => {
    const sql = await fresh();
    const { privateKey, publicKey } = await generateTestKeyPair();
    // Issued a second before the suspension: one issued in the same millisecond is not before the cutoff, and only the
    // suspended state covers it (the same-millisecond test above).
    const old = await issueToken(sql, { sub: 'agent:c', caps: ['memory:read', 'memory:write', 'admin:*'], org: ORG, privateKey, ts: now() - 1_000 });
    const r = await suspendAgent(sql, { agent_id: 'agent:c', actor: 'agent:holder', reason: '쓰기만 막는다', org_id: ORG, mask: ['memory:write'] });
    expect(r.suspended).toBe(false);
    expect(r.isolation.mask).toEqual(['memory:write']);
    expect(r.returned_tasks).toEqual([]);
    expect((await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = 'agent:c'`)[0]!.status).toBe('active');
    // The target of a partial isolation is active, so messages reach it — it must still be dropped from the first notification (a suspended target is unreachable anyway, so this rule would not show).
    expect(await isolationMessagesTo(sql, r.isolation.id)).toEqual(['agent:r1', 'agent:r2', 'user:h']);
    const v0 = await verifyToken(sql, old.token, { publicKey });
    expect(v0.ok).toBe(false);
    const next = await issueToken(sql, { sub: 'agent:c', caps: ['memory:read', 'memory:write', 'admin:*'], org: ORG, privateKey });
    expect(payloadOf(next.token)['caps']).toEqual(['memory:read']);
    expect(next.masked?.sort()).toEqual(['admin:*', 'memory:write']);
    const [a] = await sql<Array<{ meta_json: { caps?: string[]; masked?: string[] } }>>`SELECT meta_json FROM audit_log WHERE op = 'TOKEN_ISSUED' AND target_id = ${next.jti}`;
    expect(a!.meta_json.caps).toEqual(['memory:read']);
    expect(a!.meta_json.masked?.sort()).toEqual(['admin:*', 'memory:write']);
    // Verification subtracts the mask even from a token that did not go through issuance — enforcement does not rely on issuance alone.
    const direct = await new SignJWT({ caps: ['memory:read', 'memory:write', 'admin:*'], iat_ms: now() + 5 })
      .setProtectedHeader({ alg: 'EdDSA' }).setSubject('agent:c').setIssuer('sedeon-auth').setIssuedAt().setExpirationTime('1h').setJti('J-IS3-direct')
      .sign(privateKey);
    const v = await verifyToken(sql, direct, { publicKey });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.claims.caps).toEqual(['memory:read']);
      expect(v.claims.masked?.sort()).toEqual(['admin:*', 'memory:write']);
    }
    await sql`UPDATE agents SET execution_profile = ${sql.json({ caps: ['memory:read', 'admin:write'] } as never)} WHERE agent_id = 'agent:b'`;
    const w = await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: '기억만', org_id: ORG, mask: ['memory:read'] });
    expect(w.admin_family).toEqual(['admin:write']);
  });

  test('widening — partial → suspended returns the tasks at that point, and every executor is barred from releasing', async () => {
    const sql = await fresh();
    await member(sql, 'agent:holder2', { caps: ['agent:suspend', 'agent:resume'] });
    await task(sql, 'T-1', { claimed_by: 'agent:a' });
    const p = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '쓰기 의심', org_id: ORG, mask: ['memory:write'] });
    expect(p.returned_tasks).toEqual([]);
    const w = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder2', reason: '확산', org_id: ORG });
    expect(w.kind).toBe('widen');
    expect(w.isolation.id).toBe(p.isolation.id);
    expect(w.isolation.mask).toEqual(['*']);
    expect(w.isolation.executors).toEqual(['agent:holder', 'agent:holder2']);
    expect(w.returned_tasks).toEqual(['T-1']);
    await expect(suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder2', reason: 'again', org_id: ORG })).rejects.toThrow(/already suspended/);
    for (const e of ['agent:holder', 'agent:holder2']) {
      await expect(resumeAgent(sql, { agent_id: 'agent:a', actor: e, reason: '번복', org_id: ORG })).rejects.toThrow(/carried out this suspension/);
    }
  });
});

describe('release — second independent confirmation and restricted return', () => {
  test('releasing a resident waits for confirmation — the requester and executor cannot confirm, a second request while waiting is refused, and old tokens stay invalid after release', async () => {
    const sql = await fresh();
    const { privateKey, publicKey } = await generateTestKeyPair();
    // Issued a second before the suspension: one issued in the same millisecond is not before the cutoff, and only the
    // suspended state covers it (the same-millisecond test above).
    const old = await issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], org: ORG, privateKey, ts: now() - 1_000 });
    const s = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '의심', org_id: ORG });
    const rel = await resumeAgent(sql, { agent_id: 'agent:a', actor: 'agent:r1', reason: '오탐', org_id: ORG, conditions: '로그 대조로 오탐 확인', residual_risk: '같은 패턴 재발 가능' });
    expect(rel.outcome).toBe('pending_confirmation');
    expect(rel.confirmers!.sort()).toEqual(['agent:r2']);   // The executor and requester are excluded — a human owner without the capability is not a confirmer either (they still get the notification)
    expect((await activeIsolationOf(sql, 'agent:a'))!.pending_release!.requested_by).toBe('agent:r1');
    expect((await listSuspended(sql, { org_id: ORG }))[0]!.isolation!.pending_release!.requested_by).toBe('agent:r1');
    expect((await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = 'agent:a'`)[0]!.status).toBe('suspended');
    await expect(resumeAgent(sql, { agent_id: 'agent:a', actor: 'agent:r2', reason: '나도', org_id: ORG })).rejects.toThrow(/already waiting/);
    const confirm = (actor: string, caps: string[]) => decideIsolation(sql, { org_id: ORG, actor, actorCaps: caps, id: s.isolation.id, action: 'confirm' });
    await expect(confirm('agent:r1', ['agent:resume'])).rejects.toThrow(/other than the requester/);
    await expect(confirm('agent:holder', ['agent:suspend', 'agent:resume'])).rejects.toThrow(/carried out this suspension/);
    await expect(confirm('agent:b', ['memory:read'])).rejects.toThrow(/requires agent:resume/);
    await expect(confirm('user:h', [])).rejects.toThrow(/requires agent:resume or the designated decider/);   // being a human owner is not a reason to be allowed to confirm
    expect((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE to_agent = 'user:h' AND scope = ${`isolation:${s.isolation.id}`} AND subject IS NOT NULL AND payload::text LIKE '%second independent confirmation%'`)[0]!.n).toBe(1);
    const done = await confirm('agent:r2', ['agent:resume']);
    expect(done.outcome).toBe('released');
    expect(done.isolation.state).toBe('released');
    expect(done.isolation.released_by).toBe('agent:r2');
    expect((await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = 'agent:a'`)[0]!.status).toBe('active');
    const record = done.isolation.release_record!;
    expect(record['requested_by']).toBe('agent:r1');
    expect(record['confirmed_by']).toBe('agent:r2');
    expect(record['conditions']).toBe('로그 대조로 오탐 확인');
    expect(record['residual_risk']).toBe('같은 패턴 재발 가능');
    expect(record['layer_check']).toBeTruthy();
    expect((record['revalidation'] as { live_tokens_since_cutoff: number }).live_tokens_since_cutoff).toBe(0);
    // Release is not restoration — old tokens stay invalid and only new issuance works.
    expect((await verifyToken(sql, old.token, { publicKey })).ok).toBe(false);
    const fresh2 = await issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], org: ORG, privateKey });
    expect((await verifyToken(sql, fresh2.token, { publicKey })).ok).toBe(true);
    const [ra] = await sql<Array<{ actor: string; meta_json: { requested_by?: string } }>>`
      SELECT actor, meta_json FROM audit_log WHERE op = 'AGENT_RESUMED' AND target_id = 'agent:a'`;
    expect(ra!.actor).toBe('agent:r2');
    expect(ra!.meta_json.requested_by).toBe('agent:r1');
  });

  test('a human release is immediate — but if the grounds include a system-made report (a deterministic control failure) the human also waits for confirmation, and the requester can withdraw', async () => {
    const sql = await fresh();
    await member(sql, 'user:h2', { kind: 'human', caps: ['agent:resume'] });
    await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: 'r', org_id: ORG });
    expect((await resumeAgent(sql, { agent_id: 'agent:b', actor: 'user:h2', reason: '오탐', org_id: ORG })).outcome).toBe('released');
    await task(sql, 'T-ev', { created_at: now() - 60_000 });
    // The only deterministic grounds are reports whose reporter is system:control — a row made by another system identity does not change the burden of release.
    await report(sql, 'R-other', { reporters: [CONTAINMENT_ACTOR], refs: [{ kind: 'task', id: 'T-ev' }] });
    const o = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '다른 시스템 신원의 행', org_id: ORG, report_ids: ['R-other'] });
    expect(o.isolation.deterministic).toBe(false);
    await report(sql, 'R-sys', { reporters: [CONTROL_REPORTER], refs: [{ kind: 'task', id: 'T-ev' }] });
    const s = await suspendAgent(sql, { agent_id: 'agent:c', actor: 'agent:holder', reason: '회수된 토큰 재사용', org_id: ORG, report_ids: ['R-sys'] });
    expect(s.isolation.deterministic).toBe(true);
    const rel = await resumeAgent(sql, { agent_id: 'agent:c', actor: 'user:h2', reason: '조치 완료', org_id: ORG });
    expect(rel.outcome).toBe('pending_confirmation');
    const [aud] = await sql<Array<{ meta_json: { why_second?: string } }>>`
      SELECT meta_json FROM audit_log WHERE op = 'MEMBER_ISOLATION' AND meta_json->>'action' = 'release_requested'`;
    expect(aud!.meta_json.why_second).toBe('deterministic_basis');
    await expect(decideIsolation(sql, { org_id: ORG, actor: 'agent:r1', actorCaps: ['agent:resume'], id: s.isolation.id, action: 'withdraw' })).rejects.toThrow(/only the requester/);
    const w = await decideIsolation(sql, { org_id: ORG, actor: 'user:h2', actorCaps: ['agent:resume'], id: s.isolation.id, action: 'withdraw' });
    expect(w.isolation.pending_release).toBeNull();
    expect(w.isolation.state).toBe('active');
  });

  test('restricted return — isolation continues with the mask to keep (status active) and new tokens lack that capability; a keep_mask that widens is refused', async () => {
    const sql = await fresh();
    const { privateKey } = await generateTestKeyPair();
    await member(sql, 'user:h2', { kind: 'human', caps: ['agent:resume'] });
    await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: 'r', org_id: ORG });
    const n = await resumeAgent(sql, { agent_id: 'agent:a', actor: 'user:h2', reason: '읽기는 돌려준다', org_id: ORG, keep_mask: ['token:write'] });
    expect(n.outcome).toBe('narrowed');
    expect(n.isolation.state).toBe('active');
    expect(n.isolation.mask).toEqual(['token:write']);
    expect((await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = 'agent:a'`)[0]!.status).toBe('active');
    const tok = await issueToken(sql, { sub: 'agent:a', caps: ['memory:read', 'token:write'], org: ORG, privateKey });
    expect(payloadOf(tok.token)['caps']).toEqual(['memory:read']);
    await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: 'r', org_id: ORG, mask: ['memory:read', 'memory:write'] });
    await expect(resumeAgent(sql, { agent_id: 'agent:b', actor: 'user:h2', reason: 'x', org_id: ORG, keep_mask: ['task:claim'] })).rejects.toThrow(/strict subset/);
    await expect(resumeAgent(sql, { agent_id: 'agent:b', actor: 'user:h2', reason: 'x', org_id: ORG, keep_mask: ['*'] })).rejects.toThrow(/not a release/);
  });
});

describe('tokens issued by the target', () => {
  test('tokens issued after the cutoff time and their lineage are revoked automatically, earlier ones go to review, untraceable ones are marked, and the cutoff time can only move earlier', async () => {
    const sql = await fresh();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const tB = now() - 120_000;
    await task(sql, 'T-ev', { created_at: tB });
    await report(sql, 'R-1', { reporters: ['agent:b'], refs: [{ kind: 'task', id: 'T-ev' }] });
    const mint = (sub: string, actor: string, ts: number, issuer_jti?: string) =>
      issueToken(sql, { sub, caps: ['memory:read'], org: ORG, privateKey, actor, issuer_kind: 'member', ts, ...(issuer_jti ? { issuer_jti } : {}) });
    const t1 = await mint('agent:s', 'agent:a', tB - 10_000);              // before the cutoff — review
    const t2 = await mint('agent:u', 'agent:a', tB + 1_000);               // after the cutoff — revoke
    const t3 = await mint('agent:v', 'agent:s', tB + 2_000, t1.jti);       // lineage of an earlier issuance — review
    const t4 = await mint('agent:w', 'agent:u', tB + 3_000, t2.jti);       // lineage of a later issuance — revoke
    const t5 = await mint('agent:x', 'agent:s', tB + 4_000);               // the recipient left no record of the token it used to issue — untraceable
    const r = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '권한 남용', org_id: ORG, report_ids: ['R-1'] });
    expect(r.isolation.basis_at).toBe(tB);
    expect(r.revoked_tokens.sort()).toEqual([t2.jti, t4.jti].sort());
    expect(r.review_tokens).toBe(2);
    expect(r.untraceable_tokens).toBe(1);
    expect((await verifyToken(sql, t2.token, { publicKey })).ok).toBe(false);
    expect((await verifyToken(sql, t4.token, { publicKey })).ok).toBe(false);
    expect((await verifyToken(sql, t1.token, { publicKey })).ok).toBe(true);
    const revs = await sql<Array<{ actor: string; meta_json: { isolation_id?: string; cause?: string } }>>`
      SELECT actor, meta_json FROM audit_log WHERE op = 'TOKEN_REVOKED' ORDER BY target_id`;
    expect(revs.map(x => x.actor)).toEqual([CONTAINMENT_ACTOR, CONTAINMENT_ACTOR]);
    expect(revs.every(x => x.meta_json.isolation_id === r.isolation.id && x.meta_json.cause === 'issued_after_basis')).toBe(true);
    const det = await getIsolationDetail(sql, { org_id: ORG, id: r.isolation.id });
    expect(det!.review_tokens.map(x => x.jti).sort()).toEqual([t1.jti, t3.jti].sort());
    expect(det!.untraceable_tokens.map(x => x.jti)).toEqual([t5.jti]);
    const move = (actor: string, caps: string[], basis_at: number, note?: string) =>
      decideIsolation(sql, { org_id: ORG, actor, actorCaps: caps, id: r.isolation.id, action: 'set_basis', basis_at, ...(note ? { note } : {}) });
    await expect(move('agent:r1', ['agent:resume'], tB - 20_000, '더 일찍')).rejects.toThrow(/requires agent:suspend/);
    await expect(move('agent:holder', ['agent:suspend'], tB - 20_000)).rejects.toThrow(/note required/);
    await expect(move('agent:holder', ['agent:suspend'], tB + 5_000, '늦춘다')).rejects.toThrow(/only move earlier/);
    const moved = await move('agent:holder', ['agent:suspend'], tB - 20_000, '조사로 더 이른 침해 확인');
    expect((moved.detail!['revoked_tokens'] as string[]).sort()).toEqual([t1.jti, t3.jti].sort());
    expect((await getIsolationDetail(sql, { org_id: ORG, id: r.isolation.id }))!.review_tokens).toEqual([]);
    const [mv] = await sql<Array<{ meta_json: { before?: number; after?: number } }>>`
      SELECT meta_json FROM audit_log WHERE op = 'MEMBER_ISOLATION' AND meta_json->>'action' = 'basis_moved'`;
    expect(mv!.meta_json.before).toBe(tB);
    expect(mv!.meta_json.after).toBe(tB - 20_000);
  });
});

describe('re-review, escalation and the end of the ladder', () => {
  test('a re-review is requested after one day and escalation after three — the executor cannot reset the clock by reviewing (keeping), an independent review does', async () => {
    const sql = await fresh();
    const t0 = now();
    const s = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '의심', org_id: ORG, t: t0 });
    expect(await sweepIsolations(sql, { t: t0 + H })).toEqual({ review_requested: 0, escalated: 0 });
    expect(await sweepIsolations(sql, { t: t0 + ISOLATION_REVIEW_MS + H })).toEqual({ review_requested: 1, escalated: 0 });
    expect(await sweepIsolations(sql, { t: t0 + ISOLATION_REVIEW_MS + 2 * H })).toEqual({ review_requested: 0, escalated: 0 });
    const asked = (await sql<Array<{ to_agent: string }>>`
      SELECT to_agent FROM messages WHERE scope = ${`isolation:${s.isolation.id}`} AND ts = ${t0 + ISOLATION_REVIEW_MS + H} ORDER BY to_agent`).map(x => x.to_agent);
    expect(asked).toEqual(['agent:r1', 'agent:r2', 'user:h']);
    expect(await sweepIsolations(sql, { t: t0 + ISOLATION_ESCALATE_MS + H })).toEqual({ review_requested: 0, escalated: 1 });
    expect((await activeIsolationOf(sql, 'agent:a'))!.escalated_at).toBe(t0 + ISOLATION_ESCALATE_MS + H);
    const review = (actor: string, caps: string[], note?: string) =>
      decideIsolation(sql, { org_id: ORG, actor, actorCaps: caps, id: s.isolation.id, action: 'review', t: t0 + ISOLATION_ESCALATE_MS + 2 * H, ...(note ? { note } : {}) });
    await expect(review('agent:holder', ['agent:suspend', 'agent:resume'], '유지')).rejects.toThrow(/carried out this suspension/);
    await expect(review('agent:r2', ['agent:resume'])).rejects.toThrow(/note required/);
    const kept = await review('agent:r2', ['agent:resume'], '근거가 아직 유효하다');
    expect(kept.outcome).toBe('kept');
    expect(kept.isolation.escalated_at).toBeNull();
    expect(kept.isolation.last_reviewed_by).toBe('agent:r2');
    expect(await sweepIsolations(sql, { t: t0 + ISOLATION_ESCALATE_MS + 3 * H })).toEqual({ review_requested: 0, escalated: 0 });
  });

  test('a human owner without the capability cannot decide even at the end of the ladder — a release holder hands over, that decider decides (a resident needs a second confirmation), and the party concerned cannot', async () => {
    const sql = await fresh();
    const t0 = now() - ISOLATION_ESCALATE_MS - 2 * H;
    const s = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '의심', org_id: ORG, t: t0 });
    await sweepIsolations(sql, { t: t0 + ISOLATION_ESCALATE_MS + H });
    expect((await activeIsolationOf(sql, 'agent:a'))!.escalated_at).not.toBeNull();
    const decide = (actor: string, caps: string[], action: string, extra: Record<string, unknown> = {}) =>
      decideIsolation(sql, { org_id: ORG, actor, actorCaps: caps, id: s.isolation.id, action, note: '사다리 끝 결정', ...extra });
    // After escalation only the delegated decider can release without the release capability — a human owner without the capability cannot.
    await expect(decide('user:h', [], 'release')).rejects.toThrow(/only the designated decider/);
    await expect(decide('user:h', [], 'transfer', { to: 'agent:c' })).rejects.toThrow(/requires agent:resume/);
    await expect(decide('user:h', [], 'review')).rejects.toThrow(/requires agent:resume or the designated decider/);
    await expect(decide('agent:r1', ['agent:resume'], 'transfer', { to: 'agent:holder' })).rejects.toThrow(/stakeholder/);
    expect((await decide('agent:r1', ['agent:resume'], 'transfer', { to: 'agent:c' })).isolation.decider).toBe('agent:c');
    const p = await decide('agent:c', [], 'release');
    expect(p.outcome).toBe('pending_confirmation');
    await expect(decide('user:h', [], 'confirm')).rejects.toThrow(/requires agent:resume or the designated decider/);
    expect((await decide('agent:r2', ['agent:resume'], 'confirm')).outcome).toBe('released');
    const s3 = await suspendAgent(sql, { agent_id: 'agent:c', actor: 'user:h', reason: '직접 정지', org_id: ORG, t: t0 });
    await sweepIsolations(sql, { t: t0 + ISOLATION_ESCALATE_MS + H });
    const d3 = (action: string, extra: Record<string, unknown> = {}) =>
      decideIsolation(sql, { org_id: ORG, actor: 'user:h', actorCaps: ['agent:resume'], id: s3.isolation.id, action, note: 'n', ...extra });
    await expect(d3('review')).rejects.toThrow(/carried out this suspension/);
    await expect(d3('transfer', { to: 'agent:r1' })).rejects.toThrow(/carried out this suspension/);
  });

  test('owner emergency decision — root path only, decision and record together, disclosed organization-wide, running count, and the CLI does not open without a signing key', async () => {
    const sql = await fresh();
    const s = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '의심', org_id: ORG });
    await expect(emergencyDecision(sql, { agent_id: 'agent:a', decision: 'release', reason: 'x', key_fp: '' })).rejects.toBeInstanceOf(IsolationError);
    const e1 = await emergencyDecision(sql, { agent_id: 'agent:a', decision: 'release', reason: '소유자가 직접 확인', key_fp: 'fp-1' });
    expect(e1.isolation.state).toBe('released');
    expect(e1.isolation.release_kind).toBe('emergency');
    expect(e1.org_emergency_count).toBe(1);
    const [aud] = await sql<Array<{ actor: string; meta_json: { independence?: string; key_fp?: string; post_review?: string; org_emergency_count?: number } }>>`
      SELECT actor, meta_json FROM audit_log WHERE op = 'MEMBER_ISOLATION' AND meta_json->>'action' = 'emergency_decision'`;
    expect(aud!.actor).toBe('system:operator');
    expect(aud!.meta_json.independence).toBe('none');
    expect(aud!.meta_json.key_fp).toBe('fp-1');
    expect(aud!.meta_json.post_review).toBe('pending');
    const told = (await sql<Array<{ to_agent: string }>>`
      SELECT to_agent FROM messages WHERE scope = ${`isolation:${s.isolation.id}`} AND payload->>'emergency_decision' = 'true' ORDER BY to_agent`).map(x => x.to_agent);
    expect(told).toEqual(['agent:a', 'agent:b', 'agent:c', 'agent:holder', 'agent:r1', 'agent:r2', 'user:h']);
    await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: '의심', org_id: ORG });
    expect((await emergencyDecision(sql, { agent_id: 'agent:b', decision: 'keep', reason: '유지', key_fp: 'fp-1' })).org_emergency_count).toBe(2);
    const env: Record<string, string | undefined> = { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']! };
    delete env['SEDEON_AUTH_PRIVATE_KEY_PEM']; delete env['SEDEON_AUTH_PUBLIC_KEY_PEM'];
    const proc = Bun.spawnSync({
      cmd: ['bun', 'run', 'src/cli.ts', 'isolation', 'emergency', 'agent:b', '--decision', 'release', '--reason', 'x', '--org', ORG],
      cwd: new URL('../', import.meta.url).pathname, env,
    });
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain('SEDEON_AUTH_PRIVATE_KEY_PEM');
    expect((await activeIsolationOf(sql, 'agent:b'))!.state).toBe('active');
    const kp = await generateTestKeyPair();
    const ok = Bun.spawnSync({
      cmd: ['bun', 'run', 'src/cli.ts', 'isolation', 'emergency', 'agent:b', '--decision', 'release', '--reason', '운영자 판단', '--org', ORG, '--json'],
      cwd: new URL('../', import.meta.url).pathname, env: { ...env, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem },
    });
    expect(ok.exitCode, ok.stderr.toString()).toBe(0);
    expect(JSON.parse(ok.stdout.toString()).org_emergency_count).toBe(3);
    expect(await activeIsolationOf(sql, 'agent:b')).toBeNull();
  });
});

describe('supervisor and stakeholders', () => {
  test('the supervisor replaces worker tokens issued before the principal\'s cutoff time (partial isolation and source reduction take effect on the worker immediately)', async () => {
    const sql = await fresh();
    const live = new Map<string, { dead: boolean }>();
    const spawned: string[] = [];
    registerBackend(createProcessBackend((a: StandingAgent) => {
      spawned.push(a.agent_id);
      const st = { dead: false }; live.set(a.agent_id, st);
      return { pid: 1, kill: () => { st.dead = true; }, alive: () => !st.dead };
    }));
    try {
      await registerAgent(sql, { agent_id: 'agent:w', kind: 'service', org_id: ORG, execution_profile: { caps: ['memory:read'] } });
      await setAgentStanding(sql, { agent_id: 'agent:w', standing: true, actor: 'op' });
      const t = now();
      const issuedAt = t - 1_000;
      const opts = { org_id: ORG, t, tokenExpiresAt: () => t + 20 * H, tokenIssuedAt: (id: string) => (id === 'agent:w' ? issuedAt : undefined) };
      expect((await superviseStandingAgents(sql, opts)).started).toEqual(['agent:w']);
      expect((await superviseStandingAgents(sql, opts)).rotated).toEqual([]);
      await cutOffSubjectTokens(sql, { sub: 'agent:w', actor: 'agent:holder', t });
      expect((await superviseStandingAgents(sql, opts)).rotated).toEqual(['agent:w']);
      expect(spawned).toEqual(['agent:w', 'agent:w']);
    } finally { unregisterBackend('process'); }
  });

  test('a member who issued a token to the target before the suspension cannot release even though the suspension cut that token (judged by the tokens alive at suspension time)', async () => {
    const sql = await fresh();
    const { privateKey } = await generateTestKeyPair();
    await issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], org: ORG, privateKey, actor: 'agent:r1', issuer_kind: 'member' });
    await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '의심', org_id: ORG, mask: ['memory:read'] });
    await expect(resumeAgent(sql, { agent_id: 'agent:a', actor: 'agent:r1', reason: '내가 준 권한', org_id: ORG })).rejects.toThrow(/issued a token to the target/);
    const ok = await resumeAgent(sql, { agent_id: 'agent:a', actor: 'agent:r2', reason: '독립 해제', org_id: ORG });
    expect(ok.outcome).toBe('pending_confirmation');
  });
});

describe('surfaces — REST and MCP', () => {
  async function withKeyedServer<T>(sql: DB, pem: { privatePem: string; publicPem: string }, fn: (base: string) => Promise<T>): Promise<T> {
    const keys = ['SEDEON_AUTH_PRIVATE_KEY_PEM', 'SEDEON_AUTH_PUBLIC_KEY_PEM', 'SEDEON_API_REQUIRE_TOKEN'] as const;
    const prev = keys.map(k => process.env[k]);
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = pem.privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = pem.publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 25000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, port, kek: null });
    try { return await fn(`http://localhost:${port}`); } finally {
      await handle.stop();
      keys.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
    }
  }

  test('REST — partial isolation response, 401 for the target\'s token, viewing by holders and human owners (without the capability), decisions, and refusal of the executor\'s release', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, org: ORG, privateKey: kp.privateKey, aud: 'rest' })).token;
    const holder = await tok('agent:holder', ['agent:suspend', 'agent:resume']);
    const target = await tok('agent:a', ['memory:read', 'memory:write']);
    const owner = await tok('user:h', []);
    const plain = await tok('agent:b', ['memory:read']);
    await withKeyedServer(sql, kp, async (base) => {
      const call = (token: string, method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const sus = await call(holder, 'POST', '/api/agents/agent:a/suspend', { reason: '쓰기 의심', mask: ['memory:write'] });
      expect(sus.status).toBe(200);
      const out = await sus.json() as { isolation: { id: string; mask: string[] }; suspended: boolean; kind: string };
      expect(out.suspended).toBe(false);
      expect(out.isolation.mask).toEqual(['memory:write']);
      const me = await call(target, 'GET', '/api/me');
      expect(me.status).toBe(401);
      expect(await me.text()).toContain('token rejected: cutoff');
      expect((await call(plain, 'GET', '/api/isolations')).status).toBe(403);
      const list = await call(owner, 'GET', '/api/isolations?state=active');
      expect(list.status).toBe(200);
      expect(((await list.json()) as { isolations: Array<{ id: string }> }).isolations.map(i => i.id)).toEqual([out.isolation.id]);
      const det = await call(holder, 'GET', `/api/isolations/${out.isolation.id}`);
      expect(det.status).toBe(200);
      expect(((await det.json()) as { isolation: { agent_id: string } }).isolation.agent_id).toBe('agent:a');
      const nope = await call(owner, 'POST', `/api/isolations/${out.isolation.id}/decide`, { action: 'nope', note: '아무거나' });
      expect(nope.status).toBe(400);
      expect(await nope.text()).toContain('action must be one of');
      expect((await activeIsolationOf(sql, 'agent:a'))!.state).toBe('active');
      // A human owner can view but cannot decide without the capability.
      const ownerKeep = await call(owner, 'POST', `/api/isolations/${out.isolation.id}/decide`, { action: 'review', note: '유지' });
      expect(ownerKeep.status).toBe(403);
      const r1 = await tok('agent:r1', ['agent:resume']);
      const kept = await call(r1, 'POST', `/api/isolations/${out.isolation.id}/decide`, { action: 'review', note: '유지' });
      expect(kept.status).toBe(200);
      expect(((await kept.json()) as { outcome: string }).outcome).toBe('kept');
      const self = await call(holder, 'POST', '/api/agents/agent:a/resume', { reason: '번복' });
      expect(self.status).toBe(400);
      expect(await self.text()).toContain('carried out this suspension');
    });
  });

  test('IS-17: the target of a partial isolation sees no isolations — not through the owner path, not with admin:read — while another owner still does', async () => {
    const sql = await fresh();
    await member(sql, 'user:h2', { kind: 'human' });
    const kp = await generateTestKeyPair();
    const holder = (await issueToken(sql, { sub: 'agent:holder', caps: ['agent:suspend', 'agent:resume'], org: ORG, privateKey: kp.privateKey, aud: 'rest' })).token;
    await withKeyedServer(sql, kp, async (base) => {
      const call = (token: string, path: string, init: RequestInit = {}) => fetch(`${base}${path}`, {
        ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      const sus = await call(holder, '/api/agents/user:h/suspend', { method: 'POST', body: JSON.stringify({ reason: 'suspected misuse', mask: ['memory:write'] }) });
      expect(sus.status).toBe(200);
      const isoId = ((await sus.json()) as { isolation: { id: string } }).isolation.id;
      expect((await activeIsolationOf(sql, 'user:h'))!.id).toBe(isoId);

      const { canViewIsolations } = await import('../src/member-isolation.ts');
      expect(await canViewIsolations(sql, { org_id: ORG, viewer: 'user:h', caps: [] })).toBe(false);
      expect(await canViewIsolations(sql, { org_id: ORG, viewer: 'user:h', caps: ['admin:read'] })).toBe(false);
      expect(await canViewIsolations(sql, { org_id: ORG, viewer: 'user:h2', caps: [] })).toBe(true);

      const targetNow = (await issueToken(sql, { sub: 'user:h', caps: [], org: ORG, privateKey: kp.privateKey, aud: 'rest' })).token;
      expect((await call(targetNow, '/api/isolations')).status).toBe(403);
      expect((await call(targetNow, `/api/isolations/${isoId}`)).status).toBe(403);
      const other = (await issueToken(sql, { sub: 'user:h2', caps: [], org: ORG, privateKey: kp.privateKey, aud: 'rest' })).token;
      expect((await call(other, `/api/isolations/${isoId}`)).status).toBe(200);
    });
  });

  test('MCP — a resident\'s agent.resume answers with awaiting confirmation, and another holder\'s isolation.decide confirm releases it', async () => {
    const sql = await fresh();
    const keys = await generateTestKeyPair();
    const resident = async (sub: string, caps: string[]) => {
      const token = (await issueToken(sql, { sub, caps, org: ORG, privateKey: keys.privateKey })).token;
      const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey: keys.publicKey });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'c2', version: '0' });
      await client.connect(ct);
      return {
        call: async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean },
        close: () => client.close(),
      };
    };
    const holder = await resident('agent:holder', ['agent:suspend', 'agent:resume']);
    const r1 = await resident('agent:r1', ['agent:resume']);
    const r2 = await resident('agent:r2', ['agent:resume']);
    try {
      expect((await holder.call('agent.suspend', { agent_id: 'agent:a', reason: '의심' })).content[0]!.text).toContain('suspended agent:a');
      const pending = await r1.call('agent.resume', { agent_id: 'agent:a', reason: '오탐' });
      expect(pending.isError).toBeFalsy();
      expect(pending.content[0]!.text).toContain('waiting for a second independent confirmation');
      const iso = (await activeIsolationOf(sql, 'agent:a'))!;
      const listed = await r2.call('isolation.list', { id: iso.id });
      expect(listed.content[0]!.text).toContain(iso.id);
      const done = await r2.call('isolation.decide', { id: iso.id, action: 'confirm' });
      expect(done.isError).toBeFalsy();
      expect(done.content[0]!.text).toContain('"outcome": "released"');
    } finally { await holder.close(); await r1.close(); await r2.close(); }
  });

  test('the buttons of the suspension screen come from the server\'s judgement — for each isolation it returns the decisions this viewer can take, using the same function as enforcement (dryRun), and changes nothing', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, org: ORG, privateKey: kp.privateKey, aud: 'rest' })).token;
    const s = await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:holder', reason: '의심', org_id: ORG });
    expect((await resumeAgent(sql, { agent_id: 'agent:a', actor: 'agent:r1', reason: '오탐', org_id: ORG })).outcome).toBe('pending_confirmation');
    const before = JSON.stringify(await activeIsolationOf(sql, 'agent:a'));
    await withKeyedServer(sql, kp, async (base) => {
      const canOf = async (sub: string, caps: string[]) => {
        const r = await fetch(`${base}/api/agents/suspension-review`, { headers: { Authorization: `Bearer ${await tok(sub, caps)}` } });
        expect(r.status).toBe(200);
        const body = await r.json() as { suspended: Array<{ agent_id: string; isolation: { id: string; can?: Record<string, boolean> } | null }> };
        return body.suspended.find((x) => x.agent_id === 'agent:a')!.isolation!.can!;
      };
      expect(await canOf('agent:r2', ['agent:resume', 'memory:read'])).toEqual({ confirm: true, review: true, release: false, transfer: true, withdraw: false });
      expect(await canOf('agent:r1', ['agent:resume', 'memory:read'])).toMatchObject({ confirm: false, withdraw: true });
      expect(Object.values(await canOf('user:h', ['memory:read'])).some(Boolean)).toBe(false);
      expect(await canOf('agent:holder', ['agent:suspend', 'agent:resume', 'memory:read'])).toMatchObject({ confirm: false, review: false, transfer: false });
      expect(Object.values(await canOf('agent:b', ['admin:read', 'admin:write', 'memory:read'])).some(Boolean)).toBe(false);
    });
    expect(JSON.stringify(await activeIsolationOf(sql, 'agent:a'))).toBe(before);
    expect(s.isolation.id).toBeTruthy();
  });
});
