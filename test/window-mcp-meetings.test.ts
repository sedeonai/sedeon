import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { createMeeting, closeMeeting, meetingListNote } from '../src/meetings.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import type { ListWindow } from '../src/list-window.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';

type R = { content: Array<{ text: string }>; isError?: boolean };
const SAVED = { req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
afterAll(async () => {
  if (SAVED.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED.req;
  await closeTestDb();
});

async function modes(sql: DB, org: string, sub: string, caps: string[]) {
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub, caps, org, privateKey })).token;
  const clients: Array<[string, Client]> = [];
  for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: org }], ['direct', { sql, apiToken: token, userId: org, publicKey }]] as const) {
    const server = await buildMcpServer(opts);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: `wmcp-${label}`, version: '0' });
    await c.connect(ct);
    clients.push([label, c]);
  }
  const direct = clients.find(([l]) => l === 'direct')![1];
  return { clients, direct, stop: async () => { for (const [, c] of clients) await c.close(); await handle.stop(); } };
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<R> => (await c.callTool({ name, arguments: args })) as R;
const json = <T>(r: R): T => JSON.parse(r.content[0]!.text) as T;

type MList = {
  note: string; window: ListWindow; state: string | null; next_before?: string; omitted_closed?: number; more?: string;
  waiting_on_you?: { total: number; note: string; invites?: Array<{ meeting_id: string }> };
  meetings: Array<{ id: string; state: string }>;
};

describe('meeting.list — window · state · continuing · meetings awaiting me', () => {
  test('1 open + 12 closed — default 10 · the rest by next_before · open filter · an unknown state is refused · same lines in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp4';
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER]);
    const t0 = now() - 3_600_000;
    const open = await createMeeting(sql, { org_id: ORG, topic: 'still open', kind: 'discussion', convener: PEER, participants: [{ agent_id: ME, criticality: 'required' }], ts: t0 });
    const closed: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await createMeeting(sql, { org_id: ORG, topic: `closed ${i}`, kind: 'sync', convener: ME, ts: t0 + 1000 * (i + 1) });
      await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: ME, ts: t0 + 1000 * (i + 1) + 500 });
      closed.push(id);
    }
    const newestClosed = [...closed].reverse();
    const { clients, stop } = await modes(sql, ORG, ME, ['meeting:convene', 'memory:read']);
    const notes: Record<string, string[]> = {};
    try {
      for (const [label, c] of clients) {
        const d = json<MList>(await call(c, 'meeting.list'));
        expect(d.meetings.map(m => m.id), label).toEqual([open, ...newestClosed.slice(0, 10)]);
        expect(d.window, label).toEqual({ shown: 11, total: 13, omitted: 2, more: true, limit: 10, order: 'not closed first, newest first; then closed, most recently closed first' });
        expect(d.omitted_closed, label).toBe(2);
        expect(d.next_before, label).toBe(newestClosed[9]);
        expect(d.more, label).toBe(`older closed meetings: pass before="${newestClosed[9]}"`);
        expect(d.state, label).toBeNull();
        expect(d.note, label).toBe(meetingListNote({ window: d.window, next_before: newestClosed[9]!, state: null }));
        expect(d.waiting_on_you?.total, label).toBe(1);
        expect(d.waiting_on_you?.invites?.map(x => x.meeting_id), label).toEqual([open]);

        const older = json<MList>(await call(c, 'meeting.list', { before: d.next_before }));
        expect(older.meetings.map(m => m.id), label).toEqual(newestClosed.slice(10));
        expect(older.window.more, label).toBe(false);
        expect(older.next_before, label).toBeUndefined();
        expect(older.omitted_closed, label).toBeUndefined();

        const live = json<MList>(await call(c, 'meeting.list', { state: 'open' }));
        expect(live.meetings.map(m => m.id), label).toEqual([open]);
        expect(live.state, label).toBe('open');
        expect(live.omitted_closed, label).toBeUndefined();
        expect(live.note, label).toContain('meetings not closed (all shown');

        const bogus = await call(c, 'meeting.list', { state: 'active' });
        expect(bogus.isError, label).toBe(true);
        const mixed = await call(c, 'meeting.list', { state: 'in_session', before: newestClosed[9] });
        expect(mixed.isError, label).toBe(true);
        notes[label] = [d.note, older.note, live.note];
      }
      expect(notes['api']).toEqual(notes['direct']);
    } finally { await stop(); }
  });

  test('when nothing is awaited, only the count and one line are included', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp4b';
    await seedOrg(sql, ORG, ['agent:me']);
    const { direct, stop } = await modes(sql, ORG, 'agent:me', ['memory:read']);
    try {
      const d = json<MList>(await call(direct, 'meeting.list'));
      expect(d.waiting_on_you).toEqual({ total: 0, note: 'Nothing in a meeting is waiting on you: no unanswered required invitation and no open call.' });
      expect(d.note).toBe('0 meetings (all shown · not closed first, newest first; then closed, most recently closed first)');
    } finally { await stop(); }
  });
});

