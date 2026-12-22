import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { previewPack, installPack, setPackEnabled } from '../src/pack-loader.ts';
import { applyPack } from '../src/pack-apply.ts';
import { listKRTemplates, templateMatches } from '../src/pack-templates.ts';
import { ratifyMetric, proposeKR, KRProposeError, setObjective } from '../src/okr.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

let ROOT = '';
const ORG = 'org:pack-tpl', BARE = 'org:pack-tpl-bare';
const FOUNDER = 'user:founder', RESIDENT = 'agent:tpl-resident';
const ENVS = ['SEDEON_PACK_PLUGINS_DIR', 'SEDEON_API_REQUIRE_TOKEN'];
const saved: Record<string, string | undefined> = {};
const manifest = {
  manifest_version: 1, kind: 'pack', package_id: 'community/acme/tpl_ops', name: 'tpl_ops', version: '1.0.0', license: { spdx: 'CC-BY-4.0' }, title: '예시',
  metric_categories: [{ id: 'Outcome' }],
  metrics: [
    { id: 'm1', name: 'decisions_closed', unit: ' decisions', category: 'Outcome', description: '결정 마감', source_kind: 'meeting_count', source_config: { outcome: 'decided' } },
    { id: 'm2', name: 'later_metric', unit: '', category: 'Outcome', description: '나중' },
  ],
  kr_templates: [
    { id: 't1', description: '결정 마감을 늘린다', metric: 'm1', direction: 'increase', kr_type: 'aspirational', example_target: 10 },
    { id: 't2', description: '나중 지표를 줄인다', metric: 'm2', direction: 'decrease' },
  ],
  needs: [], role_patterns: [],
};
async function installAndApply(sql: DB) {
  fs.rmSync(path.join(ROOT, 'tpl'), { recursive: true, force: true }); fs.mkdirSync(path.join(ROOT, 'tpl'));
  fs.writeFileSync(path.join(ROOT, 'tpl', 'manifest.json'), JSON.stringify(manifest));
  const pv = await previewPack(sql, 'tpl');
  const ins = await installPack(sql, { package: 'tpl', expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test' });
  await applyPack(sql, { org_id: ORG, name: 'tpl_ops', path: 'adoption', applied_by: FOUNDER, applied_jti: 'jti-f' });
  return ins;
}
const idOf = async (sql: DB, name: string) => (await sql<Array<{ id: string }>>`SELECT id FROM metrics WHERE org_id = ${ORG} AND name = ${name}`)[0]!.id;
const ids = (r: { templates: Array<{ template_id: string }> }) => r.templates.map(t => t.template_id);

beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-pack-tpl-'));
  process.env['SEDEON_PACK_PLUGINS_DIR'] = ROOT;
});
afterAll(async () => {
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(ROOT, { recursive: true, force: true });
  await closeTestDb();
});
beforeEach(async () => { await openTestDb(); });

