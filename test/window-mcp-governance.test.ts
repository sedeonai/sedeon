import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now, ulid, type DB } from '../src/db.ts';
import { audit, auditNote } from '../src/perms.ts';
import { changelogNote, CHANGELOG_ORDER } from '../src/changelog.ts';
import { proposeObjective, setObjective, proposeKR } from '../src/okr.ts';
import { submitPlanningReview } from '../src/planning.ts';
import { windowNote, type ListWindow } from '../src/list-window.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { seedOrg, startTestServer, insertFact, insertBelief } from './adversarial/_helpers.ts';

type R = { content: Array<{ text: string }>; isError?: boolean };
const SAVED = { req: process.env['SEDEON_API_REQUIRE_TOKEN'], gate: process.env['SEDEON_CANON_RATIFY_GATE'] };
afterAll(async () => {
  if (SAVED.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED.req;
  if (SAVED.gate === undefined) delete process.env['SEDEON_CANON_RATIFY_GATE']; else process.env['SEDEON_CANON_RATIFY_GATE'] = SAVED.gate;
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

describe('audit.query — both modes give the same answer', () => {
  test('T1 30 rows (5 rows of another org and 10 rows of T2 mixed in) — newest 10 · total 30 · next 10 by cursor · oldest first · same lines', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp7';
    const ME = 'agent:me';
    await seedOrg(sql, ORG, [ME]);
    const t0 = now() - 1_000_000;
    for (let i = 0; i < 30; i++) await audit(sql, { actor: ME, op: 'WRITE', target_kind: 'memory', target_id: 'T1', org_id: ORG, ts: t0 + i * 10 });
    for (let i = 0; i < 10; i++) await audit(sql, { actor: ME, op: 'WRITE', target_kind: 'memory', target_id: 'T2', org_id: ORG, ts: t0 + i * 10 + 5 });
    for (let i = 0; i < 5; i++) await audit(sql, { actor: ME, op: 'WRITE', target_kind: 'memory', target_id: 'T1', org_id: 'org:elsewhere', ts: t0 + i * 10 + 7 });
    type A = { note: string; window: ListWindow; next_cursor: string | null; total: number | null; rows: Array<{ ts: number; target_id: string }> };
    const { clients, stop } = await modes(sql, ORG, ME, ['admin:read']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const p1 = json<A>(await call(c, 'audit.query', { target_id: 'T1', limit: 10 }));
        expect(p1.rows.map(r => r.ts), label).toEqual(Array.from({ length: 10 }, (_, k) => t0 + (29 - k) * 10));
        expect(p1.rows.every(r => r.target_id === 'T1'), label).toBe(true);
        expect(p1.total, label).toBe(30);
        expect(p1.window, label).toEqual({ shown: 10, total: 30, omitted: 20, more: true, limit: 10, order: 'newest first' });
        expect(p1.next_cursor, label).not.toBeNull();
        expect(p1.note, label).toBe(auditNote({ window: p1.window, next_cursor: p1.next_cursor }));
        const p2 = json<A>(await call(c, 'audit.query', { target_id: 'T1', limit: 10, cursor: p1.next_cursor }));
        expect(p2.rows.map(r => r.ts), label).toEqual(Array.from({ length: 10 }, (_, k) => t0 + (19 - k) * 10));
        expect(p2.window.total, label).toBe(20);
        const asc = json<A>(await call(c, 'audit.query', { target_id: 'T1', limit: 3, order: 'asc' }));
        expect(asc.rows.map(r => r.ts), label).toEqual([t0, t0 + 10, t0 + 20]);
        seen[label] = [p1.note, p1.rows, p2.note, asc.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

async function decidedMeeting(sql: DB, org: string, topic: string, closedAt: number): Promise<string> {
  const id = `mtg_${ulid()}`;
  await sql`
    INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, created_at, closed_at)
    VALUES (${id}, ${org}, ${topic}, 'decision', 'agent:chair', 'agent:chair', 'closed', 'decided', ${closedAt - 1000}, ${closedAt})`;
  return id;
}

describe('org.changes_since — window · earlier_before', () => {
  test('5 decided meetings — with limit 3: newest 3 · 2 left out · the earlier 2 by before · same lines in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp8';
    await seedOrg(sql, ORG, ['agent:me', 'agent:chair']);
    const t0 = now() - 100_000;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await decidedMeeting(sql, ORG, `decided ${i}`, t0 + i * 100));
    type C = { note: string; window: ListWindow; earlier_before: string | null; items: Array<{ target_id: string; kind: string }> };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['memory:read']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const base = { since: t0 - 1, kinds: ['meeting_decided'] };
        const p1 = json<C>(await call(c, 'org.changes_since', { ...base, limit: 3 }));
        expect(p1.items.map(i => i.target_id), label).toEqual(ids.slice(2));
        expect(p1.window, label).toEqual({ shown: 3, total: 5, omitted: 2, more: true, limit: 3, order: CHANGELOG_ORDER });
        expect(p1.earlier_before, label).not.toBeNull();
        expect(p1.note, label).toBe(changelogNote({ window: p1.window, since: t0 - 1, earlier_before: p1.earlier_before }));
        const p2 = json<C>(await call(c, 'org.changes_since', { ...base, limit: 3, before: p1.earlier_before }));
        expect(p2.items.map(i => i.target_id), label).toEqual(ids.slice(0, 2));
        expect(p2.window.more, label).toBe(false);
        const bad = await call(c, 'org.changes_since', { ...base, before: 'not-a-cursor' });
        expect(bad.isError, label).toBe(true);
        seen[label] = [p1.note, p2.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('canon — order · awaiting ratification · gate sentence', () => {
  test('canon.list orders by when the current status was reached (a just-adopted item comes first even if its record is old) · at · count awaiting ratification', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp9';
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER]);
    const t = now();
    const oldRecord = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: 'anchor one' }), holder: PEER, topic: 'recorded long ago, adopted just now', canon: true });
    const newRecord = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: 'anchor two' }), holder: PEER, topic: 'recorded recently, standing older', canon: true });
    await sql`UPDATE memories SET valid_at = ${t - 100_000}, meta_json = meta_json || ${sql.json({ canon_at: t + 50 } as never)} WHERE id = ${oldRecord}`;
    await sql`UPDATE memories SET valid_at = ${t - 1_000}, meta_json = meta_json || ${sql.json({ canon_at: t } as never)} WHERE id = ${newRecord}`;
    const pending = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: 'anchor three' }), holder: PEER, topic: 'waiting for ratification' });
    await sql`UPDATE memories SET meta_json = COALESCE(meta_json, '{}'::jsonb) || ${sql.json({ canon_pending: true } as never)} WHERE id = ${pending}`;
    type L = { rows: Array<{ id: string; at: number }>; pending_ratification?: number; pending_note?: string };
    const { clients, stop } = await modes(sql, ORG, ME, ['memory:read']);
    const seen: Record<string, unknown> = {};
    try {
      for (const [label, c] of clients) {
        const l = json<L>(await call(c, 'canon.list'));
        expect(l.rows.map(r => r.id), label).toEqual([oldRecord, newRecord]);
        expect(l.rows[0]!.at, label).toBe(t + 50);
        expect(l.rows.map(r => r.id), label).not.toContain(pending);
        expect(l.pending_ratification, label).toBe(1);
        expect(l.pending_note, label).toBe('+1 proposal awaiting ratification is not in this list — canon.list_pending');
        seen[label] = l;
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });

  test('canon.propose — with the gate on, both modes say "proposed, awaiting ratification" (before: visible to everyone · api gave JSON)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp9b';
    const ME = 'agent:me';
    await seedOrg(sql, ORG, [ME]);
    const bel = async (topic: string) => insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: `${topic} anchor` }), holder: ME, topic });
    const gated = { api: await bel('gated api'), direct: await bel('gated direct') } as Record<string, string>;
    const open = { api: await bel('open api'), direct: await bel('open direct') } as Record<string, string>;
    const { clients, stop } = await modes(sql, ORG, ME, ['canon:propose', 'memory:read']);
    try {
      for (const [label, c] of clients) {
        process.env['SEDEON_CANON_RATIFY_GATE'] = 'on';
        const g = await call(c, 'canon.propose', { memory_id: gated[label], falsification_condition: 'if the measured rate changes' });
        expect(g.isError ?? false, label).toBe(false);
        expect(g.content[0]!.text, label).toBe(`proposed, awaiting ratification: ${gated[label]} — it is NOT on the table yet; a member with canon:ratify must ratify it first (canon.list_pending lists it). After ratification someone else must adopt it (canon.adopt).`);
        delete process.env['SEDEON_CANON_RATIFY_GATE'];
        const o = await call(c, 'canon.propose', { memory_id: open[label], falsification_condition: 'if the measured rate changes' });
        expect(o.content[0]!.text, label).toStartWith(`proposed as canon candidate: ${open[label]} — this is now visible to everyone`);
      }
    } finally { delete process.env['SEDEON_CANON_RATIFY_GATE']; await stop(); }
  });
});

