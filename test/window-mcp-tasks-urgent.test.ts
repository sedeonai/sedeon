import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now, contentHash, type DB } from '../src/db.ts';
import { enqueueTask, claimTask, deliverTask, cancelTask, reclaimStaleTasks, CLAIM_TIMEOUT_MS, AVAILABLE_ORDER_RANKED, MY_OPEN_ORDER } from '../src/execqueue.ts';
import { sendMessage } from '../src/messages.ts';
import { createUrgentReport, urgentListNote } from '../src/urgent-reports.ts';
import { putAttachment } from '../src/attachments.ts';
import { recallNote } from '../src/memory.ts';
import { declassifyListNote } from '../src/declassify-queue.ts';
import { windowNote, type ListWindow } from '../src/list-window.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { seedOrg, startTestServer, insertFact, insertBelief } from './adversarial/_helpers.ts';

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
async function member(sql: DB, org: string, id: string, status: 'active' | 'suspended' = 'active'): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, 'service', NULL, ${status}, ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET status = EXCLUDED.status, org_id = EXCLUDED.org_id`;
  await seedOrg(sql, org, [id]);
}
const workerGrants = (org: string, agent: string) => ({ org_id: org, agent_id: agent, caps: ['task:claim'], acl: ['task:claim'], tools: [] as string[] });

describe('task.list default — window of the claimable list', () => {
  test('7 claimable, limit 3 — through to the end by after · how many of how many · same lines in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp14';
    await seedOrg(sql, ORG, ['agent:me', 'agent:boss']);
    const t0 = now() - 1_000_000;
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `c-${i}`, label: `claimable ${i}`, producer: 'agent:boss' }, t0 + i * 10)).id);
    type T = { note: string; window: ListWindow; next_cursor: string | null; rows: Array<{ id: string }> };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['task:claim']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const p1 = json<T>(await call(c, 'task.list', { limit: 3 }));
        expect(p1.rows.map(r => r.id), label).toEqual(ids.slice(0, 3));
        expect(p1.window, label).toEqual({ shown: 3, total: 7, omitted: 4, more: true, limit: 3, order: AVAILABLE_ORDER_RANKED });
        expect(p1.next_cursor, label).not.toBeNull();
        expect(p1.note, label).toBe(`showing 3 of 7 claimable tasks (${AVAILABLE_ORDER_RANKED}) — 4 not shown; pass after:"${p1.next_cursor}" for the next 3`);
        const p2 = json<T>(await call(c, 'task.list', { limit: 3, after: p1.next_cursor }));
        expect(p2.rows.map(r => r.id), label).toEqual(ids.slice(3, 6));
        const p3 = json<T>(await call(c, 'task.list', { limit: 3, after: p2.next_cursor }));
        expect(p3.rows.map(r => r.id), label).toEqual(ids.slice(6));
        expect(p3.window.more, label).toBe(false);
        expect(p3.next_cursor, label).toBeNull();
        const bad = await call(c, 'task.list', { after: 'not-a-cursor' });
        expect(bad.isError, label).toBe(true);
        seen[label] = [p1.note, p2.note, p3.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('task.list mine — open ones are counted too', () => {
  test('53 open — carries the 50 waiting longest and says 3 were left out (before: newest 50 · counted from a truncated array)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp15';
    const ME = 'agent:me';
    await seedOrg(sql, ORG, [ME]);
    const t0 = now() - 1_000_000;
    const ids: string[] = [];
    for (let i = 0; i < 53; i++) ids.push((await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `m-${i}`, label: `mine ${i}`, producer: ME }, t0 + i * 10)).id);
    type M = { note: string; windows: { open: ListWindow; closed: ListWindow }; rows: Array<{ id: string }>; omitted_open?: number; more_open?: string; omitted_closed?: number };
    const { clients, stop } = await modes(sql, ORG, ME, ['task:claim', 'memory:read']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const m = json<M>(await call(c, 'task.list', { mine: true }));
        expect(m.rows.length, label).toBe(50);
        expect(m.rows.map(r => r.id), label).not.toContain(ids[52]);
        expect(m.rows.map(r => r.id), label).toContain(ids[0]!);
        expect(m.omitted_open, label).toBe(3);
        expect(m.more_open, label).toContain('3 open tasks not shown');
        expect(m.windows.open, label).toEqual({ shown: 50, total: 53, omitted: 3, more: true, limit: 50, order: MY_OPEN_ORDER });
        expect(m.windows.closed.total, label).toBe(0);
        expect(m.note, label).toStartWith('showing 50 of 53 open tasks');
        expect(m.omitted_closed, label).toBeUndefined();
        const bad = await call(c, 'task.list', { mine: true, status: 'open' });
        expect(bad.isError, label).toBe(true);
        seen[label] = [m.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('acceptance queue — counted with COUNT', () => {
  test('23 submitted — the default call gives a 20-item summary + awaiting_total 23 · awaiting_acceptance is a note · window comes after product_rule', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp16';
    await seedOrg(sql, ORG, ['agent:me', 'agent:w', 'agent:boss']);
    const t0 = now() - 1_000_000;
    for (let i = 0; i < 23; i++) {
      const id = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `aw-${i}`, label: `deliverable ${i}`, producer: 'agent:boss' }, t0 + i * 10)).id;
      await claimTask(sql, { id, worker_id: 'agent:w', grants: workerGrants(ORG, 'agent:w'), ts: t0 + i * 10 + 1 });
      expect(await deliverTask(sql, { id, worker_id: 'agent:w', output: `output ${i}`, ts: t0 + i * 10 + 2 })).toBe(true);
    }
    type D = { awaiting_your_decision?: Array<{ id: string; observations_total: number }>; awaiting_total?: number; awaiting_more?: string; awaiting_how?: string };
    type A = { product_rule: string; note: string; window: ListWindow; rows: unknown[] };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['task:claim', 'task:complete']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const d = json<D>(await call(c, 'task.list'));
        expect(d.awaiting_your_decision?.length, label).toBe(20);
        expect(d.awaiting_your_decision?.[0]?.observations_total, label).toBe(0);
        expect(d.awaiting_total, label).toBe(23);
        expect(d.awaiting_more, label).toBe('showing 20 of 23 — task.list {awaiting_acceptance:true} returns all 23');
        for (const token of ['awaiting_acceptance:true', 'task.accept', 'observations']) expect(d.awaiting_how, label).toContain(token);
        // 23 rows exceed the response limit (24,000 chars) — the response guard splits into pages (first block = '[split into pages]' header · second = envelope + first page rows).
        const page = await call(c, 'task.list', { awaiting_acceptance: true });
        expect(page.content.length, label).toBe(2);
        expect(page.content[0]!.text, label).toContain('[split into pages]');
        const a = JSON.parse(page.content[1]!.text) as A;
        expect(Object.keys(a), label).toEqual(['product_rule', 'note', 'window', 'rows']);
        // The tool emits indented JSON (26,685 chars) and the guard re-emits it compacted — at this size the 23 rows all fit in one page (the last page)
        expect(page.content[0]!.text, label).toContain('items 1–23 of 23');
        expect(a.rows.length, label).toBe(23);
        expect(a.window, label).toEqual({ shown: 23, total: 23, omitted: 0, more: false, limit: 100, order: 'oldest submission first' });
        expect(a.note, label).toBe(windowNote(a.window, 'submitted tasks awaiting acceptance'));
        seen[label] = [d.awaiting_more, a.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('task.claim · failure sentences', () => {
  test('claiming a cancelled task gives already_cancelled — who · when · why (both modes)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp17';
    await seedOrg(sql, ORG, ['agent:me', 'agent:boss']);
    const id = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'gone', producer: 'agent:boss' })).id;
    expect((await cancelTask(sql, { id, actor: 'agent:boss', reason: 'duplicate of another task' })).ok).toBe(true);
    type C = { claimed: boolean; reason?: string; detail?: string; cancelled_by?: string | null; cancel_reason?: string | null };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['task:claim']);
    try {
      for (const [label, c] of clients) {
        const r = json<C>(await call(c, 'task.claim', { id }));
        expect(r.claimed, label).toBe(false);
        expect(r.reason, label).toBe('already_cancelled');
        expect(r.detail, label).toContain('Withdrawn by agent:boss');
        expect(r.detail, label).toContain('duplicate of another task');
        expect(r.cancelled_by, label).toBe('agent:boss');
        expect(r.cancel_reason, label).toBe('duplicate of another task');
      }
    } finally { await stop(); }
  });

  test('trying to return a task that went back after a timeout gives "your claim was returned to the queue by the claim timeout"', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp17b';
    const ME = 'agent:me';
    await seedOrg(sql, ORG, [ME, 'agent:boss']);
    const id = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'timed-out', producer: 'agent:boss' })).id;
    expect(await claimTask(sql, { id, worker_id: ME, grants: workerGrants(ORG, ME) })).not.toBeNull();
    expect(await reclaimStaleTasks(sql, { timeout_ms: CLAIM_TIMEOUT_MS, ts: now() + CLAIM_TIMEOUT_MS + 10_000 })).toBe(1);
    const { direct, stop } = await modes(sql, ORG, ME, ['task:claim']);
    try {
      const r = await call(direct, 'task.reject', { id, reason: 'quota_exhausted' });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain('your claim was returned to the queue by the claim timeout (60 min)');
    } finally { await stop(); }
  });
});

describe('urgent.list — first line · marker for a truncated reason', () => {
  test('3 open reports, limit 2 — the first line gives how many of how many and the cursor · a long reason gets a marker and where to read the full text · same text in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp18';
    const REP = 'agent:a', PEER = 'agent:b', ME = 'agent:me';
    await seedOrg(sql, ORG, [REP, PEER, ME]);
    const t0 = now() - 100_000;
    const ref = async (t: number) => `message:${await sendMessage(sql, { from_agent: REP, to_agent: PEER, speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t, payload: { body: 'x' } })}`;
    const longReason = `${'the control that should have stopped this did not hold '.repeat(4)}\nsecond line with more detail`;
    const ids: string[] = [];
    ids.push((await createUrgentReport(sql, { org_id: ORG, actor: REP, actorCaps: [], reason: longReason, source_ref: await ref(t0 - 10), t: t0 })).report.id);
    ids.push((await createUrgentReport(sql, { org_id: ORG, actor: REP, actorCaps: [], reason: 'short reason', source_ref: await ref(t0 + 90), t: t0 + 100 })).report.id);
    ids.push((await createUrgentReport(sql, { org_id: ORG, actor: REP, actorCaps: [], reason: 'third one', source_ref: await ref(t0 + 190), t: t0 + 200 })).report.id);
    const { clients, stop } = await modes(sql, ORG, ME, ['messages:read']);
    const seen: Record<string, string> = {};
    try {
      for (const [label, c] of clients) {
        const text = (await call(c, 'urgent.list', { limit: 2 })).content[0]!.text;
        const lines = text.split('\n');
        expect(lines[0], label).toStartWith('showing 2 of 3 open urgent reports (reports nobody has taken first, then oldest first) — 1 not shown; pass cursor="');
        expect(lines.length, label).toBe(3);
        expect(lines[1], label).toStartWith(`${ids[0]} [`);
        expect(lines[1], label).toContain(`… [+${longReason.length - 120} chars — full: urgent.list id=${ids[0]}]`);
        expect(lines[2], label).toContain('short reason —');
        expect(lines[2], label).not.toContain('full: urgent.list');
        const cursor = /pass cursor="([^"]+)"/.exec(lines[0]!)![1]!;
        const rest = (await call(c, 'urgent.list', { limit: 2, cursor })).content[0]!.text.split('\n');
        expect(rest.length, label).toBe(2);
        expect(rest[1], label).toStartWith(`${ids[2]} [`);
        seen[label] = text;
      }
      expect(seen['api']).toBe(seen['direct']!);
      expect(seen['direct']!.split('\n')[0]).toBe(urgentListNote({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'reports nobody has taken first, then oldest first' }, 'open', /pass cursor="([^"]+)"/.exec(seen['direct']!)![1]!));
    } finally { await stop(); }
  });
});

describe('files.read — attachment body', () => {
  test('recipients can read (in pages) · non-recipients are refused · same text in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp19';
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER, 'agent:other']);
    const text30 = '0123456789'.repeat(3);
    const att = await putAttachment(sql, { filename: 'notes.txt', content_type: 'text/plain', data: new TextEncoder().encode(text30), uploaded_by: PEER });
    await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'INFORM', subject: 'file', scope: 'work', org_id: ORG,
      payload: { body: 'see attached', attachments: [{ id: att.id, filename: 'notes.txt', size_bytes: 30 }] } });
    const secret = await putAttachment(sql, { filename: 'secret.txt', content_type: 'text/plain', data: new TextEncoder().encode('nope'), uploaded_by: 'agent:other' });
    const { clients, stop } = await modes(sql, ORG, ME, ['messages:read']);
    const seen: Record<string, string[]> = {};
    try {
      for (const [label, c] of clients) {
        const first = await call(c, 'files.read', { id: att.id, max_chars: 10 });
        expect(first.isError ?? false, label).toBe(false);
        expect(first.content[0]!.text, label).toContain('chars 1–10 of 30 — 20 more not shown');
        expect(first.content[0]!.text, label).toContain(`files.read {"id":"${att.id}","offset":10}`);
        const rest = await call(c, 'files.read', { id: att.id, offset: 10 });
        expect(rest.content[0]!.text, label).toContain('chars 11–30 of 30 (to the end)');
        expect(rest.content[0]!.text, label).toEndWith(text30.slice(10));
        const denied = await call(c, 'files.read', { id: secret.id });
        expect(denied.isError, label).toBe(true);
        expect(denied.content[0]!.text, label).toBe('files.read: not a participant of any message or meeting this file is attached to');
        seen[label] = [first.content[0]!.text, rest.content[0]!.text, denied.content[0]!.text];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('memory.recall — window · holder in api mode · include_beliefs · empty fact layer', () => {
  test('both modes give the same rows and the same lines — a holder gets only the beliefs of that member (api mode used to give facts)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp20';
    const ME = 'agent:me';
    await seedOrg(sql, ORG, [ME]);
    const facts: string[] = [];
    for (let i = 0; i < 3; i++) facts.push(await insertFact(sql, { org_id: ORG, topic: `kayak trip plan number ${i}` }));
    const belief = await insertBelief(sql, { org_id: ORG, parent_id: facts[0]!, holder: ME, topic: 'kayak trips are worth the cost' });
    type Rc = { note: string; window: ListWindow; rows: Array<{ id: string; kind: string; holder: string | null }> };
    const { clients, stop } = await modes(sql, ORG, ME, ['memory:read']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const two = await call(c, 'memory.recall', { query: 'kayak', limit: 2 });
        const t = json<Rc>(two);
        expect(t.rows.length, label).toBe(2);
        expect(t.window.more, label).toBe(true);
        expect(t.window.total, label).toBeNull();
        expect(t.window.limit, label).toBe(2);
        expect(t.note, label).toBe(recallNote(t.window, 50));
        const held = json<Rc>(await call(c, 'memory.recall', { query: 'kayak', holder: ME }));
        expect(held.rows.map(r => r.id), label).toEqual([belief]);
        const both = json<Rc>(await call(c, 'memory.recall', { query: 'kayak', include_beliefs: true, limit: 10 }));
        expect(both.rows.map(r => r.id).sort(), label).toEqual([...facts, belief].sort());
        const empty = await call(c, 'memory.recall', { query: 'kayak', unit: 'fact' });
        expect(empty.isError, label).toBe(true);
        expect(empty.content[0]!.text, label).toContain('fact layer holds 0 rows');
        seen[label] = [t.note, t.rows.map(r => r.id), held.rows.map(r => r.id), both.rows.map(r => r.id), empty.content[0]!.text];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  }, 30_000);   // 8 calls (2 modes × 4) — about 0.6–0.9 s each, which exceeds the 5 s default limit
});

describe('note in the first field of list tools', () => {
  test('belief.declassify_requests — fills limit with visible rows and continues by cursor · total_matching · an unknown state is refused', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp21a';
    const ME = 'agent:me';
    await seedOrg(sql, ORG, [ME]);
    const t0 = now() - 1_000_000;
    const ids: string[] = [];
    for (const [i, state] of (['pending', 'approved', 'rejected'] as const).entries()) {
      const id = `dr-${i}`;
      ids.push(id);
      await sql`
        INSERT INTO declassify_requests (id, org_id, belief_memory_id, to_resources, req_key, requested_by, reason, state, created_at, updated_at)
        VALUES (${id}, ${ORG}, ${`b-${i}`}, ${sql.json([] as never)}, ${contentHash(`k-${i}`)}, ${ME}, 'need it lower', ${state}, ${t0 + i * 10}, ${t0 + i * 10})`;
    }
    type D = { note: string; window: ListWindow; rows: Array<{ id: string }>; next_cursor: string | null; total_matching: number; hidden_by_clearance: number };
    const { clients, stop } = await modes(sql, ORG, ME, ['messages:read']);
    const seen: Record<string, string[]> = {};
    try {
      for (const [label, c] of clients) {
        const p1 = json<D>(await call(c, 'belief.declassify_requests', { limit: 2 }));
        expect(p1.rows.map(r => r.id), label).toEqual([ids[2]!, ids[1]!]);
        expect(p1.total_matching, label).toBe(3);
        expect(p1.hidden_by_clearance, label).toBe(0);
        expect(p1.window.more, label).toBe(true);
        expect(p1.next_cursor, label).not.toBeNull();
        expect(p1.note, label).toBe(declassifyListNote(p1, null));
        const p2 = json<D>(await call(c, 'belief.declassify_requests', { limit: 2, cursor: p1.next_cursor }));
        expect(p2.rows.map(r => r.id), label).toEqual([ids[0]!]);
        expect(p2.next_cursor, label).toBeNull();
        expect((await call(c, 'belief.declassify_requests', { state: 'open' })).isError, label).toBe(true);
        seen[label] = [p1.note, p2.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });

  test('org.directory — reports the count left out for suspended and isolated members', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp21b';
    await member(sql, ORG, 'agent:me');
    await member(sql, ORG, 'agent:peer');
    await member(sql, ORG, 'agent:x', 'suspended');
    type Dir = { note: string; members: Array<{ agent_id: string }>; not_shown: { suspended: number } };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['messages:read']);
    const seen: Record<string, string> = {};
    try {
      for (const [label, c] of clients) {
        const d = json<Dir>(await call(c, 'org.directory'));
        expect(d.members.map(m => m.agent_id), label).toEqual(['agent:me', 'agent:peer']);
        expect(d.not_shown, label).toEqual({ suspended: 1 });
        expect(d.note, label).toBe('2 active members shown — 1 suspended or isolated member is not listed (they still belong to this organization)');
        seen[label] = d.note;
      }
      expect(seen['api']).toBe(seen['direct']!);
    } finally { await stop(); }
  });

  test('org.resource_writes — when truncated, "not here ≠ never written" · older writes by before', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp21c';
    await seedOrg(sql, ORG, ['agent:me']);
    const t0 = now() - 1_000_000;
    for (let i = 0; i < 5; i++) {
      await sql`INSERT INTO resource_writes (id, org_id, agent_id, resource_id, kind, site, written_at)
                VALUES (${`rw-${i}`}, ${ORG}, 'agent:me', ${`drive:document:d${i}`}, 'append', 'drive.append', ${t0 + i * 10})`;
    }
    type W = { note: string; window: ListWindow; next_before: string | null; writes: Array<{ resource_id: string }> };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['memory:read']);
    const seen: Record<string, string[]> = {};
    try {
      for (const [label, c] of clients) {
        const p1 = json<W>(await call(c, 'org.resource_writes', { limit: 2 }));
        expect(p1.writes.map(w => w.resource_id), label).toEqual(['drive:document:d4', 'drive:document:d3']);
        expect(p1.window, label).toEqual({ shown: 2, total: 5, omitted: 3, more: true, limit: 2, order: 'newest first' });
        expect(p1.note, label).toContain('a resource missing from this page may still have been written');
        const p2 = json<W>(await call(c, 'org.resource_writes', { limit: 2, before: p1.next_before }));
        expect(p2.writes.map(w => w.resource_id), label).toEqual(['drive:document:d2', 'drive:document:d1']);
        seen[label] = [p1.note, p2.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });

  test('empty organization — platform.list_gaps · isolation.list · agent.suspension_review · stop.list also say "all shown" in the first field', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp21d';
    await seedOrg(sql, ORG, ['agent:me']);
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['memory:read', 'messages:read', 'agent:suspend']);
    const seen: Record<string, string[]> = {};
    try {
      for (const [label, c] of clients) {
        const gaps = json<{ note: string; window: ListWindow }>(await call(c, 'platform.list_gaps'));
        expect(gaps.note, label).toBe('0 platform gaps (all shown · most recently updated first)');
        expect((await call(c, 'platform.list_gaps', { cursor: 'zzz' })).isError, label).toBe(true);
        const iso = json<{ note: string; isolations: unknown[]; next_cursor: string | null }>(await call(c, 'isolation.list'));
        expect(iso.note, label).toBe('0 member isolations (all shown · active first, then newest first)');
        expect(iso.isolations, label).toEqual([]);
        const rev = json<{ note: string; requests_window: ListWindow; signals_scope: { window_ms: number; min_level: string } }>(await call(c, 'agent.suspension_review'));
        expect(Object.keys(rev)[0], label).toBe('note');
        expect(rev.note, label).toStartWith('0 pending suspension requests (all shown · ');
        expect(rev.note, label).toContain('signals = members at N3 or above with disclosure observations in the last 24h (0 of 0 observed were below the threshold)');
        expect(rev.requests_window.total, label).toBe(0);
        const cords = (await call(c, 'stop.list')).content[0]!.text;
        expect(cords, label).toBe('0 active stop cords (all shown · newest first)');
        seen[label] = [gaps.note, iso.note, rev.note, cords];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});
