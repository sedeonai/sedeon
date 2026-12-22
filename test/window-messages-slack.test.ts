import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { sendMessage, ackMessage, INBOX_ORDER_TEXT } from '../src/messages.ts';
import { handleSlashCommand, linkSlackUser } from '../src/slack-inbound.ts';
import { buildNotificationPayload, SLACK_SECTION_MAX_CHARS } from '../src/slack-bot.ts';
import {
  claimDueOutbox, finishOutbox, listOutbox, recipientDeliveryHealth, outboxCounts, OUTBOX_MAX_ATTEMPTS,
} from '../src/message-outbox.ts';
import type { SlackInstall } from '../src/slack-install.ts';

afterAll(async () => { await closeTestDb(); });

const ERIN = 'agent:erin', PAT = 'agent:pat', SAM = 'agent:sam';

describe('WS-1 /sedeon inbox', () => {
  test('of 14 open ones 10 are shown, and the note gives the total · number not shown · newest time · how to see the rest · new is newest first', async () => {
    const sql = await openTestDb();
    await linkSlackUser(sql, 'U_ERIN', 'T1', ERIN, null, now());
    const t0 = now() - 1_000_000;
    for (let i = 0; i < 12; i++) await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, speech_act: 'INFORM', subject: `old-${i}`, scope: 's', ts: t0 + i * 10 });
    await sendMessage(sql, { from_agent: PAT, to_agent: SAM, cc_agents: [ERIN], speech_act: 'INFORM', subject: 'cc-note', scope: 's', ts: t0 + 500 });
    await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, speech_act: 'REQUEST', subject: 'newest request', scope: 's', ts: t0 + 600 });

    const r = await handleSlashCommand(sql, { user_id: 'U_ERIN', text: 'inbox' });
    const [head, ...rest] = r.text.split('\n');
    expect(head).toContain('showing 10 of 14 open messages');
    expect(head).toContain(INBOX_ORDER_TEXT.oldest);
    expect(head).toContain('4 not shown');
    expect(head).toContain(`newest not shown: ${new Date(t0 + 600).toISOString()}`);
    expect(head).toContain('/sedeon inbox new');
    expect(head).toContain('/sedeon ack <id>');
    expect(rest.filter(l => l.startsWith('• ')).length).toBe(10);
    expect(r.text).toContain('old-0');
    expect(r.text).not.toContain('newest request');

    const n = await handleSlashCommand(sql, { user_id: 'U_ERIN', text: 'inbox new' });
    const items = n.text.split('\n').filter(l => l.startsWith('• '));
    expect(items[0]).toContain('newest request');
    expect(items[1]).toContain('cc-note');
    expect(items[1]).toContain('(cc)');
    expect(n.text.split('\n')[0]).toContain(INBOX_ORDER_TEXT.newest);
    expect(n.text).not.toContain('old-0');

    expect((await handleSlashCommand(sql, { user_id: 'U_ERIN', text: 'inbox sideways' })).text).toContain('Usage');
  });

  test('says so when all are shown · the old sentence when empty', async () => {
    const sql = await openTestDb();
    await linkSlackUser(sql, 'U_ERIN', 'T1', ERIN, null, now());
    expect((await handleSlashCommand(sql, { user_id: 'U_ERIN', text: 'inbox' })).text).toContain('No open messages');
    const id = await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, speech_act: 'ASK', subject: 'one', scope: 's' });
    const r = await handleSlashCommand(sql, { user_id: 'U_ERIN', text: 'inbox' });
    expect(r.text.split('\n')[0]).toContain('1 open messages (all shown');
    await ackMessage(sql, { message_id: id, actor: ERIN });
    expect((await handleSlashCommand(sql, { user_id: 'U_ERIN', text: 'help' })).text).toContain('/sedeon inbox new');
  });
});

