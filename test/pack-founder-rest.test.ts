import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { previewPack, installPack } from '../src/pack-loader.ts';
import { queryAudit } from '../src/perms.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

const ORG = 'org:pack-rest', OTHER = 'org:pack-rest-other';
let ROOT = '';
const saved: Record<string, string | undefined> = {};
const ENVS = ['SEDEON_PACK_PLUGINS_DIR', 'SEDEON_API_REQUIRE_TOKEN'];
const manifest = {
  manifest_version: 1, kind: 'pack', package_id: 'community/acme/example_ops', name: 'example_ops', version: '1.0.0', license: { spdx: 'CC-BY-4.0' }, title: '예시',
  metric_categories: [{ id: 'Outcome' }],
  metrics: [{ id: 'm1', name: 'decisions_closed', unit: ' decisions', category: 'Outcome', description: '결정 마감', source_kind: 'meeting_count', source_config: { outcome: 'decided' } }],
  kr_templates: [], role_patterns: [],
  needs: [{ id: 'n1', statement: '외부 작업 추적 시스템에서 항목을 읽는다', direction: 'acquired', examples: [] }],
};
beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-pack-rest-'));
  process.env['SEDEON_PACK_PLUGINS_DIR'] = ROOT;
});
afterAll(async () => {
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(ROOT, { recursive: true, force: true });
  await closeTestDb();
});

