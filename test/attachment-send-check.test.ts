import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { putAttachment, MAX_ATTACHMENTS_PER_MESSAGE } from '../src/attachments.ts';
import { createMeeting, postTurn, getTurns } from '../src/meetings.ts';

// Being listed on a message is what lets its sender and recipients download a file — so a sender may list only files it can already receive,
// and within its own organization.

const ORG_A = 'org:attsend-a';
const ORG_B = 'org:attsend-b';
const ALICE = 'agent:attsend-alice';   // org A, uploads
const BOB = 'agent:attsend-bob';       // org A, receives
const CAROL = 'agent:attsend-carol';   // org A
const EVE = 'agent:attsend-eve';       // org B
const FRANK = 'agent:attsend-frank';   // org B
const BADMIN = 'user:attsend-badmin';  // org B, admin:read
const DUAL = 'agent:attsend-dual';     // a member of A and of B
const RES_CAPS = ['memory:read', 'messages:read', 'messages:send'];
const SECRET = 'org A plan bytes';

afterAll(async () => { await closeTestDb(); });

async function member(sql: DB, id: string, kind: 'human' | 'service', caps: string[], org: string): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${kind}, ${sql.json({ caps } as never)}, 'active', ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, org, id);
}

async function setup() {
  clearRevokedForTest();
  const sql = await openTestDb();
  await ensureOrg(sql, ORG_A, ORG_A);
  await ensureOrg(sql, ORG_B, ORG_B);
  for (const id of [ALICE, BOB, CAROL]) await member(sql, id, 'service', RES_CAPS, ORG_A);
  for (const id of [EVE, FRANK]) await member(sql, id, 'service', RES_CAPS, ORG_B);
  await member(sql, BADMIN, 'human', ['admin:read', 'memory:read', 'messages:read'], ORG_B);
  await member(sql, DUAL, 'service', RES_CAPS, ORG_A);
  await addOrgMember(sql, ORG_B, DUAL);
  const keys = await generateTestKeyPair();
  const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0 });
  const base = `http://localhost:${handle.server.port}`;
  const tok = async (sub: string, caps: string[], org: string) =>
    (await issueToken(sql, { sub, caps, org, privateKey: keys.privateKey, ttl_sec: 3600, aud: 'rest', actor: sub, issuer_kind: 'login' })).token;
  const get = (path: string, t: string) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${t}` } });
  const send = async (t: string, body: Record<string, unknown>) => {
    const r = await fetch(`${base}/api/messages`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Record<string, unknown> };
  };
  const stop = async () => {
    if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    await handle.stop();
  };
  return { sql, base, tok, get, send, stop };
}

describe('attachments named on a message', () => {
  test('a sender cannot reach a file it may not receive by naming it, and a missing id reads the same', async () => {
    const s = await setup();
    try {
      const alice = await s.tok(ALICE, RES_CAPS, ORG_A);
      const bob = await s.tok(BOB, RES_CAPS, ORG_A);
      const eve = await s.tok(EVE, RES_CAPS, ORG_B);
      const badmin = await s.tok(BADMIN, ['admin:read', 'memory:read', 'messages:read'], ORG_B);
      const fd = new FormData();
      fd.append('file', new File([new TextEncoder().encode(SECRET)], 'plan.txt', { type: 'text/plain' }));
      const up = await fetch(`${s.base}/api/files`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: fd });
      expect(up.status).toBe(200);
      const X = (await up.json() as { id: string }).id;

      // The uploader attaches it — the stored entry is the file's own name and size, not what the request said.
      const sent = await s.send(alice, { to_agent: BOB, speech_act: 'INFORM', scope: 'work', attachments: [{ id: X, filename: 'other.exe', size_bytes: 1 }] });
      expect(sent.status).toBe(200);
      const [row] = await s.sql<Array<{ payload: { attachments: unknown[] } }>>`SELECT payload FROM messages WHERE id = ${sent.body['id'] as string}`;
      expect(row!.payload.attachments).toEqual([{ id: X, filename: 'plan.txt', size_bytes: SECRET.length }]);
      expect(await (await s.get(`/api/files/${X}`, bob)).text()).toBe(SECRET);

      // A recipient may pass a file it received on within its organization.
      const fwd = await s.send(bob, { to_agent: CAROL, speech_act: 'INFORM', scope: 'work', attachments: [{ id: X }] });
      expect(fwd.status).toBe(200);
      // A member of both organizations who received it in A cannot carry it into B.
      expect((await s.send(alice, { to_agent: DUAL, speech_act: 'INFORM', scope: 'work', attachments: [{ id: X }] })).status).toBe(200);
      const dualInB = await s.tok(DUAL, RES_CAPS, ORG_B);
      const carried = await s.send(dualInB, { to_agent: FRANK, speech_act: 'INFORM', scope: 'x', attachments: [{ id: X }] });
      expect(carried.status).toBe(400);
      expect(String(carried.body['error'])).toContain(`cannot attach file ${X}`);

      // Another organization's member naming the id is refused, and gains nothing.
      const forge = await s.send(eve, { to_agent: FRANK, speech_act: 'INFORM', scope: 'x', attachments: [{ id: X, filename: 'a', size_bytes: 1 }] });
      expect(forge.status).toBe(400);
      expect(String(forge.body['error'])).toContain(`cannot attach file ${X}`);
      expect((await s.get(`/api/files/${X}`, eve)).status).toBe(403);
      expect((await s.get(`/api/files/${X}/text`, eve)).status).toBe(403);
      expect((await s.get(`/api/files/${X}`, badmin)).status).toBe(403);

      // A made-up id gets the same answer, and naming it does not turn a 403 into a 404.
      const fake = '01ZZZZZZZZZZZZZZZZZZZZZZZZ';
      const fakeSend = await s.send(eve, { to_agent: FRANK, speech_act: 'INFORM', scope: 'x', attachments: [{ id: fake }] });
      expect(fakeSend.status).toBe(400);
      expect(String(fakeSend.body['error'])).toBe(String(forge.body['error']).replace(X, fake));
      expect((await s.get(`/api/files/${fake}`, eve)).status).toBe(403);

      // Entries that are not { id } objects, and too many entries, are refused.
      for (const bad of [[null], [X], [{ filename: 'a' }], 'X']) {
        const r = await s.send(alice, { to_agent: BOB, speech_act: 'INFORM', scope: 'work', body: 'x', attachments: bad });
        expect(r.status).toBe(400);
      }
      const many = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, () => ({ id: X }));
      expect((await s.send(alice, { to_agent: BOB, speech_act: 'INFORM', scope: 'work', attachments: many })).status).toBe(400);
      const [cnt] = await s.sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM messages WHERE from_agent IN (${EVE}, ${FRANK}) OR (from_agent = ${DUAL} AND org_id = ${ORG_B})`;
      expect(cnt!.n).toBe(0);
    } finally { await s.stop(); }
  });

  test('a meeting turn attaches only files its speaker may receive, of the meeting\'s organization', async () => {
    const s = await setup();
    try {
      const mine = await putAttachment(s.sql, { filename: 'spec.pdf', content_type: 'application/pdf', data: new Uint8Array(64).fill(7), uploaded_by: EVE });
      const theirs = await putAttachment(s.sql, { filename: 'plan.pdf', content_type: 'application/pdf', data: new Uint8Array(32).fill(9), uploaded_by: ALICE });
      const mid = await createMeeting(s.sql, { org_id: ORG_B, topic: 'files', kind: 'discussion', convener: EVE, participants: [{ agent_id: FRANK }] });
      await expect(postTurn(s.sql, { meeting_id: mid, from_agent: EVE, text: 'see', attachments: [{ id: theirs.id, filename: 'plan.pdf', size_bytes: 32 }] }))
        .rejects.toThrow(`cannot attach file ${theirs.id}`);
      await expect(postTurn(s.sql, { meeting_id: mid, from_agent: EVE, text: 'see', attachments: [null as never] })).rejects.toThrow(/each attachment must be an object/);
      await postTurn(s.sql, { meeting_id: mid, from_agent: EVE, text: 'see', attachments: [{ id: mine.id, filename: 'renamed.pdf', size_bytes: 1 }] });
      const turns = await getTurns(s.sql, mid);
      expect(turns.map(t => t.attachments)).toEqual([[{ id: mine.id, filename: 'spec.pdf', size_bytes: 64 }]]);
    } finally { await s.stop(); }
  });

  test('a turn stored with a malformed attachment entry is read without it', async () => {
    const s = await setup();
    try {
      const mid = await createMeeting(s.sql, { org_id: ORG_B, topic: 'files', kind: 'discussion', convener: EVE, participants: [{ agent_id: FRANK }] });
      const turn = await postTurn(s.sql, { meeting_id: mid, from_agent: EVE, text: 'see' });
      await s.sql`UPDATE messages SET payload = ${s.sql.json({ body: 'see', attachments: [null, 'x', { id: 'F1', filename: 'a.pdf', size_bytes: 1 }] } as never)} WHERE id = ${turn.id}`;
      const turns = await getTurns(s.sql, mid);
      expect(turns[0]!.attachments).toEqual([{ id: 'F1', filename: 'a.pdf', size_bytes: 1 }]);
    } finally { await s.stop(); }
  });

  test('a file whose name is not Latin-1, or holds a line break, still downloads under its name', async () => {
    const s = await setup();
    try {
      const alice = await s.tok(ALICE, RES_CAPS, ORG_A);
      const names = ['보고서 2026.txt', 'line\r\nbreak.txt', 'quote"back\\slash.txt', '😀.txt'];
      for (const name of names) {
        const att = await putAttachment(s.sql, { filename: name, content_type: 'text/plain', data: new TextEncoder().encode('x'), uploaded_by: ALICE });
        const r = await s.get(`/api/files/${att.id}`, alice);
        expect(r.status).toBe(200);
        expect(await r.text()).toBe('x');
        const cd = r.headers.get('content-disposition')!;
        const star = /filename\*=UTF-8''([^;]+)/.exec(cd)![1]!;
        expect(decodeURIComponent(star)).toBe(name.replace(/[\r\n]/g, ''));
        expect(/filename="([\x20-\x7e]*)"/.test(cd)).toBe(true);
      }
    } finally { await s.stop(); }
  });
});
