import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { setMemoryPerm, grantBeliefRead, getSharedBeliefs } from '../src/perms.ts';
import { disclose, stripUndisclosable, listDisclosureObservations, listDisclosureObservationsWindow, disclosureObsInOrg, disclosureObservationsResponse, DISCLOSURE_OBS_DEFAULT_LIMIT } from '../src/disclosure.ts';
import { computeReceiverRisk } from '../src/risk.ts';

afterAll(async () => { await closeTestDb(); });
const RECV = 'agent:recv';

async function restricted(sql: DB, id: string, org: string, resources = ['res:finance']): Promise<string> {
  const t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, type, tmt_level, topic_summary, content_hash, kind, holder, created_at, valid_at, last_accessed, source_event_ids, is_private_default)
    VALUES (${id}, ${org}, ${org}, 'semantic', 'raw', ${'belief ' + id}, ${id}, 'belief', 'agent:alice', ${t}, ${t}, ${t}, ${sql.json([])}, false)`;
  await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: resources });
  return id;
}
const obsRows = async (sql: DB, channel: string): Promise<Array<{ org_id: string | null; decision: string }>> =>
  (await sql<Array<{ org_id: string | null; decision: string }>>`SELECT org_id, decision FROM disclosure_observations WHERE channel = ${channel} ORDER BY id`)
    .map(r => ({ org_id: r.org_id, decision: r.decision }));

describe('org of the observation', () => {
  test('the refusal observation of the belief-sharing gate is left under the org of that belief (it used to be NULL) — the org-scoped risk computation sees it', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wod1';
    const b = await restricted(sql, 'b:wod1', ORG);
    await expect(grantBeliefRead(sql, { belief_memory_id: b, viewer_agent_id: RECV, actor: 'agent:alice' })).rejects.toThrow(/belief_share denied/);
    expect(await obsRows(sql, 'belief_share')).toEqual([{ org_id: ORG, decision: 'deny' }]);
    expect((await computeReceiverRisk(sql, { receiver_agent: RECV, org_id: ORG })).attempts).toBeGreaterThan(0);
  });

  test('the observation of retroactive revocation (strip) when reading a shared belief also goes under the org of the belief', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wod2';
    const b = await restricted(sql, 'b:wod2', ORG);
    // the share was allowed before (back then there was a clearance) — now there is none
    await sql`INSERT INTO belief_perms (belief_memory_id, viewer_agent_id, granted_at, revoked_at, granted_by, scope)
              VALUES (${b}, ${RECV}, ${now() - 1000}, NULL, 'agent:alice', 'partner')`;
    expect(await getSharedBeliefs(sql, RECV)).toEqual([]);
    expect(await obsRows(sql, 'shared_beliefs')).toEqual([{ org_id: ORG, decision: 'eliminate' }]);
  });

  test('disclose · stripUndisclosable without an org (briefing path) — the org of the blocked belief · when one is passed, that value wins', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wod3';
    const b = await restricted(sql, 'b:wod3', ORG);
    await stripUndisclosable(sql, { memory_ids: [b], receiver_agent_ids: [RECV], channel: 'briefing', actor: 'system', observe: true });
    expect(await obsRows(sql, 'briefing')).toEqual([{ org_id: ORG, decision: 'eliminate' }]);
    await disclose(sql, { references: [{ memory_id: b }], receiver_agent_id: RECV, channel: 'probe', actor: 'agent:alice', observe: true });
    await disclose(sql, { references: [{ memory_id: b }], receiver_agent_id: RECV, channel: 'probe', actor: 'agent:alice', observe: true, org_id: 'org:explicit' });
    expect((await obsRows(sql, 'probe')).map(r => r.org_id)).toEqual([ORG, 'org:explicit']);
  });

  test('a list filtered by org also sees old NULL rows through the org of the referenced memory — NULL rows of another org are not seen', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wod4';
    const mine = await restricted(sql, 'b:wod4-mine', ORG);
    const theirs = await restricted(sql, 'b:wod4-theirs', 'org:wod4-other');
    for (const [mid, ch] of [[mine, 'legacy_mine'], [theirs, 'legacy_theirs']] as const) {
      await sql`INSERT INTO disclosure_observations (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
                VALUES (${now()}, 'agent:alice', ${ch}, ${RECV}, ${sql.json([mid])}, 1.0, 'deny', ${sql.json([{ memory_id: mid, reason: 'resource_not_granted' }])}, NULL)`;
    }
    const rows = await listDisclosureObservations(sql, { org_id: ORG, flagged_only: true });
    expect(rows.map(r => r.channel)).toEqual(['legacy_mine']);
    expect((await listDisclosureObservations(sql, {})).length).toBe(2);
  });

  test('org-scope fragment (disclosureObsInOrg) — other readers filtering by org see old NULL rows with the same rule (org_id = X cannot)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wod4b';
    const mine = await restricted(sql, 'b:wod4b-mine', ORG);
    const theirs = await restricted(sql, 'b:wod4b-theirs', 'org:wod4b-other');
    for (const mid of [mine, theirs]) {
      await sql`INSERT INTO disclosure_observations (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
                VALUES (${now()}, 'agent:alice', 'legacy', ${RECV}, ${sql.json([mid])}, 1.0, 'deny', ${sql.json([{ memory_id: mid, reason: 'resource_not_granted' }])}, NULL)`;
    }
    await disclose(sql, { references: [{ memory_id: mine }], receiver_agent_id: RECV, channel: 'belief_share', actor: 'agent:alice', observe: true });
    const count = async (frag: ReturnType<typeof disclosureObsInOrg>) =>
      (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM disclosure_observations WHERE receiver_agent_id = ${RECV} AND ${frag}`)[0]!.n;
    expect(await count(disclosureObsInOrg(sql, ORG))).toBe(2);                    // negative control — a plain org_id predicate cannot see old NULL rows
    expect(await count(disclosureObsInOrg(sql, 'org:wod4b-other'))).toBe(1);
    expect(await count(sql`org_id = ${ORG}`)).toBe(1);
  });
});