describe('planning.memory — total count · offset · applied limit', () => {
  test('25 adjudicated retrospective rounds — default 20 · offset 20 gives the remaining 5 · limit 500 becomes 100 (and says so) · same lines in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp10';
    await seedOrg(sql, ORG, ['agent:me']);
    const t0 = now() - 1_000_000;
    for (let i = 0; i < 25; i++) {
      await sql`
        INSERT INTO objective_reviews (id, org_id, objective_id, outcome, lessons, validation, round, created_at, updated_at)
        VALUES (${`rev-${String(i).padStart(2, '0')}`}, ${ORG}, ${`obj-${i % 5}`}, 'unmeasured', ${sql.json([`lesson ${i}`] as never)},
                ${i % 2 === 0 ? 'validated' : 'needs_replan'}, ${1 + Math.floor(i / 5)}, ${t0 + i * 10}, ${t0 + i * 10})`;
    }
    type M = { note: string; window: ListWindow; total: number | null; has_more: boolean; next_offset: number | null; memory: Array<{ review_id: string; validation: string; lessons: string[] }> };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['memory:read']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const p1 = json<M>(await call(c, 'planning.memory'));
        expect(p1.memory.length, label).toBe(20);
        expect(p1.memory[0]!.review_id, label).toBe('rev-24');
        expect(p1.memory[0]!.validation, label).toBe('validated');
        expect(p1.memory[1]!.validation, label).toBe('needs_replan');
        expect(p1.window, label).toEqual({ shown: 20, total: 25, omitted: 5, more: true, limit: 20, order: 'newest first' });
        expect(p1.total, label).toBe(25);
        expect(p1.has_more, label).toBe(true);
        expect(p1.next_offset, label).toBe(20);
        expect(p1.note, label).toBe(windowNote(p1.window, 'retrospective entries', 'older entries: pass offset 20'));
        const p2 = json<M>(await call(c, 'planning.memory', { offset: 20 }));
        expect(p2.memory.map(m => m.review_id), label).toEqual(['rev-04', 'rev-03', 'rev-02', 'rev-01', 'rev-00']);
        expect(p2.has_more, label).toBe(false);
        expect(p2.next_offset, label).toBeNull();
        const big = json<M>(await call(c, 'planning.memory', { limit: 500 }));
        expect(big.window.limit, label).toBe(100);
        expect(big.memory.length, label).toBe(25);
        seen[label] = [p1.note, p2.note, big.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('planning.list_retrospective_requests — all pending are returned', () => {
  test('pending 3 + decided 5 with decided_limit 2 — the three pending + the latest two decided · 3 left out · same lines in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp11';
    await seedOrg(sql, ORG, ['agent:me']);
    const t0 = now() - 1_000_000;
    const ins = async (id: string, objective: string, state: string, ts: number) => sql`
      INSERT INTO objective_review_requests (id, org_id, objective_id, requested_by, reason, state, created_at, updated_at)
      VALUES (${id}, ${ORG}, ${objective}, 'agent:me', 'because', ${state}, ${ts}, ${ts})`;
    for (let i = 0; i < 3; i++) await ins(`req-p${i}`, `obj-p${i}`, 'pending', t0 + i * 10);
    for (let i = 0; i < 5; i++) await ins(`req-d${i}`, `obj-d${i}`, i % 2 ? 'rejected' : 'accepted', t0 + 100 + i * 10);
    type Q = { note: string; window: ListWindow; pending_total: number; decided_total: number; omitted_decided: number; requests: Array<{ id: string }> };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['memory:read']);
    const seen: Record<string, unknown[]> = {};
    try {
      for (const [label, c] of clients) {
        const q = json<Q>(await call(c, 'planning.list_retrospective_requests', { decided_limit: 2 }));
        expect(q.requests.map(r => r.id), label).toEqual(['req-p2', 'req-p1', 'req-p0', 'req-d4', 'req-d3']);
        expect(q.pending_total, label).toBe(3);
        expect(q.decided_total, label).toBe(5);
        expect(q.omitted_decided, label).toBe(3);
        expect(q.window, label).toEqual({ shown: 5, total: 8, omitted: 3, more: true, limit: 2, order: 'pending first (all of them, newest first), then decided newest first' });
        expect(q.note, label).toContain('3 older decided requests not shown');
        seen[label] = [q.note];
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('planning.list_proposals — unanswered challenges · earlier bodies', () => {
  test('root reviews 8 (the oldest one is an unanswered warn) — the unanswered one is always included · the left-out count and where to read it · earlier bodies are cut with a marker', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp12';
    const PEER = 'agent:peer';
    await seedOrg(sql, ORG, ['agent:me', PEER, 'agent:steward']);
    const longDesc = 'D'.repeat(1000);
    const first = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O9', title: 'first title', description: longDesc, proposed_by: PEER });
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O9', title: 'second title', description: 'short now', proposed_by: PEER });
    const t0 = now() - 1_000_000;
    const oldWarn = await submitPlanningReview(sql, { org_id: ORG, target_id: first.id, author: 'agent:steward', severity: 'warn', sections: [{ kind: 'goodhart', note: 'old unanswered objection' }], ts: t0 });
    for (let i = 1; i < 8; i++) {
      await submitPlanningReview(sql, { org_id: ORG, target_id: first.id, author: 'agent:steward', severity: 'info', sections: [{ kind: 'scope', note: `info ${i}` }], ts: t0 + i * 10 });
    }
    type P = { proposals: Array<{ id: string; review_count: number; awaiting_answer_total: number; reviews_omitted?: number; reviews_omitted_how?: string;
      reviews: Array<{ id?: string; awaiting_answer?: true; sections: Array<{ note: string }> }>; previous_versions?: Array<{ description: string | null }> }> };
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['memory:read']);
    const seen: Record<string, unknown> = {};
    try {
      for (const [label, c] of clients) {
        const p = json<P>(await call(c, 'planning.list_proposals')).proposals.find(x => x.id === first.id)!;
        expect(p.review_count, label).toBe(8);
        expect(p.awaiting_answer_total, label).toBe(1);
        expect(p.reviews.length, label).toBe(5);
        expect(p.reviews[0]!.id, label).toBe(oldWarn);
        expect(p.reviews[0]!.awaiting_answer, label).toBe(true);
        expect(p.reviews.slice(1).map(r => r.sections[0]!.note), label).toEqual(['info 7', 'info 6', 'info 5', 'info 4']);
        expect(p.reviews_omitted, label).toBe(3);
        expect(p.reviews_omitted_how, label).toBe('planning.list_proposal_reviews {objective_id}');
        const prev = p.previous_versions![0]!.description!;
        expect(prev.startsWith('D'.repeat(400)), label).toBe(true);
        expect(prev.length, label).toBeLessThan(1000);
        expect(prev, label).toContain('600');
        seen[label] = { reviews: p.reviews.map(r => r.id), prev };
      }
      expect(seen['api']).toEqual(seen['direct']);
    } finally { await stop(); }
  });
});

describe('retrospective queue · KR ratification warning', () => {
  test('planning.list_review_queue — reports an active objective whose end_date is not a date as unreadable_end_date', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp13';
    await seedOrg(sql, ORG, ['agent:me']);
    const t = now();
    await sql`
      INSERT INTO objectives (id, org_id, objective_ref, title, end_date, status, created_at, updated_at)
      VALUES (${ulid(t)}, ${ORG}, 'O7', 'quarter-labelled', 'Q3 2026', 'active', ${t}, ${t})`;
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['memory:read']);
    try {
      for (const [label, c] of clients) {
        const q = json<{ queue: unknown[]; unreadable_end_date: Array<{ objective_ref: string; end_date: string }> }>(await call(c, 'planning.list_review_queue'));
        expect(q.unreadable_end_date.map(o => [o.objective_ref, o.end_date]), label).toEqual([['O7', 'Q3 2026']]);
      }
    } finally { await stop(); }
  });

  test('planning.ratify_kr — if the objective is proposed, ratification succeeds and a warning is attached (same sentence shape in both modes)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp13b';
    await seedOrg(sql, ORG, ['agent:me', 'agent:b1']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'not adopted yet', status: 'proposed' });
    const krs = {
      api: (await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O2', description: 'kr for api', kr_type: 'learning' })).id,
      direct: (await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O2', description: 'kr for direct', kr_type: 'learning' })).id,
    } as Record<string, string>;
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['okr:ratify', 'memory:read']);
    try {
      for (const [label, c] of clients) {
        const r = await call(c, 'planning.ratify_kr', { kr_id: krs[label] });
        expect(r.isError ?? false, label).toBe(false);
        expect(r.content[0]!.text, label).toStartWith(`KR ${krs[label]} → active — note: `);
        expect(r.content[0]!.text, label).toContain('O2');
        expect(r.content[0]!.text, label).toContain('proposed');
      }
    } finally { await stop(); }
  });
});
