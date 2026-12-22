// A confidential canon is hidden from a member without the confidential grade on every surface that lists canon, not only the canon index:
// a node's canon, the review queue, the challenge list, and the copies the exploration planner makes of a canon's text (plan labels, coverage gaps, tasks).
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { promoteToCanon, markEvidenceRefuted } from '../src/org.ts';
import { recordCoverageGaps } from '../src/boundary.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { DEFAULT_RESIDENT_CAPS } from '../src/resident-add.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';

const ORG = `org:ccs-${Date.now()}`;
const ADMIN = 'agent:ccs-admin', RES = 'agent:ccs-res', OTHER = 'agent:ccs-other';
const SECRET = 'CCSSECRET the ceiling the organization keeps confidential';
const OPEN = 'CCSOPEN a canon every member may read';

let sql: DB; let base = ''; let stop: () => Promise<void> = async () => {};
let adminTok = '', resTok = '', K = '', OPEN_ID = '';
const get = async (path: string, tok: string) => {
  const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${tok}` } });
  return { status: r.status, body: await r.text() };
};

async function parentFact(sql: DB, topic: string): Promise<string> {
  const pid = ulid(); const t = Date.now() - 3_600_000;
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash, source_event_ids,
                          storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${pid}, ${ORG}, ${ORG}, ${OTHER}, 'episodic', 'session', ${topic}, ${topic}, 'sess-ccs', ${contentHash(pid)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact')`;
  return pid;
}

describe('confidential canon on the other canon surfaces', () => {
  beforeAll(async () => {
    sql = await openTestDb();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    await seedOrg(sql, ORG, [ADMIN, RES, OTHER]);
    K = await believe(sql, { user_id: ORG, holder: OTHER, parent_id: await parentFact(sql, 'ccs notes one'), content: SECRET, confidence: 0.8 });
    expect(await promoteToCanon(sql, K, ADMIN)).toBe(true);
    OPEN_ID = await believe(sql, { user_id: ORG, holder: OTHER, parent_id: await parentFact(sql, 'ccs notes two'), content: OPEN, confidence: 0.8 });
    expect(await promoteToCanon(sql, OPEN_ID, ADMIN)).toBe(true);
    const { privateKey, publicKey } = await generateTestKeyPair();
    adminTok = (await issueToken(sql, { sub: ADMIN, caps: ['memory:read', 'canon:promote'], org: ORG, privateKey })).token;
    resTok = (await issueToken(sql, { sub: RES, caps: [...DEFAULT_RESIDENT_CAPS], org: ORG, privateKey })).token;
    const s = await startTestServer(sql, publicKey);
    base = s.base; stop = async () => { await s.handle.stop(); };
    const r = await fetch(`${base}/api/canon/${K}/confidential`, { method: 'PUT', headers: { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' }, body: JSON.stringify({ confidential: true }) });
    expect(r.status).toBe(200);
  }, 60_000);
  afterAll(async () => { await stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; await closeTestDb(); });

  test('the canon index hides it from the member and shows it to the grade (the rule the other surfaces follow)', async () => {
    expect((await get('/api/canon', resTok)).body.includes(K)).toBe(false);
    expect((await get('/api/canon', adminTok)).body.includes('CCSSECRET')).toBe(true);
  });

  test('a node\'s canon — the member does not get it, the grade does', async () => {
    const list = (JSON.parse((await get('/api/org-nodes', resTok)).body) as { nodes: Array<{ id: string; label: string }> }).nodes;
    const root = list.find(n => n.label === ORG)!;
    for (const [tok, sees] of [[resTok, false], [adminTok, true]] as const) {
      const r = await get(`/api/org-nodes/${encodeURIComponent(root.id)}/canon`, tok);
      expect(r.status).toBe(200);
      const ids = (JSON.parse(r.body) as { canon: Array<{ id: string }> }).canon.map(x => x.id);
      expect(ids.includes(K)).toBe(sees);
      expect(ids.includes(OPEN_ID), 'the other canon stays').toBe(true);
      expect(r.body.includes('CCSSECRET')).toBe(sees);
    }
  });

  test('the exploration planner never copies its text — plan labels, coverage gaps and the telemetry give its id', async () => {
    const plan = await get('/api/allocator/telemetry?budget=100', resTok);
    expect(plan.status).toBe(200);
    expect(plan.body.includes('CCSSECRET')).toBe(false);
    const p = JSON.parse(plan.body) as { plan: { exploit: Array<{ label: string }>; explore: Array<{ label: string }> } };
    const labels = [...p.plan.exploit, ...p.plan.explore].map(i => i.label);
    expect(labels).toContain(`(confidential canon ${K})`);
    expect(labels).toContain(OPEN);
    await recordCoverageGaps(sql, { org_id: ORG });
    for (const tok of [resTok, adminTok]) {
      const g = await get('/api/coverage-gaps', tok);
      expect(g.status).toBe(200);
      expect(g.body.includes('CCSSECRET')).toBe(false);
      expect(g.body.includes(`(confidential canon ${K})`)).toBe(true);
    }
    const [row] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM coverage_gaps WHERE org_id = ${ORG} AND label LIKE ${'%CCSSECRET%'}`;
    expect(row!.n).toBe(0);
  });

  test('the review queue — the member does not get it while it is under review, the grade does', async () => {
    expect(await markEvidenceRefuted(sql, K, ADMIN, { org_id: ORG })).toBe(true);
    for (const [tok, sees] of [[resTok, false], [adminTok, true]] as const) {
      const r = await get('/api/canon/review-queue', tok);
      expect(r.status).toBe(200);
      expect((JSON.parse(r.body) as { queue: Array<{ id: string }> }).queue.some(x => x.id === K)).toBe(sees);
      expect(r.body.includes('CCSSECRET')).toBe(sees);
    }
  });

  test('the challenge list — the member does not get it while it is challenged, the grade does', async () => {
    await sql`UPDATE memories SET meta_json = coalesce(meta_json,'{}'::jsonb) || ${sql.json({ challenged: true, challenge_opened_at: Date.now(), challenge_by: ADMIN } as never)} WHERE id = ${K}`;
    for (const [tok, sees] of [[resTok, false], [adminTok, true]] as const) {
      const r = await get('/api/challenges', tok);
      expect(r.status).toBe(200);
      expect((JSON.parse(r.body) as { rows: Array<{ id: string }> }).rows.some(x => x.id === K)).toBe(sees);
      expect(r.body.includes('CCSSECRET')).toBe(sees);
      const cl = await get('/api/challenges/clusters', tok);
      expect(cl.body.includes(K)).toBe(sees);
    }
  });
});
