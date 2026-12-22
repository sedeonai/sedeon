import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { previewPack, installPack } from '../src/pack-loader.ts';
import { applyPack } from '../src/pack-apply.ts';
import { listMetrics, proposeMetric, registerMetric, ratifyMetric, rejectMetric } from '../src/okr.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

let ROOT = '';
const ORG = 'org:pack-resident';
const FOUNDER = 'user:founder';
const ENVS = ['SEDEON_PACK_PLUGINS_DIR', 'SEDEON_API_REQUIRE_TOKEN'];
const saved: Record<string, string | undefined> = {};
const manifest = {
  manifest_version: 1, kind: 'pack', package_id: 'community/acme/example_ops', name: 'example_ops', version: '1.0.0', license: { spdx: 'CC-BY-4.0' }, title: '예시',
  metric_categories: [{ id: 'Outcome' }],
  metrics: [
    { id: 'm1', name: 'decisions_closed', unit: ' decisions', category: 'Outcome', description: '결정 마감', source_kind: 'meeting_count', source_config: { outcome: 'decided' } },
    { id: 'm2', name: 'external_score', unit: '', category: 'Outcome', description: '바깥 점수' },
    { id: 'm3', name: 'resident_first', unit: 'u', category: 'Outcome', description: 'd' },
  ],
  kr_templates: [], needs: [], role_patterns: [],
};
async function installAndApply(sql: DB) {
  fs.rmSync(path.join(ROOT, 'ops'), { recursive: true, force: true }); fs.mkdirSync(path.join(ROOT, 'ops'));
  fs.writeFileSync(path.join(ROOT, 'ops', 'manifest.json'), JSON.stringify(manifest));
  const pv = await previewPack(sql, 'ops');
  const ins = await installPack(sql, { package: 'ops', expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test' });
  await applyPack(sql, { org_id: ORG, name: 'example_ops', path: 'adoption', applied_by: FOUNDER, applied_jti: 'jti-f' });
  return ins;
}
const names = (ms: Array<{ name: string }>) => ms.map(m => m.name);
const idOf = async (sql: DB, name: string) => (await sql<Array<{ id: string }>>`SELECT id FROM metrics WHERE org_id = ${ORG} AND name = ${name}`)[0]!.id;
// The list gained proposed_by, so the baseline row puts it in the same place — the comparison is on JSON strings, so column order must match too.
async function legacyList(sql: DB) {
  const rows = await sql<Array<Record<string, unknown>>>`
    SELECT id, org_id, name, unit, description, current_value, observed_at, updated_by, status,
           source_kind, source_class, evidence_grade, evidence_ceiling, reject_reason, rejected_by, rejected_at, proposed_by
      FROM metrics WHERE org_id = ${ORG} ORDER BY name`;
  return rows.map(r => ({
    id: r['id'], org_id: r['org_id'], name: r['name'], unit: r['unit'], description: r['description'],
    current_value: r['current_value'] == null ? null : Number(r['current_value']),
    observed_at: r['observed_at'] == null ? null : Number(r['observed_at']),
    updated_by: r['updated_by'], status: r['status'],
    source_kind: r['source_kind'], source_class: r['source_class'], evidence_grade: r['evidence_grade'], evidence_ceiling: r['evidence_ceiling'],
    rejected_by: r['rejected_by'], rejected_at: r['rejected_at'] == null ? null : Number(r['rejected_at']),
    proposed_by: r['proposed_by'],
    ...(r['reject_reason'] ? { reject_reason: r['reject_reason'] } : {}),
  }));
}

beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-pack-resident-'));
  process.env['SEDEON_PACK_PLUGINS_DIR'] = ROOT;
});
afterAll(async () => {
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(ROOT, { recursive: true, force: true });
  await closeTestDb();
});
beforeEach(async () => { await openTestDb(); });

