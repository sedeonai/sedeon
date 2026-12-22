import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { audit } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { createMeeting } from '../src/meetings.ts';
import { createWakeIntent } from '../src/wake-intents.ts';
import { setObjective } from '../src/okr.ts';
import { seedOrg, insertFact } from './adversarial/_helpers.ts';

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

type W = { shown: number; total: number | null; omitted: number | null; more: boolean; limit: number; order: string };
type Body = Record<string, unknown>;

async function serverFor(sql: DB, ORG: string) {
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: null });
  const base = `http://localhost:${handle.server.port}`;
  const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey: keys.privateKey, org: ORG })).token;
  const tokNoOrg = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey: keys.privateKey })).token;
  const get = async (t: string, path: string): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${t}` } });
    const text = await res.text();
    let body: Body;
    try { body = JSON.parse(text) as Body; } catch { body = { raw: text }; }
    return { status: res.status, body };
  };
  return { tok, tokNoOrg, get, stop: () => handle.stop() };
}

async function seed(sql: DB, ORG: string): Promise<void> {
  await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'human:owner']);
  for (const a of ['agent:a', 'agent:b', 'human:owner']) await registerAgent(sql, { agent_id: a, org_id: ORG });
}

describe('tasks — raw list · mine · claimable · acceptance queue', () => {
  test('the raw list gives the count of the same condition · an offset page · a note line, and an unknown status is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-t1';
    await seed(sql, ORG);
    for (let i = 0; i < 5; i++) await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `t-${i}` });
    const s = await serverFor(sql, ORG);
    try {
      const ADMIN = await s.tok('human:owner', ['admin:read']);
      const p1 = await s.get(ADMIN, '/api/tasks?limit=2');
      expect((p1.body['rows'] as unknown[]).length).toBe(2);
      const w = p1.body['window'] as W;
      expect([w.shown, w.total, w.omitted, w.more]).toEqual([2, 5, 3, true]);
      expect(p1.body['total_all']).toBe(5);
      expect(String(p1.body['note'])).toContain('pass offset=2');
      const p3 = await s.get(ADMIN, '/api/tasks?limit=2&offset=4');
      expect((p3.body['rows'] as unknown[]).length).toBe(1);
      expect((p3.body['window'] as W).more).toBe(false);
      expect((await s.get(ADMIN, '/api/tasks?status=bogus')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/tasks?limit=abc')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/tasks?mine=1&status=bogus')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/tasks?mine=1&closed_limit=5&status=bogus')).status).toBe(400);
    } finally { await s.stop(); }
  });

  test('mine (old path) gives the total through window · the claimable list gives window · next_cursor (after) · the acceptance queue gives window.total', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-t2';
    await seed(sql, ORG);
    for (let i = 0; i < 4; i++) await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `c-${i}`, producer: 'agent:a' });
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['task:claim', 'task:create', 'memory:read']);
      const mine = await s.get(A, '/api/tasks?mine=1&limit=3');
      expect((mine.body['rows'] as unknown[]).length).toBe(3);
      expect([(mine.body['window'] as W).total, (mine.body['window'] as W).omitted]).toEqual([4, 1]);
      const c1 = await s.get(A, '/api/tasks/claimable?limit=3');
      expect((c1.body['rows'] as unknown[]).length).toBe(3);
      expect([(c1.body['window'] as W).total, c1.body['total_all']]).toEqual([4, 4]);
      expect(typeof c1.body['next_cursor']).toBe('string');
      const c2 = await s.get(A, `/api/tasks/claimable?limit=3&after=${encodeURIComponent(String(c1.body['next_cursor']))}`);
      expect((c2.body['rows'] as unknown[]).length).toBe(1);
      expect((c2.body['window'] as W).more).toBe(false);
      expect((await s.get(A, '/api/tasks/claimable?after=garbage')).status).toBe(400);
      const aw = await s.get(await s.tok('human:owner', ['task:complete']), '/api/tasks/awaiting-acceptance');
      expect(aw.status).toBe(200);
      expect((aw.body['window'] as W).total).toBe(0);
      expect(typeof aw.body['note']).toBe('string');
    } finally { await s.stop(); }
  });
});

describe('memories — list path', () => {
  test('newest-first page + count of the same condition + all rows through next_before · search without a tenant (a token with no organization) uses the same stemming as the index (english) · invalid input is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-m1';
    await seed(sql, ORG);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await insertFact(sql, { org_id: ORG, topic: `fact number ${i}` }));
    const meet = await insertFact(sql, { org_id: ORG, topic: 'weekly meeting notes' });
    const prevClaim = process.env['SEDEON_REQUIRE_ORG_CLAIM'];
    process.env['SEDEON_REQUIRE_ORG_CLAIM'] = 'off';                         // lets the token with no organization below in
    const s = await serverFor(sql, ORG);
    if (prevClaim === undefined) delete process.env['SEDEON_REQUIRE_ORG_CLAIM']; else process.env['SEDEON_REQUIRE_ORG_CLAIM'] = prevClaim;
    try {
      const A = await s.tok('agent:a', ['memory:read']);
      const p1 = await s.get(A, '/api/memories?limit=4');
      expect(p1.status).toBe(200);
      expect(p1.body['mode']).toBe('list');
      const w = p1.body['window'] as W;
      expect([w.shown, w.total, w.omitted, w.more, w.limit]).toEqual([4, 6, 2, true, 4]);
      expect(p1.body['total']).toBe(6);
      const seen = new Set((p1.body['rows'] as Array<{ id: string }>).map(r => r.id));
      const p2 = await s.get(A, `/api/memories?limit=4&before=${encodeURIComponent(String(p1.body['next_before']))}`);
      for (const r of p2.body['rows'] as Array<{ id: string }>) { expect(seen.has(r.id)).toBe(false); seen.add(r.id); }
      expect([...seen].sort()).toEqual([...ids, meet].sort());
      expect((p2.body['window'] as W).more).toBe(false);
      // With no tenant — a token that names no organization — a query falls back to the keyword filter.
      const L = await s.tokNoOrg('agent:a', ['memory:read']);
      // uses the same 'english' dictionary as the index — 'meetings' finds 'meeting'.
      const q = await s.get(L, '/api/memories?query=meetings');
      expect((q.body['rows'] as Array<{ id: string }>).map(r => r.id)).toEqual([meet]);
      expect(q.body['mode']).toBe('fts');
      expect(String(q.body['degraded'])).toContain('keyword filter only');
      // Korean goes by two-character pieces — a word finds the same word with a particle attached (the english dictionary kept the particle on the word and found nothing).
      const ko = await insertFact(sql, { org_id: ORG, topic: '회의를 다음 주로 미뤘습니다' });
      const qk = await s.get(L, `/api/memories?query=${encodeURIComponent('회의')}`);
      expect((qk.body['rows'] as Array<{ id: string }>).map(r => r.id)).toEqual([ko]);
      expect((await s.get(A, '/api/memories?before=garbage')).status).toBe(400);
      expect((await s.get(A, '/api/memories?kind=zzz')).status).toBe(400);
      expect((await s.get(A, '/api/memories?unit=zzz')).status).toBe(400);
      expect((await s.get(A, '/api/memories?limit=abc')).status).toBe(400);
      const big = await s.get(A, '/api/memories?limit=900');
      expect((big.body['window'] as W).limit).toBe(200);
    } finally { await s.stop(); }
  });
});

describe('memories — recall path (tenant config)', () => {
  test('holder · include_beliefs reach the recall (they used to be dropped) and the filters applied are returned as applied', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-m2';
    await seed(sql, ORG);
    const prevEmb = process.env['SEDEON_EMBEDDER'];
    process.env['SEDEON_EMBEDDER'] = 'stub';                                 // without network — a deterministic embedder
    const t = now();
    const fid = ulid();
    await sql`INSERT INTO memories (id, user_id, org_id, type, tmt_level, kind, topic_summary, content_hash, created_at, valid_at, last_accessed, source_event_ids)
              VALUES (${fid}, ${ORG}, ${ORG}, 'semantic', 'session', 'fact', 'pricing decision context', ${`h${fid}`}, ${t}, ${t}, ${t}, ${sql.json([])})`;
    const bid = ulid();
    await sql`INSERT INTO memories (id, user_id, org_id, type, tmt_level, kind, parent_id, holder, topic_summary, content_hash, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
              VALUES (${bid}, ${ORG}, ${ORG}, 'semantic', 'session', 'belief', ${fid}, 'agent:b', 'pricing decision is final', ${`h${bid}`}, ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
    let s: Awaited<ReturnType<typeof serverFor>> | null = null;
    try {
      s = await serverFor(sql, ORG);
      const A = await s.tok('agent:a', ['memory:read']);
      const byHolder = await s.get(A, '/api/memories?query=pricing&holder=agent:b&limit=5');
      expect(byHolder.status).toBe(200);
      expect((byHolder.body['rows'] as Array<{ id: string }>).map(r => r.id)).toEqual([bid]);
      expect((byHolder.body['applied'] as Body)['holder']).toBe('agent:b');
      expect(byHolder.body['window']).toBeDefined();
      expect(['hybrid', 'fts']).toContain(String(byHolder.body['mode']));
      const both = (await s.get(A, '/api/memories?query=pricing&include_beliefs=true&limit=5')).body['rows'] as Array<{ id: string }>;
      expect(both.map(r => r.id).sort()).toEqual([fid, bid].sort());
      const facts = (await s.get(A, '/api/memories?query=pricing&limit=5')).body['rows'] as Array<{ id: string }>;
      expect(facts.map(r => r.id)).toEqual([fid]);
    } finally {
      if (s) await s.stop();
      if (prevEmb === undefined) delete process.env['SEDEON_EMBEDDER']; else process.env['SEDEON_EMBEDDER'] = prevEmb;
    }
  });
});

