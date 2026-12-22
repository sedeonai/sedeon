// A message waits in the outbox before it goes to a person's e-mail and Slack, so the recipient is looked at again when it goes. One who has since
// been suspended, isolated with messages:read masked, or taken out of the message's organization gets nothing outside — what their token would be
// refused, their channels are refused too. A channel set, or a Slack link made, before the person's tokens were cut off is not used: whoever held
// the token that was cut off may have set it.
import { test, expect, describe, afterAll } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember, removeOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { sendMessage } from '../src/messages.ts';
import { drainOutbox, type OutboxRow, type OutboxMessage } from '../src/message-outbox.ts';
import { isolateMember } from '../src/member-isolation.ts';
import { startServer } from '../src/server.ts';
import { setSlackInstall } from '../src/slack-install.ts';
import { linkSlackUser } from '../src/slack-inbound.ts';
import { recordAgentEvents } from '../src/agent-events.ts';
import { waitFor } from './_wait.ts';

afterAll(async () => { await closeTestDb(); });

async function member(sql: DB, org: string, id: string, kind: 'human' | 'service', caps?: string[]): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${kind}, ${caps ? sql.json({ caps } as never) : null}, 'active', ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, org, id);
}

const rowsFor = async (sql: DB, message_id: string) => [...await sql<Array<{ recipient: string; channel: string; state: string; skip_reason: string | null }>>`
  SELECT recipient, channel, state, skip_reason FROM message_outbox WHERE message_id = ${message_id} ORDER BY channel`];

describe('the outbox looks at the recipient again when it sends', () => {
  test('suspended, isolated with messages:read masked, or no longer a member: nothing goes out, and the row says why', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orr-lib';
    await ensureOrg(sql, ORG, ORG);
    const GOV = 'agent:orr-gov', FROM = 'agent:orr-from';
    const SUS = 'user:orr-suspended', ISO = 'user:orr-read-masked', OTHER = 'user:orr-other-masked', GONE = 'user:orr-removed', OK = 'user:orr-ok';
    await member(sql, ORG, GOV, 'service', ['agent:suspend', 'agent:resume']);
    await member(sql, ORG, FROM, 'service', ['messages:send']);
    for (const id of [SUS, ISO, OTHER, GONE, OK]) await member(sql, ORG, id, 'human');
    const ids: Record<string, string> = {};
    for (const to of [SUS, ISO, OTHER, GONE, OK]) {
      ids[to] = await sendMessage(sql, { from_agent: FROM, to_agent: to, speech_act: 'INFORM', scope: 'work', org_id: ORG, payload: { body: `orr body for ${to}` } });
    }
    // After the messages were queued:
    await isolateMember(sql, { org_id: ORG, actor: GOV, agent_id: SUS, reason: 'orr suspend', mask: ['*'] });
    await isolateMember(sql, { org_id: ORG, actor: GOV, agent_id: ISO, reason: 'orr mask reads', mask: ['messages:read'] });
    await isolateMember(sql, { org_id: ORG, actor: GOV, agent_id: OTHER, reason: 'orr mask an unrelated capability', mask: ['okr:write'] });
    expect(await removeOrgMember(sql, ORG, GONE, GOV)).toBe(true);

    // Isolating a member also tells the organization's people — only this test's messages are counted.
    const mine = new Set(Object.values(ids));
    const delivered: string[] = [];
    const deliver = async (row: OutboxRow, msg: OutboxMessage) => { if (mine.has(msg.id)) delivered.push(`${row.recipient}:${row.channel}`); return 'sent' as const; };
    await drainOutbox(sql, deliver, { limit: 100 });

    expect(delivered.sort()).toEqual([`${OK}:email`, `${OK}:slack`, `${OTHER}:email`, `${OTHER}:slack`].sort());
    for (const [to, why] of [[SUS, 'suspended'], [ISO, 'isolated'], [GONE, 'not_member']] as const) {
      expect((await rowsFor(sql, ids[to]!)).map(r => [r.channel, r.state, r.skip_reason]), to).toEqual([['email', 'skipped', why], ['slack', 'skipped', why]]);
    }
    expect((await rowsFor(sql, ids[OK]!)).map(r => r.state)).toEqual(['sent', 'sent']);
  }, 30_000);

  test('a message with no organization is not held to one — the other checks still apply', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orr-noorg';
    await ensureOrg(sql, ORG, ORG);
    const GOV = 'agent:orr-n-gov', TO = 'user:orr-n-to', SUS = 'user:orr-n-sus';
    await member(sql, ORG, GOV, 'service', ['agent:suspend', 'agent:resume']);
    await member(sql, ORG, TO, 'human');
    await member(sql, ORG, SUS, 'human');
    const a = await sendMessage(sql, { from_agent: 'system', to_agent: TO, speech_act: 'INFORM', scope: 'work', payload: { body: 'orr no org' } });
    const b = await sendMessage(sql, { from_agent: 'system', to_agent: SUS, speech_act: 'INFORM', scope: 'work', payload: { body: 'orr no org, suspended' } });
    await isolateMember(sql, { org_id: ORG, actor: GOV, agent_id: SUS, reason: 'orr suspend', mask: ['*'] });
    await drainOutbox(sql, async () => 'sent' as const, { limit: 100 });
    expect((await rowsFor(sql, a)).map(r => r.state)).toEqual(['sent', 'sent']);
    expect((await rowsFor(sql, b)).map(r => r.skip_reason)).toEqual(['suspended', 'suspended']);
  }, 30_000);
});

