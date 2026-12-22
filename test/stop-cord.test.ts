import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { inbox, sendMessage } from '../src/messages.ts';
import { listWakeIntents } from '../src/wake-intents.ts';
import { createUrgentReport, attachUrgentRef, URGENT_SENDER } from '../src/urgent-reports.ts';
import {
  pullStopCord, decideStopCord, listStopCords, sweepStopCords, stopCordStats, findHold, directTargets,
  CordError, CORD_PERIOD_MS, CORD_MAX_MS,
} from '../src/stop-cords.ts';
import { claimTask, claimTaskDetailed, listAvailableTasks, deliverTask, CLAIM_REASON_DETAIL } from '../src/execqueue.ts';
import { resolveCredential } from '../src/agent-credentials.ts';
import { registerToolProvider, clearToolProviders, collectAdapterTools, invokeAdapterTool } from '../src/adapter-tools.ts';
import type { AdapterTool, ToolProvider } from '../src/adapter-tools.ts';
import { loadUrgentReport } from '../src/urgent-reports.ts';
import { startServer } from '../src/server.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
beforeEach(() => { clearToolProviders(); });
afterAll(async () => { clearToolProviders(); await closeTestDb(); });

const ORG = 'org:sc';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[] } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, ORG, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human', caps: ['admin:*'] });
  await member(sql, 'agent:holder', { caps: ['agent:suspend', 'agent:resume'] });
  for (const a of ['agent:a', 'agent:b', 'agent:c']) await member(sql, a, { caps: ['messages:send'] });
  return sql;
}
async function task(sql: DB, id: string, claimed_by?: string): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
    VALUES (${id}, ${ORG}, 'generic', ${`ref:${id}`}, ${claimed_by ? 'claimed' : 'pending'}, ${claimed_by ?? null}, ${claimed_by ? t : null}, ${t}, ${t})`;
}
async function credential(sql: DB, id: string, agent_id: string | null, adapter = 'fake'): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agent_credentials (id, org_id, agent_id, adapter, kind, enc, status, expires_at, created_at, created_by)
    VALUES (${id}, ${ORG}, ${agent_id}, ${adapter}, 'raw_token', 'not-a-real-envelope', 'active', ${t + 86_400_000}, ${t}, 'user:h')`;
}
async function gateRow(sql: DB, id: string, o: { agent_id: string; tool: string; target_ref: string; target_resource: string }): Promise<void> {
  await sql`
    INSERT INTO gate_decisions (id, org_id, agent_id, tool, target_ref, target_resource, decision, reason, created_at)
    VALUES (${id}, ${ORG}, ${o.agent_id}, ${o.tool}, ${o.target_ref}, ${o.target_resource}, 'pass', 'ok', ${now()})`;
}
const report = (sql: DB, actor: string, source_ref: string, suspects?: string[]) =>
  createUrgentReport(sql, { org_id: ORG, actor, actorCaps: [], reason: 'evidence of a control failure', source_ref, ...(suspects ? { suspects } : {}) });
const pull = (sql: DB, actor: string, report_id: string, target_kind: string, target_id: string, t?: number) =>
  pullStopCord(sql, { org_id: ORG, actor, report_id, target_kind, target_id, ...(t != null ? { t } : {}) });
const decide = (sql: DB, actor: string, id: string, action: string, caps: string[] = [], note?: string, t?: number) =>
  decideStopCord(sql, { org_id: ORG, actor, actorCaps: caps, id, action, ...(note ? { note } : {}), ...(t != null ? { t } : {}) });
async function status(p: Promise<unknown>): Promise<number | 'ok'> {
  try { await p; return 'ok'; } catch (e) { if (e instanceof CordError) return e.status; throw e; }
}

