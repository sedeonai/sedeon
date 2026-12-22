import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { installAdapterPackage, previewAdapterPackage } from '../src/adapter-loader.ts';
import { clearToolProviders } from '../src/adapter-tools.ts';
import { putCredential } from '../src/agent-credentials.ts';
import { createOrgNode, addNodeMember, endorseObjective } from '../src/org-node.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { registerAgent, bindIdentity, revokeIdentity } from '../src/principals.ts';
import { setSlackHook } from '../src/slack.ts';
import { setAgentEmail } from '../src/email.ts';
import { sendMessage } from '../src/messages.ts';
import { createWakeIntent } from '../src/wake-intents.ts';
import { recordAgentEvents, HUMAN_CHANNEL_PATH, type AgentEventInput } from '../src/agent-events.ts';
import { drainEventOutbox, renderEventDigest, humanChannelStats, noteChannelOutcome, OUTBOX_MAX_ATTEMPTS, type EventBatch, type EventDrainDeps } from '../src/message-outbox.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';
import * as X from '../src/external-changes.ts';

const ORG = 'org:hc';
const A = 'agent:hc-resident', H1 = 'user:hc-h1', H2 = 'user:hc-h2', H3 = 'user:hc-h3', ACC = 'user:hc-acc';
const KEK = Buffer.alloc(32, 7);
const T0 = Date.parse('2026-11-29T00:00:00Z');
const MIN = 60_000;
let DIR = '';
const saved: Record<string, string | undefined> = {};
const ENVS = ['SEDEON_ADAPTER_PLUGINS_DIR', 'SEDEON_KEK', 'SEDEON_IDENTITY_REVIEW', 'SEDEON_API_REQUIRE_TOKEN', 'SEDEON_EXTERNAL_TICK_MS', 'SEDEON_OUTBOX_POLL_MS'];
const io = [{ method: 'GET', host: 'api.hq.test', path: '/v1/changes' }];
const changes = (actor = true) => ({
  item_type: 'hq:item', kinds: ['created', 'updated', 'closed'], terminal_kinds: ['closed'], order_key: 'integer',
  attributes: { priority: { enum: ['low', 'high'] }, due: { type: 'deadline' }, assignee: { type: 'external_person' }, actor: { type: 'external_person' } },
  ...(actor ? { actor_attribute: 'actor' } : {}), pull: { requests: io, min_interval_s: 600 },
});
const manifest = (actor = true) => JSON.stringify({
  manifest_version: 1, kind: 'adapter', host_api: 1, name: 'hq', version: '1.0.0', license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [],
  tools: [{ name: 'hq.get', effect: 'read', description: 'read one item', requests: io }],
  data_processing: { receives: ['item metadata'], purpose: 'test', sends_to: [], retention: 'none', deletion: 'n/a' },
  changes: changes(actor),
});
const code = `
export const toolProvider = {
  provider: () => 'hq', version: () => '1.0.0',
  async toolsFor(host) { return (await host.credential()) ? [{ name: 'hq.get', description: 'get', inputSchema: {}, async handler() { return { content: 'item' }; } }] : []; },
  changeSource: { async pull(input) { return { changes: [], next_cursor: input.cursor, more: false }; } },
};
`;
const put = (actor = true): void => {
  fs.mkdirSync(path.join(DIR, 'hq'), { recursive: true });
  fs.writeFileSync(path.join(DIR, 'hq', 'manifest.json'), manifest(actor));
  fs.writeFileSync(path.join(DIR, 'hq', 'index.ts'), code);
};
beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-hc-'));
  process.env['SEDEON_ADAPTER_PLUGINS_DIR'] = DIR;
  process.env['SEDEON_KEK'] = KEK.toString('base64');
  process.env['SEDEON_EXTERNAL_TICK_MS'] = '3600000';
  process.env['SEDEON_OUTBOX_POLL_MS'] = '3600000';   // the test runs the dispatcher itself — so the server's periodic dispatcher does not interfere
  delete process.env['SEDEON_IDENTITY_REVIEW'];
});
beforeEach(() => { clearToolProviders(); });
afterAll(async () => {
  clearToolProviders();
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(DIR, { recursive: true, force: true });
  await closeTestDb();
});

