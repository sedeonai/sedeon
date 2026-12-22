import { wsProtocols } from './_ws.ts';
import { test, expect, describe, afterAll } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { createUrgentReport } from '../src/urgent-reports.ts';
import { handleSlashCommand, linkSlackUser } from '../src/slack-inbound.ts';
import { setSlackInstall } from '../src/slack-install.ts';
import { waitFor } from './_wait.ts';

// A member of two organizations, with a token of one, sees that organization's messages and those of none — not the other's. So does an admin
// of that organization looking at the member's mailbox.

const A = 'org:orgmsg-a', B = 'org:orgmsg-b';
const DUAL = 'user:orgmsg-dual', AONLY = 'agent:orgmsg-aonly', BONLY = 'agent:orgmsg-bonly', BOTHER = 'agent:orgmsg-bother', AADM = 'user:orgmsg-aadm';
type J = Record<string, unknown>;

afterAll(async () => { await closeTestDb(); });

async function member(sql: DB, id: string, kind: 'human' | 'service', caps: string[], orgs: string[]): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${kind}, ${sql.json({ caps } as never)}, 'active', ${orgs[0]!}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  for (const o of orgs) await addOrgMember(sql, o, id);
}

/** Stands in for the push backend: it keeps each subscriber's callback, so a test can push as the backend would. */
function fakeSubscriber() {
  const callbacks = new Map<string, (msg: unknown) => void>();
  return {
    callbacks,
    subscriber: {
      subscribe: async (agent_id: string, cb: (msg: unknown) => void) => { callbacks.set(agent_id, cb); },
      unsubscribe: async (agent_id: string) => { callbacks.delete(agent_id); },
      close: async () => { callbacks.clear(); },
    },
  };
}

async function setup() {
  const sql = await openTestDb();
  await ensureOrg(sql, A, A);
  await ensureOrg(sql, B, B);
  // DUAL convenes in B, so B's urgent reports reach it.
  await member(sql, DUAL, 'human', ['messages:read', 'messages:send', 'meeting:convene'], [A, B]);
  await member(sql, AONLY, 'service', ['messages:send'], [A]);
  await member(sql, BONLY, 'service', ['messages:send'], [B]);
  await member(sql, BOTHER, 'service', [], [B]);
  await member(sql, AADM, 'human', ['admin:read'], [A]);
  const inA = await sendMessage(sql, { from_agent: AONLY, to_agent: DUAL, speech_act: 'INFORM', scope: 'work', org_id: A, subject: 'orgmsg A subject' });
  const inB = await sendMessage(sql, { from_agent: BONLY, to_agent: DUAL, speech_act: 'INFORM', scope: 'work', org_id: B, subject: 'orgmsg B subject', payload: { body: 'orgmsg B body' } });
  const none = await sendMessage(sql, { from_agent: 'system:orgmsg', to_agent: DUAL, speech_act: 'INFORM', scope: 'work', subject: 'orgmsg no organization' });
  const ccB = await sendMessage(sql, { from_agent: BONLY, to_agent: BOTHER, cc_agents: [DUAL], speech_act: 'INFORM', scope: 'work', org_id: B, subject: 'orgmsg B copy' });
  const keys = await generateTestKeyPair();
  const push = fakeSubscriber();
  const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: null, subscriber: push.subscriber });
  const port = handle.server.port;
  const base = `http://localhost:${port}`;
  const tok = async (sub: string, caps: string[], org: string) => (await issueToken(sql, { sub, caps, org, privateKey: keys.privateKey })).token;
  const get = async (t: string, path: string) => {
    const r = await fetch(base + path, { headers: { authorization: `Bearer ${t}` } });
    return { status: r.status, body: await r.json().catch(() => ({})) as J };
  };
  const openWs = async (t: string) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t));
    await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws upgrade failed')); });
    const frames: J[] = [];
    ws.onmessage = (e) => { frames.push(JSON.parse(String(e.data)) as J); };
    const ask = async (type: string, req_id: string, payload?: J): Promise<J> => {
      ws.send(JSON.stringify({ type, req_id, ...(payload ? { payload } : {}) }));
      await waitFor(() => frames.some(f => f['type'] === 'response' && f['req_id'] === req_id), { label: `ws ${type} ${req_id}` });
      return frames.find(f => f['type'] === 'response' && f['req_id'] === req_id)!;
    };
    return { ws, ask, frames };
  };
  const stop = async () => {
    if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    await handle.stop();
  };
  return { sql, tok, get, openWs, push, stop, inA, inB, none, ccB };
}