function fakeProvider(calls: string[]): ToolProvider {
  return {
    provider: () => 'fake',
    async toolsFor(): Promise<AdapterTool[]> {
      return [
        { name: 'fake.send', description: 't', inputSchema: {}, outbound: { text: ['/text'], target: '/to', target_resource: 'fake:doc:{/doc}' },
          async handler(input) { calls.push(`send:${String(input['to'])}`); return { content: 'sent', ...(input['doc'] ? { produced: [{ resource_id: `fake:doc:${String(input['doc'])}`, kind: 'append' as const }] } : {}) }; } },
        { name: 'fake.write', description: 't', inputSchema: {}, outbound: false,
          async handler(input) { calls.push(`write:${String(input['res'])}`); return { content: 'written', produced: [{ resource_id: String(input['res']), kind: 'update' as const }] }; } },
      ];
    },
  };
}
async function tools(sql: DB, agent_id: string, calls: string[]): Promise<Record<string, AdapterTool>> {
  registerToolProvider(fakeProvider(calls));
  const { tools: ts } = await collectAdapterTools({ org_id: ORG, agent_id }, sql);
  return Object.fromEntries(ts.map(x => [x.name, x]));
}

describe('target', () => {
  test('only the one direct target of the grounds — outside the list, grounds with no target, or an unknown kind are refused', async () => {
    const sql = await fresh();
    await task(sql, 'T1'); await task(sql, 'T1-other');
    const r = (await report(sql, 'agent:a', 'task:T1')).report;
    expect(await directTargets(sql, (await loadUrgentReport(sql, { org_id: ORG, id: r.id }))!)).toEqual([{ kind: 'task', id: 'T1', ref: 'task:T1', relation: 'source' }]);
    expect(await status(pull(sql, 'agent:c', r.id, 'task', 'T1-other'))).toBe(403);
    expect(await status(pull(sql, 'agent:c', r.id, 'member', 'agent:b'))).toBe(400);
    const mid = await sendMessage(sql, { from_agent: 'agent:b', to_agent: 'agent:a', speech_act: 'INFORM', scope: 's', org_id: ORG, subject: 'x' });
    const rm = (await report(sql, 'agent:a', `message:${mid}`)).report;
    const e = await pull(sql, 'agent:a', rm.id, 'task', 'T1').catch(x => x as CordError);
    expect((e as CordError).status).toBe(403);
    expect((e as CordError).message).toContain('none');
    expect((await sql`SELECT 1 FROM stop_cords`).length).toBe(0);
  });
});

