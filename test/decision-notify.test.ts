import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, type DB } from '../src/db.ts';
import { proposeKR, proposeMetric, renderOkrProgress, registerMetric, setMetricValue, defineKR } from '../src/okr.ts';
import { notifyMetricDecision } from '../src/decision-notify.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const B1 = 'agent:dn-b1', B2 = 'agent:dn-b2', AUTH_RESIDENT = 'agent:dn-auth', BOSS = 'user:dn-boss', APPLIER = 'user:dn-applier';

async function serve(sql: DB, ORG: string) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, org: ORG, privateKey })).token;
  const post = async (token: string, path: string, body: unknown = {}) => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> };
  };
  const stop = async () => { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  return { base, tok, post, stop, publicKey };
}
const decides = (sql: DB, org: string, kind: string, id: string, key: 'kr_id' | 'metric_id') => sql<Array<{ id: string; to_agent: string; payload: Record<string, unknown> }>>`
  SELECT id, to_agent, payload FROM messages WHERE org_id = ${org} AND speech_act = 'DECIDE' AND payload->>'kind' = ${kind} AND payload->>${key} = ${id} ORDER BY to_agent`;

describe('planning decision notifications', () => {
  test('REST KR ratification notifies the proposing resident (down to the event), and all residents of the organization if the proposer is human', async () => {
    const sql = await openTestDb();
    const ORG = `org:dn-${ulid()}`;
    await seedOrg(sql, ORG, [B1, B2, BOSS, APPLIER]);   // A human proposer must be a member too — a message to a non-member is blocked at the organization boundary.
    const s = await serve(sql, ORG);
    try {
      const boss = await s.tok(BOSS, ['okr:write', 'okr:ratify', 'memory:read']);
      const kr1 = await proposeKR(sql, { relation: 'new', proposed_by: B1, org_id: ORG, objective_ref: 'O1', description: 'First response under 2 hours for 90% of tickets', kr_type: 'aspirational' });
      const r1 = await s.post(boss, `/api/planning/krs/${kr1.id}/ratify`);
      expect(r1.status).toBe(200);
      const m1 = await decides(sql, ORG, 'kr_ratified', kr1.id, 'kr_id');
      expect(m1.map((m) => m.to_agent)).toEqual([B1]);
      expect(m1[0]!.payload['active']).toBe(r1.body['active']);
      expect(r1.body['notified']).toEqual([B1]);
      const ev = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM agent_events WHERE agent_id = ${B1} AND source_id = ${m1[0]!.id}`;
      expect(ev[0]!.n).toBe(1);
      const kr2 = await proposeKR(sql, { relation: 'new', proposed_by: APPLIER, org_id: ORG, objective_ref: 'O1', description: 'Backlog older than 3 days under 5 tickets', kr_type: 'aspirational' });
      await s.post(boss, `/api/planning/krs/${kr2.id}/ratify`);
      expect((await decides(sql, ORG, 'kr_ratified', kr2.id, 'kr_id')).map((m) => m.to_agent)).toEqual([APPLIER, B1, B2].sort());
      expect((await decides(sql, ORG, 'kr_ratified', kr2.id, 'kr_id')).some((m) => m.to_agent === BOSS)).toBe(false);
    } finally { await s.stop(); }
  });

  test('metric decision — an item proposed by a human (pack shape) goes to all residents plus the human proposer, a resident\'s proposal only to that resident', async () => {
    const sql = await openTestDb();
    const ORG = `org:dn-${ulid()}`;
    await seedOrg(sql, ORG, [B1, B2, BOSS, APPLIER]);
    const s = await serve(sql, ORG);
    try {
      const boss = await s.tok(BOSS, ['okr:write', 'memory:read']);
      const packLike = await proposeMetric(sql, { org_id: ORG, name: `first_response_minutes_${ulid().slice(-6)}`, unit: 'min', description: 'pack-made', proposed_by: APPLIER });
      expect((await s.post(boss, `/api/metrics/${packLike}/ratify`)).status).toBe(200);
      expect((await decides(sql, ORG, 'metric_ratified', packLike, 'metric_id')).map((m) => m.to_agent)).toEqual([APPLIER, B1, B2].sort());
      const self = await proposeMetric(sql, { org_id: ORG, name: `backlog_age_hours_${ulid().slice(-6)}`, unit: 'h', description: 'pack-made', proposed_by: BOSS });
      await s.post(boss, `/api/metrics/${self}/ratify`);
      expect((await decides(sql, ORG, 'metric_ratified', self, 'metric_id')).map((m) => m.to_agent)).toEqual([B1, B2]);
      const residentMade = await proposeMetric(sql, { org_id: ORG, name: `reopen_rate_${ulid().slice(-6)}`, unit: '%', description: 'resident-made', proposed_by: B2 });
      await s.post(boss, `/api/metrics/${residentMade}/ratify`);
      expect((await decides(sql, ORG, 'metric_ratified', residentMade, 'metric_id')).map((m) => m.to_agent)).toEqual([B2]);
    } finally { await s.stop(); }
  });

  test('KR ratification in direct MCP mode gives the same notification, and CLI metric ratification calls the same function', async () => {
    const sql = await openTestDb();
    const ORG = `org:dn-${ulid()}`;
    await seedOrg(sql, ORG, [B1, B2, AUTH_RESIDENT]);
    const s = await serve(sql, ORG);
    try {
      const token = await s.tok(AUTH_RESIDENT, ['okr:ratify', 'memory:read']);
      const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey: s.publicKey });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'dn', version: '0' });
      await client.connect(ct);
      const kr = await proposeKR(sql, { relation: 'new', proposed_by: B2, org_id: ORG, objective_ref: 'O1', description: 'Reopened tickets under 4%', kr_type: 'aspirational' });
      await client.callTool({ name: 'planning.ratify_kr', arguments: { kr_id: kr.id } });
      expect((await decides(sql, ORG, 'kr_ratified', kr.id, 'kr_id')).map((m) => m.to_agent)).toEqual([B2]);
      await client.close();
    } finally { await s.stop(); }
    const cli = readFileSync(join(import.meta.dir, '..', 'src', 'cli.ts'), 'utf8');
    expect(cli).toContain("await notifyMetricDecision(sql, { org_id, metric_id, actor, kind: 'ratified' })");
  });

  test('the KR lines of the preamble OKR section carry the id — both lines with a bound metric and lines not yet bound', async () => {
    const sql = await openTestDb();
    const ORG = `org:dn-${ulid()}`;
    await seedOrg(sql, ORG, [B1]);
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: B1, org_id: ORG, objective_ref: 'O1', description: 'Customer satisfaction at least 4.5', kr_type: 'aspirational' });
    await sql`UPDATE key_results SET review_status = 'active' WHERE id = ${kr.id}`;
    // A KR without a metric appears only as an [unresolved] line — also create a KR with a bound metric to see the id on that line.
    await registerMetric(sql, { org_id: ORG, name: 'csat' });
    await setMetricValue(sql, { org_id: ORG, name: 'csat', value: 4.2 });
    const bound = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'CSAT reaches 4.5', metric: 'csat', target: 4.5, baseline: 4 });
    const out = await renderOkrProgress(sql, ORG);
    const lineOf = (desc: string) => out.split('\n').find((l) => l.includes(desc)) ?? '';
    expect(lineOf('Customer satisfaction at least 4.5')).toContain(`id=${kr.id}`);
    expect(lineOf('CSAT reaches 4.5')).toContain('(csat)');
    expect(lineOf('CSAT reaches 4.5')).toContain(`id=${bound}`);
  });

  test('the metric list carries the proposer — the decision screen uses this field to pick resident proposals, in both the authority view and the resident view', async () => {
    const sql = await openTestDb();
    const ORG = `org:dn-${ulid()}`;
    await seedOrg(sql, ORG, [B1, B2, BOSS, APPLIER]);
    const s = await serve(sql, ORG);
    try {
      const residentMade = await proposeMetric(sql, { org_id: ORG, name: `oldest_open_age_${ulid().slice(-6)}`, unit: 'h', description: 'resident-made', proposed_by: B2 });
      const humanMade = await proposeMetric(sql, { org_id: ORG, name: `reopen_share_${ulid().slice(-6)}`, unit: '%', description: 'human-made', proposed_by: APPLIER });
      type Row = { id: string; status: string; proposed_by?: string | null };
      const list = async (token: string): Promise<Row[]> =>
        ((await (await fetch(`${s.base}/api/metrics`, { headers: { authorization: `Bearer ${token}` } })).json()) as { metrics: Row[] }).metrics;
      const authority = await list(await s.tok(BOSS, ['okr:write', 'memory:read']));
      expect(authority.find((m) => m.id === residentMade)?.proposed_by).toBe(B2);
      expect(authority.find((m) => m.id === humanMade)?.proposed_by).toBe(APPLIER);
      expect(authority.filter((m) => m.status === 'proposed' && (m.proposed_by ?? '').startsWith('agent:')).map((m) => m.id)).toEqual([residentMade]);
      const residentView = await list(await s.tok(B1, ['memory:read']));
      expect(residentView.find((m) => m.id === residentMade)?.proposed_by).toBe(B2);
    } finally { await s.stop(); }
  });
});

describe('metric decision — organization', () => {
  test('D6: the decision is told in the metric\'s own organization, never in the caller\'s other one', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:dn-a', ['agent:dn-a1']);
    await seedOrg(sql, 'org:dn-b', ['agent:dn-b9']);
    const t = Date.now();
    await sql`INSERT INTO metrics (id, org_id, name, created_at, updated_at) VALUES ('m-d6', 'org:dn-a', 'd6 metric', ${t}, ${t})`;
    const sent = await notifyMetricDecision(sql, { org_id: 'org:dn-b', metric_id: 'm-d6', actor: 'user:op', kind: 'ratified' });
    expect(sent).toEqual(['agent:dn-a1']);
    expect((await sql`SELECT 1 FROM messages WHERE org_id = 'org:dn-b'`).length).toBe(0);
    expect((await decides(sql, 'org:dn-a', 'metric_ratified', 'm-d6', 'metric_id')).map(r => r.to_agent)).toEqual(['agent:dn-a1']);
  });
});
