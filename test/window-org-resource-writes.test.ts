import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { recordResourceWrites, listOrgResourceWrites, listOrgResourceWritesWindow, resourceWritesResponse, resourceWritesNote, producedByOrg, RESOURCE_WRITES_DEFAULT_LIMIT } from '../src/resource-writes.ts';
import { defineKR, claimKROutcome } from '../src/okr.ts';

afterAll(async () => { await closeTestDb(); });

describe('window of write records', () => {
  test('newest first · total · omitted · next_before — following on yields everything with no overlap (including a group left by one call with the same written_at)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wor1';
    const t0 = now() - 100_000;
    // one adapter call = four rows with the same t
    await recordResourceWrites(sql, { agent_id: 'agent:a', org_id: ORG, entries: ['r1', 'r2', 'r3', 'r4'].map(r => ({ resource_id: `x:doc:${r}`, kind: 'create' as const })), site: 'x.batch', t: t0 });
    for (const [i, r] of ['r5', 'r6', 'r7'].entries()) await recordResourceWrites(sql, { agent_id: 'agent:b', org_id: ORG, entries: [{ resource_id: `x:doc:${r}`, kind: 'append' }], site: 'x.append', t: t0 + 10 + i });
    await recordResourceWrites(sql, { agent_id: 'agent:z', org_id: 'org:wor1-other', entries: [{ resource_id: 'x:doc:theirs', kind: 'create' }], t: t0 + 50 });

    const p1 = await listOrgResourceWritesWindow(sql, { org_id: ORG, limit: 3 });
    expect(p1.writes.map(w => w.resource_id)).toEqual(['x:doc:r7', 'x:doc:r6', 'x:doc:r5']);
    expect(p1.window).toMatchObject({ shown: 3, total: 7, omitted: 4, more: true, limit: 3, order: 'newest first' });
    const seen = p1.writes.map(w => w.resource_id);
    let cur = p1;
    while (cur.next_before) {
      cur = await listOrgResourceWritesWindow(sql, { org_id: ORG, limit: 3, before: cur.next_before });
      seen.push(...cur.writes.map(w => w.resource_id));
    }
    expect(seen.length).toBe(7);
    expect(new Set(seen).size).toBe(7);
    expect(seen).not.toContain('x:doc:theirs');
    const again = await listOrgResourceWritesWindow(sql, { org_id: ORG, limit: 5 });
    const again2 = await listOrgResourceWritesWindow(sql, { org_id: ORG, limit: 5 });
    expect(again.writes.map(w => w.resource_id)).toEqual(again2.writes.map(w => w.resource_id));
    expect((await listOrgResourceWrites(sql, { org_id: ORG, limit: 3 })).map(w => w.resource_id)).toEqual(['x:doc:r7', 'x:doc:r6', 'x:doc:r5']);
    expect(Object.keys((await listOrgResourceWrites(sql, { org_id: ORG, limit: 1 }))[0]!).sort()).toEqual(['agent_id', 'kind', 'resource_id', 'site', 'written_at']);
    expect((await listOrgResourceWritesWindow(sql, { org_id: ORG, agent_id: 'agent:b' })).window).toMatchObject({ shown: 3, total: 3, more: false });
    expect((await listOrgResourceWritesWindow(sql, { org_id: ORG, limit: Number('abc') })).window.limit).toBe(RESOURCE_WRITES_DEFAULT_LIMIT);
    expect((await listOrgResourceWritesWindow(sql, { org_id: ORG, limit: 2, count: false })).window).toMatchObject({ shown: 2, total: null, more: true });
    await expect(listOrgResourceWritesWindow(sql, { org_id: ORG, before: 'bad' })).rejects.toThrow(/next_before/);
  });

  test('one shape of the surface (resourceWritesResponse) — writes as they are + window · cursor · when truncated, "not here does not mean never written"', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wor1b';
    const t0 = now() - 100_000;
    for (const [i, r] of ['a', 'b', 'c'].entries()) await recordResourceWrites(sql, { agent_id: 'agent:a', org_id: ORG, entries: [{ resource_id: `x:doc:${r}`, kind: 'create' }], t: t0 + i });
    const cut = await listOrgResourceWritesWindow(sql, { org_id: ORG, limit: 2 });
    const res = resourceWritesResponse(cut);
    expect(Object.keys(res).sort()).toEqual(['next_before', 'note', 'window', 'writes']);
    expect(res.writes).toEqual(cut.writes);
    expect(res.note).toBe(`showing 2 of 3 writes (newest first) — 1 not shown; a resource missing from this page may still have been written — pass resource_id to check one resource or pass before "${cut.next_before}" for older writes`);
    expect(resourceWritesNote(cut, { resource_id: 'x:doc:c' })).not.toContain('pass resource_id');
    const whole = await listOrgResourceWritesWindow(sql, { org_id: ORG });
    expect(resourceWritesNote(whole)).toBe('3 writes (all shown · newest first)');
  });
});