describe('Slack notification blocks', () => {
  const base = {
    install: {} as SlackInstall, kek: Buffer.alloc(32), to_slack_user_id: 'U1', from_agent: PAT, speech_act: 'INFORM',
    message_id: 'MSG_LONG', appBaseUrl: 'http://localhost:5174',
  };
  const sectionTexts = (p: ReturnType<typeof buildNotificationPayload>): string[] =>
    p.blocks.filter(b => b['type'] === 'section').map(b => String((b['text'] as { text: string }).text));

  test('a long body · long title is cut within the section cap with a marker (remaining characters · where the full text is) · the top-level text is the full text', () => {
    const body = 'x'.repeat(5000) + ' THE-END';
    const p = buildNotificationPayload({ ...base, subject: 's'.repeat(4000), body });
    for (const t of sectionTexts(p)) expect(t.length).toBeLessThanOrEqual(3000);
    const bodySection = sectionTexts(p)[2]!;
    expect(bodySection.startsWith('x'.repeat(SLACK_SECTION_MAX_CHARS))).toBe(true);
    expect(bodySection).toContain(`… [+${body.length - SLACK_SECTION_MAX_CHARS} chars — open in sedeon (button below) for the full text]`);
    expect(sectionTexts(p)[1]).toContain('chars — open in sedeon');
    expect(p.text).toContain('THE-END');
    expect(JSON.stringify(p.blocks)).toContain('"action_id":"sedeon_ack_MSG_LONG"');
  });

  test('a short body stays as it is — no marker is added', () => {
    const p = buildNotificationPayload({ ...base, subject: 'hello', body: 'short body' });
    expect(sectionTexts(p).slice(1)).toEqual(['*hello*', 'short body']);
    expect(p.text).not.toContain('chars —');
  });
});

describe('send outbox — the reading side', () => {
  async function failForGood(sql: DB, t: number, error: string): Promise<void> {
    for (let k = 0; k < OUTBOX_MAX_ATTEMPTS; k++) {
      const rows = await claimDueOutbox(sql, { t: t + k * 3_600_000, limit: 100 });
      for (const row of rows) {
        if (row.channel === 'slack') await finishOutbox(sql, row, { error }, t + k * 3_600_000);
        else await finishOutbox(sql, row, 'sent', t + k * 3_600_000);
      }
    }
  }

  test('failures with retries exhausted show in the list · recipient status — org boundary · recipient · cursor · COUNT with the same WHERE', async () => {
    const sql = await openTestDb();
    const t = now() - 100 * 3_600_000;
    for (let i = 0; i < 3; i++) await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, speech_act: 'INFORM', subject: `n-${i}`, scope: 's', ts: t + i });
    await sql`UPDATE message_outbox SET org_id = 'org:a'`;
    await sendMessage(sql, { from_agent: PAT, to_agent: SAM, speech_act: 'INFORM', subject: 'other org', scope: 's', ts: t + 10 });
    await sql`UPDATE message_outbox SET org_id = 'org:b' WHERE recipient = ${SAM}`;
    await failForGood(sql, t + 100, 'invalid_blocks: ' + 'e'.repeat(800));

    expect((await outboxCounts(sql, { org_id: 'org:a' })).failed).toBe(3);
    const page1 = await listOutbox(sql, { org_id: 'org:a', limit: 2 });
    expect(page1.rows.map(r => [r.recipient, r.channel, r.state])).toEqual([[ERIN, 'slack', 'failed'], [ERIN, 'slack', 'failed']]);
    expect(page1.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'newest first' });
    const page2 = await listOutbox(sql, { org_id: 'org:a', limit: 2, before: page1.next_before! });
    expect([page2.rows.length, page2.window.more, page2.next_before]).toEqual([1, false, null]);
    expect((await listOutbox(sql, { org_id: 'org:b' })).rows.map(r => r.recipient)).toEqual([SAM]);
    expect((await listOutbox(sql, { recipient: SAM })).window.total).toBe(1);
    expect((await listOutbox(sql, { org_id: 'org:a', states: ['sent'] })).window.total).toBe(3);
    expect(page1.rows[0]!.last_error!.startsWith('invalid_blocks: ')).toBe(true);
    expect(page1.rows[0]!.last_error).toContain('chars — full text in the server log');
    await expect(listOutbox(sql, { before: 'nope' })).rejects.toThrow(/unknown before cursor/);
    // D11: another organization's row id is not a cursor here — it reads as unknown, so whether it exists does not leak.
    const samRow = (await listOutbox(sql, { org_id: 'org:b' })).rows[0]!.id;
    await expect(listOutbox(sql, { org_id: 'org:a', before: samRow })).rejects.toThrow(/unknown before cursor/);

    const health = await recipientDeliveryHealth(sql, { recipient: ERIN, org_id: 'org:a' });
    const slack = health.find(h => h.channel === 'slack')!;
    const email = health.find(h => h.channel === 'email')!;
    expect([slack.last_state, slack.failed_since_last_sent, slack.last_sent_at, slack.in_flight]).toEqual(['failed', 3, null, 0]);
    expect(slack.last_error).toContain('invalid_blocks');
    expect([email.last_state, email.last_error, email.failed_since_last_sent]).toEqual(['sent', null, 0]);
    expect(email.last_sent_at).not.toBeNull();
    expect(await recipientDeliveryHealth(sql, { recipient: 'agent:nobody' })).toEqual([]);
  });
});