describe('change record · org.context · canon', () => {
  test('until is the value the query used (next_since) · when over the cap, the newest limit rows and a cursor to read the earlier ones · an unknown kind · limit · before is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-c1';
    await seed(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['memory:read', 'messages:read']);
      const until = now() - 10;
      const r = await s.get(A, `/api/org/changelog?since=${until - 60_000}&until=${until}`);
      expect(r.status).toBe(200);
      expect(r.body['until']).toBe(until);
      expect(r.body['next_since']).toBe(until);
      expect(r.body['window']).toBeDefined();
      expect(typeof r.body['note']).toBe('string');
      expect((await s.get(A, '/api/org/changelog?since=0&kinds=nope')).status).toBe(400);
      expect((await s.get(A, '/api/org/changelog?since=0&limit=abc')).status).toBe(400);
      expect((await s.get(A, '/api/org/changelog?since=0&before=zzz')).status).toBe(400);
      const ctx = await s.get(A, `/api/org/context?since=${until - 60_000}`);
      expect(ctx.body['changes_window']).toBeDefined();
      expect(typeof ctx.body['changes_next_since']).toBe('number');
      expect(ctx.body['canon_pending_count']).toBe(0);
      const canon = await s.get(A, '/api/canon');
      expect(canon.body['pending_ratification']).toBe(0);
      expect(Array.isArray(canon.body['rows'])).toBe(true);
    } finally { await s.stop(); }
  });
});

