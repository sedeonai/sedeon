import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken, revokeWithAudit, cutOffSubjectTokens } from '../src/auth.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting } from '../src/meetings.ts';
import { createWakeIntent } from '../src/wake-intents.ts';
import { URGENT_SENDER } from '../src/urgent-reports.ts';
import { recordAgentEvents, readAgentEvents, eventCursor, CONTROL_CHANNEL } from '../src/agent-events.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';

const SAVED = { req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
afterAll(async () => {
  if (SAVED.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED.req;
  await closeTestDb();
});

type Frame = { id?: string; event: string; data: Record<string, unknown> };
async function openStream(base: string, token: string, o: { lastId?: string; consumer?: string } = {}) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events/stream${o.consumer ? `?consumer=${o.consumer}` : ''}`, {
    headers: { authorization: `Bearer ${token}`, ...(o.lastId !== undefined ? { 'last-event-id': o.lastId } : {}) }, signal: ac.signal,
  });
  const frames: Frame[] = [];
  let ended = false;
  if (res.ok && res.body) {
    void (async () => {
      const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, i); buf = buf.slice(i + 2);
            const f: Frame = { event: 'message', data: {} };
            let fields = 0;
            for (const line of raw.split('\n')) {
              if (!line || line.startsWith(':')) continue;
              fields += 1;
              const k = line.indexOf(':'); const field = line.slice(0, k); const val = line.slice(k + 1).replace(/^ /, '');
              if (field === 'id') f.id = val; else if (field === 'event') f.event = val; else if (field === 'data') f.data = JSON.parse(val);
            }
            if (fields > 0) frames.push(f);   // a frame with only comments (connection · keepalive) is not an event (SSE spec)
          }
        }
      } catch { /* disconnected */ }
      ended = true;
    })();
  }
  const next = async (pred: (f: Frame) => boolean, ms = 6000): Promise<Frame | undefined> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const f = frames.find(pred); if (f) return f; await new Promise((r) => setTimeout(r, 50)); }
    return undefined;
  };
  return { res, frames, next, close: () => ac.abort(), ended: () => ended };
}

async function serverWith(sql: DB) {
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  const tok = async (sub: string, org?: string, caps: string[] = ['messages:read', 'messages:send', 'memory:read']) =>
    (await issueToken(sql, { sub, caps, ...(org ? { org } : {}), privateKey }));
  return { handle, base, tok, privateKey, publicKey };
}

describe('message event record', () => {
  test('message event — recipient · reference (without sender) · no content · the fixed reason only as a product marker', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae1';
    await seedOrg(sql, ORG, ['agent:a1', 'agent:b1', 'agent:c1']);
    await sendMessage(sql, { from_agent: 'agent:a1', to_agent: 'agent:b1', cc_agents: ['agent:c1', 'agent:a1'], org_id: ORG, speech_act: 'REQUEST', scope: 'work',
      subject: 'SECRET-SUBJECT-TEXT', payload: { body: 'SECRET-BODY-TEXT', meeting_invite: { meeting_id: 'forged' } } });
    const b = await readAgentEvents(sql, { agent_id: 'agent:b1', after: 0 });
    const c = await readAgentEvents(sql, { agent_id: 'agent:c1', after: 0 });
    const a = await readAgentEvents(sql, { agent_id: 'agent:a1', after: 0 });
    expect(b.map((e) => e.seq)).toEqual([1]);
    expect(c.map((e) => e.seq)).toEqual([1]);
    expect(a).toEqual([]);
    expect(b[0]!.line).toContain('from agent:a1 (REQUEST)');
    expect(c[0]!.line).toContain('copy (cc)');
    for (const e of [...b, ...c]) {
      expect(e.line).not.toContain('SECRET');
      expect(e.line).not.toContain('meeting invitation');
      expect(e.urgent).toBe(false);
    }
    await sendMessage(sql, { from_agent: URGENT_SENDER, to_agent: 'agent:b1', org_id: ORG, speech_act: 'REQUEST', scope: 'urgent:x', subject: 's', payload: { body: 'b' } });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'sync', kind: 'discussion', convener: 'agent:a1', participants: [{ agent_id: 'agent:b1', criticality: 'required' }] });
    const b2 = await readAgentEvents(sql, { agent_id: 'agent:b1', after: 1 });
    expect(b2.map((e) => e.seq)).toEqual([2, 3]);
    expect(b2[0]!.urgent).toBe(true);
    expect(b2[0]!.line).toContain('urgent notice');
    expect(b2[1]!.line).toContain('meeting invitation');
    expect(mid).toBeTruthy();
  });

  test('sequence number = commit order — a second transaction for the same recipient waits until the first commits', async () => {
    const sql = await openTestDb();
    const ev = (t: number) => ({ agent_id: 'agent:ae2', org_id: null, kind: 'message' as const, source_kind: 'message', source_id: `m${t}`, group_key: 'g', line: 'l', t });
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    const order: string[] = [];
    const first = sql.begin(async (tx) => {
      await recordAgentEvents(tx as never, [ev(1)]);
      order.push('first-wrote');
      await hold;
      order.push('first-commit');
    });
    await new Promise((r) => setTimeout(r, 150));
    const second = recordAgentEvents(sql as never, [ev(2)]).then(() => order.push('second-done'));
    await new Promise((r) => setTimeout(r, 300));
    expect(order).toEqual(['first-wrote']);
    expect(await readAgentEvents(sql, { agent_id: 'agent:ae2', after: 0 })).toEqual([]);
    release();
    await first; await second;
    expect(order).toEqual(['first-wrote', 'first-commit', 'second-done']);
    const rows = await readAgentEvents(sql, { agent_id: 'agent:ae2', after: 0 });
    expect(rows.map((r) => [r.seq, r.source_id])).toEqual([[1, 'm1'], [2, 'm2']]);
  });

  test('wake event — only for a newly created intent', async () => {
    const sql = await openTestDb();
    const o = { org_id: 'org:ae3', agent_id: 'agent:ae3', reason: 'urgent_report' as const, source_kind: 'urgent_report', source_id: 'u1' };
    const w1 = await createWakeIntent(sql, o);
    const w2 = await createWakeIntent(sql, o);
    expect(w1.created).toBe(true); expect(w2.created).toBe(false);
    const rows = await readAgentEvents(sql, { agent_id: 'agent:ae3', after: 0 });
    expect(rows.length).toBe(1);
    expect(rows[0]!.kind).toBe('wake');
    expect(rows[0]!.urgent).toBe(true);
    expect(rows[0]!.line).toContain('urgent wake (urgent_report)');
  });
});

describe('disconnect signal', () => {
  test('revocation · bulk revocation go out on sedeon_control', async () => {
    const sql = await openTestDb();
    const got: string[] = [];
    const l = await sql.listen(CONTROL_CHANNEL, (p) => { got.push(p); });
    try {
      await revokeWithAudit(sql, 'jti-ae4', 'user:op');
      await cutOffSubjectTokens(sql as never, { sub: 'agent:ae4', actor: 'user:op', reason: 'test cutoff' });
      const end = Date.now() + 3000;
      while (got.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      const msgs = got.map((g) => JSON.parse(g) as { jti?: string; sub?: string });
      expect(msgs.some((m) => m.jti === 'jti-ae4')).toBe(true);
      expect(msgs.some((m) => m.sub === 'agent:ae4')).toBe(true);
    } finally { await l.unlisten(); }
  });
});

describe('SSE stream', () => {
  test('summary → events · resume by number · a bad number gives resync · closes when revoked', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae5';
    await seedOrg(sql, ORG, ['agent:a5', 'agent:b5']);
    const { handle, base, tok } = await serverWith(sql);
    try {
      const t = await tok('agent:b5', ORG);
      const s1 = await openStream(base, t.token);
      expect(s1.res.status).toBe(200);
      const sum = await s1.next((f) => f.event === 'summary');
      expect(sum).toBeDefined();
      expect(String(sum!.data['note'])).toContain('open messages');
      await sendMessage(sql, { from_agent: 'agent:a5', to_agent: 'agent:b5', org_id: ORG, speech_act: 'ASK', scope: 'work', subject: 'HIDDEN-SUBJ', payload: { body: 'x' } });
      const ev = await s1.next((f) => f.event === 'message');
      expect(ev).toBeDefined();
      expect(ev!.id).toBe('1');
      expect(String(ev!.data['line'])).toContain('from agent:a5 (ASK)');
      expect(JSON.stringify(ev!.data)).not.toContain('HIDDEN-SUBJ');
      // The sent time is recorded right after the write — it can be a little later than when the frame was received
      let d: { delivered_at: string | null } | undefined;
      for (let i = 0; i < 40; i++) {
        [d] = await sql<Array<{ delivered_at: string | null }>>`SELECT delivered_at FROM agent_events WHERE agent_id = 'agent:b5' AND seq = 1`;
        if (d?.delivered_at != null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(d!.delivered_at).not.toBeNull();
      s1.close();
      await sendMessage(sql, { from_agent: 'agent:a5', to_agent: 'agent:b5', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 's', payload: { body: 'y' } });
      const s2 = await openStream(base, t.token, { lastId: '1' });
      const ev2 = await s2.next((f) => f.event === 'message');
      expect(ev2!.id).toBe('2');
      expect(s2.frames.some((f) => f.event === 'summary')).toBe(false);
      s2.close();
      const s3 = await openStream(base, t.token, { lastId: '999' });
      const rs = await s3.next((f) => f.event === 'resync');
      expect(rs).toBeDefined();
      expect(String(rs!.data['reason'])).toContain('not one of yours');
      await revokeWithAudit(sql, t.jti, 'user:op');
      const closed = await s3.next((f) => f.event === 'closed');
      expect(closed).toBeDefined();
      expect(String(closed!.data['reason'])).toContain('revoked');
      s3.close();
    } finally { await handle.stop(); }
  }, 30_000);

  test('server-side cursor — reconnecting without a number after giving back resumes from just after', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae6';
    await seedOrg(sql, ORG, ['agent:a6', 'agent:b6']);
    const { handle, base, tok } = await serverWith(sql);
    try {
      const t = await tok('agent:b6', ORG);
      for (let i = 0; i < 3; i++) await sendMessage(sql, { from_agent: 'agent:a6', to_agent: 'agent:b6', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: `s${i}`, payload: { body: 'b' } });
      const ret = await fetch(`${base}/api/events/returned`, { method: 'POST', headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ consumer: 'resident', upto: 2 }) });
      expect(ret.status).toBe(200);
      expect((await eventCursor(sql, 'agent:b6', 'resident'))!.last_returned_seq).toBe(2);
      const s = await openStream(base, t.token, { consumer: 'resident' });
      const sum = await s.next((f) => f.event === 'summary');
      expect(sum!.data['from']).toBe('server cursor (last returned)');
      const ev = await s.next((f) => f.event === 'message');
      expect(ev!.id).toBe('3');
      expect(s.frames.filter((f) => f.event === 'message').map((f) => f.id)).toEqual(['3']);
      s.close();
      const bad = await fetch(`${base}/api/events/returned`, { method: 'POST', headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ upto: 99 }) });
      expect(bad.status).toBe(400);
    } finally { await handle.stop(); }
  }, 30_000);

  test('membership boundary — anyone who is not a member of the organization claim gets 403 on stream · read · give-back', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:ae7', ['agent:member7']);
    const { handle, base, tok } = await serverWith(sql);
    try {
      const outsider = (await tok('agent:principal7', 'org:ae7')).token;
      expect((await fetch(`${base}/api/events/stream`, { headers: { authorization: `Bearer ${outsider}` } })).status).toBe(403);
      expect((await fetch(`${base}/api/events?after=0`, { headers: { authorization: `Bearer ${outsider}` } })).status).toBe(403);
      expect((await fetch(`${base}/api/events/returned`, { method: 'POST', headers: { authorization: `Bearer ${outsider}`, 'content-type': 'application/json' }, body: '{"upto":1}' })).status).toBe(403);
      expect((await fetch(`${base}/api/events/stream`)).status).toBe(401);
      const member = (await tok('agent:member7', 'org:ae7')).token;
      const s = await openStream(base, member);
      expect(s.res.status).toBe(200);
      s.close();
    } finally { await handle.stop(); }
  }, 20_000);
});

describe('MCP', () => {
  const connect = async (opts: Parameters<typeof buildMcpServer>[0]) => {
    const server = await buildMcpServer(opts);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'ae', version: '0' });
    await c.connect(ct);
    return c;
  };
  type R = { content: Array<{ type: string; text: string }>; isError?: boolean };

  test('events.wait (through the server) — if an event arrives while waiting it returns at once and advances the server cursor', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae8';
    await seedOrg(sql, ORG, ['agent:a8', 'agent:b8']);
    const { handle, base, tok } = await serverWith(sql);
    let c: Client | null = null;
    try {
      const t = await tok('agent:b8', ORG);
      c = await connect({ apiUrl: base, apiToken: t.token, userId: ORG });
      const t0 = Date.now();
      setTimeout(() => { void sendMessage(sql, { from_agent: 'agent:a8', to_agent: 'agent:b8', org_id: ORG, speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } }); }, 700);
      const r = (await c.callTool({ name: 'events.wait', arguments: { timeout_s: 15 } })) as R;
      const out = JSON.parse(r.content[0]!.text) as { note: string; events: Array<{ seq: number; line: string }> };
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(out.events.length).toBe(1);
      expect(out.events[0]!.line).toContain('from agent:a8 (REQUEST)');
      const end = Date.now() + 3000;
      let cur = await eventCursor(sql, 'agent:b8', 'resident');
      while ((cur?.last_returned_seq ?? 0) < 1 && Date.now() < end) { await new Promise((x) => setTimeout(x, 50)); cur = await eventCursor(sql, 'agent:b8', 'resident'); }
      expect(cur!.last_returned_seq).toBe(out.events[0]!.seq);
      const again = (await c.callTool({ name: 'events.wait', arguments: { timeout_s: 1 } })) as R;
      expect(JSON.parse(again.content[0]!.text).note).toContain('no new events');
    } finally { await c?.close(); await handle.stop(); }
  }, 30_000);

  test('a session whose stream closed — events.wait answers at once with a refusal (reason · destination), not "call again"', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae14';
    await seedOrg(sql, ORG, ['agent:a14', 'agent:b14']);
    const { handle, base, privateKey } = await serverWith(sql);
    let c: Client | null = null;
    try {
      // Issued a second before the cutoff: a token issued in the same millisecond is not before it, and its stream would open.
      const t = await issueToken(sql, { sub: 'agent:b14', caps: ['messages:read', 'messages:send', 'memory:read'], org: ORG, privateKey, ts: now() - 1_000 });
      await cutOffSubjectTokens(sql, { sub: 'agent:b14', actor: 'user:op' });
      c = await connect({ apiUrl: base, apiToken: t.token, userId: ORG });
      const t0 = Date.now();
      const r = (await c.callTool({ name: 'events.wait', arguments: { timeout_s: 20 } })) as R;
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain('event stream for this session is closed');
      expect(r.content[0]!.text).toContain('do not call it again');
      expect(r.content[0]!.text).not.toContain('keep waiting');
    } finally { await c?.close(); await handle.stop(); }
  }, 30_000);

  test('end-of-result line (stream on) — a separate block · the first block JSON unchanged · only when something is new', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae9';
    await seedOrg(sql, ORG, ['agent:a9', 'agent:b9']);
    const { handle, base, tok } = await serverWith(sql);
    let c: Client | null = null;
    try {
      const t = await tok('agent:b9', ORG);
      c = await connect({ apiUrl: base, apiToken: t.token, userId: ORG, events: 'stream' });
      await new Promise((x) => setTimeout(x, 800));                                  // time for the stream to attach
      await sendMessage(sql, { from_agent: 'agent:a9', to_agent: 'agent:b9', org_id: ORG, speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } });
      await new Promise((x) => setTimeout(x, 800));
      const r = (await c.callTool({ name: 'messages.inbox', arguments: {} })) as R;
      const tail = r.content.at(-1)!.text;
      expect(tail.startsWith('[events] since your last check:')).toBe(true);
      expect(tail).toContain('from agent:a9 (REQUEST)');
      expect(() => JSON.parse(r.content[0]!.text)).not.toThrow();
      const r2 = (await c.callTool({ name: 'messages.inbox', arguments: {} })) as R;
      expect(r2.content.some((b) => b.text.startsWith('[events]'))).toBe(false);
    } finally { await c?.close(); await handle.stop(); }
  }, 30_000);

  test('events.wait (direct) — on first use it starts from now · afterwards it returns events', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae10';
    await seedOrg(sql, ORG, ['agent:a10', 'agent:b10']);
    await sendMessage(sql, { from_agent: 'agent:a10', to_agent: 'agent:b10', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 'old', payload: { body: 'b' } });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:b10', caps: ['messages:read', 'memory:read'], org: ORG, privateKey })).token;
    const c = await connect({ sql, apiToken: token, userId: ORG, publicKey });
    try {
      const first = JSON.parse(((await c.callTool({ name: 'events.wait', arguments: { timeout_s: 0 } })) as R).content[0]!.text) as { events: unknown[]; state?: string };
      expect(first.events).toEqual([]);
      expect(first.state).toContain('open messages');
      setTimeout(() => { void sendMessage(sql, { from_agent: 'agent:a10', to_agent: 'agent:b10', org_id: ORG, speech_act: 'REQUEST', scope: 'work', subject: 'new', payload: { body: 'b' } }); }, 500);
      const r = JSON.parse(((await c.callTool({ name: 'events.wait', arguments: { timeout_s: 10 } })) as R).content[0]!.text) as { events: Array<{ seq: number }> };
      expect(r.events.map((e) => e.seq)).toEqual([2]);
      expect((await eventCursor(sql, 'agent:b10', 'resident'))!.last_returned_seq).toBe(2);
    } finally { await c.close(); }
  }, 30_000);

  test('a resident MCP under the runner (through the server) starts from the resident cursor (from the beginning if none) — returns events from before startup · an interactive one starts from now', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae15';
    await seedOrg(sql, ORG, ['agent:a15', 'agent:b15', 'agent:c15', 'agent:d15']);
    const { handle, base, tok, privateKey, publicKey } = await serverWith(sql);
    let runner: Client | null = null, interactive: Client | null = null, direct: Client | null = null;
    try {
      for (const to of ['agent:b15', 'agent:c15', 'agent:d15']) {
        await sendMessage(sql, { from_agent: 'agent:a15', to_agent: to, org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 'before start', payload: { body: 'b' } });
      }
      runner = await connect({ apiUrl: base, apiToken: (await tok('agent:b15', ORG)).token, userId: ORG, underRunner: true });
      const t0 = Date.now();
      const r1 = JSON.parse(((await runner.callTool({ name: 'events.wait', arguments: { timeout_s: 10 } })) as R).content[0]!.text) as { events: Array<{ line: string }> };
      expect(Date.now() - t0).toBeLessThan(8_000);
      expect(r1.events.length).toBe(1);
      expect(r1.events[0]!.line).toContain('from agent:a15 (INFORM)');
      interactive = await connect({ apiUrl: base, apiToken: (await tok('agent:c15', ORG)).token, userId: ORG });
      const r2 = JSON.parse(((await interactive.callTool({ name: 'events.wait', arguments: { timeout_s: 1 } })) as R).content[0]!.text) as { events: unknown[] };
      expect(r2.events).toEqual([]);
      const dTok = (await issueToken(sql, { sub: 'agent:d15', caps: ['messages:read', 'memory:read'], org: ORG, privateKey })).token;
      direct = await connect({ sql, apiToken: dTok, userId: ORG, publicKey, underRunner: true });
      const r3 = JSON.parse(((await direct.callTool({ name: 'events.wait', arguments: { timeout_s: 0 } })) as R).content[0]!.text) as { events: Array<{ line: string }> };
      expect(r3.events.length).toBe(1);
    } finally { await runner?.close(); await interactive?.close(); await direct?.close(); await handle.stop(); }
  }, 30_000);
});

test('a number outside retention gives resync (after cleanup)', async () => {
  const sql = await openTestDb();
  const { pruneAgentEvents, resumePoint, AGENT_EVENT_RETENTION_MS } = await import('../src/agent-events.ts');
  const old = now() - AGENT_EVENT_RETENTION_MS - 60_000;
  await recordAgentEvents(sql as never, [1, 2, 3].map((i) => ({ agent_id: 'agent:ae11', org_id: null, kind: 'message' as const, source_kind: 'message', source_id: `m${i}`, group_key: 'g', line: 'l', t: old })));
  await recordAgentEvents(sql as never, [{ agent_id: 'agent:ae11', org_id: null, kind: 'message' as const, source_kind: 'message', source_id: 'm4', group_key: 'g', line: 'l', t: now() }]);
  expect(await pruneAgentEvents(sql, now())).toBeGreaterThanOrEqual(3);
  expect((await resumePoint(sql, 'agent:ae11', 1)).resync).toContain('no longer kept');
  expect((await resumePoint(sql, 'agent:ae11', 3)).resync).toBeNull();
});

describe('cascade limit', () => {
  test('the same thread · same pair more than 6 times within the window is delayed — urgent · another pair · another thread are not', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae12';
    await seedOrg(sql, ORG, ['agent:a12', 'agent:b12', 'agent:c12']);
    const root = await sendMessage(sql, { from_agent: 'agent:a12', to_agent: 'agent:b12', org_id: ORG, speech_act: 'ASK', scope: 'work', subject: 'q', payload: { body: '0' } });
    let prev = root;
    for (let i = 1; i <= 6; i++) {   // root + 6 replies = delayed from the 7th (for the same recipient b12, up to 6 are immediate)
      prev = await sendMessage(sql, { from_agent: 'agent:a12', to_agent: 'agent:b12', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 'r', payload: { body: String(i) }, reply_to: prev });
    }
    const b = await readAgentEvents(sql, { agent_id: 'agent:b12', after: 0 });
    expect(b.length).toBe(7);
    expect(b.slice(0, 6).every((e) => e.release_at === null)).toBe(true);
    expect(b[6]!.release_at).not.toBeNull();
    await sendMessage(sql, { from_agent: URGENT_SENDER, to_agent: 'agent:b12', org_id: ORG, speech_act: 'REQUEST', scope: 'urgent:x', subject: 'u', payload: { body: 'u' }, reply_to: prev });
    await sendMessage(sql, { from_agent: 'agent:c12', to_agent: 'agent:b12', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 'o', payload: { body: 'o' }, reply_to: prev });
    await sendMessage(sql, { from_agent: 'agent:a12', to_agent: 'agent:b12', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 'n', payload: { body: 'n' } });
    const tail = await readAgentEvents(sql, { agent_id: 'agent:b12', after: 7 });
    expect(tail.map((e) => e.release_at)).toEqual([null, null, null]);
    expect(tail[0]!.urgent).toBe(true);
  });

  test('a delayed event does not wake the wait early · an urgent one wakes it at once', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ae13';
    await seedOrg(sql, ORG, ['agent:a13', 'agent:b13']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:b13', caps: ['messages:read', 'memory:read'], org: ORG, privateKey })).token;
    const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'ae13', version: '0' });
    await c.connect(ct);
    type R = { content: Array<{ type: string; text: string }> };
    try {
      const root = await sendMessage(sql, { from_agent: 'agent:a13', to_agent: 'agent:b13', org_id: ORG, speech_act: 'ASK', scope: 'work', subject: 'q', payload: { body: '0' } });
      let prev = root;
      for (let i = 1; i <= 5; i++) prev = await sendMessage(sql, { from_agent: 'agent:a13', to_agent: 'agent:b13', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 'r', payload: { body: String(i) }, reply_to: prev });
      await c.callTool({ name: 'events.wait', arguments: { timeout_s: 0 } });
      const t0 = Date.now();
      setTimeout(() => { void sendMessage(sql, { from_agent: 'agent:a13', to_agent: 'agent:b13', org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 'r', payload: { body: '7' }, reply_to: prev }); }, 300);
      const r = JSON.parse(((await c.callTool({ name: 'events.wait', arguments: { timeout_s: 4 } })) as R).content[0]!.text) as { note: string; events: Array<{ held_until?: number }> };
      expect(Date.now() - t0).toBeGreaterThanOrEqual(3500);
      expect(r.events.length).toBe(1);
      expect(r.events[0]!.held_until).toBeGreaterThan(Date.now());
      expect(r.note).toContain('held');
      const t1 = Date.now();
      setTimeout(() => { void sendMessage(sql, { from_agent: URGENT_SENDER, to_agent: 'agent:b13', org_id: ORG, speech_act: 'REQUEST', scope: 'urgent:y', subject: 'u', payload: { body: 'u' } }); }, 300);
      const u = JSON.parse(((await c.callTool({ name: 'events.wait', arguments: { timeout_s: 8 } })) as R).content[0]!.text) as { events: Array<{ urgent: boolean }> };
      expect(Date.now() - t1).toBeLessThan(6000);
      expect(u.events[0]!.urgent).toBe(true);
    } finally { await c.close(); }
  }, 30_000);
});
