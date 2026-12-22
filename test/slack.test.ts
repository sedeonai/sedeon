import { waitFor, settle } from './_wait.ts';
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { buildSlackPayload, setSlackHook, isValidSlackWebhook } from '../src/slack.ts';

afterAll(async () => { await closeTestDb(); });

function randomPort(): number { return 19000 + Math.floor(Math.random() * 800); }

describe('Phase Q — Slack notify', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('buildSlackPayload — includes body + deep link (?msg)', () => {
    const p = buildSlackPayload({
      to_agent: 'agent:pat', from_agent: 'agent:erin', speech_act: 'ASK',
      subject: 'feasibility?', body: 'ship by Q3?', message_id: 'MSG123',
      appBaseUrl: 'http://localhost:5174',
    });
    expect(p.text).toContain('agent:erin');
    expect(p.text).toContain('ASK');
    expect(p.text).toContain('feasibility?');
    expect(p.text).toContain('ship by Q3?');
    expect(p.text).toContain('http://localhost:5174/?msg=MSG123');
  });

  test('webhook URL validation — only https hooks.slack.com passes', () => {
    expect(isValidSlackWebhook('https://hooks.slack.com/services/T/B/x')).toBe(true);
    expect(isValidSlackWebhook('http://hooks.slack.com/x')).toBe(false);
    expect(isValidSlackWebhook('https://evil.com/x')).toBe(false);
    expect(isValidSlackWebhook('not a url')).toBe(false);
  });

  test('sending a message POSTs to the recipient\'s hook (body + link)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';

    const calls: Array<{ url: string; body: string }> = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const handle = await startServer({
      sql, publicKey, port, slackFetch: mockFetch, agentAppUrl: 'http://localhost:5174',
    });
    try {
      await setSlackHook(sql, 'agent:pat', 'https://hooks.slack.com/services/T/B/zzz', Date.now());
      const t = await issueToken(sql, { sub: 'agent:erin', caps: ['messages:send'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:pat', speech_act: 'INFORM', scope: 'work', subject: 'hi pat', body: 'see this' }),
      });
      const sent = await res.json() as { id: string };
      await waitFor(() => calls.length === 1, { label: 'slack webhook call arrived' });
      expect(calls.length).toBe(1);
      expect(calls[0]!.url).toBe('https://hooks.slack.com/services/T/B/zzz');
      expect(calls[0]!.body).toContain('see this');
      expect(calls[0]!.body).toContain(`?msg=${sent.id}`);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('recipient without a hook → no POST (the send itself succeeds)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const calls: number[] = [];
    const mockFetch = (async () => { calls.push(1); return new Response('ok'); }) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey, port, slackFetch: mockFetch });
    try {
      const t = await issueToken(sql, { sub: 'agent:erin', caps: ['messages:send'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:nohook', speech_act: 'INFORM', scope: 'work', subject: 'ping' }),   // an empty message is rejected, so give a subject — this test looks at the hook
      });
      expect(res.status).toBe(200);
      // this checks that nothing arrives — polling is pointless (what is absent stays absent however long we wait).
      await settle(100, 'with a receiver without a hook, there must be no webhook call within this time');
      expect(calls.length).toBe(0);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});