async function serve(sql: DB, requireToken: boolean) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = requireToken ? 'on' : 'off';
  const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
  const port = handle.server.port;
  const tok = async (sub: string, caps: string[], org: string | null = ORG): Promise<string> =>
    (await issueToken(sql, { sub, caps, privateKey, ...(org ? { org } : {}) })).token;
  const call = async (method: string, p: string, token: string | null, body?: unknown): Promise<{ status: number; json: Record<string, any> }> => {
    const res = await fetch(`http://localhost:${port}${p}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  return { handle, tok, call };
}

describe('pack — founder REST', () => {
  test('apply · decide · modify — strict capability · organization from the token · jti · pack audit on the ratify route · CAS', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['user:founder', 'agent:resident', 'operator:admin']);
    await seedOrg(sql, OTHER, ['user:other']);
    fs.mkdirSync(path.join(ROOT, 'ops'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'ops', 'manifest.json'), JSON.stringify(manifest));
    const pv = await previewPack(sql, 'ops');
    await installPack(sql, { package: 'ops', expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test' });
    const { handle, tok, call } = await serve(sql, true);
    try {
      const resident = await tok('agent:resident', ['memory:read', 'memory:write', 'okr:propose']);
      const admin = await tok('operator:admin', ['admin:*']);
      const founder = await tok('user:founder', ['mission:write', 'okr:write']);
      const noOrg = await tok('user:founder', ['mission:write', 'okr:write'], null);
      const other = await tok('user:other', ['mission:write', 'okr:write'], OTHER);
      for (const t of [resident, admin]) expect((await call('POST', '/api/packs/example_ops/apply', t, { path: 'genesis' })).status).toBe(403);
      expect((await call('POST', '/api/packs/example_ops/apply', noOrg, {})).status).toBe(400);
      const ap = await call('POST', '/api/packs/example_ops/apply', founder, { path: 'genesis' });
      expect(ap.status).toBe(200);
      const app = ap.json['application_id'] as string;
      const pending = async (): Promise<unknown> => ((await call('GET', '/api/pack-applications', founder)).json['applications'] as Array<{ id: string; pending: number; applied_at: unknown }>)
        .map(a => [a.id, a.pending, typeof a.applied_at]);
      expect(await pending()).toEqual([[app, 2, 'number']]);
      expect((await call('GET', `/api/pack-applications/${app}/items`, other)).status).toBe(404);
      const items = (await call('GET', `/api/pack-applications/${app}/items`, founder)).json['items'] as Array<{ layer: string; target_id: string; state: string }>;
      expect(items.map(i => [i.layer, i.state])).toEqual([['metric', 'proposed'], ['need', 'pending']]);
      const metricId = items.find(i => i.layer === 'metric')!.target_id, candId = items.find(i => i.layer === 'need')!.target_id;
      for (const t of [resident, admin]) expect((await call('POST', `/api/pack-candidates/${candId}/decide`, t, { decision: 'accept' })).status).toBe(403);
      expect((await call('POST', `/api/pack-candidates/${candId}/decide`, other, { decision: 'accept' })).status).toBe(404);
      const d = await call('POST', `/api/pack-candidates/${candId}/decide`, founder, { decision: 'accept', rule_id: 'R-a' });
      expect(d.status).toBe(200);
      const [row] = await sql`SELECT decided_by, decided_via, decided_jti FROM pack_decisions WHERE id = ${d.json['decision_id']}`;
      expect(row!.decided_by).toBe('user:founder');
      expect(row!.decided_via).toBe('product');
      expect(typeof row!.decided_jti).toBe('string');
      expect((await call('POST', `/api/pack-candidates/${candId}/decide`, founder, { decision: 'reject', reason: 'x' })).status).toBe(409);
      expect(await pending()).toEqual([[app, 1, 'number']]);
      const before = { unit: ' decisions', description: '결정 마감' }, after = { unit: ' decisions', description: '결정으로 닫힌 회의 수' };
      expect((await call('POST', `/api/metrics/${metricId}/modify`, admin, { before, after, reason: '설명' })).status).toBe(403);
      expect((await call('POST', `/api/metrics/${metricId}/modify`, founder, { before: { ...before, unit: 'x' }, after, reason: '설명' })).status).toBe(409);
      expect((await call('POST', `/api/metrics/${metricId}/modify`, founder, { before, after, reason: '설명 보강' })).status).toBe(200);
      expect((await call('POST', `/api/metrics/${metricId}/ratify`, founder)).status).toBe(200);
      expect(await pending()).toEqual([[app, 0, 'number']]);
      for (const t of [resident, admin]) expect((await call('GET', `/api/pack-applications/${app}/decisions`, t)).status).toBe(403);
      expect((await call('GET', `/api/pack-applications/${app}/decisions`, other)).status).toBe(404);
      const log = (await call('GET', `/api/pack-applications/${app}/decisions`, founder)).json['decisions'] as Array<Record<string, unknown>>;
      expect(log.map(r => [r['layer'], r['item_id'], r['decision'], r['actor'], r['decided_via'], r['reason'], r['rule_id'], typeof r['ts']])).toEqual([
        ['need', 'n1', 'accept', 'user:founder', 'product', null, 'R-a', 'number'],
        ['metric', 'm1', 'modify', 'user:founder', 'product', '설명 보강', null, 'number'],
        ['metric', 'm1', 'ratify', 'user:founder', 'product', null, null, 'number'],
      ]);
      const decided = await queryAudit(sql, { op: 'PACK_ITEM_DECIDED' });
      expect(decided.map(a => (a.meta_json as Record<string, unknown>)['decision'])).toEqual(['accept', 'modify', 'ratify']);
      // queryAudit does not return the org column — read the audit table directly
      expect((await sql`SELECT DISTINCT org_id FROM audit_log WHERE op = 'PACK_ITEM_DECIDED'`).map(r => r['org_id'])).toEqual([ORG]);
    } finally { await handle.stop(); }
  }, 30_000);

  test('open mode cannot decide — a human decision is never recorded without a jti', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['user:founder']);
    fs.mkdirSync(path.join(ROOT, 'ops'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'ops', 'manifest.json'), JSON.stringify(manifest));
    const pv = await previewPack(sql, 'ops');
    await installPack(sql, { package: 'ops', expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test' });
    const { handle, call } = await serve(sql, false);
    try {
      // The anonymous principal of open mode holds only admin:* — it is blocked first by the strict governance check (it never reaches the org check after it)
      expect((await call('POST', '/api/packs/example_ops/apply', null, {})).status).toBe(403);
    } finally { await handle.stop(); }
    const { applyPack } = await import('../src/pack-apply.ts');
    await applyPack(sql, { org_id: ORG, name: 'example_ops', path: 'genesis', applied_by: 'user:founder', applied_jti: 'j' });
    const [c] = await sql<Array<{ id: string }>>`SELECT id FROM pack_candidates`;
    const { decidePackNeed } = await import('../src/pack-apply.ts');
    let reason = 'ok';
    try { await decidePackNeed(sql, { candidate_id: c!.id, decision: 'accept', decided_by: 'anonymous', decided_jti: '' }); } catch (e) { reason = (e as { reason?: string }).reason ?? 'error'; }
    expect(reason).toBe('invalid_decision');
  }, 30_000);
});