interface World { team: string; div: string; obj: string }
async function world(sql: DB, o: { actor?: boolean } = {}): Promise<World> {
  put(o.actor !== false);
  const pv = await previewAdapterPackage(sql, 'hq');
  await installAdapterPackage(sql, { package: 'hq', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: { reason: '시험', authorized: true } });
  await seedOrg(sql, ORG, [A, H1, H2, H3, ACC]);
  for (const h of [H1, H2, H3, ACC]) await registerAgent(sql, { agent_id: h, kind: 'human', org_id: ORG, created_by: 'op', ts: T0 });
  await putCredential(sql, { org_id: ORG, agent_id: A, adapter: 'hq', kind: 'raw_token', secret: 's', expires_at: T0 + 400 * 86_400_000, actor: 'op' }, KEK);
  await bindIdentity(sql, { agent_id: H1, provider: 'hq', subject: 'ext-h1', bound_by: 'user:op', org_id: ORG, ts: T0 });
  await bindIdentity(sql, { agent_id: H3, provider: 'hq', subject: 'ext-h3', bound_by: 'user:op', org_id: ORG, ts: T0 });
  await setSlackHook(sql, H1, 'https://hooks.slack.com/services/T000/B000/hc', T0);
  await setAgentEmail(sql, H1, 'h1@example.test', T0);
  await setAgentEmail(sql, H2, 'h2@example.test', T0);
  const div = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Division', kind: 'division', ts: T0 });
  const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team', kind: 'team', parent_node_id: div, ts: T0 });
  for (const m of [A, H1, H2, H3]) await addNodeMember(sql, team, m, { ts: T0 });
  await addNodeMember(sql, div, ACC, { ts: T0 });
  const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O-hc', title: 'handle incoming work items', ts: T0 });
  await endorseObjective(sql, team, obj, { ts: T0 });
  await setPrimaryOwner(sql, obj, team, T0);
  await X.ensureSource(sql, { org_id: ORG, provider: 'hq', t: T0 });
  await X.setSourceMode(sql, { org_id: ORG, source_key: 'hq', mode: 'live', actor: 'op', t: T0 });
  await X.proposeBinding(sql, { org_id: ORG, source_key: 'hq', objective_id: obj, actor: 'op', t: T0 });
  await X.confirmBinding(sql, { org_id: ORG, source_key: 'hq', actor: 'founder', t: T0 });
  return { team, div, obj };
}
const src = async (sql: DB) => (await X.getSource(sql as never, ORG, 'hq'))!;
const decl = async () => (await import('../src/adapter-tools.ts')).installedProviderMeta('hq')!.changes!;
const ch = (item: string, kind: string, order: number, attributes: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  ({ item_id: item, kind, order_key: order, change_key: `${item}:${order}`, attributes, ...extra });
const ingest = async (sql: DB, raw: unknown[], t = T0, via: 'pull' | 'push' | 'resync' = 'pull') => X.ingestChanges(sql, { src: await src(sql), decl: await decl(), raw, via, t });
type OutRow = { recipient: string; channel: string; state: string; skip_reason: string | null; urgent: boolean; event_agent_id: string | null; message_id: string | null; batch_kind: string | null; notice: { why: string; path?: string } | null };
const outRows = async (sql: DB, who?: string): Promise<OutRow[]> =>
  [...await sql<OutRow[]>`SELECT recipient, channel, state, skip_reason, urgent, event_agent_id, message_id, batch_kind, notice FROM message_outbox
                          WHERE ${who ?? null}::text IS NULL OR recipient = ${who ?? null} ORDER BY created_at, channel`];
const eventRows = async (sql: DB, who?: string) => (await outRows(sql, who)).filter(r => r.event_agent_id !== null);
const events = async (sql: DB, who?: string) => [...await sql<Array<{ agent_id: string; kind: string; line: string; group_key: string; urgent: boolean }>>`
  SELECT agent_id, kind, line, group_key, urgent FROM agent_events WHERE kind = 'external' AND (${who ?? null}::text IS NULL OR agent_id = ${who ?? null}) ORDER BY agent_id, seq`];

function fakeDeps(sql: DB, o: { fail?: (b: EventBatch) => boolean; noChannel?: (b: EventBatch) => boolean } = {}) {
  const sent: EventBatch[] = [];
  const deps: EventDrainDeps = {
    settings: async (org_id) => {
      const s = org_id ? await X.externalSettings(sql as never, org_id) : X.DEFAULT_EXTERNAL_SETTINGS;
      return { digest_minutes: s.human_digest_minutes, hourly_cap: s.human_hourly_cap, urgent_hourly_cap: s.human_urgent_hourly_cap, urgent_merge_minutes: s.human_urgent_merge_minutes };
    },
    check: (recipient, ev) => X.eventDelivery(sql, recipient, ev),
    send: async (b) => {
      if (o.noChannel?.(b)) return 'no_channel';
      if (o.fail?.(b)) throw new Error('channel down');
      sent.push(b);
      return 'sent';
    },
  };
  return { deps, sent, slack: () => sent.filter(b => b.channel === 'slack') };
}

describe('who receives · no duplicates · no external text', () => {
  test('only a connected human receives — no connection is withheld(no_identity_binding) · no outbox row · an AI resident gets the event only', async () => {
    const sql = await openTestDb(); await world(sql);
    // Even with a binding for H2, a purpose of login (authentication) or a binding of another organization does not qualify to receive
    await bindIdentity(sql, { agent_id: H2, provider: 'hq', subject: 'ext-h2', purpose: 'authentication', bound_by: 'user:op', org_id: ORG, ts: T0 });
    await bindIdentity(sql, { agent_id: H2, provider: 'hq', subject: 'ext-h2', bound_by: 'user:op', org_id: 'org:other', ts: T0 });
    await ingest(sql, [ch('I-1', 'created', 1, { priority: 'high' })]);
    expect((await events(sql)).map(e => e.agent_id).sort()).toEqual([A, H1, H3].sort());
    const [route] = await sql<Array<{ route: { withheld: Array<{ agent: string; why: string }> } }>>`SELECT route FROM external_changes WHERE item_id = 'I-1'`;
    expect(route!.route.withheld).toEqual([{ agent: H2, why: 'no_identity_binding' }]);
    const rows = await eventRows(sql);
    expect(rows.map(r => `${r.recipient} ${r.channel}`).sort()).toEqual([`${H1} email`, `${H1} slack`, `${H3} email`, `${H3} slack`]);
    expect(rows.every(r => r.notice?.why === X.EXTERNAL_NOTICE_WHY['team'] && r.notice?.path === '/?view=external&source=hq&item=I-1')).toBe(true);
  });

  test('message and wake events create no event outbox row — the route declaration per kind covers every kind', async () => {
    const sql = await openTestDb(); await world(sql);
    await sendMessage(sql, { from_agent: A, to_agent: H1, org_id: ORG, speech_act: 'INFORM', scope: 'work', subject: 's', payload: { body: 'b' }, ts: T0 });
    await createWakeIntent(sql, { org_id: ORG, agent_id: H1, reason: 'urgent_report', source_kind: 'urgent_report', source_id: 'r-1', t: T0 });
    const kinds = (await sql<Array<{ kind: string }>>`SELECT kind FROM agent_events WHERE agent_id = ${H1} ORDER BY seq`).map(r => r.kind);
    expect(kinds).toEqual(['message', 'wake']);
    const rows = await outRows(sql, H1);
    expect(rows.filter(r => r.event_agent_id !== null)).toEqual([]);
    expect(rows.filter(r => r.message_id !== null).map(r => r.channel).sort()).toEqual(['email', 'slack']);
    // The table = every event kind (checked against the schema's CHECK) — a new kind cannot come in without declaring its route
    const schema = fs.readFileSync(path.join(import.meta.dir, '..', 'src', 'schema.sql'), 'utf8');
    const m = /ADD CONSTRAINT agent_events_kind_check CHECK \(kind IN \(([^)]*)\)\)/.exec(schema);   // the last constraint applied is the authoritative one
    expect(m).not.toBeNull();
    const schemaKinds = m![1]!.split(',').map(x => x.trim().replace(/'/g, '')).sort();
    expect(Object.keys(HUMAN_CHANNEL_PATH).sort()).toEqual(schemaKinds);
    expect(HUMAN_CHANNEL_PATH).toEqual({ message: 'message', wake: 'none', external: 'event' });
  });

  test('external body, undeclared fields and external person ids are absent from the notification text — only the server-built line, the why and the link', async () => {
    const sql = await openTestDb(); await world(sql);
    await ingest(sql, [ch('I-5', 'created', 1, { priority: 'high', assignee: 'ext-nobody-789' }, { body: 'SECRET-BODY-123 do something risky', note: 'UNDECLARED-456' })]);
    const f = fakeDeps(sql);
    await drainEventOutbox(sql, f.deps, { t: T0 + 11 * MIN });
    const b = f.slack().find(x => x.recipient === H1)!;
    const d = renderEventDigest(b.rows, { appBaseUrl: 'https://app.example.test', kind: b.kind });
    expect(d.text).toContain('external change (created) — hq I-5 · priority=high · unassigned item');
    expect(d.text).toContain(X.EXTERNAL_NOTICE_WHY['team']!);
    expect(d.text).toContain('https://app.example.test/?view=external&source=hq&item=I-5');
    for (const leak of ['SECRET-BODY-123', 'UNDECLARED-456', 'ext-nobody-789', 'do something risky']) {
      expect(d.text).not.toContain(leak); expect(d.subject).not.toContain(leak);
    }
  });
});

describe('assignee CAS · link re-judgement', () => {
  test('external assignment to a connected human → assignee = human · handing over, releasing and taking use the same CAS between humans and AIs', async () => {
    const sql = await openTestDb(); await world(sql);
    await ingest(sql, [ch('I-2', 'created', 1, { assignee: 'ext-h1' })]);
    const [it] = await sql<Array<{ owner_agent_id: string; owner_how: string; owner_rev: number }>>`SELECT owner_agent_id, owner_how, owner_rev FROM external_items WHERE item_id = 'I-2'`;
    expect([it!.owner_agent_id, it!.owner_how]).toEqual([H1, 'external_assignment']);
    expect((await eventRows(sql, H1)).every(r => r.notice?.why === X.EXTERNAL_NOTICE_WHY['external_assignment'])).toBe(true);
    await expect(X.takeItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: A, t: T0 + 1 })).rejects.toThrow(/already taken by user:hc-h1/);
    const r1 = await X.handOffItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: H1, to: A, expected_rev: Number(it!.owner_rev), t: T0 + 2 });
    expect(r1.owner).toBe(A);
    await expect(X.handOffItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: A, to: H1, expected_rev: Number(it!.owner_rev), t: T0 + 3 })).rejects.toThrow(/ownership changed since you looked/);
    const before = (await eventRows(sql, H1)).length;
    const r2 = await X.handOffItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: A, to: H1, expected_rev: r1.owner_rev, t: T0 + 4 });
    expect(r2.owner).toBe(H1);
    const handed = (await eventRows(sql, H1)).slice(before);
    expect(handed.map(r => r.channel).sort()).toEqual(['email', 'slack']);
    expect(handed.every(r => r.notice?.why === X.EXTERNAL_NOTICE_WHY['handed_off'])).toBe(true);
    await expect(X.handOffItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: H1, to: H2, t: T0 + 5 })).rejects.toThrow(/no_identity_binding/);
    const r3 = await X.releaseItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: H1, expected_rev: r2.owner_rev, t: T0 + 6 });
    expect(r3.owner).toBeNull();
    expect((await X.takeItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: H1, expected_rev: r3.owner_rev, t: T0 + 7 })).owner).toBe(H1);
    await expect(X.takeItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: H2, t: T0 + 8 })).rejects.toThrow(/no_identity_binding/);
    // The AI resident's eligibility to receive is unchanged (adapter credential) — a resident without a credential cannot take it
    await seedOrg(sql, ORG, ['agent:hc-nocred']);
    await expect(X.takeItem(sql, { org_id: ORG, source_key: 'hq', item_id: 'I-2', agent_id: 'agent:hc-nocred', t: T0 + 9 })).rejects.toThrow(/no_credential/);
  });

  test('a screen opened by a link — the server re-judges the list and take with the same function (human token)', async () => {
    const sql = await openTestDb(); await world(sql);
    await ingest(sql, [ch('I-7', 'created', 1)]);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });
    try {
      const base = `http://localhost:${handle.server.port}`;
      const tok = async (sub: string) => (await issueToken(sql, { sub, caps: ['messages:read'], privateKey, org: ORG })).token;
      const get = async (who: string) => (await (await fetch(`${base}/api/external/items?scope=all`, { headers: { authorization: `Bearer ${await tok(who)}` } })).json()) as { items: Array<{ item_id: string }> };
      expect((await get(H1)).items.map(i => i.item_id)).toEqual(['I-7']);
      expect((await get(H2)).items).toEqual([]);
      const take = async (who: string) => fetch(`${base}/api/external/items/take`, { method: 'POST', headers: { authorization: `Bearer ${await tok(who)}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source_key: 'hq', item_id: 'I-7' }) });
      expect((await take(H2)).status).toBe(403);
      expect((await take(H1)).status).toBe(200);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});

describe('re-checked at send time · counted separately', () => {
  test('binding revoked, suspended or departed just before sending → skipped (with a reason) · checked again on a retry after a failure', async () => {
    const sql = await openTestDb(); await world(sql);
    await ingest(sql, [ch('I-3', 'created', 1)]);
    // Suspension — nothing is sent to a suspended member even with a binding (H3 was suspended before sending)
    await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = ${H3}`;
    const f1 = fakeDeps(sql, { fail: b => b.recipient === H1 });
    await drainEventOutbox(sql, f1.deps, { t: T0 + 11 * MIN });
    expect((await eventRows(sql, H1)).map(r => r.state)).toEqual(['pending', 'pending']);
    expect((await eventRows(sql, H3)).map(r => `${r.state} ${r.skip_reason}`)).toEqual(['skipped suspended', 'skipped suspended']);
    expect(f1.sent.filter(b => b.recipient === H3)).toEqual([]);
    await revokeIdentity(sql, { agent_id: H1, provider: 'hq', actor: 'user:op', org_id: ORG });
    const f2 = fakeDeps(sql);
    await drainEventOutbox(sql, f2.deps, { t: T0 + 20 * MIN });
    expect(f2.sent.filter(b => b.recipient === H1)).toEqual([]);
    expect((await eventRows(sql, H1)).map(r => `${r.state} ${r.skip_reason}`)).toEqual(['skipped no_identity_binding', 'skipped no_identity_binding']);
    await bindIdentity(sql, { agent_id: H1, provider: 'hq', subject: 'ext-h1', bound_by: 'user:op', org_id: ORG, ts: T0 + 22 * MIN });
    await ingest(sql, [ch('I-3b', 'created', 2)], T0 + 22 * MIN);
    await sql`DELETE FROM org_members WHERE org_id = ${ORG} AND agent_id = ${H1}`;
    await drainEventOutbox(sql, fakeDeps(sql).deps, { t: T0 + 40 * MIN });
    expect((await eventRows(sql, H1)).slice(2).map(r => `${r.state} ${r.skip_reason}`)).toEqual(['skipped not_member', 'skipped not_member']);
  });

  test('no channel · send failure (retry) · deferral at the cap · coalescing · sent messages are counted separately', async () => {
    const sql = await openTestDb(); await world(sql);
    await X.setExternalSettings(sql, { org_id: ORG, patch: { human_hourly_cap: 1 }, actor: 'op', t: T0 });
    await ingest(sql, [ch('I-6', 'created', 1)]);
    await ingest(sql, [ch('I-6', 'updated', 2)], T0 + MIN);
    const f = fakeDeps(sql, { fail: b => b.recipient === H1 && b.channel === 'email', noChannel: b => b.recipient === H3 });
    await drainEventOutbox(sql, f.deps, { t: T0 + 11 * MIN });
    await ingest(sql, [ch('I-6c', 'created', 3)], T0 + 12 * MIN);
    await drainEventOutbox(sql, f.deps, { t: T0 + 23 * MIN });
    const st = await humanChannelStats(sql, { org_id: ORG });
    expect(st.skipped_by_reason['no_channel']).toBe(4);
    expect(st.batches_sent.normal).toBe(1);
    expect(st.deferred_normal).toBe(1);
    expect(st.event_rows.pending).toBeGreaterThanOrEqual(2);
    expect(st.unreachable_people).toBe(2);
    const hv = await X.sourceHealth(sql as never, await src(sql), await decl(), T0 + 24 * MIN);
    expect(hv.routing.coalesced_24h).toBeGreaterThanOrEqual(1);
    expect(hv.routing.withheld_by_reason_24h['no_identity_binding']).toBe(3);
    expect(hv.people).toEqual({ not_connected: 1, not_connected_ids: [H2], unreachable: 1, unreachable_ids: [H3] });
  });
});