describe('pack key-result templates', () => {
  test('only applied packs · hidden from residents until the metric is ratified · governance sees all (with status) · a disabled pack drops out · reading creates no key result', async () => {
    const sql = await openTestDb();
    expect(await listKRTemplates(sql, ORG)).toEqual({ applied: false, templates: [] });
    const ins = await installAndApply(sql);
    expect(await listKRTemplates(sql, ORG, { view: 'resident' })).toEqual({ applied: true, templates: [] });
    const gov = await listKRTemplates(sql, ORG, { view: 'governance' });
    expect(gov.templates.map(t => [t.template_id, t.metric.name, t.metric.status])).toEqual([['t1', 'decisions_closed', 'proposed'], ['t2', 'later_metric', 'proposed']]);
    expect(await ratifyMetric(sql, await idOf(sql, 'decisions_closed'), FOUNDER)).toBe(true);
    const resident = await listKRTemplates(sql, ORG, { view: 'resident' });
    expect(resident.templates).toEqual([{ template_id: 't1', description: '결정 마감을 늘린다', kr_type: 'aspirational', direction: 'increase', example_target: 10,
      metric: { item_id: 'm1', name: 'decisions_closed', unit: ' decisions', status: 'active', metric_id: await idOf(sql, 'decisions_closed') },
      origin: { package_id: 'community/acme/tpl_ops', version: '1.0.0', install_id: ins.install_id, origin_tier: 'community', origin_basis: 'publisher_claimed' } }]);
    const krRows = async () => (await sql`SELECT count(*)::int AS n FROM key_results WHERE org_id = ${ORG}`)[0]!.n;
    expect(await krRows()).toBe(0);
    await setPackEnabled(sql, 'tpl_ops', false, 'operator:test');
    expect(ids(await listKRTemplates(sql, ORG, { view: 'resident' }))).toEqual([]);
    await setPackEnabled(sql, 'tpl_ops', true, 'operator:test');
    expect(ids(await listKRTemplates(sql, ORG, { view: 'resident' }))).toEqual(['t1']);
    // A revoked version's (security_status 'revoked') templates are absent even when enabled — comparing against a value outside the vocabulary would let this line pass.
    await sql`UPDATE extension_installs SET security_status = 'revoked' WHERE id = ${ins.install_id}`;
    expect(ids(await listKRTemplates(sql, ORG, { view: 'resident' }))).toEqual([]);
  });

  test('pointing at an invisible template gives template_not_found · a visible one leaves a report · use of the OS calculation is recorded separately', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [RESIDENT]);
    const ins = await installAndApply(sql);
    await ratifyMetric(sql, await idOf(sql, 'decisions_closed'), FOUNDER);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '목표' });
    const reason = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return e instanceof KRProposeError ? e.reason : `error: ${(e as Error).message}`; } };
    const base = { org_id: ORG, objective_ref: 'O1', relation: 'new' as const, proposed_by: RESIDENT };
    expect(await reason(proposeKR(sql, { ...base, description: 'x', template_ref: { pack: 'community/acme/tpl_ops', template_id: 't2', use: 'used' } }))).toBe('template_not_found');
    expect(await reason(proposeKR(sql, { ...base, description: 'x', template_ref: { pack: 'community/acme/tpl_ops', template_id: 'nope', use: 'used' } }))).toBe('template_not_found');
    expect(await reason(proposeKR(sql, { ...base, description: 'x', template_ref: { pack: 'community/other/x', template_id: 't1', use: 'used' } }))).toBe('template_not_found');
    expect(await reason(proposeKR(sql, { ...base, description: 'x', template_ref: { pack: 'community/acme/tpl_ops', version: '9.9.9', template_id: 't1', use: 'used' } }))).toBe('template_not_found');
    const r = await proposeKR(sql, { ...base, description: '결정 마감 10건', metric: 'decisions_closed', target: 10, kr_type: 'aspirational',
      template_ref: { pack: 'community/acme/tpl_ops', template_id: 't1', use: 'modified' } });
    const [row] = await sql`SELECT template_install_id, template_id, template_use FROM key_results WHERE id = ${r.id}`;
    expect(row).toEqual({ template_install_id: ins.install_id, template_id: 't1', template_use: 'modified' });
    const none = await proposeKR(sql, { ...base, description: '다른 것', metric: 'decisions_closed', target: 3, kr_type: 'aspirational', template_ref: { use: 'none' } });
    expect((await sql`SELECT template_install_id, template_id, template_use FROM key_results WHERE id = ${none.id}`)[0]).toEqual({ template_install_id: null, template_id: null, template_use: 'none' });
    expect((await templateMatches(sql, ORG)).map(m => [m.kr_id, m.template_id, m.basis, m.reported_use])).toEqual([[r.id, 't1', 'metric+direction', 'modified'], [none.id, 't1', 'metric+direction', 'none']]);
  });

  test('both modes record the report · reads are audited · a pack-less organization\'s tool list and schema are unchanged', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [RESIDENT, FOUNDER]);
    await seedOrg(sql, BARE, ['agent:bare']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port = handle.server.port;
    try {
      const tok = async (sub: string, caps: string[], org = ORG) => (await issueToken(sql, { sub, caps, privateKey, org })).token;
      const residentT = await tok(RESIDENT, ['memory:read', 'planning:propose']);
      type Reg = Record<string, { handler?: Function; callback?: Function; inputSchema?: unknown }>;
      const reg = (s: unknown) => (s as { _registeredTools: Reg })._registeredTools;
      const schemaKeys = (s: unknown) => {
        const shape = (reg(s)['planning.propose_kr']!.inputSchema as { shape?: Record<string, unknown>; _def?: { shape?: () => Record<string, unknown> } });
        return Object.keys(shape.shape ?? shape._def?.shape?.() ?? {}).sort();
      };
      const bareT = await tok('agent:bare', ['memory:read', 'planning:propose'], BARE);
      const bare = await buildMcpServer({ sql, apiToken: bareT, userId: BARE, publicKey });
      expect(Object.keys(reg(bare))).not.toContain('okr.list_kr_templates');
      const bareKeys = schemaKeys(bare);
      expect(bareKeys.some(k => k.startsWith('template_'))).toBe(false);
      await installAndApply(sql);
      await ratifyMetric(sql, await idOf(sql, 'decisions_closed'), FOUNDER);
      await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '목표' });
      const direct = await buildMcpServer({ sql, apiToken: residentT, userId: ORG, publicKey });
      const viaApi = await buildMcpServer({ apiUrl: `http://localhost:${port}`, apiToken: residentT, userId: ORG });
      for (const s of [direct, viaApi]) {
        expect(Object.keys(reg(s))).toContain('okr.list_kr_templates');
        expect(schemaKeys(s)).toEqual([...bareKeys, 'template_id', 'template_pack', 'template_use', 'template_version'].sort());
      }
      const call = async (s: unknown, name: string, input: unknown) => ((await ((reg(s)[name]!.handler ?? reg(s)[name]!.callback!) as Function)(input, {})) as { content: Array<{ text: string }>; isError?: boolean });
      const listed = [await call(direct, 'okr.list_kr_templates', {}), await call(viaApi, 'okr.list_kr_templates', {})].map(r => r.content[0]!.text);
      expect(listed[1]).toBe(listed[0]);
      expect(JSON.parse(listed[0]!).map((t: { template_id: string }) => t.template_id)).toEqual(['t1']);
      expect((await sql`SELECT count(*)::int AS n FROM audit_log WHERE op = 'READ' AND target_kind = 'pack' AND target_id = 'kr_templates' AND org_id = ${ORG}`)[0]!.n).toBe(2);
      for (const [s, d] of [[direct, '직결 제안'], [viaApi, 'api 제안']] as const) {
        const r = await call(s, 'planning.propose_kr', { objective_ref: 'O1', description: d, metric: 'decisions_closed', target: 5, kr_type: 'aspirational', relation: 'new',
          template_pack: 'community/acme/tpl_ops', template_id: 't1', template_use: 'used' });
        expect(r.isError ?? false).toBe(false);
      }
      const rows = await sql`SELECT description, template_id, template_use FROM key_results WHERE org_id = ${ORG} ORDER BY created_at`;
      expect(rows.map(r => [r['description'], r['template_id'], r['template_use']])).toEqual([['직결 제안', 't1', 'used'], ['api 제안', 't1', 'used']]);
      for (const s of [direct, viaApi]) {
        const bad = await call(s, 'planning.propose_kr', { objective_ref: 'O1', description: 'x', relation: 'new', template_pack: 'community/acme/tpl_ops', template_id: 't2', template_use: 'used' });
        expect(bad.isError).toBe(true);
        expect(bad.content[0]!.text).toMatch(/not available to this organisation/);
      }
    } finally { await handle.stop(); }
  }, 30_000);
});
