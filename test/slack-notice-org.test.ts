import { test, expect, describe, afterAll } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { recordAgentEvents } from '../src/agent-events.ts';
import { setSlackInstall } from '../src/slack-install.ts';
import { linkSlackUser, slackLinkCarriesOrg } from '../src/slack-inbound.ts';
import { waitFor } from './_wait.ts';

// The bot of a Slack workspace can read what it posts there, so an organization's notices go out only through a workspace that organization
// installed and a link made in it: a member of two organizations, linked in one organization's workspace, gets the other's notices elsewhere or not at all.

const A = 'org:slnote-a', B = 'org:slnote-b';
const X = 'user:slnote-x', P = 'agent:slnote-p', Q = 'agent:slnote-q';
const KEK = randomBytes(32);
const SAVED_POLL = process.env['SEDEON_OUTBOX_POLL_MS'];

afterAll(async () => { await closeTestDb(); });

describe('which Slack link carries a notice', () => {
  test('the workspace must be the notice\'s organization\'s and the link made in it; a notice with no organization goes through any link', () => {
    // link organization, workspace organization, notice organization, carried
    const cases: Array<[string | null, string, string | null, boolean]> = [
      [A, A, A, true],
      [A, A, B, false],      // another organization's notice
      [B, A, B, false],      // a link made with B's code in A's workspace — A's bot would read B's notice
      [B, A, A, false],      // and that link does not carry A's notice either
      [A, B, A, false],      // the workspace now belongs to B (removed and installed again)
      [null, A, A, true],    // a link with no organization: the workspace decides
      [null, A, B, false],
      [A, A, null, true],    // a system notice
      [B, A, null, true],
    ];
    for (const [link, workspace, notice, want] of cases) {
      expect(slackLinkCarriesOrg({ org_id: link }, { org_id: workspace }, notice), `${link} ${workspace} ${notice}`).toBe(want);
    }
  });
});

describe('Slack notices of a member of two organizations', () => {
  test('the other organization\'s message notices and event digests do not go to the workspace the link was made in', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, A, A);
    await ensureOrg(sql, B, B);
    const t0 = now();
    for (const [id, kind, orgs] of [[X, 'human', [A, B]], [P, 'service', [A]], [Q, 'service', [B]]] as const) {
      await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at) VALUES (${id}, ${kind}, 'active', ${orgs[0]}, ${t0}, ${t0})`;
      for (const o of orgs) await addOrgMember(sql, o, id);
    }
    await setSlackInstall(sql, { slack_team_id: 'T_SLNOTE_A', org_id: A, bot_token: 'xoxb-bot-a', kek: KEK, ts: t0 });
    await linkSlackUser(sql, 'U_SLNOTE', 'T_SLNOTE_A', X, A, t0);

    const posts: string[] = [];   // the body of every chat.postMessage call
    const slackFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === 'https://slack.com/api/chat.postMessage') posts.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ ok: true, channel: 'D_SLNOTE', ts: `1700000000.${String(posts.length).padStart(6, '0')}` }));
    }) as unknown as typeof fetch;
    process.env['SEDEON_OUTBOX_POLL_MS'] = '100';
    const { publicKey } = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey, port: 0, kek: KEK, slackFetch });
    try {
      const inA = await sendMessage(sql, { from_agent: P, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: A, subject: 'slnote subject A', payload: { body: 'slnote body A' } });
      const inB = await sendMessage(sql, { from_agent: Q, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: B, subject: 'slnote subject B', payload: { body: 'slnote body B' } });
      const t = now();
      await recordAgentEvents(sql, [
        { agent_id: X, org_id: A, kind: 'external', source_kind: 'external', source_id: 'slnote-a', group_key: 'external_count:slnote', line: 'slnote event line A', urgent: true, t },
        { agent_id: X, org_id: B, kind: 'external', source_kind: 'external', source_id: 'slnote-b', group_key: 'external_count:slnote', line: 'slnote event line B', urgent: true, t },
      ]);
      const slackRows = async () => [...await sql<Array<{ message_id: string | null; org_id: string | null; state: string }>>`
        SELECT message_id, org_id, state FROM message_outbox WHERE recipient = ${X} AND channel = 'slack' ORDER BY org_id, message_id NULLS LAST`];
      await waitFor(async () => { const r = await slackRows(); return r.length === 4 && r.every((x) => x.state === 'sent' || x.state === 'skipped'); },
        { label: 'every Slack row of the member done', timeoutMs: 20_000 });
      expect((await slackRows()).map((r) => [r.org_id, r.message_id ?? 'event', r.state])).toEqual([
        [A, inA, 'sent'], [A, 'event', 'sent'], [B, inB, 'skipped'], [B, 'event', 'skipped'],
      ]);
      const sent = posts.join('\n');
      expect(sent).toContain('slnote subject A');
      expect(sent).toContain('slnote event line A');
      for (const s of ['slnote subject B', 'slnote body B', 'slnote event line B', inB]) expect(sent).not.toContain(s);
    } finally {
      await handle.stop();
      if (SAVED_POLL === undefined) delete process.env['SEDEON_OUTBOX_POLL_MS']; else process.env['SEDEON_OUTBOX_POLL_MS'] = SAVED_POLL;
    }
  });
});