describe('channels and links made before the tokens were cut off', () => {
  test('a member isolated with messages:read masked gets no bodies on e-mail or Slack, and cannot point a channel elsewhere (R13 turned around)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orr13';
    const ALICE = 'user:orr13-alice', BOB = 'user:orr13-bob', ADMIN = 'agent:orr13-admin';
    await ensureOrg(sql, ORG, ORG);
    await member(sql, ORG, ALICE, 'human');
    await member(sql, ORG, BOB, 'human');
    await member(sql, ORG, ADMIN, 'service', ['agent:suspend', 'agent:resume']);
    const kp = await generateTestKeyPair();
    const tok = async (sub: string, caps: string[], ts?: number) =>
      (await issueToken(sql, { sub, caps, org: ORG, privateKey: kp.privateKey, aud: 'rest', ...(ts !== undefined ? { ts } : {}) })).token;
    const slackPosts: Array<{ url: string; text: string }> = [];
    const slackFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { text?: string } : {};
      slackPosts.push({ url, text: body.text ?? '' });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const emails: Array<{ to: string; text: string }> = [];
    const emailTransport = async (m: { to: string; text: string }) => { emails.push({ to: m.to, text: m.text }); return true; };
    const keys = ['SEDEON_AUTH_PRIVATE_KEY_PEM', 'SEDEON_AUTH_PUBLIC_KEY_PEM', 'SEDEON_API_REQUIRE_TOKEN', 'SEDEON_OUTBOX_POLL_MS'] as const;
    const prev = keys.map(k => process.env[k]);
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = kp.privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = kp.publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    process.env['SEDEON_OUTBOX_POLL_MS'] = '100';
    const handle = await startServer({ sql, port: 0, kek: null, slackFetch, emailTransport, agentAppUrl: 'http://127.0.0.1/app' });
    const base = `http://127.0.0.1:${handle.server.port}`;
    const call = (token: string, method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    try {
      const bobOld = await tok(BOB, ['messages:send', 'messages:read'], now() - 1_000);
      expect((await call(bobOld, 'PUT', '/api/me/slack', { webhook_url: 'https://hooks.slack.com/services/TORR13/BORR13/before' })).status).toBe(200);
      expect((await call(bobOld, 'PUT', '/api/me/email', { email: 'bob@orr13.example.test' })).status).toBe(200);

      const admin = await tok(ADMIN, ['agent:suspend', 'agent:resume']);
      const sus = await call(admin, 'POST', `/api/agents/${BOB}/suspend`, { reason: 'orr13 contain reads', mask: ['messages:read'] });
      expect(sus.status).toBe(200);

      // His remaining token cannot point a channel elsewhere: a personal channel receives his messages, and messages:read is masked.
      const bobNew = await tok(BOB, ['messages:send', 'messages:read']);
      const repoint = await call(bobNew, 'PUT', '/api/me/slack', { webhook_url: 'https://hooks.slack.com/services/TORR13/BORR13/while-masked' });
      expect(repoint.status).toBe(403);
      expect(await repoint.text()).toContain('messages:read');

      const alice = await tok(ALICE, ['messages:send']);
      const secret = 'orr13-SECRET-BODY';
      const send = await call(alice, 'POST', '/api/messages', { to_agent: BOB, speech_act: 'INFORM', scope: 'work', subject: 'orr13 subj', body: secret });
      expect(send.status).toBe(200);
      const msgId = ((await send.json()) as { id?: string; message_id?: string });
      const id = msgId.id ?? msgId.message_id!;
      await waitFor(async () => (await rowsFor(sql, id)).every(r => r.state === 'skipped' || r.state === 'sent'), { label: 'the outbox rows finish', timeoutMs: 15_000 });
      expect((await rowsFor(sql, id)).map(r => [r.channel, r.state, r.skip_reason])).toEqual([['email', 'skipped', 'isolated'], ['slack', 'skipped', 'isolated']]);
      expect(slackPosts.some(p => p.text.includes(secret))).toBe(false);
      expect(emails.some(e => e.text.includes(secret))).toBe(false);
    } finally {
      await handle.stop();
      keys.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
    }
  }, 40_000);

  test('after a cut-off, the webhook and e-mail set before it are not used until set again — and the person is told', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orr-cut';
    const ALICE = 'user:orr-cut-alice', BOB = 'user:orr-cut-bob', ADMIN = 'user:orr-cut-admin';
    await ensureOrg(sql, ORG, ORG);
    await member(sql, ORG, ALICE, 'human');
    await member(sql, ORG, BOB, 'human');
    await member(sql, ORG, ADMIN, 'human', ['admin:write', 'admin:read']);
    const kp = await generateTestKeyPair();
    const tok = async (sub: string, caps: string[], ts?: number) =>
      (await issueToken(sql, { sub, caps, org: ORG, privateKey: kp.privateKey, aud: 'rest', ...(ts !== undefined ? { ts } : {}) })).token;
    const hooks: string[] = [];
    const slackFetch = (async (input: string | URL | Request) => {
      hooks.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const emails: string[] = [];
    const emailTransport = async (m: { to: string }) => { emails.push(m.to); return true; };
    const keys = ['SEDEON_AUTH_PRIVATE_KEY_PEM', 'SEDEON_AUTH_PUBLIC_KEY_PEM', 'SEDEON_API_REQUIRE_TOKEN', 'SEDEON_OUTBOX_POLL_MS'] as const;
    const prev = keys.map(k => process.env[k]);
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = kp.privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = kp.publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    process.env['SEDEON_OUTBOX_POLL_MS'] = '100';
    const handle = await startServer({ sql, port: 0, kek: null, slackFetch, emailTransport, agentAppUrl: 'http://127.0.0.1/app' });
    const base = `http://127.0.0.1:${handle.server.port}`;
    const call = (token: string, method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const HOOK_OLD = 'https://hooks.slack.com/services/TORRC/BORRC/set-before';
    const HOOK_NEW = 'https://hooks.slack.com/services/TORRC/BORRC/set-after';
    const sendToBob = async (alice: string, n: number): Promise<string> => {
      const r = await call(alice, 'POST', '/api/messages', { to_agent: BOB, speech_act: 'INFORM', scope: 'work', subject: `orr cut ${n}`, body: `orr cut body ${n}` });
      expect(r.status).toBe(200);
      const j = await r.json() as { id?: string; message_id?: string };
      const id = j.id ?? j.message_id!;
      await waitFor(async () => (await rowsFor(sql, id)).every(x => x.state === 'skipped' || x.state === 'sent'), { label: `message ${n} done`, timeoutMs: 15_000 });
      return id;
    };
    try {
      const bobOld = await tok(BOB, ['messages:send', 'messages:read'], now() - 1_000);
      expect((await call(bobOld, 'PUT', '/api/me/slack', { webhook_url: HOOK_OLD })).status).toBe(200);
      expect((await call(bobOld, 'PUT', '/api/me/email', { email: 'old@orr-cut.example.test' })).status).toBe(200);
      const alice = await tok(ALICE, ['messages:send']);

      // CONTROL: before the cut-off both channels carry the message.
      const m1 = await sendToBob(alice, 1);
      expect((await rowsFor(sql, m1)).map(r => r.state)).toEqual(['sent', 'sent']);
      expect(hooks).toEqual([HOOK_OLD]);
      expect(emails).toEqual(['old@orr-cut.example.test']);

      const admin = await tok(ADMIN, ['admin:write', 'admin:read']);
      expect((await call(admin, 'POST', `/api/agents/${encodeURIComponent(BOB)}/revoke-tokens`, { reason: 'orr cut leaked token' })).status).toBe(200);

      const m2 = await sendToBob(alice, 2);
      expect((await rowsFor(sql, m2)).map(r => [r.channel, r.state, r.skip_reason])).toEqual([
        ['email', 'skipped', 'channel_set_before_cutoff'], ['slack', 'skipped', 'channel_set_before_cutoff'],
      ]);
      expect(hooks).toEqual([HOOK_OLD]);
      expect(emails).toEqual(['old@orr-cut.example.test']);
      // An event digest goes through the same channels, under the same rule.
      const evRows = async () => [...await sql<Array<{ channel: string; state: string }>>`
        SELECT channel, state FROM message_outbox WHERE recipient = ${BOB} AND event_agent_id IS NOT NULL ORDER BY channel, id`];
      await recordAgentEvents(sql, [{ agent_id: BOB, org_id: ORG, kind: 'external', source_kind: 'external', source_id: 'orr-cut-ev1',
        group_key: 'external_count:orrcut', line: 'orr cut event line', urgent: true, t: now() }]);
      await waitFor(async () => { const r = await evRows(); return r.length > 0 && r.every(x => x.state === 'sent' || x.state === 'skipped'); },
        { label: 'the event rows finish', timeoutMs: 15_000 });
      expect((await evRows()).every(r => r.state === 'skipped')).toBe(true);
      expect(hooks).toEqual([HOOK_OLD]);
      expect(emails).toEqual(['old@orr-cut.example.test']);

      // Bob, signed in again, is told — and sets them again.
      const bob = await tok(BOB, ['messages:send', 'messages:read']);
      const gs = await (await call(bob, 'GET', '/api/me/slack')).json() as { connected: boolean; set_before_cutoff?: boolean };
      expect(gs).toMatchObject({ connected: true, set_before_cutoff: true });
      const ge = await (await call(bob, 'GET', '/api/me/email')).json() as { email: string | null; set_before_cutoff?: boolean };
      expect(ge).toMatchObject({ email: 'old@orr-cut.example.test', set_before_cutoff: true });
      expect((await call(bob, 'PUT', '/api/me/slack', { webhook_url: HOOK_NEW })).status).toBe(200);
      expect((await call(bob, 'PUT', '/api/me/email', { email: 'new@orr-cut.example.test' })).status).toBe(200);
      expect(((await (await call(bob, 'GET', '/api/me/slack')).json()) as { set_before_cutoff?: boolean }).set_before_cutoff).toBeUndefined();

      const m3 = await sendToBob(alice, 3);
      expect((await rowsFor(sql, m3)).map(r => r.state)).toEqual(['sent', 'sent']);
      expect(hooks).toEqual([HOOK_OLD, HOOK_NEW]);
      expect(emails).toEqual(['old@orr-cut.example.test', 'new@orr-cut.example.test']);
    } finally {
      await handle.stop();
      keys.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
    }
  }, 60_000);

  test('a Slack link made before the cut-off carries no bot message — one made after does', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orr-bot';
    const P = 'agent:orr-bot-p', X = 'user:orr-bot-x';
    await ensureOrg(sql, ORG, ORG);
    await member(sql, ORG, P, 'service', ['messages:send']);
    await member(sql, ORG, X, 'human');
    const KEK = randomBytes(32);
    const t0 = now();
    await setSlackInstall(sql, { slack_team_id: 'T_ORRBOT', org_id: ORG, bot_token: 'xoxb-orr-bot', kek: KEK, ts: t0 });
    await linkSlackUser(sql, 'U_ORRBOT_OLD', 'T_ORRBOT', X, ORG, t0 - 10_000);
    await sql`INSERT INTO subject_token_cutoffs (sub, not_before, set_by, set_at, reason) VALUES (${X}, ${t0 - 5_000}, 'user:orr-bot-admin', ${t0 - 5_000}, 'orr')`;
    const posts: string[] = [];
    const slackFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === 'https://slack.com/api/chat.postMessage') posts.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ ok: true, channel: 'D_ORRBOT', ts: `1700000000.${String(posts.length).padStart(6, '0')}` }));
    }) as unknown as typeof fetch;
    const prevPoll = process.env['SEDEON_OUTBOX_POLL_MS'];
    process.env['SEDEON_OUTBOX_POLL_MS'] = '100';
    const { publicKey } = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey, port: 0, kek: KEK, slackFetch });
    try {
      const m1 = await sendMessage(sql, { from_agent: P, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: ORG, subject: 'orr bot one', payload: { body: 'orr bot body one' } });
      await waitFor(async () => (await rowsFor(sql, m1)).every(r => r.state === 'skipped' || r.state === 'sent'), { label: 'first message done', timeoutMs: 15_000 });
      expect(posts.join('\n')).not.toContain('orr bot one');
      expect((await rowsFor(sql, m1)).find(r => r.channel === 'slack')!.state).toBe('skipped');

      await linkSlackUser(sql, 'U_ORRBOT_NEW', 'T_ORRBOT', X, ORG, now());
      const m2 = await sendMessage(sql, { from_agent: P, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: ORG, subject: 'orr bot two', payload: { body: 'orr bot body two' } });
      await waitFor(async () => (await rowsFor(sql, m2)).every(r => r.state === 'skipped' || r.state === 'sent'), { label: 'second message done', timeoutMs: 15_000 });
      expect(posts.join('\n')).toContain('orr bot two');
      expect(posts.join('\n')).toContain('U_ORRBOT_NEW');
      expect(posts.join('\n')).not.toContain('U_ORRBOT_OLD');
    } finally {
      await handle.stop();
      if (prevPoll === undefined) delete process.env['SEDEON_OUTBOX_POLL_MS']; else process.env['SEDEON_OUTBOX_POLL_MS'] = prevPoll;
    }
  }, 40_000);
});
