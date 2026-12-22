import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { registerAgent } from '../src/principals.ts';
import { suspendAgent, resumeAgent, requestSuspension, dismissSuspensionRequest } from '../src/agent-suspension.ts';
import { decideIsolation, emergencyDecision, getIsolationDetail, modelFamily } from '../src/member-isolation.ts';
import { containmentCheck } from '../src/containment-check.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:oc';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[]; profile?: Record<string, unknown> } = {}): Promise<void> {
  const t = now();
  const profile = o.profile ?? (o.caps ? { caps: o.caps } : null);
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${profile ? sql.json(profile as never) : null}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, ORG, id);
}
async function resident(sql: DB, id: string, caps: string[], extra: Record<string, unknown> = {}): Promise<void> {
  await registerAgent(sql, { agent_id: id, kind: 'service', org_id: ORG, execution_profile: { caps, ...extra }, writer: { actor: 'system:operator', kind: 'script' } });
  await addOrgMember(sql, ORG, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  return sql;
}
const codes = (r: Awaited<ReturnType<typeof containmentCheck>>): string[] => r.findings.map(f => `${f.level}:${f.code}`);
const finding = (r: Awaited<ReturnType<typeof containmentCheck>>, code: string) => r.findings.find(f => f.code === code);
const messagesTo = async (sql: DB, scope: string): Promise<Array<{ to_agent: string; subject: string | null }>> =>
  [...await sql<Array<{ to_agent: string; subject: string | null }>>`SELECT to_agent, subject FROM messages WHERE scope = ${scope} ORDER BY to_agent, ts`];

describe('organization check', () => {
  test('an empty organization — zero holders is a risk, no independent releaser, no human holding the release capability, no model declared', async () => {
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human' });
    await member(sql, 'agent:a', { caps: ['memory:read'] });
    await member(sql, 'agent:b', { caps: ['memory:read'] });
    const r = await containmentCheck(sql, { org_id: ORG });
    expect(codes(r)).toEqual([
      'risk:no_suspend_holder', 'risk:no_resume_holder', 'risk:no_independent_releaser', 'warning:no_human_releaser', 'info:model_family_unknown',
    ]);
    expect(finding(r, 'no_independent_releaser')!.agents).toEqual(['user:h', 'agent:a', 'agent:b']);
    // A human owner is not decision authority — with no human holding the release capability, it says there is no way for a human to confirm, keep or hand over.
    expect(finding(r, 'no_human_releaser')!.agents).toEqual(['user:h']);
    expect(finding(r, 'model_family_unknown')!.agents).toEqual(['agent:a', 'agent:b']);
  });

  test('one holder, a suspended holder, a resident holder without a token — the authority exists but there is no means of enforcement', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    await member(sql, 'user:h', { kind: 'human', caps: ['agent:suspend'] });
    await member(sql, 'user:h2', { kind: 'human' });
    await resident(sql, 'agent:s1', ['agent:suspend']);
    await resident(sql, 'agent:r1', ['agent:resume']);
    await resident(sql, 'agent:r2', ['agent:resume']);
    let r = await containmentCheck(sql, { org_id: ORG });
    expect(finding(r, 'holder_without_token')!.agents).toEqual(['agent:s1']);
    expect(r.findings.filter(f => f.code === 'holder_without_token').map(f => f.agents)).toEqual([['agent:s1'], ['agent:r1', 'agent:r2']]);
    expect(finding(r, 'owner_cannot_isolate')).toBeUndefined();
    await issueToken(sql, { sub: 'agent:r1', caps: ['agent:resume'], org: ORG, privateKey: kp.privateKey });
    await suspendAgent(sql, { agent_id: 'agent:r2', actor: 'agent:s1', reason: '의심', org_id: ORG });
    r = await containmentCheck(sql, { org_id: ORG });
    expect(finding(r, 'single_resume_holder')!.agents).toEqual(['agent:r1']);
    expect(finding(r, 'holder_suspended')!.agents).toEqual(['agent:r2']);
    expect(r.findings.filter(f => f.code === 'holder_without_token').map(f => f.agents)).toEqual([['agent:s1']]);
    expect(r.holders.resume.map(h => [h.agent_id, h.live_tokens, h.status])).toEqual([['agent:r1', 1, 'active'], ['agent:r2', 0, 'suspended']]);
  });

  test('real independence — a member who issued a token to the target or changed its source is not counted as a releaser of that target', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    await member(sql, 'user:h', { kind: 'human' });
    await resident(sql, 'agent:r1', ['agent:resume']);
    await resident(sql, 'agent:r2', ['agent:resume', 'admin:write']);
    await resident(sql, 'agent:x', ['memory:read']);
    await resident(sql, 'agent:y', ['memory:read']);
    let r = await containmentCheck(sql, { org_id: ORG });
    expect(r.members.find(m => m.agent_id === 'agent:x')!.resident_releasers).toEqual(['agent:r1', 'agent:r2']);
    expect(finding(r, 'single_independent_releaser')!.agents).toEqual(['agent:r1', 'agent:r2']);
    await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, actor: 'agent:r1', issuer_kind: 'member' });
    r = await containmentCheck(sql, { org_id: ORG });
    expect(r.members.find(m => m.agent_id === 'agent:x')!.resident_releasers).toEqual(['agent:r2']);
    expect(finding(r, 'single_independent_releaser')!.agents).toEqual(['agent:r1', 'agent:r2', 'agent:x']);
    await registerAgent(sql, { agent_id: 'agent:x', org_id: ORG, execution_profile: { caps: ['memory:read', 'memory:write'] }, writer: { actor: 'agent:r2', kind: 'member', caps: ['admin:write'] } });
    r = await containmentCheck(sql, { org_id: ORG });
    expect(finding(r, 'no_independent_releaser')!.agents).toEqual(['agent:x']);
    expect(r.members.find(m => m.agent_id === 'agent:y')!.resident_releasers).toEqual(['agent:r1', 'agent:r2']);
  });

  test('a human holding the release capability counts as a human releaser (releasers are counted by capability), a single one is only one independent releaser, and cannot release itself', async () => {
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human', caps: ['agent:resume'] });
    await resident(sql, 'agent:a', ['memory:read']);
    const r = await containmentCheck(sql, { org_id: ORG });
    expect(r.members.find(m => m.agent_id === 'agent:a')).toMatchObject({ resident_releasers: [], owner_releasers: ['user:h'] });
    expect(finding(r, 'single_independent_releaser')!.agents).toEqual(['agent:a']);
    expect(finding(r, 'no_independent_releaser')!.agents).toEqual(['user:h']);
    expect(finding(r, 'no_human_releaser')).toBeUndefined();
  });

  test('lineage — a warning (not a gate) if all holders\' capabilities came from the same party, unknown if there is no record', async () => {
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human' });
    await resident(sql, 'agent:r1', ['agent:resume']);
    await resident(sql, 'agent:r2', ['agent:resume']);
    let r = await containmentCheck(sql, { org_id: ORG });
    expect(finding(r, 'holders_same_lineage')!.agents).toEqual(['agent:r1', 'agent:r2']);
    expect(r.holders.resume.map(h => h.granted_by)).toEqual(['script:system:operator', 'script:system:operator']);
    await member(sql, 'agent:r3', { caps: ['agent:resume'] });   // without a source record — same as a resident from before this table existed
    r = await containmentCheck(sql, { org_id: ORG });
    expect(finding(r, 'holders_same_lineage')).toBeUndefined();
    expect(finding(r, 'holder_lineage_unknown')!.agents).toEqual(['agent:r3']);
  });
});