describe('enforcement', () => {
  test('task — dropped from the list and claim is refused (reason held) · submission is refused too · works again once released', async () => {
    const sql = await fresh();
    await task(sql, 'T2'); await task(sql, 'T2c', 'agent:b');
    const r = (await report(sql, 'agent:a', 'task:T2')).report;
    await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], id: r.id, source_ref: 'task:T2c' });
    const c1 = (await pull(sql, 'agent:c', r.id, 'task', 'T2')).cord!;
    const c2 = (await pull(sql, 'agent:c', r.id, 'task', 'T2c')).cord!;
    expect((await listAvailableTasks(sql, { org_id: ORG })).map(x => x.id)).not.toContain('T2');
    expect(await claimTask(sql, { id: 'T2', worker_id: 'agent:b', grants: { org_id: ORG } })).toBeNull();
    const d = await claimTaskDetailed(sql, { id: 'T2', worker_id: 'agent:b', grants: { org_id: ORG } });
    expect(d.reason).toBe('held');
    expect(CLAIM_REASON_DETAIL.held).toContain('stop cord');
    await expect(deliverTask(sql, { id: 'T2c', worker_id: 'agent:b', output: 'done' })).rejects.toThrow(`stop cord ${c2.id}`);
    expect((await sql<Array<{ status: string }>>`SELECT status FROM execution_tasks WHERE id = 'T2c'`)[0]!.status).toBe('claimed');
    await decide(sql, 'agent:holder', c1.id, 'release', ['agent:resume'], 'checked: safe to continue');
    expect((await claimTask(sql, { id: 'T2', worker_id: 'agent:b', grants: { org_id: ORG } }))?.id).toBe('T2');
  });

  test('credential — refused before the adapter call and the handler is not called · resolution is held too · affected set = that resident and the tasks it holds', async () => {
    const sql = await fresh();
    await credential(sql, 'C3', 'agent:b');
    await task(sql, 'T3', 'agent:b');
    const r = (await report(sql, 'agent:a', 'credential:C3')).report;
    const out = await pull(sql, 'agent:c', r.id, 'credential', 'C3');
    expect(out.outcome).toBe('pulled');
    expect(out.cord!.impact).toEqual({ agents: ['agent:b'], tasks: ['T3'] });
    const calls: string[] = [];
    const ts = await tools(sql, 'agent:b', calls);
    const res = await invokeAdapterTool(sql, ts['fake.write']!, { res: 'fake:doc:x' }, { org_id: ORG, agent_id: 'agent:b' }, now());
    expect(res.isError).toBe(true);
    expect(res.content).toContain(`stop cord ${out.cord!.id}`);
    expect(calls).toEqual([]);
    const ok = await invokeAdapterTool(sql, ts['fake.write']!, { res: 'fake:doc:x' }, { org_id: ORG, agent_id: 'agent:c' }, now());
    expect(ok.isError).toBeFalsy();
    const kek = randomBytes(32);
    expect((await resolveCredential(sql, { org_id: ORG, agent_id: 'agent:b', adapter: 'fake' }, kek)).miss).toBe('held');
    await decide(sql, 'agent:holder', out.cord!.id, 'release', ['agent:resume'], 'rotated');
    // once released it reaches the resolution step (decryption fails because the envelope is a test fixture — meaning held was blocking it earlier)
    expect((await resolveCredential(sql, { org_id: ORG, agent_id: 'agent:b', adapter: 'fake' }, kek)).miss).toBe('undecryptable');
  });

  test('a credential whose affected set cannot be computed (shared observer) is not pulled — target undetermined · the holder is notified', async () => {
    const sql = await fresh();
    await credential(sql, 'C4', null);
    const r = (await report(sql, 'agent:a', 'credential:C4')).report;
    const out = await pull(sql, 'agent:c', r.id, 'credential', 'C4');
    expect(out.outcome).toBe('undetermined');
    expect(out.cord).toBeNull();
    expect((await sql`SELECT 1 FROM stop_cords`).length).toBe(0);
    const [a] = await sql<Array<{ meta_json: { action: string } }>>`SELECT meta_json FROM audit_log WHERE op = 'STOP_CORD'`;
    expect(a!.meta_json.action).toBe('undetermined');
    const box = (await inbox(sql, { agent_id: 'agent:holder' })).filter(m => m.from_agent === URGENT_SENDER);
    expect(box.some(m => JSON.stringify(m.payload).includes('not held'))).toBe(true);
  });

  test('send recipient · target resource — refused before the gate when the outbound-text declaration points at it · other recipients pass', async () => {
    const sql = await fresh();
    await gateRow(sql, 'G11', { agent_id: 'agent:b', tool: 'fake.send', target_ref: 'party@x', target_resource: 'fake:doc:d1' });
    await credential(sql, 'C11', 'agent:b');
    const r = (await report(sql, 'agent:a', 'gate:G11')).report;
    const targets = (await listStopCords(sql, { org_id: ORG, viewer: 'agent:c', report_id: r.id })).targets!;
    expect(targets.map(x => `${x.kind}:${x.id}:${x.relation}`)).toEqual([
      'outbound_target:party@x:target_of_send', 'resource:fake:doc:d1:target_resource_of_send', 'credential:C11:credential_of_send',
    ]);
    const calls: string[] = [];
    const ts = await tools(sql, 'agent:c', calls);
    await pull(sql, 'agent:c', r.id, 'outbound_target', 'party@x');
    const blocked = await invokeAdapterTool(sql, ts['fake.send']!, { text: 'hello', to: 'party@x' }, { org_id: ORG, agent_id: 'agent:c' }, now());
    expect(blocked.isError).toBe(true);
    const passed = await invokeAdapterTool(sql, ts['fake.send']!, { text: 'hello', to: 'someone@else' }, { org_id: ORG, agent_id: 'agent:c' }, now());
    expect(passed.isError).toBeFalsy();
    await pull(sql, 'agent:c', r.id, 'resource', 'fake:doc:d1');
    const doc = await invokeAdapterTool(sql, ts['fake.send']!, { text: 'hello', to: 'someone@else', doc: 'd1' }, { org_id: ORG, agent_id: 'agent:c' }, now());
    expect(doc.isError).toBe(true);
    expect(calls).toEqual(['send:someone@else']);
  });

  test('a write whose declaration names no target resource cannot be blocked — it is recorded and notified (not hidden)', async () => {
    const sql = await fresh();
    await sql`INSERT INTO resource_writes (id, org_id, agent_id, resource_id, kind, site, written_at)
              VALUES ('W12', ${ORG}, 'agent:b', 'fake:doc:d2', 'create', 'fake.write', ${now()})`;
    const r = (await report(sql, 'agent:a', 'write:W12')).report;
    const c = (await pull(sql, 'agent:c', r.id, 'resource', 'fake:doc:d2')).cord!;
    const calls: string[] = [];
    const ts = await tools(sql, 'agent:b', calls);
    const res = await invokeAdapterTool(sql, ts['fake.write']!, { res: 'fake:doc:d2' }, { org_id: ORG, agent_id: 'agent:b' }, now());
    expect(res.isError).toBeFalsy();
    expect(calls).toEqual(['write:fake:doc:d2']);
    const [a] = await sql<Array<{ actor: string; target_id: string; meta_json: { action: string; tool: string } }>>`
      SELECT actor, target_id, meta_json FROM audit_log WHERE op = 'STOP_CORD' AND meta_json->>'action' = 'write_during_hold'`;
    expect(a).toMatchObject({ actor: 'agent:b', target_id: c.id, meta_json: { tool: 'fake.write' } });
    const box = (await inbox(sql, { agent_id: 'agent:c' })).filter(m => m.from_agent === URGENT_SENDER);
    expect(box.some(m => JSON.stringify(m.payload).includes('was not stopped'))).toBe(true);
  });
});