const ids = (rows: unknown): string[] => (rows as Array<{ id: string }>).map(r => r.id).sort();

describe('messages of a member of two organizations', () => {
  test('its inbox, over REST and the WebSocket, holds its token\'s organization and none other', async () => {
    const s = await setup();
    try {
      const inA = await s.tok(DUAL, ['messages:read'], A);
      const inB = await s.tok(DUAL, ['messages:read'], B);
      const restA = await s.get(inA, '/api/inbox');
      expect(ids(restA.body['rows'])).toEqual([s.inA, s.none].sort());
      expect((restA.body['window'] as { total: number }).total).toBe(2);
      expect(JSON.stringify(restA.body)).not.toContain('orgmsg B');
      expect(ids((await s.get(inB, '/api/inbox')).body['rows'])).toEqual([s.inB, s.none, s.ccB].sort());
      const { ws, ask } = await s.openWs(inA);
      try {
        const r = await ask('inbox', '1');
        expect(ids(r['data'])).toEqual([s.inA, s.none].sort());
        expect((r['window'] as { total: number }).total).toBe(2);
      } finally { try { ws.close(); } catch { /* closed */ } }
    } finally { await s.stop(); }
  });

  test('the count of open urgent notices it is shown first stays within its token\'s organization', async () => {
    const s = await setup();
    try {
      const ref = `message:${s.inB}`;
      await createUrgentReport(s.sql, { org_id: B, actor: BONLY, actorCaps: [], reason: 'a control failed', source_ref: ref, t: now() });
      expect((await s.get(await s.tok(DUAL, ['messages:read'], B), '/api/inbox')).body['pinned']).toBe(1);
      const a = await s.get(await s.tok(DUAL, ['messages:read'], A), '/api/inbox');
      expect(a.body['pinned']).toBe(0);
    } finally { await s.stop(); }
  });

  test('an admin of one organization sees in the member\'s mailbox and counts only that organization\'s messages and those of none', async () => {
    const s = await setup();
    try {
      const admin = await s.tok(AADM, ['admin:read'], A);
      const box = await s.get(admin, `/api/inbox/${encodeURIComponent(DUAL)}`);
      expect(box.status).toBe(200);
      expect(ids(box.body['rows'])).toEqual([s.inA, s.none].sort());
      expect(JSON.stringify(box.body)).not.toContain('orgmsg B');
      expect(box.body['totals']).toEqual({ received: 2, sent: 0, open: 2 });
      // Another organization's message is no cursor here.
      expect((await s.get(admin, `/api/inbox/${encodeURIComponent(DUAL)}?before=${s.inB}`)).status).toBe(400);
      const agents = await s.get(admin, '/api/inbox/agents');
      const row = (agents.body['rows'] as Array<{ agent_id: string; pending: number }>).find(r => r.agent_id === DUAL);
      expect(row!.pending).toBe(2);
    } finally { await s.stop(); }
  });

  test('its Slack inbox lists the organization its Slack link was made in, and messages of none', async () => {
    const s = await setup();
    try {
      await setSlackInstall(s.sql, { slack_team_id: 'T_ORGMSG', org_id: A, bot_token: 'xoxb-orgmsg', kek: randomBytes(32), ts: now() });
      await linkSlackUser(s.sql, 'U_ORGMSG', 'T_ORGMSG', DUAL, A, now());
      const r = await handleSlashCommand(s.sql, { user_id: 'U_ORGMSG', team_id: 'T_ORGMSG', text: 'inbox' });
      expect(r.text).toContain(s.inA);
      expect(r.text).toContain(s.none);
      expect(r.text).not.toContain(s.inB);
      expect(r.text).not.toContain(s.ccB);
    } finally { await s.stop(); }
  });

  test('a pushed message carries its organization and reaches the connections of that organization only', async () => {
    const s = await setup();
    const savedPush = process.env['SEDEON_PUSH_ENABLED'];
    process.env['SEDEON_PUSH_ENABLED'] = 'on';
    try {
      const a = await s.openWs(await s.tok(DUAL, ['messages:read'], A));
      const b = await s.openWs(await s.tok(DUAL, ['messages:read'], B));
      try {
        await waitFor(() => s.push.callbacks.has(DUAL), { label: 'subscribed' });
        // What the sender publishes is what the push backend hands to the subscribers of every server.
        const published: unknown[] = [];
        const publisher = { publish: async (_to: string, m: unknown) => { published.push(m); }, close: async () => { /* nothing to close */ } };
        const pushB = await sendMessage(s.sql, { from_agent: BONLY, to_agent: DUAL, speech_act: 'INFORM', scope: 'work', org_id: B, subject: 'orgmsg B push', publisher });
        const pushNone = await sendMessage(s.sql, { from_agent: 'system:orgmsg', to_agent: DUAL, speech_act: 'INFORM', scope: 'work', subject: 'orgmsg none push', publisher });
        expect(published.map((m) => (m as { message_id: string }).message_id)).toEqual([pushB, pushNone]);
        s.push.callbacks.get(DUAL)!(published[0]);
        await waitFor(() => b.frames.some(f => f['type'] === 'push'), { label: 'push to the B connection' });
        await a.ask('barrier', 'p');   // a later answer on the same connection — a push sent to it before would have arrived first
        expect(a.frames.some(f => f['type'] === 'push')).toBe(false);
        s.push.callbacks.get(DUAL)!(published[1]);
        await waitFor(() => a.frames.some(f => f['type'] === 'push'), { label: 'push with no organization' });
      } finally {
        try { a.ws.close(); } catch { /* closed */ }
        try { b.ws.close(); } catch { /* closed */ }
      }
    } finally {
      if (savedPush === undefined) delete process.env['SEDEON_PUSH_ENABLED']; else process.env['SEDEON_PUSH_ENABLED'] = savedPush;
      await s.stop();
    }
  });

  test('its sent list holds what it sent in its token\'s organization and in none — and of the answers, only those', async () => {
    const s = await setup();
    try {
      const send = (to: string, subject: string, o: { org?: string; reply_to?: string; from?: string } = {}) => sendMessage(s.sql, {
        from_agent: o.from ?? DUAL, to_agent: to, speech_act: 'INFORM', scope: 'work', subject, ...(o.org ? { org_id: o.org } : {}), ...(o.reply_to ? { reply_to: o.reply_to } : {}) });
      const outA = await send(AONLY, 'orgmsg A out', { org: A });
      await send(BONLY, 'orgmsg B out', { org: B });
      // A message of no organization can be answered in either — an answer in B stays out of A's view of it.
      const outNone = await send(BONLY, 'orgmsg none out');
      await send(DUAL, 'orgmsg B answer', { org: B, reply_to: outNone, from: BONLY });
      const r = await s.get(await s.tok(DUAL, ['messages:read'], A), '/api/outbox');
      expect(r.status).toBe(200);
      expect(ids(r.body['rows'])).toEqual([outA, outNone].sort());
      expect(JSON.stringify(r.body)).not.toContain('orgmsg B');
      const viaB = await s.get(await s.tok(DUAL, ['messages:read'], B), '/api/outbox');
      expect(JSON.stringify(viaB.body)).toContain('orgmsg B answer');
    } finally { await s.stop(); }
  });
});