describe('pack — resident view of metrics', () => {
  test('organization without a pack: resident view = authority view = the pre-pack row (same JSON)', async () => {
    const sql = await openTestDb();
    await registerMetric(sql, { org_id: ORG, name: 'active_one', unit: 'x' });
    await proposeMetric(sql, { org_id: ORG, name: 'proposed_one', unit: 'u', description: 'd', proposed_by: 'agent:resident' });
    const r = await proposeMetric(sql, { org_id: ORG, name: 'rejected_one', unit: 'u', description: 'd', proposed_by: 'agent:resident' });
    await rejectMetric(sql, r, FOUNDER, { reason: '사유' });
    const resident = await listMetrics(sql, ORG, { view: 'resident' });
    expect(resident.length).toBe(3);
    expect(JSON.stringify(resident)).toBe(JSON.stringify(await legacyList(sql)));
    expect(JSON.stringify(await listMetrics(sql, ORG, { view: 'authority' }))).toBe(JSON.stringify(resident));
    expect(JSON.stringify(await listMetrics(sql, ORG))).toBe(JSON.stringify(resident));
  });

  test('a pack-made metric is hidden from residents before ratification · shows a provenance tag once ratified · stays hidden when rejected · a name a resident proposed first stays the resident\'s', async () => {
    const sql = await openTestDb();
    await proposeMetric(sql, { org_id: ORG, name: 'resident_first', unit: 'u', description: 'd', proposed_by: 'agent:resident' });
    const ins = await installAndApply(sql);
    expect(names(await listMetrics(sql, ORG, { view: 'resident' }))).toEqual(['resident_first']);
    expect(names(await listMetrics(sql, ORG))).toEqual(['resident_first']);
    const auth = await listMetrics(sql, ORG, { view: 'authority' });
    expect(names(auth)).toEqual(['decisions_closed', 'external_score', 'resident_first']);
    const tag = { package_id: 'community/acme/example_ops', version: '1.0.0', origin_tier: 'community', origin_basis: 'publisher_claimed' };
    expect(auth.map(m => m.pack ?? null)).toEqual([{ ...tag, item_id: 'm1' }, { ...tag, item_id: 'm2' }, null]);
    expect(ins.origin_tier).toBe('community');
    expect(await ratifyMetric(sql, await idOf(sql, 'decisions_closed'), FOUNDER)).toBe(true);
    expect(await rejectMetric(sql, await idOf(sql, 'external_score'), FOUNDER, { reason: '이 조직엔 바깥 점수가 없다' })).toBe(true);
    const resident = await listMetrics(sql, ORG, { view: 'resident' });
    expect(resident.map(m => [m.name, m.status, m.pack ?? null])).toEqual([['decisions_closed', 'active', { ...tag, item_id: 'm1' }], ['resident_first', 'proposed', null]]);
  });

  test('surfaces — REST only narrows the view · direct MCP = resident view', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [FOUNDER, 'agent:resident', 'operator:admin']);
    await installAndApply(sql);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port = handle.server.port;
    try {
      const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey, org: ORG })).token;
      const get = async (q: string, t: string) => names(((await (await fetch(`http://localhost:${port}/api/metrics${q}`, { headers: { Authorization: `Bearer ${t}` } })).json()) as { metrics: Array<{ name: string }> }).metrics);
      const residentTok = await tok('agent:resident', ['memory:read', 'planning:propose']), founderTok = await tok(FOUNDER, ['okr:write']), adminTok = await tok('operator:admin', ['admin:*']);
      expect(await get('', residentTok)).toEqual([]);
      expect(await get('', adminTok)).toEqual([]);
      expect(await get('', founderTok)).toEqual(['decisions_closed', 'external_score', 'resident_first']);
      expect(await get('?view=resident', founderTok)).toEqual([]);
      const server = await buildMcpServer({ sql, apiToken: residentTok, userId: ORG, publicKey });
      const tool = (server as unknown as { _registeredTools: Record<string, { handler?: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }>; callback?: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }> })._registeredTools['okr.list_metrics']!;
      const out = JSON.parse((await (tool.handler ?? tool.callback!)({}, {})).content[0]!.text) as Array<{ name: string }>;
      expect(names(out)).toEqual([]);
    } finally { await handle.stop(); }
  }, 30_000);
});

describe('pack — conditional MCP tool', () => {
  const toolsOf = (server: unknown) => (server as { _registeredTools: Record<string, { handler?: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }>; callback?: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }> })._registeredTools;
  test('an organization without a pack has no org.needs (tool list unchanged) · with a pack it does · direct and api modes return the same JSON', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [FOUNDER, 'agent:resident']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port = handle.server.port;
    try {
      const residentTok = (await issueToken(sql, { sub: 'agent:resident', caps: ['memory:read'], privateKey, org: ORG })).token;
      const before = Object.keys(toolsOf(await buildMcpServer({ sql, apiToken: residentTok, userId: ORG, publicKey }))).sort();
      expect(before).not.toContain('org.needs');
      expect(Object.keys(toolsOf(await buildMcpServer({ apiUrl: `http://localhost:${port}`, apiToken: residentTok, userId: ORG }))).sort()).toEqual(before);
      await installAndApply(sql);
      const direct = toolsOf(await buildMcpServer({ sql, apiToken: residentTok, userId: ORG, publicKey }));
      const viaApi = toolsOf(await buildMcpServer({ apiUrl: `http://localhost:${port}`, apiToken: residentTok, userId: ORG }));
      expect(Object.keys(direct).sort()).toEqual([...before, 'okr.list_kr_templates', 'org.needs'].sort());
      expect(Object.keys(viaApi).sort()).toEqual([...before, 'okr.list_kr_templates', 'org.needs'].sort());
      const call = async (t: Record<string, { handler?: Function; callback?: Function }>) => ((await ((t['org.needs']!.handler ?? t['org.needs']!.callback!) as Function)({}, {})) as { content: Array<{ text: string }> }).content[0]!.text;
      expect(await call(viaApi)).toBe(await call(direct));
      // The HTTP entrance builds the session while it handles initialize, with that request's token — so the same pack tools appear.
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const viaHttp = new Client({ name: 'pack-http', version: '0' });
      await viaHttp.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${residentTok}` } } }));
      expect((await viaHttp.listTools()).tools.map(t => t.name).sort()).toEqual(Object.keys(viaApi).sort());
      await viaHttp.close();
    } finally { await handle.stop(); }
  }, 30_000);
});
