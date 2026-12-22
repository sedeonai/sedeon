import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { registerAgent } from '../src/principals.ts';
import { sendMessage } from '../src/messages.ts';
import { putAttachment } from '../src/attachments.ts';
import { enqueueTask, cancelTask } from '../src/execqueue.ts';
import { createMeeting } from '../src/meetings.ts';
import { setObjective, proposeKR } from '../src/okr.ts';
import { setSlackInstall } from '../src/slack-install.ts';
import { linkSlackUser } from '../src/slack-inbound.ts';
import { seedOrg, insertFact, insertBelief } from './adversarial/_helpers.ts';
import { waitFor } from './_wait.ts';

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

type W = { shown: number; total: number | null; omitted: number | null; more: boolean; limit: number; order: string };
type Body = Record<string, unknown>;

async function serverFor(sql: DB, ORG: string, opts: { kek?: Buffer | null; slackFetch?: typeof fetch } = {}) {
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: opts.kek ?? null, ...(opts.slackFetch ? { slackFetch: opts.slackFetch } : {}) });
  const base = `http://localhost:${handle.server.port}`;
  const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey: keys.privateKey, org: ORG })).token;
  const call = async (t: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let j: Body;
    try { j = JSON.parse(text) as Body; } catch { j = { raw: text }; }
    return { status: res.status, body: j };
  };
  return { tok, call, stop: () => handle.stop() };
}

async function seed(sql: DB, ORG: string, members: string[] = ['agent:a', 'agent:b', 'agent:c', 'agent:d', 'agent:r', 'agent:x', 'human:owner']): Promise<void> {
  await seedOrg(sql, ORG, members);
  for (const a of members) await registerAgent(sql, { agent_id: a, org_id: ORG });
}

