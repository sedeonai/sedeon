import { test, expect, describe, afterAll, beforeAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { audit } from '../src/perms.ts';
import { markEvidenceRefuted } from '../src/org.ts';
import { defineKR } from '../src/okr.ts';
import { sweepDerivedFriction } from '../src/friction.ts';
import {
  getChangelogWindow, getChangelog, formatChangelogAsNarrative, formatChangelogPage, changelogNote, changelogLimit, changelogResponse,
  CHANGELOG_DEFAULT_LIMIT, CHANGELOG_MAX_LIMIT, type ChangelogItem,
} from '../src/changelog.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from './adversarial/_helpers.ts';

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

async function serverFor(sql: DB, ORG: string) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  const tok = async (sub: string, caps: string[], org = ORG) => (await issueToken(sql, { sub, caps, privateKey, org })).token;
  const post = async (t: string, path: string, body: unknown) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${path} → ${res.status} ${text.slice(0, 300)}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  return { tok, post, stop: () => handle.stop() };
}

async function insertMeeting(sql: DB, opts: { org_id: string; topic: string; closed_at: number; urgent_report_id?: string; id?: string }): Promise<string> {
  const id = opts.id ?? `mtg_${ulid()}`;
  await sql`
    INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, outcome, created_at, closed_at, urgent_report_id)
    VALUES (${id}, ${opts.org_id}, ${opts.topic}, 'decision', 'agent:chair', 'agent:chair', 'closed', 'decided',
            ${opts.closed_at - 1000}, ${opts.closed_at}, ${opts.urgent_report_id ?? null})`;
  return id;
}

const kindsOf = (items: ChangelogItem[]) => items.map(i => i.kind);

