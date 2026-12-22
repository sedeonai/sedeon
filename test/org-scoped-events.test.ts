import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting } from '../src/meetings.ts';
import { createWakeIntent } from '../src/wake-intents.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';

// A member of two organizations has one event sequence — a token of one organization is told of that organization's events and of those of none.

const A = 'org:orgev-a', B = 'org:orgev-b';
const DUAL = 'agent:orgev-dual', AONLY = 'agent:orgev-aonly', BONLY = 'agent:orgev-bonly';
const SAVED = process.env['SEDEON_API_REQUIRE_TOKEN'];

afterAll(async () => {
  if (SAVED === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED;
  await closeTestDb();
});

const send = (sql: DB, from: string, org: string | null, subject: string) => sendMessage(sql, {
  from_agent: from, to_agent: DUAL, speech_act: 'INFORM', scope: 'work', subject, ...(org ? { org_id: org } : {}) });

async function setup() {
  const sql = await openTestDb();
  await seedOrg(sql, A, [DUAL, AONLY]);
  await seedOrg(sql, B, [DUAL, BONLY]);
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  const tok = async (org: string) => (await issueToken(sql, { sub: DUAL, caps: ['messages:read'], org, privateKey })).token;
  const inA = await send(sql, AONLY, A, 'a');
  const inB = await send(sql, BONLY, B, 'b');
  const none = await send(sql, 'system:orgev', null, 'none');
  return { sql, handle, base, tok, inA, inB, none };
}

/** The message ids named in event lines. */
const named = (lines: string[]): string[] => lines.map((l) => /message (\S+)$/.exec(l)?.[1]).filter((x): x is string => !!x).sort();

type Frame = { id?: string; event: string; data: Record<string, unknown> };
function openStream(base: string, token: string) {
  const ac = new AbortController();
  const frames: Frame[] = [];
  const ready = fetch(`${base}/api/events/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal }).then((res) => {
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
                if (field === 'id') f.id = val; else if (field === 'event') f.event = val; else if (field === 'data') f.data = JSON.parse(val) as Record<string, unknown>;
              }
              if (fields > 0) frames.push(f);   // a frame of comments only (connected · keepalive) is not an event
            }
          }
        } catch { /* closed */ }
      })();
    }
    return res;
  });
  const next = async (pred: (f: Frame) => boolean, ms = 8000): Promise<Frame | undefined> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const f = frames.find(pred); if (f) return f; await new Promise((r) => setTimeout(r, 50)); }
    return undefined;
  };
  return { ready, frames, next, close: () => ac.abort() };
}

describe('events of a member of two organizations', () => {
  test('the event page of a token of one organization leaves out the other\'s events', async () => {
    const s = await setup();
    try {
      for (const [org, mine] of [[A, s.inA], [B, s.inB]] as const) {
        const r = await fetch(`${s.base}/api/events?after=0`, { headers: { authorization: `Bearer ${await s.tok(org)}` } });
        expect(r.status).toBe(200);
        const body = await r.json() as { rows: Array<{ line: string }>; withheld?: number; window: { total: number } };
        expect(named(body.rows.map((x) => x.line))).toEqual([mine, s.none].sort());
        expect(body.withheld).toBeUndefined();
        expect(body.window.total).toBe(2);
      }
    } finally { await s.handle.stop(); }
  }, 30_000);

  test('the event stream of a token of one organization counts and sends that organization\'s events and those of none', async () => {
    const s = await setup();
    // A meeting and an urgent wake in each organization wait on the member.
    for (const [org, convener] of [[A, AONLY], [B, BONLY]] as const) {
      await createMeeting(s.sql, { org_id: org, topic: 'sync', kind: 'discussion', convener, participants: [{ agent_id: DUAL, criticality: 'required' }] });
      await createWakeIntent(s.sql, { org_id: org, agent_id: DUAL, reason: 'urgent_report', source_kind: 'urgent_report', source_id: `orgev-${org}`, t: now() });
    }
    const st = openStream(s.base, await s.tok(A));
    try {
      expect((await st.ready).status).toBe(200);
      // A new stream opens with what is open now: the A message, the A meeting's invitation and the message of no organization; the A
      // meeting; the A wake.
      const summary = await st.next((f) => f.event === 'summary');
      expect([summary?.data['inbox_open'], summary?.data['meetings_waiting'], summary?.data['wakes_open']]).toEqual([3, 1, 1]);
      const inA = await send(s.sql, AONLY, A, 'a2');
      await send(s.sql, BONLY, B, 'b2');
      const none = await send(s.sql, 'system:orgev', null, 'none2');
      expect(await st.next((f) => typeof f.data['line'] === 'string' && (f.data['line'] as string).endsWith(none))).toBeDefined();
      // The stream sends in order: the B event came between the other two, so had it been sent it would be here.
      expect(named(st.frames.map((f) => f.data['line']).filter((l): l is string => typeof l === 'string'))).toEqual([inA, none].sort());
    } finally { st.close(); await s.handle.stop(); }
  }, 30_000);
});