describe('producedByOrg — reference normalization', () => {
  const DOC_ID = 'Ab3dEf9GhIjKlMnOpQ';
  const RID = `google:document:${DOC_ID}`;
  async function setup(sql: DB, ORG: string): Promise<void> {
    await recordResourceWrites(sql, { agent_id: 'agent:writer', org_id: ORG, entries: [{ resource_id: RID, kind: 'create' }], site: 'drive.create_doc' });
    await recordResourceWrites(sql, { agent_id: 'agent:other-org', org_id: 'org:wor-elsewhere', entries: [{ resource_id: 'google:document:ElsewhereDoc123', kind: 'create' }] });
  }

  test('the same document is found even when given as a URL · a bare id · another namespace (it used to match byte for byte only) · the matching method is returned', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wor2';
    await setup(sql, ORG);
    expect(await producedByOrg(sql, RID, { org_id: ORG })).toEqual({ produced: true, by: ['agent:writer'], match: 'exact', matched: [RID] });
    for (const ref of [`https://docs.google.com/document/d/${DOC_ID}/edit`, `https://docs.google.com/document/d/${DOC_ID}/edit?usp=sharing`, DOC_ID, `drive:document:${DOC_ID}`, `document:${DOC_ID}`, `  ${RID}  `]) {
      const r = await producedByOrg(sql, ref, { org_id: ORG });
      expect(r.produced, ref).toBe(true);
      expect(r.by, ref).toEqual(['agent:writer']);
      expect(r.matched, ref).toEqual([RID]);
    }
    expect((await producedByOrg(sql, DOC_ID, { org_id: ORG })).match).toBe('key');
  });

  test('absence is still "unknown" — no record (none) and an unreadable reference (unparsed) are told apart · a substring · a short URL fragment · another org does not match', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wor3';
    await setup(sql, ORG);
    expect(await producedByOrg(sql, 'https://vendor.example/quarterly-report', { org_id: ORG })).toEqual({ produced: false, by: [], match: 'none', matched: [] });
    expect((await producedByOrg(sql, 'the quarterly board deck', { org_id: ORG })).match).toBe('unparsed');
    expect((await producedByOrg(sql, 'https://ext.example/x', { org_id: ORG })).match).toBe('unparsed');
    expect((await producedByOrg(sql, '', { org_id: ORG })).match).toBe('unparsed');
    expect((await producedByOrg(sql, DOC_ID.slice(0, 8), { org_id: ORG })).produced).toBe(false);
    expect((await producedByOrg(sql, 'https://docs.google.com/document/d/ElsewhereDoc123/edit', { org_id: ORG })).produced).toBe(false);
    expect((await producedByOrg(sql, 'https://docs.google.com/document/d/ElsewhereDoc123/edit', { org_id: 'org:wor-elsewhere' })).produced).toBe(true);
  });

  test('KR result claim — citing the URL of a document the organization made as external evidence is demoted to self_report', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wor4';
    await setup(sql, ORG);
    const kr = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'publish the field guide' });
    const r = await claimKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', evidence_kind: 'external_evidence',
      evidence_ref: `https://docs.google.com/document/d/${DOC_ID}/edit`, note: 'the guide is out', actor: 'agent:b1' });
    expect(r).toMatchObject({ evidence_kind: 'self_report', demoted: true });
    const outside = await claimKROutcome(sql, { org_id: ORG, kr_id: kr, outcome: 'satisfied', evidence_kind: 'external_evidence',
      evidence_ref: 'https://vendor.example/quarterly-report', note: 'vendor report', actor: 'agent:b1' });
    expect(outside).toMatchObject({ evidence_kind: 'external_evidence', demoted: false });
  });
});