describe('canon lifecycle — reads the rows the real routes left', () => {
  test('propose · adopt · supersede · revoke · annotate all appear (it used to be 0 rows · "no governance changes")', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc1';
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:c']);
    const t0 = now() - 1;
    const bel = async (topic: string) => insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: `${topic}-anchor` }), holder: 'agent:a', topic });
    const b1 = await bel('premise one'), b2 = await bel('premise two'), b3 = await bel('premise three');
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['canon:propose', 'memory:read']);
      const B = await s.tok('agent:b', ['canon:promote', 'memory:read']);
      const C = await s.tok('agent:c', ['canon:revoke', 'memory:read']);
      for (const id of [b1, b2, b3]) await s.post(A, '/api/canon/propose', { memory_id: id, falsification_condition: 'if the facts change' });
      await s.post(B, '/api/canon/adopt', { memory_id: b1 });
      await s.post(C, '/api/canon/supersede', { old_id: b1, new_id: b2 });
      await s.post(C, '/api/canon/revoke', { memory_id: b3 });
      await s.post(B, `/api/canon/${b2}/annotations`, { note: 'partly corrected' });
    } finally { await s.stop(); }

    const page = await getChangelogWindow(sql, { org_id: ORG, since: t0 });
    expect(page.unrecognized_events).toEqual([]);
    expect(kindsOf(page.items).filter(k => k === 'canon_proposed').length).toBe(3);
    const by = (k: string) => page.items.filter(i => i.kind === k);
    expect(by('canon_adopted').map(i => i.target_id)).toEqual([b1]);
    expect(by('canon_adopted')[0]!.actor).toBe('agent:b');
    expect(by('canon_superseded').map(i => [i.target_id, i.meta.superseded_by])).toEqual([[b1, b2]]);
    expect(by('canon_revoked').map(i => i.target_id)).toEqual([b3]);
    expect(by('canon_annotated').map(i => i.target_id)).toEqual([b2]);
    expect(page.items.every(i => typeof i.source_id === 'string' && i.meta.event)).toBe(true);
    expect(page.window).toMatchObject({ shown: 7, total: 7, omitted: 0, more: false });

    const text = formatChangelogAsNarrative(t0, page.items, { window: page.window, earlierBefore: page.earlier_before });
    expect(text).not.toContain('no governance changes');
    expect(text).toContain('agent:a proposed canon "premise one"');
    expect(text).toContain('Canon "premise one" adopted on');
    expect(text).toContain(`superseded on`);
    expect(text).toContain(`replaced by ${b2}`);
    expect(text).toContain('Canon "premise three" revoked on');
    expect(text).toContain('agent:b annotated canon "premise two"');
    expect(kindsOf(await getChangelog(sql, { org_id: ORG, since: t0, kinds: ['canon_adopted'] }))).toEqual(['canon_adopted']);
  });

  test('review withdrawal · grounds refutation · refutation vote (candidate) — a route row and an org.ts row overlap and are not counted twice', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc2';
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:d', 'agent:r']);
    const t0 = now() - 1;
    const f1 = await insertFact(sql, { org_id: ORG, topic: 'f1' });
    const c1 = await insertBelief(sql, { org_id: ORG, parent_id: f1, holder: 'agent:a', topic: 'adopted premise' });
    const f2 = await insertFact(sql, { org_id: ORG, topic: 'f2' });
    const c2 = await insertBelief(sql, { org_id: ORG, parent_id: f2, holder: 'agent:a', topic: 'candidate premise' });
    await insertBelief(sql, { org_id: ORG, parent_id: f2, holder: 'agent:d', topic: 'the opposite is true' });
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['canon:propose', 'memory:read']);
      const B = await s.tok('agent:b', ['canon:promote', 'memory:read']);
      const R = await s.tok('agent:r', ['canon:ratify', 'canon:promote', 'memory:read']);
      await s.post(A, '/api/canon/propose', { memory_id: c1, falsification_condition: 'x' });
      await s.post(B, '/api/canon/adopt', { memory_id: c1 });
      expect(await markEvidenceRefuted(sql, c1, 'agent:r', { org_id: ORG })).toBe(true);
      await s.post(R, '/api/canon/review', { memory_id: c1, decision: 'withdraw' });
      await s.post(A, '/api/canon/propose', { memory_id: c2, falsification_condition: 'y' });
      await s.post(R, '/api/challenges/open', { canon_id: c2 });
      const res = await s.post(R, '/api/challenges/resolve', { canon_id: c2, resolution: 'revoked' });
      expect(res['executed']).toBe(true);
    } finally { await s.stop(); }

    const page = await getChangelogWindow(sql, { org_id: ORG, since: t0 });
    expect(page.unrecognized_events).toEqual([]);
    const forC1 = page.items.filter(i => i.target_id === c1).map(i => [i.kind, i.meta.via ?? null]);
    // a withdrawal is counted once — the canon_review row of the route is a duplicate and is not read
    expect(forC1).toEqual([['canon_proposed', null], ['canon_adopted', null], ['canon_under_review', null], ['canon_revoked', 'review']]);
    const forC2 = page.items.filter(i => i.target_id === c2).map(i => [i.kind, i.meta.via ?? null]);
    expect(forC2).toEqual([['canon_proposed', null], ['canon_challenged', null], ['canon_revoked', 'challenge']]);
    const text = formatChangelogAsNarrative(t0, page.items);
    expect(text).toContain('Canon "adopted premise": its backing evidence was refuted');
    expect(text).toContain('Canon "adopted premise" revoked on');
    expect(text).toContain('(after review)');
    expect(text).toContain('Canon "candidate premise" formally challenged');
    expect(text).toContain('(after a challenge)');
  });

  test('negative control — a name not in the table is not discarded but goes to unrecognized_events · it is not put in the list', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc3';
    await seedOrg(sql, ORG, ['agent:a']);
    const t0 = now() - 1;
    const b = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: 'f' }), holder: 'agent:a', topic: 'p' });
    await audit(sql, { actor: 'agent:a', op: 'WRITE', target_kind: 'memory', target_id: b, org_id: ORG, meta: { canon: 'bogus_new_event' } });
    await audit(sql, { actor: 'agent:a', op: 'WRITE', target_kind: 'memory', target_id: b, org_id: ORG, meta: { canon: 'tier', stakes: 'high' } });   // a name left out on purpose
    const page = await getChangelogWindow(sql, { org_id: ORG, since: t0 });
    expect(page.items).toEqual([]);
    expect(page.unrecognized_events).toEqual(['canon:bogus_new_event']);
    const text = formatChangelogAsNarrative(t0, page.items, { unrecognized: page.unrecognized_events });
    expect(text).toContain('could not be read and are not listed: canon:bogus_new_event');
  });

  test('a confidential canon drops out of both the list and the count of a person who cannot see it · a hidden urgent meeting is not shown to the suspect', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc4';
    await seedOrg(sql, ORG, ['agent:a', 'agent:s']);
    const t0 = now() - 1;
    const b = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: 'f' }), holder: 'agent:a', topic: 'secret premise' });
    const s = await serverFor(sql, ORG);
    try {
      await s.post(await s.tok('agent:a', ['canon:propose', 'memory:read']), '/api/canon/propose', { memory_id: b, falsification_condition: 'x', confidential: true });
    } finally { await s.stop(); }
    const rid = `ur_${ulid()}`;
    await sql`INSERT INTO urgent_reports (id, org_id, reason, reporters, suspects, state, created_at, updated_at)
              VALUES (${rid}, ${ORG}, 'r', ${['agent:a']}, ${['agent:s']}, 'reported', ${now()}, ${now()})`;
    await insertMeeting(sql, { org_id: ORG, topic: 'urgent: about agent:s', closed_at: now(), urgent_report_id: rid });
    const all = await getChangelogWindow(sql, { org_id: ORG, since: t0 });
    expect(all.window.total).toBe(2);
    expect(all.items.find(i => i.kind === 'canon_proposed')?.meta.confidential).toBe(true);
    const uncleared = await getChangelogWindow(sql, { org_id: ORG, since: t0, confidential: false, viewer: 'agent:a' });
    expect(kindsOf(uncleared.items)).toEqual(['meeting_decided']);
    expect(uncleared.window.total).toBe(1);
    const suspect = await getChangelogWindow(sql, { org_id: ORG, since: t0, viewer: 'agent:s' });
    expect(kindsOf(suspect.items)).toEqual(['canon_proposed']);
    expect(suspect.window.total).toBe(1);
  });
});