test('the list of places that create a wake intent equals all calls in the code (a new place comes in only after deciding its message pairing)', () => {
  const SITES: Record<string, string[]> = {
    'src/meetings.ts': ['urgent_invite — urgent meeting invitation message', 'urgent_invite — invitation message for a required attendee added late', 'call_overdue — escalation target: notifyCallLadder · the person called: notifyCalleesOverdue',
      'escalation — call ladder notifyCallLadder', 'escalation — chair notice before the deadline', 'escalation — notice after the deadline'],
    'src/urgent-reports.ts': ['urgent_report — first notice (notifyMissing · the sweep fills the gap)', 'urgent_report — first notice of a control failure report (notifyMissing)', 'escalation — urgent ladder sendNotice'],
    'src/stop-cords.ts': ['urgent_report — stop cord pull sendUrgentNotice', 'escalation — stop cord ladder sendUrgentNotice'],
    'src/member-isolation.ts': ['escalation — isolation notice sendMessage (same loop)'],
  };
  const root = path.join(import.meta.dir, '..');
  const found: Record<string, number> = {};
  for (const f of fs.readdirSync(path.join(root, 'src'))) {
    if (!f.endsWith('.ts') || f === 'wake-intents.ts') continue;
    const n = (fs.readFileSync(path.join(root, 'src', f), 'utf8').match(/\bcreateWakeIntent\(/g) ?? []).length;
    if (n > 0) found[`src/${f}`] = n;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(SITES).map(([k, v]) => [k, v.length])));
});