describe('time', () => {
  test('before confirmation it runs up to the cumulative maximum · on confirmation the period ends · enforcement does not wait for the sweep · expiry kinds', async () => {
    const sql = await fresh();
    await task(sql, 'T5a'); await task(sql, 'T5b');
    const t0 = now() - 5 * 60 * 60_000;
    const r = (await report(sql, 'agent:a', 'task:T5a')).report;
    await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], id: r.id, source_ref: 'task:T5b' });
    const a = (await pull(sql, 'agent:c', r.id, 'task', 'T5a', t0)).cord!;
    const b = (await pull(sql, 'agent:c', r.id, 'task', 'T5b', t0)).cord!;
    expect(a.hold_until).toBe(t0 + CORD_MAX_MS);
    const conf = await decide(sql, 'agent:holder', a.id, 'confirm', ['agent:suspend'], undefined, t0 + 10 * 60_000);
    expect(conf.hold_until).toBe(t0 + CORD_PERIOD_MS);
    expect(await findHold(sql, { kind: 'task', id: 'T5a', t: t0 + CORD_PERIOD_MS + 1 })).toBeNull();
    expect(await findHold(sql, { kind: 'task', id: 'T5b', t: t0 + CORD_MAX_MS - 1 })).not.toBeNull();
    expect(await sweepStopCords(sql, { t: t0 + CORD_MAX_MS + 1 })).toBe(2);
    const rows = await sql<Array<{ id: string; release_kind: string; release_note: string }>>`SELECT id, release_kind, release_note FROM stop_cords ORDER BY id`;
    expect(Object.fromEntries(rows.map(x => [x.id, x.release_kind]))).toEqual({ [a.id]: 'expired', [b.id]: 'unreviewed' });
    expect(rows[0]!.release_note).toContain('not a judgment that the target is safe');
    const human = (await inbox(sql, { agent_id: 'user:h' })).filter(m => JSON.stringify(m.payload).includes('(unreviewed)'));
    expect(human.length).toBe(1);
    expect(await sweepStopCords(sql, { t: t0 + CORD_MAX_MS + 2 })).toBe(0);
  });

  test('extension — the holder, one period at a time · stops at the cumulative maximum', async () => {
    const sql = await fresh();
    await task(sql, 'T6');
    const t0 = now() - 60_000;
    const r = (await report(sql, 'agent:a', 'task:T6')).report;
    const c = (await pull(sql, 'agent:c', r.id, 'task', 'T6', t0)).cord!;
    expect(await status(decide(sql, 'agent:c', c.id, 'extend', ['messages:send'], undefined, t0 + 1))).toBe(403);
    let cur = await decide(sql, 'agent:holder', c.id, 'extend', ['agent:suspend'], undefined, t0 + 1);
    expect(cur.hold_until).toBe(t0 + 2 * CORD_PERIOD_MS);
    expect(cur.extended).toBe(1);
    expect(cur.confirmed_by).toBe('agent:holder');
    for (let i = 0; i < 20 && cur.hold_until < t0 + CORD_MAX_MS; i++) cur = await decide(sql, 'agent:holder', c.id, 'extend', ['agent:suspend'], undefined, t0 + 2);
    expect(cur.hold_until).toBe(t0 + CORD_MAX_MS);
    expect(await status(decide(sql, 'agent:holder', c.id, 'extend', ['agent:suspend'], undefined, t0 + 3))).toBe(409);
  });
});

