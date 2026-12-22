import { waitFor } from './_wait.ts';
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { buildEmailText, setAgentEmail, isValidEmail, type EmailTransport } from '../src/email.ts';

afterAll(async () => { await closeTestDb(); });
function randomPort(): number { return 19200 + Math.floor(Math.random() * 190); }

describe('Phase R+ — email outbound', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('EM-1: text body includes the message body + ?msg deep link', () => {
    const text = buildEmailText({
      to_agent: 'agent:alice', from_agent: 'agent:ceo', speech_act: 'ASK',
      subject: 'feasibility?', body: 'ship by Q3?', message_id: 'MID1', appBaseUrl: 'http://localhost:5174',
    }, false);
    expect(text).toContain('ship by Q3?');
    expect(text).toContain('http://localhost:5174/?msg=MID1');
    expect(isValidEmail('a@b.com')).toBe(true);
    expect(isValidEmail('nope')).toBe(false);
  });

  test('EM-2: message emails to_agent + cc that have addresses; skips those without', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';

    const calls: Array<{ to: string; text: string }> = [];
    const transport: EmailTransport = async ({ to, subject, text }) => { void subject; calls.push({ to, text }); return true; };
    const handle = await startServer({ sql, publicKey, port, emailTransport: transport, agentAppUrl: 'http://localhost:5174' });
    try {
      await setAgentEmail(sql, 'agent:alice', 'alice@acme.com', Date.now());
      await setAgentEmail(sql, 'agent:sam', 'sam@acme.com', Date.now());

      const t = await issueToken(sql, { sub: 'agent:ceo', caps: ['messages:send'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:alice', cc_agents: ['agent:sam', 'agent:erin'], speech_act: 'INFORM', scope: 'work', subject: 'fyi', body: 'hello team' }),
      });
      const sent = await res.json() as { id: string };
      // It is fire-and-forget, so wait for arrival — a fixed sleep falls short under load.
      await waitFor(() => calls.length === 2, { label: '2 email sends (alice, sam) arrived' });

      const tos = calls.map(c => c.to).sort();
      expect(tos).toEqual(['alice@acme.com', 'sam@acme.com']);
      expect(calls.every(c => c.text.includes(`?msg=${sent.id}`))).toBe(true);
      expect(calls.every(c => c.text.includes('hello team'))).toBe(true);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});