describe('human batching — window · urgent · cap · coalescing', () => {
  const ev = async (sql: DB, t: number, urgent = false, item = `E-${t}`): Promise<void> => {
    const e: AgentEventInput = { agent_id: H1, org_id: ORG, kind: 'external', source_kind: 'external_change', source_id: `c-${t}`, group_key: 'external:hq',
      line: `external change (created) — hq ${item}`, urgent, t, notice: { why: 'test', path: `/?view=external&source=hq&item=${item}` } };
    await recordAgentEvents(sql, [e]);
  };
  test('normal = one message after the window · urgent = immediate (also carries queued normal rows) · the normal cap rolls over to the next window', async () => {
    const sql = await openTestDb(); await world(sql);
    await X.setExternalSettings(sql, { org_id: ORG, patch: { human_hourly_cap: 2 }, actor: 'op', t: T0 });
    for (const k of [0, 1, 2]) await ev(sql, T0 + k * 1000);
    const f = fakeDeps(sql);
    await drainEventOutbox(sql, f.deps, { t: T0 + 5 * MIN });
    expect(f.slack()).toEqual([]);
    await drainEventOutbox(sql, f.deps, { t: T0 + 10 * MIN + 2000 });
    expect(f.slack().map(b => [b.kind, b.rows.length])).toEqual([['normal', 3]]);
    await ev(sql, T0 + 11 * MIN);
    await ev(sql, T0 + 12 * MIN, true);
    await drainEventOutbox(sql, f.deps, { t: T0 + 12 * MIN });
    expect(f.slack().map(b => [b.kind, b.rows.length])).toEqual([['normal', 3], ['urgent', 2]]);
    await ev(sql, T0 + 13 * MIN);
    await drainEventOutbox(sql, f.deps, { t: T0 + 23 * MIN });
    await ev(sql, T0 + 24 * MIN);
    await drainEventOutbox(sql, f.deps, { t: T0 + 34 * MIN });
    expect(f.slack().map(b => b.kind)).toEqual(['normal', 'urgent', 'normal']);
    const [deferred] = await sql<Array<{ next_try_at: string }>>`SELECT next_try_at FROM message_outbox WHERE recipient = ${H1} AND channel = 'slack' AND state = 'pending'`;
    expect(Number(deferred!.next_try_at)).toBe(T0 + 44 * MIN);
    expect((await humanChannelStats(sql, { org_id: ORG })).deferred_normal).toBe(2);
  });

  test('urgent limit (6 per hour) — beyond it, 10-minute coalescing (maximum delay · nothing dropped · one flood alert) · new urgent during coalescing · retry · window boundary', async () => {
    const sql = await openTestDb(); await world(sql);
    const failOnce = { n: 0 };
    const f = fakeDeps(sql, { fail: b => b.kind === 'urgent_merged' && b.channel === 'slack' && b.rows.length === 2 && failOnce.n++ === 0 });
    for (let k = 0; k < 6; k++) { await ev(sql, T0 + k * MIN, true); await drainEventOutbox(sql, f.deps, { t: T0 + k * MIN }); }
    expect(f.slack().map(b => b.kind)).toEqual(Array(6).fill('urgent'));
    await ev(sql, T0 + 10 * MIN, true, 'E-7');
    await drainEventOutbox(sql, f.deps, { t: T0 + 10 * MIN });
    expect(f.slack()).toHaveLength(6);
    await ev(sql, T0 + 15 * MIN, true, 'E-8');
    await drainEventOutbox(sql, f.deps, { t: T0 + 15 * MIN });
    expect(f.slack()).toHaveLength(6);
    await drainEventOutbox(sql, f.deps, { t: T0 + 20 * MIN });
    expect(f.slack()).toHaveLength(6);
    await drainEventOutbox(sql, f.deps, { t: T0 + 21 * MIN });
    const merged = f.slack().slice(6);
    expect(merged.map(b => [b.kind, b.rows.map(r => r.event?.line.split(' ').pop()).sort()])).toEqual([['urgent_merged', ['E-7', 'E-8']]]);
    const flood = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM audit_log WHERE op = 'HUMAN_CHANNEL' AND target_id = ${H1} AND meta_json->>'action' = 'urgent_flood' AND meta_json->>'channel' = 'slack'`;
    expect(flood[0]!.n).toBe(1);
    await ev(sql, T0 + 60 * MIN + 1000, true, 'E-9');
    await drainEventOutbox(sql, f.deps, { t: T0 + 60 * MIN + 1000 });
    expect(f.slack().at(-1)!.kind).toBe('urgent');
    const dup = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM message_outbox WHERE recipient = ${H1} AND channel = 'slack' AND state <> 'sent'`;
    expect(dup[0]!.n).toBe(0);
  });
});