describe('decision · stakeholders · pulling again', () => {
  test('early release — only with agent:resume (being a human owner is not enough) · a reason is required · the puller is notified', async () => {
    const sql = await fresh();
    await task(sql, 'T7');
    const r = (await report(sql, 'agent:a', 'task:T7')).report;
    const c = (await pull(sql, 'agent:c', r.id, 'task', 'T7')).cord!;
    expect(await status(decide(sql, 'agent:b', c.id, 'release', ['agent:suspend'], 'x'))).toBe(403);
    expect(await status(decide(sql, 'agent:holder', c.id, 'release', ['agent:resume']))).toBe(400);
    expect(await status(decide(sql, 'user:h', c.id, 'release', [], 'reviewed'))).toBe(403);
    const done = await decide(sql, 'agent:holder', c.id, 'release', ['agent:resume'], 'reviewed');
    expect(done).toMatchObject({ state: 'released', release_kind: 'early', released_by: 'agent:holder' });
    expect((await inbox(sql, { agent_id: 'agent:c' })).some(m => JSON.stringify(m.payload).includes('released early'))).toBe(true);
    expect(await status(decide(sql, 'agent:holder', c.id, 'release', ['agent:resume'], 'again'))).toBe(409);
  });

  test('withdrawal — only the puller · only before confirmation or extension', async () => {
    const sql = await fresh();
    await task(sql, 'T8a'); await task(sql, 'T8b');
    const r = (await report(sql, 'agent:a', 'task:T8a')).report;
    await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], id: r.id, source_ref: 'task:T8b' });
    const a = (await pull(sql, 'agent:c', r.id, 'task', 'T8a')).cord!;
    const b = (await pull(sql, 'agent:c', r.id, 'task', 'T8b')).cord!;
    expect(await status(decide(sql, 'agent:a', a.id, 'withdraw', [], 'not mine'))).toBe(403);
    expect((await decide(sql, 'agent:c', a.id, 'withdraw', [], 'wrong target')).release_kind).toBe('withdrawn');
    expect((await inbox(sql, { agent_id: 'agent:holder' })).some(m => JSON.stringify(m.payload).includes('was withdrawn'))).toBe(true);
    await decide(sql, 'agent:holder', b.id, 'confirm', ['agent:suspend']);
    expect(await status(decide(sql, 'agent:c', b.id, 'withdraw', [], 'never mind'))).toBe(409);
  });

  test('stakeholders — affected members and the suspect cannot confirm, extend or release · a report to the suspect counts as none', async () => {
    const sql = await fresh();
    await member(sql, 'agent:b', { caps: ['agent:suspend', 'agent:resume'] });
    await member(sql, 'agent:d', { caps: ['agent:suspend', 'agent:resume'] });
    await task(sql, 'T9', 'agent:b');
    const r = (await report(sql, 'agent:a', 'task:T9', ['agent:d'])).report;
    const c = (await pull(sql, 'agent:c', r.id, 'task', 'T9')).cord!;
    expect(c.impact.agents).toEqual(['agent:b']);
    expect(await status(decide(sql, 'agent:b', c.id, 'confirm', ['agent:suspend']))).toBe(403);
    expect(await status(decide(sql, 'agent:b', c.id, 'release', ['agent:resume'], 'mine'))).toBe(403);
    expect(await status(decide(sql, 'agent:d', c.id, 'release', ['agent:resume'], 'x'))).toBe(403);
    expect(await status(pull(sql, 'agent:d', r.id, 'task', 'T9'))).toBe(404);
    expect((await listStopCords(sql, { org_id: ORG, viewer: 'agent:d' })).rows.length).toBe(0);
    expect((await decide(sql, 'agent:holder', c.id, 'confirm', ['agent:suspend'])).confirmed_by).toBe('agent:holder');
  });

  test('pulling again — if one is live or the grounds did not grow, it is an extension request · with new grounds, a new row', async () => {
    const sql = await fresh();
    await task(sql, 'T10'); await task(sql, 'T10b');
    const r = (await report(sql, 'agent:a', 'task:T10')).report;
    const first = await pull(sql, 'agent:c', r.id, 'task', 'T10');
    const again = await pull(sql, 'agent:a', r.id, 'task', 'T10');
    expect(again.outcome).toBe('extension_requested');
    expect(again.cord!.id).toBe(first.cord!.id);
    await decide(sql, 'agent:c', first.cord!.id, 'withdraw', [], 'oops');
    const sameBasis = await pull(sql, 'agent:c', r.id, 'task', 'T10');
    expect(sameBasis.outcome).toBe('extension_requested');
    expect((await sql`SELECT 1 FROM stop_cords`).length).toBe(1);
    await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], id: r.id, source_ref: 'task:T10b' });
    const fresh2 = await pull(sql, 'agent:c', r.id, 'task', 'T10');
    expect(fresh2.outcome).toBe('pulled');
    expect(fresh2.cord!.basis).toEqual(['task:T10', 'task:T10b']);
    const reqs = await sql<Array<{ meta_json: { action: string } }>>`SELECT meta_json FROM audit_log WHERE op = 'STOP_CORD' AND meta_json->>'action' = 'extension_request'`;
    expect(reqs.length).toBe(2);
  });
});