describe('Objective · KR lifecycle — rows left by the REST routes', () => {
  test('objective set · status · endorse · KR outcome · retire appear (it used to be text OKR only)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc5';
    await seedOrg(sql, ORG, ['agent:auth']);
    const t0 = now() - 1;
    const s = await serverFor(sql, ORG);
    let o2 = '';
    let kr = '';
    try {
      const AU = await s.tok('agent:auth', ['okr:write', 'memory:read']);
      await s.post(AU, '/api/objectives', { objective_ref: 'O1', title: 'Grow the pilot base' });
      await s.post(AU, '/api/objectives/status', { objective_ref: 'O1', status: 'closed' });
      o2 = String((await s.post(AU, '/api/objectives', { objective_ref: 'O2', title: 'Ship the second release', status: 'proposed' }))['id']);
      await s.post(AU, '/api/org-nodes/endorse', { objective_id: o2 });
      kr = await defineKR(sql, { org_id: ORG, objective_ref: 'O2', description: 'reach ten pilot teams' });
      await s.post(AU, `/api/planning/krs/${kr}/outcome`, { outcome: 'satisfied', note: 'ten teams confirmed' });
      await s.post(AU, `/api/planning/krs/${kr}/retire`, { reason: 'done' });
    } finally { await s.stop(); }

    const page = await getChangelogWindow(sql, { org_id: ORG, since: t0 });
    expect(page.unrecognized_events).toEqual([]);
    const okr = page.items.filter(i => i.kind === 'objective_changed' || i.kind === 'kr_changed')
      .map(i => [i.kind, i.meta.change, i.title, i.meta.status ?? i.meta.outcome ?? null]);
    expect(okr).toEqual([
      ['objective_changed', 'set', 'Grow the pilot base', null],
      ['objective_changed', 'status', 'Grow the pilot base', 'closed'],
      ['objective_changed', 'set', 'Ship the second release', null],
      ['objective_changed', 'endorsed', 'Ship the second release', null],
      ['kr_changed', 'decided', 'reach ten pilot teams', 'satisfied'],
      ['kr_changed', 'retired', 'reach ten pilot teams', null],
    ]);
    expect(page.items.find(i => i.meta.change === 'endorsed')!.target_id).toBe(o2);
    expect(page.items.find(i => i.kind === 'kr_changed')!.target_id).toBe(kr);
    const text = formatChangelogAsNarrative(t0, page.items);
    expect(text).toContain('Objective O1 "Grow the pilot base" status → closed');
    expect(text).toContain('Objective O2 "Ship the second release" endorsed');
    expect(text).toContain('KR "reach ten pilot teams" (O2) outcome decided');
    expect(text).toContain('KR "reach ten pilot teams" (O2) retired');
    expect((await getChangelogWindow(sql, { org_id: 'org:woc5-other', since: t0 })).items).toEqual([]);
  });

  test('even in an all-organization query (no org — admin) the Objective title is the one of the organization of that row — the same ref (O1) exists in each organization', async () => {
    const sql = await openTestDb();
    const A = 'org:woc10-a', B = 'org:woc10-b';
    await seedOrg(sql, A, ['agent:auth']);
    await seedOrg(sql, B, ['agent:auth']);
    const t0 = now() - 1;
    const s = await serverFor(sql, A);
    try {
      const TA = await s.tok('agent:auth', ['okr:write', 'memory:read']);
      const TB = await s.tok('agent:auth', ['okr:write', 'memory:read'], B);
      await s.post(TA, '/api/objectives', { objective_ref: 'O1', title: 'Title in A' });
      await s.post(TB, '/api/objectives', { objective_ref: 'O1', title: 'Title in B' });
      await s.post(TA, '/api/objectives/status', { objective_ref: 'O1', status: 'closed' });   // the status route audits by ref
      await s.post(TB, '/api/objectives/status', { objective_ref: 'O1', status: 'closed' });
    } finally { await s.stop(); }
    const all = await getChangelogWindow(sql, { since: t0 });
    const byActorOrg = all.items.filter(i => i.meta.change === 'status').map(i => i.title).sort();
    expect(byActorOrg).toEqual(['Title in A', 'Title in B']);
    expect((await getChangelogWindow(sql, { org_id: B, since: t0 })).items.filter(i => i.meta.change === 'status').map(i => i.title)).toEqual(['Title in B']);
  });

  test('friction signals landing on a KR · Objective (rows the friction sweep really wrote) are not reported as "unreadable records"', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc11';
    await seedOrg(sql, ORG, ['agent:auth']);
    const t0 = now() - 1;
    const kr = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'reach ten pilot teams' });
    await sql`UPDATE key_results SET review_status = 'proposed', updated_at = ${now() - 3 * 86_400_000} WHERE id = ${kr}`;   // three days without a decision — decision_starved
    const swept = await sweepDerivedFriction(sql, ORG, {});
    expect(swept.emitted).toBeGreaterThanOrEqual(1);
    // a kr-target FRICTION_DERIVED row was really created (confirms this test passes through that path)
    const [row] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM audit_log WHERE op = 'FRICTION_DERIVED' AND target_kind = 'kr' AND target_id = ${kr}`;
    expect(row!.n).toBe(1);
    const page = await getChangelogWindow(sql, { org_id: ORG, since: t0 });
    expect(page.unrecognized_events).toEqual([]);
    expect(page.items.some(i => i.source_id && i.meta.event === 'op:FRICTION_DERIVED')).toBe(false);
    expect(formatChangelogPage(page)).not.toContain('could not be read');
  });
});

describe('window — keep the newest · number left out · cursor · boundary', () => {
  test('when over the cap, the newest limit rows (chronological) + total · omitted · earlier_before — following on yields everything with no overlap (same ts included)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc6';
    await seedOrg(sql, ORG, ['agent:chair']);
    const base = now() - 100_000;
    const ids: string[] = [];
    // 10 rows — four of them with the same closed_at (so the boundary falls in the middle of a group)
    const times = [1, 2, 3, 4, 4, 4, 4, 5, 6, 7].map(d => base + d * 10);
    for (const [i, t] of times.entries()) ids.push(await insertMeeting(sql, { org_id: ORG, topic: `m${i}`, closed_at: t, id: `mtg_woc6_${String(i).padStart(2, '0')}` }));
    const until = base + 1000;
    const p1 = await getChangelogWindow(sql, { org_id: ORG, since: base, until, limit: 4 });
    expect(p1.items.map(i => i.target_id)).toEqual(ids.slice(6));
    expect(p1.window).toMatchObject({ shown: 4, total: 10, omitted: 6, more: true, limit: 4 });
    expect(p1.next_since).toBe(until);
    expect(p1.until).toBe(until);
    expect(p1.earlier_before).toBe(`${p1.items[0]!.ts}:${p1.items[0]!.source_id}`);
    expect(changelogNote(p1)).toContain('showing 4 of 10 governance changes');
    expect(changelogNote(p1)).toContain(`"before": "${p1.earlier_before}"`);
    const seen = [...p1.items.map(i => i.target_id)];
    let cur = p1;
    while (cur.earlier_before) {
      cur = await getChangelogWindow(sql, { org_id: ORG, since: base, until, limit: 4, before: cur.earlier_before });
      seen.unshift(...cur.items.map(i => i.target_id));
    }
    expect(seen).toEqual(ids);
    expect(new Set(seen).size).toBe(10);
    const text = formatChangelogAsNarrative(base, p1.items, { window: p1.window, earlierBefore: p1.earlier_before });
    expect(text.split('\n')[1]).toContain('showing 4 of 10 governance changes (oldest first; when cut, the newest are kept) — 6 not shown');
  });

  test('since is exclusive · until is inclusive — using the received next_since as the next since gives no overlap', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc7';
    await seedOrg(sql, ORG, ['agent:chair']);
    const base = now() - 50_000;
    const a = await insertMeeting(sql, { org_id: ORG, topic: 'at since', closed_at: base });
    const b = await insertMeeting(sql, { org_id: ORG, topic: 'at until', closed_at: base + 100 });
    const c = await insertMeeting(sql, { org_id: ORG, topic: 'after', closed_at: base + 200 });
    const p1 = await getChangelogWindow(sql, { org_id: ORG, since: base, until: base + 100 });
    expect(p1.items.map(i => i.target_id)).toEqual([b]);
    expect(p1.items.map(i => i.target_id)).not.toContain(a);
    const p2 = await getChangelogWindow(sql, { org_id: ORG, since: p1.next_since, until: base + 300 });
    expect(p2.items.map(i => i.target_id)).toEqual([c]);
  });

  test('limit is clamped to 1..500 and the clamped value goes into window.limit — 0 · NaN is not read as "no change"', async () => {
    expect(changelogLimit(undefined)).toBe(CHANGELOG_DEFAULT_LIMIT);
    expect(changelogLimit(Number('abc'))).toBe(CHANGELOG_DEFAULT_LIMIT);
    expect(changelogLimit(0)).toBe(1);
    expect(changelogLimit(-3)).toBe(1);
    expect(changelogLimit(9999)).toBe(CHANGELOG_MAX_LIMIT);
    expect(changelogLimit(7.9)).toBe(7);
    const sql = await openTestDb();
    const ORG = 'org:woc8';
    await seedOrg(sql, ORG, ['agent:chair']);
    const base = now() - 10_000;
    await insertMeeting(sql, { org_id: ORG, topic: 'one', closed_at: base + 1 });
    await insertMeeting(sql, { org_id: ORG, topic: 'two', closed_at: base + 2 });
    const zero = await getChangelogWindow(sql, { org_id: ORG, since: base, limit: 0 });
    expect(zero.items.map(i => i.title)).toEqual(['two']);
    expect(zero.window).toMatchObject({ shown: 1, total: 2, omitted: 1, more: true, limit: 1 });
    const nan = await getChangelogWindow(sql, { org_id: ORG, since: base, limit: Number('abc') });
    expect(nan.window).toMatchObject({ shown: 2, total: 2, more: false, limit: CHANGELOG_DEFAULT_LIMIT });
    await expect(getChangelogWindow(sql, { org_id: ORG, since: base, before: 'garbage' })).rejects.toThrow(/earlier_before/);
  });

  test('the description of an empty window · a window that showed everything is the old sentence unchanged', async () => {
    const sql = await openTestDb();
    const page = await getChangelogWindow(sql, { org_id: `org:woc9-${ulid()}`, since: Date.parse('2026-05-15T00:00:00Z') });
    expect(page.items).toEqual([]);
    expect(page.window).toMatchObject({ shown: 0, total: 0, omitted: 0, more: false });
    expect(formatChangelogAsNarrative(Date.parse('2026-05-15T00:00:00Z'), page.items, { window: page.window })).toBe('Since 2026-05-15: no governance changes.');
    expect(changelogNote(page)).toBe('0 governance changes (all shown · oldest first; when cut, the newest are kept)');
  });

  test('one shape produced by REST · MCP (changelogResponse) — old fields as before + window · cursor · a note line · until is the value the query used · the description is the single formatChangelogPage', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woc12';
    await seedOrg(sql, ORG, ['agent:chair']);
    const base = now() - 10_000;
    for (let i = 1; i <= 3; i++) await insertMeeting(sql, { org_id: ORG, topic: `m${i}`, closed_at: base + i });
    const page = await getChangelogWindow(sql, { org_id: ORG, since: base, limit: 2 });
    const res = changelogResponse(page);
    expect(Object.keys(res).sort()).toEqual(['earlier_before', 'items', 'next_since', 'note', 'since', 'unrecognized_events', 'until', 'window']);
    expect(res).toMatchObject({ since: base, until: page.until, next_since: page.until, earlier_before: page.earlier_before, items: page.items, window: page.window });
    expect(res.note).toBe(changelogNote(page));
    expect(res.note).toContain('showing 2 of 3 governance changes');
    expect(JSON.parse(JSON.stringify(res)).note).toBe(res.note);
    const narrative = formatChangelogPage(page, { sinceLabel: 'your last sync' });
    expect(narrative).toBe(formatChangelogAsNarrative(base, page.items, { sinceLabel: 'your last sync', window: page.window, earlierBefore: page.earlier_before, unrecognized: page.unrecognized_events }));
    expect(narrative.split('\n')[1]).toContain('— 1 not shown; read the earlier ones with org.changes_since');
  });
});
