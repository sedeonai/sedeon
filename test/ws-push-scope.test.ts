// What the server pushes over a WebSocket goes only where the connection may look: an organization's governance updates, meeting signals and
// inbox signals reach connections of that organization (a connection with no organization is server-level and gets them all), and a meeting
// signal reaches only a connection whose token may read meetings — as the message push already did.
import { wsProtocols } from './_ws.ts';
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting } from '../src/meetings.ts';
import { waitFor, settle } from './_wait.ts';

afterAll(async () => { await closeTestDb(); });

const A = 'org:wps-a', B = 'org:wps-b';
const A1 = 'agent:wps-a1', X = 'user:wps-x', NOCAP = 'agent:wps-nocap', B1 = 'agent:wps-b1', MWA = 'user:wps-mwa', MWB = 'user:wps-mwb';
type J = Record<string, unknown>;

async function member(sql: DB, id: string, orgs: string[]): Promise<void> {
  const t = now();
  await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at) VALUES (${id}, ${id.startsWith('user:') ? 'human' : 'service'}, 'active', ${orgs[0]!}, ${t}, ${t}) ON CONFLICT (agent_id) DO NOTHING`;
  for (const o of orgs) await addOrgMember(sql, o, id);
}

describe('WebSocket pushes stay inside the connection\'s organization and capabilities', () => {
  test('governance updates, meeting signals and inbox signals', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, A, A);
    await ensureOrg(sql, B, B);
    await member(sql, A1, [A]);
    await member(sql, X, [A, B]);
    await member(sql, NOCAP, [A]);
    await member(sql, B1, [B]);
    await member(sql, MWA, [A]);
    await member(sql, MWB, [B]);
    const kp = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey: kp.publicKey, port: 0, kek: null });
    const port = handle.server.port;
    const tok = async (sub: string, caps: string[], org: string) => (await issueToken(sql, { sub, caps, org, privateKey: kp.privateKey })).token;
    const open = async (token: string) => {
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(token));
      await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws upgrade failed')); });
      const frames: J[] = [];
      ws.onmessage = (e) => { frames.push(JSON.parse(String(e.data)) as J); };
      return { ws, frames };
    };
    const sockets: WebSocket[] = [];
    try {
      const a1 = await open(await tok(A1, ['messages:read', 'messages:send', 'memory:read'], A));
      const xa = await open(await tok(X, ['messages:read', 'memory:read'], A));
      const xb = await open(await tok(X, ['messages:read', 'memory:read'], B));
      const nocap = await open(await tok(NOCAP, ['messages:send'], A));
      const b1 = await open(await tok(B1, ['messages:read', 'memory:read'], B));
      sockets.push(a1.ws, xa.ws, xb.ws, nocap.ws, b1.ws);
      await waitFor(async () => {
        const h = await (await fetch(`http://localhost:${port}/health`)).json() as { connections?: number };
        return (h.connections ?? 0) >= 5;
      }, { label: 'five connections registered' });
      const updates = (f: J[], kind: string) => f.filter(x => x['type'] === 'org_context_updated' && x['kind'] === kind).length;

      // An organization's governance update.
      const mission = await fetch(`http://localhost:${port}/api/org/mission`, {
        method: 'PUT', headers: { Authorization: `Bearer ${await tok(MWA, ['mission:write'], A)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'wps mission A' }),
      });
      expect(mission.status).toBe(200);
      await waitFor(() => updates(a1.frames, 'mission') === 1 && updates(xa.frames, 'mission') === 1, { label: 'A connections told of A\'s mission' });
      await settle(400, 'B connections must not be told of A\'s mission');
      expect(updates(b1.frames, 'mission')).toBe(0);
      expect(updates(xb.frames, 'mission')).toBe(0);
      const missionB = await fetch(`http://localhost:${port}/api/org/mission`, {
        method: 'PUT', headers: { Authorization: `Bearer ${await tok(MWB, ['mission:write'], B)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'wps mission B' }),
      });
      expect(missionB.status).toBe(200);
      await waitFor(() => updates(b1.frames, 'mission') === 1 && updates(xb.frames, 'mission') === 1, { label: 'B connections told of B\'s mission (control)' });
      expect(updates(a1.frames, 'mission')).toBe(1);

      // A meeting signal in A: X's A connection is told, X's B connection and a connection that may not read meetings are not.
      const mid = await createMeeting(sql, { org_id: A, topic: 'wps sync', kind: 'discussion', convener: A1,
        participants: [{ agent_id: X, criticality: 'required' }, { agent_id: NOCAP, criticality: 'optional' }] });
      const turn = await fetch(`http://localhost:${port}/api/meetings/${mid}/turns`, {
        method: 'POST', headers: { Authorization: `Bearer ${await tok(A1, ['messages:send', 'memory:read'], A)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'wps turn' }),
      });
      expect(turn.status).toBe(200);
      const meetingFrames = (f: J[]) => f.filter(x => x['type'] === 'meeting' && x['meeting_id'] === mid).length;
      await waitFor(() => meetingFrames(xa.frames) >= 1, { label: 'X\'s A connection gets the meeting signal' });
      await settle(400, 'the B connection and the connection without meeting read must not get it');
      expect(meetingFrames(xb.frames)).toBe(0);
      expect(meetingFrames(nocap.frames)).toBe(0);

      // An inbox signal for a message of A.
      await sendMessage(sql, { from_agent: A1, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: A, payload: { body: 'wps body' } });
      await waitFor(() => updates(xa.frames, 'inbox') === 1, { label: 'X\'s A connection gets the inbox signal' });
      await settle(400, 'X\'s B connection must not get A\'s inbox signal');
      expect(updates(xb.frames, 'inbox')).toBe(0);
      await sendMessage(sql, { from_agent: A1, to_agent: NOCAP, speech_act: 'INFORM', scope: 'work', org_id: A, payload: { body: 'wps body 2' } });
      await settle(400, 'a connection that may not read messages is not told of one');
      expect(updates(nocap.frames, 'inbox')).toBe(0);
    } finally {
      for (const s of sockets) s.close();
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  }, 40_000);
});