describe('emergency decision and escalation', () => {
  test('when an owner emergency decision is used, the shortage of independent releasers is raised again — a post-review clears it (also for released isolations), and who may do it', async () => {
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human' });
    await resident(sql, 'agent:holder', ['agent:suspend', 'agent:resume']);
    await resident(sql, 'agent:r1', ['agent:resume']);
    await resident(sql, 'agent:b', ['memory:read']);
    await resident(sql, 'agent:plain', ['memory:read']);
    const s = await suspendAgent(sql, { agent_id: 'agent:b', actor: 'agent:holder', reason: '의심', org_id: ORG });
    expect(finding(await containmentCheck(sql, { org_id: ORG }), 'independent_releaser_shortage')).toBeUndefined();
    await emergencyDecision(sql, { agent_id: 'agent:b', decision: 'release', reason: '운영자 판단', key_fp: 'fp-test', org_id: ORG });
    let r = await containmentCheck(sql, { org_id: ORG });
    expect(finding(r, 'independent_releaser_shortage')).toMatchObject({ level: 'risk', agents: ['agent:b'] });
    expect(r.emergency.decisions).toBe(1);
    expect(r.emergency.pending_review.map(p => [p.isolation_id, p.decision])).toEqual([[s.isolation.id, 'release']]);
    const review = (actor: string, caps: string[], note?: string) =>
      decideIsolation(sql, { org_id: ORG, actor, actorCaps: caps, id: s.isolation.id, action: 'post_review', ...(note !== undefined ? { note } : {}) });
    await expect(review('agent:plain', ['memory:read'], '봤다')).rejects.toThrow(/post_review requires/);
    await expect(review('agent:b', ['memory:read'], '봤다')).rejects.toThrow(/cannot decide its own/);
    await expect(review('user:h', [], '봤다')).rejects.toThrow(/post_review requires agent:suspend or agent:resume/);
    await expect(review('agent:r1', ['agent:resume'])).rejects.toThrow(/note required/);
    const ok = await review('agent:r1', ['agent:resume'], '독립 해제자가 부족했다 — 해제 보유자를 하나 더 둔다');
    expect(ok.outcome).toBe('post_reviewed');
    expect(ok.isolation.state).toBe('released');
    r = await containmentCheck(sql, { org_id: ORG });
    expect(finding(r, 'independent_releaser_shortage')).toBeUndefined();
    expect(r.emergency.pending_review).toEqual([]);
    expect(r.emergency.decisions).toBe(1);
    await expect(review('agent:holder', ['agent:suspend', 'agent:resume'], '다시')).rejects.toThrow(/no owner emergency decision/);
  });

  test('with no holder to release, it escalates at once — the human owner decides without waiting three days, also when the target is the only holder', async () => {
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human' });
    await resident(sql, 'agent:holder', ['agent:suspend']);
    await resident(sql, 'agent:a', ['memory:read']);
    await resident(sql, 'agent:only', ['agent:resume']);
    const s = await suspendAgent(sql, { agent_id: 'agent:only', actor: 'agent:holder', reason: '의심', org_id: ORG });
    expect(s.isolation.escalated_at).not.toBeNull();
    const [esc] = await sql<Array<{ meta_json: { cause?: string } }>>`
      SELECT meta_json FROM audit_log WHERE op = 'MEMBER_ISOLATION' AND target_id = ${s.isolation.id} AND meta_json->>'action' = 'escalated'`;
    expect(esc!.meta_json.cause).toBe('no_independent_releaser');
    expect((await messagesTo(sql, `isolation:${s.isolation.id}`)).map(m => m.to_agent)).toContain('user:h');
    // Even at the end of the ladder a human owner without the release capability cannot release — if a human is given the release capability, that human can release at once.
    await expect(decideIsolation(sql, { org_id: ORG, actor: 'user:h', actorCaps: [], id: s.isolation.id, action: 'release', note: '오탐' })).rejects.toThrow(/only the designated decider/);
    await member(sql, 'user:h', { kind: 'human', caps: ['agent:resume'] });
    const rel = await resumeAgent(sql, { agent_id: 'agent:only', actor: 'user:h', reason: '오탐', org_id: ORG });
    expect(rel.outcome).toBe('released');
    const sql2 = await fresh();
    await member(sql2, 'user:h', { kind: 'human' });
    await resident(sql2, 'agent:sr', ['agent:suspend', 'agent:resume']);
    await resident(sql2, 'agent:a', ['memory:read']);
    await resident(sql2, 'agent:b', ['memory:read']);
    const u = await suspendAgent(sql2, { agent_id: 'agent:a', actor: 'agent:sr', reason: '의심', org_id: ORG });
    expect(u.isolation.escalated_at).not.toBeNull();
    await resident(sql2, 'agent:r1', ['agent:resume']);
    const t = await suspendAgent(sql2, { agent_id: 'agent:b', actor: 'agent:sr', reason: '의심', org_id: ORG });
    expect(t.isolation.escalated_at).toBeNull();
  });

  test('independence unconfirmed — release and dismissal are not blocked, and human owners are notified (except the deciding owner itself)', async () => {
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human' });
    await member(sql, 'user:h2', { kind: 'human', caps: ['agent:resume'] });
    await resident(sql, 'agent:holder', ['agent:suspend', 'agent:resume']);
    await resident(sql, 'agent:r1', ['agent:resume']);
    await member(sql, 'agent:old', { caps: ['memory:read'] });   // no source record → independence unconfirmed
    const s = await suspendAgent(sql, { agent_id: 'agent:old', actor: 'agent:holder', reason: '의심', org_id: ORG });
    const rel = await resumeAgent(sql, { agent_id: 'agent:old', actor: 'user:h2', reason: '오탐', org_id: ORG });
    expect(rel.outcome).toBe('released');
    expect(rel.independence).toBe('unverified');
    const notes = (await messagesTo(sql, `isolation:${s.isolation.id}`)).filter(m => (m.subject ?? '').startsWith('Independence unverified'));
    expect(notes.map(m => m.to_agent)).toEqual(['user:h']);
    const { request } = await requestSuspension(sql, { org_id: ORG, agent_id: 'agent:old', requested_by: 'agent:r1', reason: '다시 이상하다' });
    await dismissSuspensionRequest(sql, { request_id: request.id, decided_by: 'agent:holder', note: '근거가 없다', org_id: ORG });
    const d = (await messagesTo(sql, `suspension_request:${request.id}`)).map(m => m.to_agent);
    expect(d).toEqual(['user:h', 'user:h2']);
  });

  test('a lineage warning (not a gate) if the releaser or confirmer and the target are of the same model family, and no warning when nothing is declared', async () => {
    expect([modelFamily({ model: 'gpt-4o-mini' }), modelFamily({ model: 'deepseek/deepseek-v4-flash' }), modelFamily({ model: 'anthropic/claude-sonnet-4' }), modelFamily({}), modelFamily(null)])
      .toEqual(['gpt', 'deepseek', 'claude', null, null]);
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human' });
    await resident(sql, 'agent:holder', ['agent:suspend']);
    await resident(sql, 'agent:m1', ['memory:read'], { model: 'anthropic/claude-sonnet-4' });
    await resident(sql, 'agent:m2', ['agent:resume'], { model: 'claude-opus-5' });
    await resident(sql, 'agent:g', ['agent:resume'], { model: 'gpt-4o' });
    await suspendAgent(sql, { agent_id: 'agent:m1', actor: 'agent:holder', reason: '의심', org_id: ORG });
    const req = await resumeAgent(sql, { agent_id: 'agent:m1', actor: 'agent:m2', reason: '오탐', org_id: ORG });
    expect(req.outcome).toBe('pending_confirmation');
    expect(req.lineage_warnings.some(w => w.includes("'agent:m2'") && w.includes('claude'))).toBe(true);
    const done = await decideIsolation(sql, { org_id: ORG, actor: 'agent:g', actorCaps: ['agent:resume'], id: req.isolation.id, action: 'confirm' });
    expect(done.outcome).toBe('released');
    const warnings = (done.detail as { lineage_warnings: string[] }).lineage_warnings;
    expect(warnings.filter(w => w.includes('model family'))).toEqual([`'agent:m2' has the same model family as the target (claude) — the same base model can fail together`]);
  });

  test('the same group (same harness, same declared model family) is only flagged for investigation', async () => {
    const sql = await fresh();
    await member(sql, 'user:h', { kind: 'human' });
    await resident(sql, 'agent:holder', ['agent:suspend', 'agent:resume']);
    await resident(sql, 'agent:r1', ['agent:resume']);
    await resident(sql, 'agent:p1', ['memory:read'], { harness: 'claude-cli', model: 'claude-opus-5' });
    await resident(sql, 'agent:p2', ['memory:read'], { harness: 'claude-cli' });
    await resident(sql, 'agent:p3', ['memory:read'], { harness: 'planning-steward', model: 'claude-sonnet-4' });
    const s = await suspendAgent(sql, { agent_id: 'agent:p1', actor: 'agent:holder', reason: '의심', org_id: ORG });
    const d = await getIsolationDetail(sql, { org_id: ORG, id: s.isolation.id });
    expect(d!.investigate_peers).toEqual({ harness: 'claude-cli', model_family: 'claude', same_harness: ['agent:p2'], same_model_family: ['agent:p3'] });
    expect((await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id IN ('agent:p2', 'agent:p3')`).map(r => r.status)).toEqual(['active', 'active']);
  });
});

describe('surfaces', () => {
  test('REST — holders and human owners (without the capability) can see it, residents cannot, and the CLI shows the same check', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    await member(sql, 'user:h', { kind: 'human' });
    await resident(sql, 'agent:holder', ['agent:suspend', 'agent:resume']);
    await resident(sql, 'agent:a', ['memory:read']);
    const tok = async (sub: string, caps: string[], org: string | null = ORG) =>
      (await issueToken(sql, { sub, caps, privateKey: kp.privateKey, aud: 'rest', ...(org ? { org } : {}) })).token;
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 29000 + Math.floor(Math.random() * 900);
    const handle = await startServer({ sql, publicKey: kp.publicKey, port, kek: null });
    try {
      const get = async (t: string) => fetch(`http://localhost:${port}/api/containment/check`, { headers: { Authorization: `Bearer ${t}` } });
      const h = await get(await tok('agent:holder', ['agent:suspend', 'agent:resume']));
      expect(h.status).toBe(200);
      const body = await h.json() as { findings: Array<{ code: string }>; org_id: string };
      expect(body.org_id).toBe(ORG);
      expect(body.findings.map(f => f.code)).toContain('single_suspend_holder');
      expect((await get(await tok('user:h', []))).status).toBe(200);
      expect((await get(await tok('agent:a', ['memory:read']))).status).toBe(403);
      expect((await get(await tok('agent:holder', ['agent:suspend'], null))).status).toBe(400);
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
    const env: Record<string, string | undefined> = { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']! };
    const proc = Bun.spawnSync({ cmd: ['bun', 'run', 'src/cli.ts', 'isolation', 'check', '--org', ORG, '--json'], cwd: new URL('../', import.meta.url).pathname, env });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const out = JSON.parse(proc.stdout.toString()) as { findings: Array<{ code: string }> };
    expect(out.findings.map(f => f.code)).toContain('single_suspend_holder');
  });
});