describe('planning — retrospective memory · retrospective requests · KR · review queue', () => {
  test('a window and counts are attached, and an objective whose end_date is not a date is given separately as outside the queue · invalid input is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-p1';
    await seed(sql, ORG);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O9', title: 'labelled end', status: 'active' });
    await sql`UPDATE objectives SET end_date = 'Q3 2026' WHERE org_id = ${ORG} AND objective_ref = 'O9'`;
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['memory:read']);
      const mem = await s.get(A, '/api/planning/memory');
      expect([mem.body['total'], mem.body['has_more'], mem.body['next_offset']]).toEqual([0, false, null]);
      expect((mem.body['window'] as W).limit).toBe(20);
      expect((await s.get(A, '/api/planning/memory?limit=500')).body['window']).toMatchObject({ limit: 100 });
      expect((await s.get(A, '/api/planning/memory?limit=abc')).status).toBe(400);
      const rq = await s.get(A, '/api/planning/review-requests');
      expect([rq.body['pending_total'], rq.body['decided_total'], rq.body['omitted_decided']]).toEqual([0, 0, 0]);
      expect(rq.body['window']).toBeDefined();
      expect((await s.get(A, '/api/planning/review-requests?state=zzz')).status).toBe(400);
      const krs = await s.get(A, '/api/planning/krs');
      expect(krs.body['review_status_counts']).toEqual({});
      const req = await s.get(A, '/api/planning/reviews/required');
      expect((req.body['unreadable_end_date'] as Array<{ objective_ref: string; end_date: string }>).map(o => [o.objective_ref, o.end_date])).toEqual([['O9', 'Q3 2026']]);
    } finally { await s.stop(); }
  });
});