describe('organization scope of direct meeting tools', () => {
  test('a meeting of another organization gives "meeting not found" for get, reveal and spawn_decision alike · its own organization is unchanged', async () => {
    const sql = await openTestDb();
    const A = 'org:wmcp5a', B = 'org:wmcp5b';
    await seedOrg(sql, A, ['agent:me']);
    await seedOrg(sql, B, ['agent:other']);
    const mine = await createMeeting(sql, { org_id: A, topic: 'mine', kind: 'ideation', convener: 'agent:me' });
    const theirs = await createMeeting(sql, { org_id: B, topic: 'theirs — confidential agenda', kind: 'ideation', convener: 'agent:other' });
    const { clients, direct, stop } = await modes(sql, A, 'agent:me', ['meeting:convene', 'memory:read']);
    try {
      const got = await call(direct, 'meeting.get', { meeting_id: theirs });
      expect(got.isError).toBe(true);
      expect(got.content[0]!.text).toBe('meeting not found');
      expect(got.content[0]!.text).not.toContain('confidential agenda');
      const own = await call(direct, 'meeting.get', { meeting_id: mine });
      expect(own.isError ?? false).toBe(false);
      expect(json<{ meeting: { id: string } }>(own).meeting.id).toBe(mine);
      for (const name of ['meeting.reveal', 'meeting.spawn_decision']) {
        const r = await call(direct, name, { meeting_id: theirs });
        expect(r.isError, name).toBe(true);
        expect(r.content[0]!.text, name).toBe('meeting not found');
      }
      const viaApi = await call(clients.find(([l]) => l === 'api')![1], 'meeting.get', { meeting_id: theirs });
      expect(viaApi.isError).toBe(true);
      expect(viaApi.content[0]!.text).not.toContain('confidential agenda');
    } finally { await stop(); }
  });
});

describe('direct meeting.close — organization of the minutes job', () => {
  test('the org_id of the generate_minutes job is the organization of the meeting (organization alerts and metrics count it)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp6';
    await seedOrg(sql, ORG, ['agent:me']);
    const m = await createMeeting(sql, { org_id: ORG, topic: 'to close', kind: 'discussion', convener: 'agent:me' });
    const { direct, stop } = await modes(sql, ORG, 'agent:me', ['meeting:convene', 'memory:read']);
    try {
      const r = await call(direct, 'meeting.close', { meeting_id: m, outcome: 'findings_captured' });
      expect(r.isError ?? false).toBe(false);
      const jobs = await sql<Array<{ org_id: string | null }>>`
        SELECT org_id FROM jobs WHERE kind = 'generate_minutes' AND payload->>'meeting_id' = ${m}`;
      expect(jobs.map(j => j.org_id)).toEqual([ORG]);
    } finally { await stop(); }
  });
});