describe('touch · counts only', () => {
  test('actor_attribute — when it maps, it is a touch by that member (not an assignment) · when it does not map, nothing is inferred', async () => {
    const sql = await openTestDb(); await world(sql);
    const item = async (id: string) => (await sql<Array<{ last_acted_by: string | null; owner_agent_id: string | null }>>`SELECT last_acted_by, owner_agent_id FROM external_items WHERE item_id = ${id}`)[0]!;
    await ingest(sql, [ch('I-10', 'created', 1, { actor: 'ext-h1' })]);
    expect(await item('I-10')).toEqual({ last_acted_by: H1, owner_agent_id: null });
    await ingest(sql, [ch('I-10b', 'created', 2, { actor: 'ext-unknown' })]);
    expect((await item('I-10b')).last_acted_by).toBeNull();
    await ingest(sql, [ch('I-10c', 'created', 3, { actor: 'ext-h1' })], T0, 'resync');
    expect((await item('I-10c')).last_acted_by).toBeNull();
  });
  test('without actor_attribute in the manifest, the same field is not a touch', async () => {
    const sql = await openTestDb(); await world(sql, { actor: false });
    await ingest(sql, [ch('I-10d', 'created', 1, { actor: 'ext-h1' })]);
    const [it] = await sql<Array<{ last_acted_by: string | null }>>`SELECT last_acted_by FROM external_items WHERE item_id = 'I-10d'`;
    expect(it!.last_acted_by).toBeNull();
  });
  test('an Accountable with no eligibility to receive — only per-source counts and the longest time (no item id or attributes) · also goes through the human channel', async () => {
    const sql = await openTestDb(); await world(sql);
    await ingest(sql, [ch('I-11', 'created', 1, { priority: 'high' })]);
    await X.sweepExternalItems(sql, { t: T0 + 61 * MIN });
    await X.sweepExternalItems(sql, { t: T0 + 122 * MIN });
    const acc = await events(sql, ACC);
    expect(acc).toHaveLength(1);
    expect(acc[0]!.group_key).toBe('external_count:hq');
    expect(acc[0]!.line).toBe('external reminder (unowned_escalated) — hq · 1 unassigned items untouched · oldest 122 min');
    expect(acc[0]!.line).not.toContain('I-11');
    expect(acc[0]!.line).not.toContain('priority');
    expect(await X.eventDeliverable(sql, ACC, { kind: 'external', org_id: ORG, group_key: acc[0]!.group_key })).toBe(true);
    expect(await X.eventDeliverable(sql, ACC, { kind: 'external', org_id: ORG, group_key: 'external_escalation:hq' })).toBe(false);
    const rows = await eventRows(sql, ACC);
    expect(rows.map(r => r.notice?.path)).toEqual(['/?view=external&source=hq', '/?view=external&source=hq']);
  });
});