describe('operations · urgent lists', () => {
  test('wake intents — the default is open ones only (waiting · claimed) · state=all includes records · count · cursor · an unknown state is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-o1';
    await seed(sql, ORG);
    const open1 = await createWakeIntent(sql, { org_id: ORG, agent_id: 'agent:a', reason: 'urgent_report', source_kind: 'urgent_report', source_id: 'U1' });
    const old = await createWakeIntent(sql, { org_id: ORG, agent_id: 'agent:a', reason: 'escalation', source_kind: 'urgent_report', source_id: 'U0', t: now() - 86_400_000 });
    await sql`UPDATE wake_intents SET state = 'expired', expired_at = ${now()} WHERE id = ${old.id}`;
    const s = await serverFor(sql, ORG);
    try {
      const W8 = await s.tok('human:owner', ['wake:claim']);
      const d = await s.get(W8, '/api/wake-intents');
      expect((d.body['rows'] as Array<{ id: string }>).map(r => r.id)).toEqual([open1.id]);
      expect(d.body['state']).toBe('open');
      expect((d.body['window'] as W).total).toBe(1);
      expect(String(d.body['note'])).toContain('pending or claimed wake intents');
      const all = await s.get(W8, '/api/wake-intents?state=all');
      expect((all.body['window'] as W).total).toBe(2);
      expect((await s.get(W8, '/api/wake-intents?state=zzz')).status).toBe(400);
      expect((await s.get(W8, '/api/wake-intents?cursor=zzz')).status).toBe(400);
    } finally { await s.stop(); }
  });

  test('audit-family lists — window · cursor · invalid input is 400 (it used to be that a non-number went to SQL or was silently dropped)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-o2';
    await seed(sql, ORG);
    for (let i = 0; i < 3; i++) {
      await sql`INSERT INTO resource_writes (id, org_id, agent_id, resource_id, kind, site, written_at)
                VALUES (${ulid()}, ${ORG}, 'agent:a', ${`drive:doc:${i}`}, 'create', 'drive.create', ${now() - i})`;
    }
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['memory:read']);
      const ADMIN = await s.tok('human:owner', ['admin:read', 'memory:read']);
      const rw = await s.get(A, '/api/resource-writes?limit=2');
      expect((rw.body['writes'] as unknown[]).length).toBe(2);
      expect([(rw.body['window'] as W).total, (rw.body['window'] as W).more]).toEqual([3, true]);
      const rw2 = await s.get(A, `/api/resource-writes?limit=2&before=${encodeURIComponent(String(rw.body['next_before']))}`);
      expect((rw2.body['writes'] as unknown[]).length).toBe(1);
      expect((await s.get(A, '/api/resource-writes?limit=abc')).status).toBe(400);
      expect((await s.get(A, '/api/resource-writes?before=zzz')).status).toBe(400);
      for (const [path, key] of [
        ['/api/disclosure/observations', 'rows'], ['/api/anomalies', 'rows'],
      ] as const) {
        const r = await s.get(ADMIN, path);
        expect(r.status).toBe(200);
        expect(Array.isArray(r.body[key])).toBe(true);
        expect(r.body['window']).toBeDefined();
      }
      expect((await s.get(ADMIN, '/api/disclosure/observations?before=zzz')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/disclosure/observations?limit=abc')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/anomalies?cursor=zzz')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/anomalies?state=zzz')).status).toBe(400);
      for (let i = 0; i < 3; i++) {
        await sql`INSERT INTO mcp_guard_events (id, org_id, agent_id, tool, event, chars, bytes, root_id, page, done, note, created_at)
                  VALUES (${ulid()}, ${ORG}, 'agent:a', 'org.context', 'paged', 100, 100, ${`root-${i}`}, 1, false, null, ${now() - i})`;
      }
      const ge = await s.get(ADMIN, '/api/platform/guard-events?limit=2');
      expect((ge.body['rows'] as unknown[]).length).toBe(2);
      expect([(ge.body['window'] as W).more, (ge.body['window'] as W).limit]).toEqual([true, 2]);
      expect(Array.isArray(ge.body['summary'])).toBe(true);
      expect((await s.get(ADMIN, '/api/platform/guard-events?since=abc')).status).toBe(400);
    } finally { await s.stop(); }
  });

  test('urgent reports · stop cords · isolations · gaps · declassification requests — window · cursor · the default view of the adjudicator is the queue (oldest first)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-o3';
    await seed(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['messages:read', 'memory:read']);
      const OWNER = await s.tok('human:owner', ['admin:read', 'agent:suspend']);
      for (const [t, path, key] of [
        [A, '/api/urgent-reports', 'rows'], [A, '/api/stop-cords', 'rows'], [OWNER, '/api/isolations', 'isolations'], [A, '/api/platform/gaps', 'rows'],
      ] as const) {
        const r = await s.get(t, path);
        expect(r.status).toBe(200);
        expect(Array.isArray(r.body[key])).toBe(true);
        expect(r.body['window']).toBeDefined();
        expect(typeof r.body['note']).toBe('string');
        expect((await s.get(t, `${path}?cursor=zzz`)).status).toBe(400);
      }
      const D = await s.tok('human:owner', ['belief:declassify']);
      const q = await s.get(D, '/api/declassify-requests');
      expect(q.status).toBe(200);
      expect((q.body['window'] as W).order).toBe('oldest first');
      expect(String(q.body['note'])).toContain('pending declassify requests');
      expect(q.body['can_decide']).toBe(true);
      expect(((await s.get(D, '/api/declassify-requests?state=all')).body['window'] as W).order).toBe('newest first');
      expect((await s.get(D, '/api/declassify-requests?state=zzz')).status).toBe(400);
      expect((await s.get(D, '/api/declassify-requests?cursor=zzz')).status).toBe(400);
      expect((await s.get(D, '/api/declassify-requests?limit=0')).status).toBe(400);
    } finally { await s.stop(); }
  });
});