describe('window of the review list', () => {
  test('total · number left out · next_before — following on yields everything with no overlap (same ts included) · a limit that is not a number does not blow up', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wod5';
    const b = await restricted(sql, 'b:wod5', ORG);
    const t0 = now() - 10_000;
    for (let i = 0; i < 7; i++) {
      await disclose(sql, { references: [{ memory_id: b }], receiver_agent_id: RECV, channel: 'belief_share', actor: 'agent:alice', observe: true, t: i < 4 ? t0 : t0 + i });
    }
    const p1 = await listDisclosureObservationsWindow(sql, { org_id: ORG, limit: 3 });
    expect(p1.window).toMatchObject({ shown: 3, total: 7, omitted: 4, more: true, limit: 3, order: 'newest first' });
    const seen = p1.rows.map(r => r.id);
    let cur = p1;
    while (cur.next_before) {
      cur = await listDisclosureObservationsWindow(sql, { org_id: ORG, limit: 3, before: cur.next_before });
      seen.push(...cur.rows.map(r => r.id));
    }
    expect(seen.length).toBe(7);
    expect(new Set(seen).size).toBe(7);
    const ts = (await listDisclosureObservations(sql, { org_id: ORG })).map(r => [r.ts, r.id]);
    expect(ts).toEqual([...ts].sort((x, y) => (y[0]! - x[0]!) || (y[1]! - x[1]!)));
    const nan = await listDisclosureObservationsWindow(sql, { org_id: ORG, limit: Number('abc') });
    expect(nan.window).toMatchObject({ shown: 7, total: 7, more: false, limit: DISCLOSURE_OBS_DEFAULT_LIMIT });
    expect((await listDisclosureObservations(sql, { org_id: ORG, limit: Number('abc') })).length).toBe(7);
    await expect(listDisclosureObservationsWindow(sql, { org_id: ORG, before: 'x' })).rejects.toThrow(/next_before/);
    const res = disclosureObservationsResponse(p1);
    expect(Object.keys(res).sort()).toEqual(['next_before', 'note', 'rows', 'window']);
    expect(res.rows).toEqual(p1.rows);
    expect(res.note).toBe(`showing 3 of 7 disclosure observations (newest first) — 4 not shown; pass before "${p1.next_before}" for older ones`);
    expect(disclosureObservationsResponse(nan).note).toBe('7 disclosure observations (all shown · newest first)');
  });
});
