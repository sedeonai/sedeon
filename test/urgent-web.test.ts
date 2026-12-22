import { test, expect, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import {
  createUrgentReport, respondUrgentReport, attachUrgentRef, urgentViewerActions, loadUrgentReport, UrgentError, URGENT_ACTIONS,
  type UrgentAction,
} from '../src/urgent-reports.ts';
import { pullStopCord, decideStopCord, cordsForViewer, CordError, CORD_ACTIONS } from '../src/stop-cords.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:uw';
const OTHER = 'org:uw-other';
let seq = 0;
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[]; org?: string } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, 'active', ${o.org ?? ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, o.org ?? ORG, id);
}
const CAPS: Record<string, string[]> = {
  'agent:rep': [], 'agent:own': [], 'agent:conv': ['meeting:convene'], 'user:h': [], 'agent:m': [], 'agent:sus': [], 'agent:x': [],
  'agent:p': [], 'agent:holder': ['agent:suspend', 'agent:resume'], 'agent:s1': ['agent:suspend'], 'agent:r1': ['agent:resume'],
};
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await ensureOrg(sql, OTHER, OTHER);
  await member(sql, 'user:h', { kind: 'human' });
  for (const a of ['agent:rep', 'agent:own', 'agent:conv', 'agent:m', 'agent:sus', 'agent:p', 'agent:holder', 'agent:s1', 'agent:r1']) {
    await member(sql, a, { caps: CAPS[a]!.length ? CAPS[a]! : ['messages:send'] });
  }
  await member(sql, 'agent:x', { org: OTHER });
  return sql;
}
/** An open report on the same grounds is merged, so each report gets a new task. */
async function newTask(sql: DB, claimed_by = 'agent:own'): Promise<string> {
  const id = `T-uw-${++seq}`;
  const t = now();
  await sql`
    INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
    VALUES (${id}, ${ORG}, 'generic', ${`ref:${id}`}, 'claimed', ${claimed_by}, ${t}, ${t}, ${t})`;
  return id;
}
async function outcome(p: Promise<unknown>): Promise<'ok' | number> {
  try { await p; return 'ok'; } catch (e) { if (e instanceof UrgentError || e instanceof CordError) return e.status; throw e; }
}
type ReportState = 'reported' | 'acknowledged' | 'resolved';
async function reportIn(sql: DB, state: ReportState): Promise<string> {
  const task = await newTask(sql);
  const { report } = await createUrgentReport(sql, {
    org_id: ORG, actor: 'agent:rep', actorCaps: [], reason: 'a control failure', source_ref: `task:${task}`, suspects: ['agent:sus'],
  });
  if (state !== 'reported') await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:own', actorCaps: [], id: report.id, action: 'take' });
  if (state === 'resolved') await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:own', actorCaps: [], id: report.id, action: 'resolve', note: 'fixed' });
  return report.id;
}

test('the report action the screen picks = the action that actually works — seven principals × eight actions × three states', async () => {
  const sql = await fresh();
  const actors = ['agent:rep', 'agent:own', 'agent:conv', 'user:h', 'agent:m', 'agent:sus', 'agent:x'];
  const mismatches: string[] = [];
  let allowedSeen = 0;
  for (const state of ['reported', 'acknowledged', 'resolved'] as const) {
    for (const actor of actors) {
      for (const action of URGENT_ACTIONS) {
        const id = await reportIn(sql, state);
        const report = (await loadUrgentReport(sql, { org_id: ORG, id }))!;
        const shown = (await urgentViewerActions(sql, { org_id: ORG, viewer: actor, viewerCaps: CAPS[actor]!, report })).actions.includes(action);
        const did = await outcome(respondUrgentReport(sql, { org_id: ORG, actor, actorCaps: CAPS[actor]!, id, action, note: 'n' }));
        if (shown !== (did === 'ok')) mismatches.push(`${state} ${actor} ${action}: shown=${shown} respond=${did}`);
        if (shown) allowedSeen++;
      }
    }
  }
  expect(mismatches).toEqual([]);
  // Both allowed and refused cases must be mixed in for "the same" to mean anything.
  expect(allowedSeen).toBeGreaterThan(15);
  expect(allowedSeen).toBeLessThan(3 * 7 * 8 - 15);
}, 240_000);

test('the grounds input on the screen = the append that actually works — seven principals × three states · suspects after notifying', async () => {
  const sql = await fresh();
  const actors = ['agent:rep', 'agent:own', 'agent:conv', 'user:h', 'agent:m', 'agent:sus', 'agent:x'];
  const mismatches: string[] = [];
  const cases: Array<[string, boolean]> = [['reported', false], ['acknowledged', false], ['resolved', false], ['reported', true]];
  for (const [state, disclosed] of cases) {
    for (const actor of actors) {
      const id = await reportIn(sql, state as ReportState);
      if (disclosed) await respondUrgentReport(sql, { org_id: ORG, actor: 'user:h', actorCaps: [], id, action: 'disclose', note: 'named' });
      const report = (await loadUrgentReport(sql, { org_id: ORG, id }))!;
      const shown = (await urgentViewerActions(sql, { org_id: ORG, viewer: actor, viewerCaps: CAPS[actor]!, report })).attach;
      const extra = await newTask(sql);   // the grounds to append are always new — a duplicate ground (409) is an input problem, not a permission one
      const did = await outcome(attachUrgentRef(sql, { org_id: ORG, actor, actorCaps: CAPS[actor]!, id, source_ref: `task:${extra}` }));
      if (shown !== (did === 'ok')) mismatches.push(`${state}${disclosed ? '+disclosed' : ''} ${actor}: shown=${shown} attach=${did}`);
    }
  }
  expect(mismatches).toEqual([]);
}, 120_000);