describe('attachment body · human channel sending', () => {
  test('GET /api/files/:id/text — gives by page and states the next offset · 403 if not a participant · an invalid offset is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrw-f1';
    await seed(sql, ORG);
    const att = await putAttachment(sql, { filename: 'notes.txt', content_type: 'text/plain', data: new TextEncoder().encode('hello world'), uploaded_by: 'agent:a' });
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['messages:read']);
      const p1 = await s.call(A, 'GET', `/api/files/${att.id}/text?max_chars=5`);
      expect(p1.status).toBe(200);
      expect([p1.body['text'], p1.body['offset'], p1.body['total_chars'], p1.body['next_offset']]).toEqual(['hello', 0, 11, 5]);
      const p2 = await s.call(A, 'GET', `/api/files/${att.id}/text?offset=5`);
      expect([p2.body['text'], p2.body['next_offset']]).toEqual([' world', null]);
      expect((await s.call(await s.tok('agent:c', ['messages:read']), 'GET', `/api/files/${att.id}/text`)).status).toBe(403);
      expect((await s.call(A, 'GET', `/api/files/${att.id}/text?offset=-1`)).status).toBe(400);
      expect((await s.call(A, 'GET', '/api/files/NOPE/text')).status).toBe(403);   // does not tell apart what cannot be seen from what does not exist (403 comes first)
    } finally { await s.stop(); }
  });

  test('when the bot post fails, the Slack error code reaches the send row · operator list · channel status of the recipient · release across several workspaces', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrw-o1';
    await seed(sql, ORG);
    const KEK = randomBytes(32);
    const fakeSlack = (async () => new Response(JSON.stringify({ ok: false, error: 'invalid_blocks' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
    await setSlackInstall(sql, { slack_team_id: 'T1', org_id: ORG, bot_token: 'xoxb-one', team_name: 'One', kek: KEK, ts: now() - 1000 });
    await setSlackInstall(sql, { slack_team_id: 'T2', org_id: ORG, bot_token: 'xoxb-two', team_name: 'Two', kek: KEK, ts: now() });
    await linkSlackUser(sql, 'U_A', 'T1', 'agent:a', ORG, now());
    const s = await serverFor(sql, ORG, { kek: KEK, slackFetch: fakeSlack });
    try {
      const ADMIN = await s.tok('human:owner', ['admin:read', 'admin:write']);
      const g = await s.call(ADMIN, 'GET', `/api/orgs/${encodeURIComponent(ORG)}/slack/install`);
      expect([g.body['installed'], g.body['count'], g.body['slack_team_id']]).toEqual([true, 2, 'T2']);
      expect((g.body['installs'] as Array<{ slack_team_id: string }>).map(i => i.slack_team_id)).toEqual(['T2', 'T1']);
      expect(JSON.stringify(g.body)).not.toContain('xoxb');
      const id = await sendMessage(sql, { from_agent: 'agent:b', to_agent: 'agent:a', speech_act: 'INFORM', scope: 'wrw', org_id: ORG, subject: 'hi', payload: { body: 'hello' } });
      let lastError: string | null = null;
      await waitFor(async () => {
        const [row] = await sql<Array<{ last_error: string | null }>>`SELECT last_error FROM message_outbox WHERE message_id = ${id} AND channel = 'slack'`;
        lastError = row?.last_error ?? null;
        return lastError !== null;
      }, { label: 'slack delivery attempt recorded' });
      expect(String(lastError)).toBe('slack bot post failed (no webhook fallback): invalid_blocks');
      const failed = await s.call(ADMIN, 'GET', '/api/outbox/deliveries');
      expect(failed.status).toBe(200);
      expect((failed.body['window'] as W).total).toBe(0);
      expect((failed.body['counts'] as Record<string, number>)['pending']).toBeGreaterThanOrEqual(1);
      const pending = await s.call(ADMIN, 'GET', '/api/outbox/deliveries?state=pending&recipient=agent:a');
      expect((pending.body['rows'] as Array<{ channel: string; last_error: string | null }>).some(r => r.channel === 'slack' && String(r.last_error).includes('invalid_blocks'))).toBe(true);
      expect((await s.call(ADMIN, 'GET', '/api/outbox/deliveries?state=zzz')).status).toBe(400);
      expect((await s.call(ADMIN, 'GET', '/api/outbox/deliveries?before=NOPE')).status).toBe(400);
      const me = await s.call(await s.tok('agent:a', ['messages:read']), 'GET', '/api/me/deliveries');
      expect(Array.isArray(me.body['channels'])).toBe(true);
      const del = await s.call(ADMIN, 'DELETE', `/api/orgs/${encodeURIComponent(ORG)}/slack/install`);
      expect(del.body).toEqual({ ok: true, removed: ['T1', 'T2'] });
      const after = await s.call(ADMIN, 'GET', `/api/orgs/${encodeURIComponent(ORG)}/slack/install`);
      expect(after.body).toEqual({ installed: false, count: 0, installs: [] });
    } finally { await s.stop(); }
  });
});

describe('status description of task verbs · the organization of a minutes job', () => {
  test('the claim of a withdrawn task is already_cancelled + who · why · when · a failed return describes the current state', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrw-t1';
    await seed(sql, ORG);
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'cx', producer: 'agent:a' });
    await cancelTask(sql, { id: t.id, actor: 'agent:a', reason: 'no longer needed' });
    const pending = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'pd' });
    const s = await serverFor(sql, ORG);
    try {
      const B = await s.tok('agent:b', ['task:claim']);
      const c = await s.call(B, 'POST', `/api/tasks/${t.id}/claim`, {});
      expect(c.body['claimed']).toBe(false);
      expect(c.body['reason']).toBe('already_cancelled');
      expect([c.body['cancelled_by'], c.body['cancel_reason']]).toEqual(['agent:a', 'no longer needed']);
      expect(typeof c.body['cancelled_at']).toBe('number');
      expect(String(c.body['detail'])).toContain('Withdrawn by agent:a');
      const rj = await s.call(B, 'POST', `/api/tasks/${pending.id}/reject`, { reason: 'x' });
      expect(rj.status).toBe(404);
      expect(String(rj.body['error'])).not.toBe('task not found or not claimed');
      expect(String(rj.body['error'])).toContain(pending.id);
      const inc = await s.call(B, 'POST', `/api/tasks/${pending.id}/incapable`, { reason: 'x' });
      expect(inc.body['returned']).toBe(false);
      expect(String(inc.body['detail'])).toContain(pending.id);
    } finally { await s.stop(); }
  });

  test('closing a meeting writes the organization of that meeting into the minutes job (the job alert · metric of the organization count it)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrw-t2';
    await seed(sql, ORG);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'wrap up', kind: 'discussion', convener: 'human:owner' });
    const s = await serverFor(sql, ORG);
    try {
      const r = await s.call(await s.tok('human:owner', ['meeting:convene']), 'POST', `/api/meetings/${mid}/close`, { outcome: 'dropped' });
      expect(r.body['ok']).toBe(true);
      const [job] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM jobs WHERE kind = 'generate_minutes' AND payload->>'meeting_id' = ${mid}`;
      expect(job?.org_id).toBe(ORG);
    } finally { await s.stop(); }
  });
});

describe('responses and audit of governance writes', () => {
  test('endorsement_retained in the audit row of a refutation vote · pending in the proposal response · ratification warning · an end_date that is not a date is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrw-g1';
    await seed(sql, ORG);
    const f = await insertFact(sql, { org_id: ORG, topic: 'f' });
    const c = await insertBelief(sql, { org_id: ORG, parent_id: f, holder: 'agent:a', topic: 'candidate premise' });
    await insertBelief(sql, { org_id: ORG, parent_id: f, holder: 'agent:d', topic: 'the opposite is true' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'not adopted yet', status: 'proposed' });
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:a', org_id: ORG, objective_ref: 'O2', description: 'k', kr_type: 'learning' });
    const prevGate = process.env['SEDEON_CANON_RATIFY_GATE'];
    process.env['SEDEON_CANON_RATIFY_GATE'] = 'off';
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['canon:propose', 'memory:read']);
      const R = await s.tok('agent:r', ['canon:ratify', 'canon:promote', 'memory:read', 'okr:ratify', 'okr:write']);
      const prop = await s.call(A, 'POST', '/api/canon/propose', { memory_id: c, falsification_condition: 'y' });
      expect([prop.body['proposed'], prop.body['pending']]).toEqual([true, false]);
      await s.call(R, 'POST', '/api/challenges/open', { canon_id: c });
      const res = await s.call(R, 'POST', '/api/challenges/resolve', { canon_id: c, resolution: 'revoked' });
      expect(res.body['executed']).toBe(true);
      const [row] = await sql<Array<{ meta: Record<string, unknown> }>>`
        SELECT meta_json AS meta FROM audit_log WHERE target_id = ${c} AND meta_json->>'challenge' = 'resolve_vote'`;
      expect(row?.meta['endorsement_retained']).toBe(false);
      const rat = await s.call(R, 'POST', `/api/planning/krs/${kr.id}/ratify`, {});
      expect(rat.body['active']).toBe(true);
      expect(String(rat.body['warning'])).toContain('O2');
      const bad = await s.call(R, 'POST', '/api/objectives', { objective_ref: 'O7', title: 't', end_date: 'Q3 2026' });
      expect(bad.status).toBe(400);
      expect(String(bad.body['error'])).toStartWith('end_date must be');
    } finally {
      await s.stop();
      if (prevGate === undefined) delete process.env['SEDEON_CANON_RATIFY_GATE']; else process.env['SEDEON_CANON_RATIFY_GATE'] = prevGate;
    }
  });

  test('lineage_truncated in the suspend response · the request window of the suspension review · signal threshold · partial isolation marker', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrw-g2';
    await seed(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const OWNER = await s.tok('human:owner', ['agent:suspend', 'memory:read']);
      const sus = await s.call(OWNER, 'POST', '/api/agents/agent:x/suspend', { reason: 'test' });
      expect(sus.status).toBe(200);
      expect('lineage_truncated' in sus.body).toBe(true);
      expect(sus.body['lineage_truncated']).toBeNull();
      const rev = await s.call(OWNER, 'GET', '/api/agents/suspension-review');
      expect(rev.status).toBe(200);
      expect((rev.body['requests_window'] as W).total).toBe(0);
      expect(rev.body['signals_scope']).toBeDefined();
      expect(rev.body['partial_isolations']).toBe('included');
      expect((rev.body['suspended'] as Array<{ agent_id: string }>).map(x => x.agent_id)).toContain('agent:x');
      expect(String(rev.body['note'])).toContain('Neither suspends anyone automatically');
    } finally { await s.stop(); }
  });
});

describe('server-routed material of memory.brief · memory.grep', () => {
  test('brief carries mode · window · pool_window · missing_embeddings · grep carries requested when memory_ids are given', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrw-m1';
    await seed(sql, ORG);
    const fid = await insertFact(sql, { org_id: ORG, topic: 'quarterly pricing review' });
    const prevEmb = process.env['SEDEON_EMBEDDER'];
    process.env['SEDEON_EMBEDDER'] = 'stub';
    let s: Awaited<ReturnType<typeof serverFor>> | null = null;
    try {
      s = await serverFor(sql, ORG);
      const A = await s.tok('agent:a', ['memory:read']);
      const b = await s.call(A, 'POST', '/api/memories/brief', { query: 'pricing review' });
      expect(b.status).toBe(200);
      for (const k of ['mode', 'window', 'pool_window', 'missing_embeddings']) expect(k in b.body).toBe(true);
      expect((b.body['missing_embeddings'] as { pending: number }).pending).toBeGreaterThanOrEqual(1);
      const g = await s.call(A, 'POST', '/api/memories/grep', { pattern: 'pricing', memory_ids: [fid, 'NOPE'] });
      expect(g.status).toBe(200);
      expect(typeof g.body['text']).toBe('string');
      expect((g.body['requested'] as { requested: number }).requested).toBe(2);
    } finally {
      if (s) await s.stop();
      if (prevEmb === undefined) delete process.env['SEDEON_EMBEDDER']; else process.env['SEDEON_EMBEDDER'] = prevEmb;
    }
  });
});
