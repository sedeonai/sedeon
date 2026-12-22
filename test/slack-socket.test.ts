import { waitFor } from './_wait.ts';
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  wireSocketClient, startSlackSocket, clearSlackSocketForTest,
  type SlackSocketLike,
} from '../src/slack-socket.ts';
import { linkSlackUser, issueLinkCode, clearLinkCodesForTest } from '../src/slack-inbound.ts';
import { recordSlackThread, setSlackInstall } from '../src/slack-install.ts';
import { sendMessage, inbox } from '../src/messages.ts';

afterAll(async () => { await closeTestDb(); });

class StubClient extends EventEmitter implements SlackSocketLike {
  started = 0; disconnected = 0;
  async start(): Promise<void> { this.started++; }
  async disconnect(): Promise<void> { this.disconnected++; }
}

describe('Socket Mode wiring', () => {
  beforeEach(async () => { await openTestDb(); clearLinkCodesForTest(); clearSlackSocketForTest(); });

  test('slash event → calls handleSlashCommand, passes the response payload to ack', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, { slack_team_id: 'T_ACME', org_id: 'org:acme', bot_token: 'xoxb-acme', kek: randomBytes(32), ts: now() });
    const code = issueLinkCode('agent:erin', 'org:acme');
    const client = new StubClient();
    wireSocketClient(sql, client);

    let acked: any = null;
    client.emit('slash_commands', {
      body: { user_id: 'U_ERIN', team_id: 'T_ACME', command: '/sedeon', text: `link ${code}` },
      ack: async (resp: any) => { acked = resp; },
    });
    // wait for the condition, not a fixed sleep — a fixed sleep falls short under load.
    await waitFor(() => acked !== null, { label: 'slash command ack' });
    expect(acked).not.toBeNull();
    expect(acked.text).toContain('Linked');
  });

  test('events_api (message, thread reply) → handleMessageEvent → creates a reply', async () => {
    const sql = await openTestDb();
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin', speech_act: 'ASK',
      subject: 'feasibility?', scope: 'test', ts: now(),
    });
    await linkSlackUser(sql, 'U_ERIN', 'T_ACME', 'agent:erin', null, now());
    await recordSlackThread(sql, { channel_id: 'C1', thread_ts: '1700.0001', message_id: id, agent_id: 'agent:erin', ts: now() });

    const client = new StubClient();
    wireSocketClient(sql, client);

    let acked = false;
    client.emit('message', {
      event: { type: 'message', user: 'U_ERIN', channel: 'C1', thread_ts: '1700.0001', text: 'ship by Q3' },
      ack: async () => { acked = true; },
    });
    // ack is called early in the handler, so wait for the side effect, not for ack.
    await waitFor(async () => (await inbox(sql, { agent_id: 'agent:pat' })).length === 1,
      { label: 'slack message → arrived in pat inbox' });
    expect(acked).toBe(true);
    const patInbox = await inbox(sql, { agent_id: 'agent:pat' });
    expect(patInbox.length).toBe(1);
    expect(patInbox[0]!.from_agent).toBe('agent:erin');
  });

  test('interactive (block_actions, Ack button) → handleBlockAction → acks', async () => {
    const sql = await openTestDb();
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin', speech_act: 'ASK',
      subject: 'x', scope: 'test', ts: now(),
    });
    await linkSlackUser(sql, 'U_ERIN', 'T_ACME', 'agent:erin', null, now());

    const client = new StubClient();
    wireSocketClient(sql, client);

    let acked = false;
    client.emit('interactive', {
      body: {
        type: 'block_actions',
        user: { id: 'U_ERIN' },
        actions: [{ action_id: `sedeon_ack_${id}` }],
      },
      ack: async () => { acked = true; },
    });
    await waitFor(async () => (await inbox(sql, { agent_id: 'agent:erin' })).length === 0,
      { label: 'inbox emptied after block_action' });
    expect(acked).toBe(true);
    expect((await inbox(sql, { agent_id: 'agent:erin' })).length).toBe(0);
  });

  test('startSlackSocket — injects clientFactory + calls start. A second start disconnects the existing client', async () => {
    const sql = await openTestDb();
    let made: StubClient[] = [];
    const factory = () => { const c = new StubClient(); made.push(c); return c; };
    const h1 = await startSlackSocket({ sql, appToken: 'xapp-1', clientFactory: factory });
    expect(made[0]!.started).toBe(1);
    expect(made[0]!.disconnected).toBe(0);
    const h2 = await startSlackSocket({ sql, appToken: 'xapp-1', clientFactory: factory });
    expect(made[0]!.disconnected).toBe(1);
    expect(made[1]!.started).toBe(1);
    await h2.stop();
    expect(made[1]!.disconnected).toBe(1);
    await h1.stop();
  });

  test('handler throws → ack fallback (slash gets an ephemeral error) · dispatch continues', async () => {
    const sql = await openTestDb();
    const client = new StubClient();
    wireSocketClient(sql, client);
    let acked: any = null;
    client.emit('slash_commands', {
      body: { user_id: '', command: '/sedeon', text: 'inbox' },
      ack: async (resp: any) => { acked = resp; },
    });
    await waitFor(() => acked !== null, { label: 'slack ack (response payload)' });
    expect(acked).not.toBeNull();
  });
});