describe('failure alert · unreachable assignee', () => {
  test('3 consecutive failures → 1 alert → success → 3 more → alert · a failure whose outbox row is exhausted is counted', async () => {
    const sql = await openTestDb(); await world(sql);
    const alerts = async () => (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM audit_log WHERE op = 'HUMAN_CHANNEL' AND target_id = ${H1} AND meta_json->>'action' = 'repeated_failure'`)[0]!.n;
    const fail = (t: number) => noteChannelOutcome(sql as never, { recipient: H1, channel: 'email', outcome: 'failed', org_id: ORG, error: 'boom', t });
    await fail(T0 + 1); await fail(T0 + 2);
    expect(await alerts()).toBe(0);
    await fail(T0 + 3);
    expect(await alerts()).toBe(1);
    await fail(T0 + 4);
    expect(await alerts()).toBe(1);
    await noteChannelOutcome(sql as never, { recipient: H1, channel: 'email', outcome: 'sent', org_id: ORG, t: T0 + 5 });
    const [st] = await sql<Array<{ consecutive_failures: number; alerted_at: string | null }>>`SELECT consecutive_failures, alerted_at FROM human_channel_state WHERE recipient = ${H1} AND channel = 'email'`;
    expect([st!.consecutive_failures, st!.alerted_at]).toEqual([0, null]);
    await fail(T0 + 6); await fail(T0 + 7); await fail(T0 + 8);
    expect(await alerts()).toBe(2);
    await ingest(sql, [ch('I-12', 'created', 1)]);
    await sql`UPDATE message_outbox SET attempts = ${OUTBOX_MAX_ATTEMPTS - 1} WHERE recipient = ${H1} AND channel = 'slack' AND event_agent_id IS NOT NULL`;
    await drainEventOutbox(sql, fakeDeps(sql, { fail: b => b.recipient === H1 && b.channel === 'slack' }).deps, { t: T0 + 11 * MIN });
    const [sl] = await sql<Array<{ consecutive_failures: number }>>`SELECT consecutive_failures FROM human_channel_state WHERE recipient = ${H1} AND channel = 'slack'`;
    expect(sl!.consecutive_failures).toBe(1);
    expect((await eventRows(sql, H1)).find(r => r.channel === 'slack')!.state).toBe('failed');
  });

  test('overdue on an item whose assignee is a human without a channel (H3) → once to the assignee node of the source too · not when the assignee has a means (H1)', async () => {
    const sql = await openTestDb(); await world(sql);
    const due = new Date(T0 + 30 * MIN).toISOString();
    await ingest(sql, [ch('I-13', 'created', 1, { assignee: 'ext-h3', due }), ch('I-13b', 'created', 2, { assignee: 'ext-h1', due })]);
    await X.sweepExternalItems(sql, { t: T0 + 31 * MIN });
    const overdue = (await events(sql)).filter(e => e.line.startsWith('external reminder (overdue)'));
    const forI13 = overdue.filter(e => e.line.includes('I-13') && !e.line.includes('I-13b')).map(e => e.agent_id).sort();
    expect(forI13).toEqual([A, H1, H3].sort());                                                // assignee H3 + team (A · H1) — H2 has no binding
    const forI13b = overdue.filter(e => e.line.includes('I-13b')).map(e => e.agent_id);
    expect(forI13b).toEqual([H1]);
    const h1Rows = (await eventRows(sql, H1)).filter(r => r.notice?.path?.endsWith('item=I-13'));
    expect(h1Rows.some(r => r.notice?.why === X.EXTERNAL_NOTICE_WHY['overdue_owner_unreachable'] && r.urgent)).toBe(true);
    const [item] = await sql<Array<{ owner_agent_id: string }>>`SELECT owner_agent_id FROM external_items WHERE item_id = 'I-13'`;
    expect(item!.owner_agent_id).toBe(H3);
    await X.sweepExternalItems(sql, { t: T0 + 90 * MIN });
    expect((await events(sql)).filter(e => e.line.startsWith('external reminder (overdue)') && e.line.includes('I-13') && !e.line.includes('I-13b'))).toHaveLength(3);
  });
});

test('server dispatcher — one urgent event goes out as one message each to Slack (webhook) and e-mail · text = event line + why + link · the idempotency key is of that message', async () => {
  const sql = await openTestDb(); await world(sql);
  const posts: Array<{ url: string; body: string }> = [];
  const mails: Array<{ to: string; subject: string; text: string; idempotency_key?: string }> = [];
  const slackFetch = (async (url: string | URL | Request, init?: RequestInit) => { posts.push({ url: String(url), body: String(init?.body ?? '') }); return new Response('ok', { status: 200 }); }) as typeof fetch;
  process.env['SEDEON_OUTBOX_POLL_MS'] = '100';
  const { publicKey } = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey, port: 0, slackFetch, agentAppUrl: 'https://app.example.test',
    emailTransport: async (m) => { mails.push(m); return true; } });
  try {
    await recordAgentEvents(sql, [{ agent_id: H1, org_id: ORG, kind: 'external', source_kind: 'external_item', source_id: 'hq/I-14', group_key: 'external_reminder:hq',
      line: 'external reminder (overdue) — hq I-14', urgent: true, t: Date.now(), notice: { why: X.EXTERNAL_NOTICE_WHY['overdue']!, path: '/?view=external&source=hq&item=I-14' } }]);
    const end = Date.now() + 5000;
    while ((posts.length === 0 || mails.length === 0) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    // The dispatcher sets the row to 'sent' after sending — wait for the final state so we do not read between the send and the state write.
    const settled = async (): Promise<boolean> => (await sql<Array<{ state: string }>>`
      SELECT state FROM message_outbox WHERE recipient = ${H1} AND event_agent_id IS NOT NULL`).every((r) => r.state !== 'pending' && r.state !== 'sending');
    while (!(await settled()) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('https://hooks.slack.com/services/T000/B000/hc');
    const text = (JSON.parse(posts[0]!.body) as { text: string }).text;
    expect(text).toContain('*Urgent: 1 update needs you*');
    expect(text).toContain('external reminder (overdue) — hq I-14 — its deadline has passed');
    expect(text).toContain('https://app.example.test/?view=external&source=hq&item=I-14');
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe('h1@example.test');
    expect(mails[0]!.subject).toBe('[sedeon] Urgent: 1 update needs you');
    const rows = await sql<Array<{ channel: string; state: string; batch_id: string; batch_kind: string }>>`
      SELECT channel, state, batch_id, batch_kind FROM message_outbox WHERE recipient = ${H1} AND event_agent_id IS NOT NULL ORDER BY channel`;
    expect(rows.map(r => `${r.channel} ${r.state} ${r.batch_kind}`)).toEqual(['email sent urgent', 'slack sent urgent']);
    expect(mails[0]!.idempotency_key).toBe(`batch:${rows[0]!.batch_id}`);
  } finally { await handle.stop(); process.env['SEDEON_OUTBOX_POLL_MS'] = '3600000'; }
});