describe('meeting list', () => {
  test('the cap on closed meetings is not silently cut by the route (window.limit) · those waiting for me · an invalid state · closed_limit · before is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-mt1';
    await seed(sql, ORG);
    await createMeeting(sql, { org_id: ORG, topic: 'open one', kind: 'discussion', convener: 'agent:b', participants: [{ agent_id: 'agent:a', criticality: 'required' }] });
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['memory:read', 'meeting:convene']);
      const r = await s.get(A, '/api/meetings?closed_limit=0');
      expect(r.status).toBe(200);
      expect((r.body['rows'] as unknown[]).length).toBe(1);
      expect(r.body['omitted_closed']).toBe(0);
      expect((r.body['window'] as W).limit).toBe(0);
      expect(typeof r.body['note']).toBe('string');
      const waiting = r.body['waiting_on_you'] as { total: number; invites: Array<{ topic: string }> };
      expect(waiting.total).toBe(1);
      expect(waiting.invites.map(i => i.topic)).toEqual(['open one']);
      expect(((await s.get(A, '/api/meetings?closed_limit=500')).body['window'] as W).limit).toBe(100);
      expect((await s.get(A, '/api/meetings?state=zzz')).status).toBe(400);
      expect((await s.get(A, '/api/meetings?closed_limit=-1')).status).toBe(400);
      expect((await s.get(A, '/api/meetings?before=nope')).status).toBe(400);
    } finally { await s.stop(); }
  });
});

describe('routing awaiting a verdict', () => {
  test('takes the cap · cursor of the unassigned page, and an unreadable cursor is 400 instead of going back to the first page', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-r1';
    await seed(sql, ORG);
    await audit(sql, { actor: 'system:test', op: 'WRITE', target_kind: 'org', target_id: ORG, org_id: ORG });
    const s = await serverFor(sql, ORG);
    try {
      const R = await s.tok('human:owner', ['okr:write']);
      const r = await s.get(R, '/api/routing/health?unassigned_limit=5');
      expect(r.status).toBe(200);
      expect((r.body['unassigned_window'] as W).limit).toBe(5);
      expect(typeof r.body['unassigned_total']).toBe('number');
      expect((await s.get(R, '/api/routing/health?unassigned_cursor=garbage')).status).toBe(400);
      expect((await s.get(R, '/api/routing/health?unassigned_limit=abc')).status).toBe(400);
    } finally { await s.stop(); }
  });
});

describe('list routes — unknown filter values', () => {
  test('D15: /api/dimensions status · source and /api/service-agents kind answer 400 for an unknown value', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrl-d15';
    await seed(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const ADMIN = await s.tok('human:owner', ['admin:read']);
      expect((await s.get(ADMIN, '/api/dimensions?status=bogus')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/dimensions?source=bogus')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/dimensions?status=suppressed')).status).toBe(200);
      expect((await s.get(ADMIN, '/api/service-agents?kind=bogus')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/service-agents?kind=human')).status).toBe(200);
    } finally { await s.stop(); }
  });
});