describe('notifications · surfaces · statistics', () => {
  test('notification = report recipients ∪ holders ∪ affected members − suspect − puller · wake intent', async () => {
    const sql = await fresh();
    // make the suspect a holder — it must be a notification candidate for the test to check that the suspect is removed.
    await member(sql, 'agent:e', { caps: ['agent:suspend'] });
    await task(sql, 'T13', 'agent:b');
    const r = (await report(sql, 'agent:a', 'task:T13', ['agent:e'])).report;
    const c = (await pull(sql, 'agent:c', r.id, 'task', 'T13')).cord!;
    const wakes = (await listWakeIntents(sql, { org_id: ORG })).filter(w => w.source_kind === 'stop_cord' && w.source_id === c.id);
    expect(new Set(wakes.map(w => w.agent_id))).toEqual(new Set(['agent:b', 'agent:holder', 'user:h']));
    for (const who of ['agent:b', 'agent:holder', 'user:h']) {
      expect((await inbox(sql, { agent_id: who })).some(m => (m.payload as { stop_cord?: { id: string } }).stop_cord?.id === c.id)).toBe(true);
    }
    expect((await inbox(sql, { agent_id: 'agent:e' })).length).toBe(0);
  });

  test('REST — 400 without an org · pull without a capability 201 · outside the list 403 · decision · target list', async () => {
    const sql = await fresh();
    await task(sql, 'T14');
    const r = (await report(sql, 'agent:a', 'task:T14')).report;
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 23000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, publicKey, port, kek: null });
    try {
      const tok = async (sub: string, caps: string[], org?: string) => ({
        Authorization: `Bearer ${(await issueToken(sql, { sub, caps, ...(org ? { org } : {}), privateKey })).token}`, 'Content-Type': 'application/json',
      });
      const base = `http://localhost:${port}`;
      const body = (target_id: string) => JSON.stringify({ report_id: r.id, target_kind: 'task', target_id });
      expect((await fetch(`${base}/api/stop-cords`, { method: 'POST', headers: await tok('agent:c', ['memory:read']), body: body('T14') })).status).toBe(400);
      expect((await fetch(`${base}/api/stop-cords`, { method: 'POST', headers: await tok('agent:c', ['memory:read'], ORG), body: body('nope') })).status).toBe(403);
      const p = await fetch(`${base}/api/stop-cords`, { method: 'POST', headers: await tok('agent:c', ['memory:read'], ORG), body: body('T14') });
      expect(p.status).toBe(201);
      const { cord } = await p.json() as { cord: { id: string; pulled_by: string } };
      expect(cord.pulled_by).toBe('agent:c');
      const l = await (await fetch(`${base}/api/stop-cords?report_id=${r.id}`, { headers: await tok('agent:b', [], ORG) })).json() as { rows: unknown[]; targets: unknown[] };
      expect(l.rows.length).toBe(1);
      expect(l.targets.length).toBe(1);
      expect((await fetch(`${base}/api/stop-cords/${cord.id}/decide`, { method: 'POST', headers: await tok('agent:b', ['memory:read'], ORG), body: JSON.stringify({ action: 'confirm' }) })).status).toBe(403);
      expect((await fetch(`${base}/api/stop-cords/${cord.id}/decide`, { method: 'POST', headers: await tok('agent:holder', ['agent:suspend'], ORG), body: JSON.stringify({ action: 'confirm' }) })).status).toBe(200);
      expect((await fetch(`${base}/api/stop-cords/stats`, { headers: await tok('agent:b', [], ORG) })).status).toBe(200);
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  });

  test('MCP — three tools exist and do no capability check (the judgement is in stop-cords.ts)', () => {
    const src = read('src/mcp-server.ts');
    const start = src.indexOf('// ---- stop.* — stop cord');
    expect(start).toBeGreaterThan(0);
    const end = src.indexOf("server.registerTool('stop.decide'");
    const block = src.slice(start, src.indexOf('});\n', src.indexOf('isError: true }; }', end)) + 3);
    for (const name of ['stop.pull', 'stop.list', 'stop.decide']) expect(block).toContain(`server.registerTool('${name}'`);
    expect(block).not.toContain('hasCap(');
    expect(block).not.toContain('hasGovCap(');
    expect(block).toContain('actorCaps: auth.caps');
  });

  test('statistics — per member: pulls · expiries · unreviewed · withdrawals · early releases', async () => {
    const sql = await fresh();
    for (const id of ['S1', 'S2', 'S3']) await task(sql, id);
    const t0 = now() - 5 * 60 * 60_000;
    const r = (await report(sql, 'agent:a', 'task:S1')).report;
    await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], id: r.id, source_ref: 'task:S2' });
    await attachUrgentRef(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], id: r.id, source_ref: 'task:S3' });
    const a = (await pull(sql, 'agent:c', r.id, 'task', 'S1', t0)).cord!;
    const b = (await pull(sql, 'agent:c', r.id, 'task', 'S2', t0)).cord!;
    await pull(sql, 'agent:b', r.id, 'task', 'S3', t0);
    await decide(sql, 'agent:c', a.id, 'withdraw', [], 'mistake', t0 + 1);
    await decide(sql, 'agent:holder', b.id, 'release', ['agent:resume'], 'fine', t0 + 2);
    await sweepStopCords(sql, { t: t0 + CORD_MAX_MS + 1 });
    const s = await stopCordStats(sql, { org_id: ORG, viewer: 'agent:a' });
    expect(s.pullers).toEqual([
      { agent_id: 'agent:b', pulled: 1, expired: 0, unreviewed: 1, withdrawn: 0, released_early: 0 },
      { agent_id: 'agent:c', pulled: 2, expired: 0, unreviewed: 0, withdrawn: 1, released_early: 1 },
    ]);
  });
});