test('the stop cord decision the screen picks = the decision that actually works — eight principals × four decisions × before · after acknowledgement', async () => {
  const sql = await fresh();
  // Affected member = the one who holds the task (own) — a stakeholder, so cannot acknowledge, extend or release.
  const actors = ['agent:p', 'agent:holder', 'agent:s1', 'agent:r1', 'user:h', 'agent:own', 'agent:sus', 'agent:m'];
  const mismatches: string[] = [];
  let allowedSeen = 0;
  for (const confirmed of [false, true]) {
    for (const actor of actors) {
      for (const action of CORD_ACTIONS) {
        const task = await newTask(sql);
        const { report } = await createUrgentReport(sql, {
          org_id: ORG, actor: 'agent:rep', actorCaps: [], reason: 'hold this', source_ref: `task:${task}`, suspects: ['agent:sus'],
        });
        const pulled = await pullStopCord(sql, { org_id: ORG, actor: 'agent:p', report_id: report.id, target_kind: 'task', target_id: task });
        expect(pulled.outcome).toBe('pulled');
        if (confirmed) await decideStopCord(sql, { org_id: ORG, actor: 'agent:holder', actorCaps: CAPS['agent:holder']!, id: pulled.cord!.id, action: 'confirm' });
        const cur = (await loadUrgentReport(sql, { org_id: ORG, id: report.id }))!;
        const view = await cordsForViewer(sql, { org_id: ORG, viewer: actor, viewerCaps: CAPS[actor]!, report: cur });
        const shown = (view.rows.find(c => c.id === pulled.cord!.id)?.my_actions ?? []).includes(action);
        const did = await outcome(decideStopCord(sql, { org_id: ORG, actor, actorCaps: CAPS[actor]!, id: pulled.cord!.id, action, note: 'n' }));
        if (shown !== (did === 'ok')) mismatches.push(`${confirmed ? 'confirmed' : 'unconfirmed'} ${actor} ${action}: shown=${shown} decide=${did}`);
        if (shown) allowedSeen++;
      }
    }
  }
  expect(mismatches).toEqual([]);
  expect(allowedSeen).toBeGreaterThan(8);
  expect(allowedSeen).toBeLessThan(2 * 8 * 4 - 8);
}, 240_000);

test('detail REST — suspect gets 404 · actions per principal · history · stop cord targets (none for a suspect or a closed report)', async () => {
  const sql = await fresh();
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0 });
  const base = `http://localhost:${handle.server.port}`;
  try {
    const tok = async (sub: string) => (await issueToken(sql, { sub, caps: CAPS[sub]!.length ? CAPS[sub]! : ['messages:send'], org: ORG, privateKey: keys.privateKey })).token;
    const get = async (sub: string, id: string) => {
      const r = await fetch(`${base}/api/urgent-reports/${id}/detail`, { headers: { Authorization: `Bearer ${await tok(sub)}` } });
      return { status: r.status, body: r.status === 200 ? await r.json() as {
        report: { id: string; state: string }; viewer: { actions: UrgentAction[]; attach: boolean; human_owner: boolean };
        history: Array<{ actor: string; action: string; note: string | null }>;
        cords: { rows: Array<{ id: string; my_actions: string[] }>; targets: Array<{ kind: string; id: string }> };
      } : null };
    };
    const respond = async (sub: string, id: string, action: string, note?: string) =>
      (await fetch(`${base}/api/urgent-reports/${id}/respond`, {
        method: 'POST', headers: { Authorization: `Bearer ${await tok(sub)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(note ? { note } : {}) }),
      })).status;

    const task = await newTask(sql);
    const { report } = await createUrgentReport(sql, {
      org_id: ORG, actor: 'agent:rep', actorCaps: [], reason: 'a control failure', source_ref: `task:${task}`, suspects: ['agent:sus'],
    });

    expect((await get('agent:sus', report.id)).status).toBe(404);

    const human = (await get('user:h', report.id)).body!;
    expect(human.viewer.human_owner).toBe(true);
    expect([...human.viewer.actions].sort()).toEqual(['act', 'disclose', 'downgrade', 'mitigate', 'resolve', 'take']);
    expect(human.cords.targets.map(x => `${x.kind}:${x.id}`)).toEqual([`task:${task}`]);

    const plain = (await get('agent:m', report.id)).body!;
    expect(plain.viewer).toEqual({ actions: ['take'], attach: true, human_owner: false });
    expect((await get('agent:rep', report.id)).body!.viewer.actions.sort()).toEqual(['downgrade', 'withdraw']);

    expect(await respond('agent:m', report.id, 'take', 'on it')).toBe(200);
    const held = (await get('agent:m', report.id)).body!;
    expect([...held.viewer.actions].sort()).toEqual(['act', 'decline', 'disclose', 'mitigate', 'resolve']);
    expect(held.history.map(h => `${h.actor} ${h.action}`)).toEqual(['agent:rep report', 'agent:m take']);
    expect(held.history[1]!.note).toBe('on it');

    expect(await respond('user:h', report.id, 'disclose', 'you are named')).toBe(200);
    const sus = (await get('agent:sus', report.id)).body!;
    expect(sus.report.id).toBe(report.id);
    expect(sus.cords.targets).toEqual([]);
    expect(sus.viewer.actions).toEqual([]);
    expect(sus.viewer.attach).toBe(false);

    expect(await respond('agent:m', report.id, 'resolve', 'done')).toBe(200);
    const closed = (await get('agent:m', report.id)).body!;
    expect(closed.report.state).toBe('resolved');
    expect(closed.viewer.actions).toEqual([]);
    expect(closed.cords.targets).toEqual([]);
  } finally {
    await handle.stop();
  }
}, 60_000);
