// Entry is as candidate; operational only by explicit promotion from a resident other than the proposer — the exposure ledger records events only and computes no score (policy separation).

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { promoteToCanon, ratifyCanon, promoteToOperational, getCanonBeliefs } from '../src/org.ts';
import { openChallenge, resolveChallenge } from '../src/challenge.ts';
import { listCanonExposure, summarizeCanonExposure, recordCanonExposure, canonReadiness } from '../src/canon-exposure.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('canon lifecycle — authority_level', () => {
  test('entry is as candidate; operational only by human promotion (no automatic promotion)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-auth';
    await seedOrg(sql, ORG, ['a']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'refund policy' });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'refunds within 30 days' });
    expect(await promoteToCanon(sql, b, 'agent:a')).toBe(true);
    expect((await getCanonBeliefs(sql, ORG))[0]!.authority_level).toBe('candidate');
    expect(await promoteToOperational(sql, b, 'agent:a')).toBe(false);
    expect(await promoteToOperational(sql, b, 'agent:b')).toBe(true);
    expect((await getCanonBeliefs(sql, ORG))[0]!.authority_level).toBe('operational');
  });

  test('ratify (pending→active) also lands as candidate', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-ratify';
    await seedOrg(sql, ORG, ['a']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'policy' });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'X' });
    await promoteToCanon(sql, b, 'agent:a', { pending: true });
    expect((await getCanonBeliefs(sql, ORG)).length).toBe(0);
    expect(await ratifyCanon(sql, b, 'agent:a')).toBe(true);
    expect((await getCanonBeliefs(sql, ORG))[0]!.authority_level).toBe('candidate');
  });
});

describe('canon lifecycle — Exposure Ledger (events only, no credit)', () => {
  test('challenge open/upheld are recorded as exposure events', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-ledger';
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'r']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'market' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'market grows', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'market shrinks one' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:c', topic: 'market flat two' });
    expect((await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG })).ok).toBe(true);
    expect((await resolveChallenge(sql, { canon_id: canon, resolution: 'upheld', actor: 'agent:r', org_id: ORG })).executed).toBe(true);

    const events = await listCanonExposure(sql, { canon_id: canon, org_id: ORG });
    const kinds = events.map(e => e.event);
    console.log(`[FINDING canon-lifecycle] exposure events=${JSON.stringify(kinds)}`);
    expect(kinds).toContain('CHALLENGE_OPENED');
    expect(kinds).toContain('CHALLENGE_UPHELD');
    const sum = await summarizeCanonExposure(sql, { canon_id: canon, org_id: ORG });
    expect(sum.CHALLENGE_OPENED).toBe(1);
    expect(sum.CHALLENGE_UPHELD).toBe(1);
  });

  test('the ledger is an append-only fact — the same event can be recorded repeatedly (not idempotent)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-append';
    const canon = 'belief:x';
    await recordCanonExposure(sql, { org_id: ORG, canon_id: canon, event: 'USED_BY_DECISION', source: 'agent:a' });
    await recordCanonExposure(sql, { org_id: ORG, canon_id: canon, event: 'USED_BY_DECISION', source: 'agent:b' });
    const sum = await summarizeCanonExposure(sql, { canon_id: canon, org_id: ORG });
    expect(sum.USED_BY_DECISION).toBe(2);
  });

  test('readiness = structural grounds for judgement (passive AND active); advisory, not enforced', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-ready';
    const canon = 'belief:r';
    let r = await canonReadiness(sql, { canon_id: canon, org_id: ORG });
    expect(r.has_passive_exposure).toBe(false);
    expect(r.suggested_ready).toBe(false);
    expect(r.guidance).toContain('passive 0');
    await recordCanonExposure(sql, { org_id: ORG, canon_id: canon, event: 'USED_BY_DECISION', source: 'a' });
    r = await canonReadiness(sql, { canon_id: canon, org_id: ORG });
    expect(r.has_passive_exposure).toBe(true);
    expect(r.has_been_tested).toBe(false);
    expect(r.suggested_ready).toBe(false);
    await recordCanonExposure(sql, { org_id: ORG, canon_id: canon, event: 'CHALLENGE_OPENED', source: 'x' });
    await recordCanonExposure(sql, { org_id: ORG, canon_id: canon, event: 'CHALLENGE_UPHELD', source: 'x' });
    r = await canonReadiness(sql, { canon_id: canon, org_id: ORG });
    expect(r.survived_testing).toBe(true);
    expect(r.suggested_ready).toBe(true);
    console.log(`[FINDING readiness] ${r.guidance}`);
  });
});

describe('canon lifecycle — tiered challenge cost (easy for candidate, strong for operational)', () => {
  const setTier = async (sql: any, id: string, tier: { authority_level?: string; stakes?: string; volatility?: string }) =>
    sql`UPDATE memories SET meta_json = coalesce(meta_json,'{}'::jsonb) || ${sql.json(tier)} WHERE id = ${id}`;

  test('candidate critical: one independent refutation opens a challenge and a single reviewer revokes it (burden 1, quorum 1)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-cand';
    await seedOrg(sql, ORG, ['a', 'b', 'r']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'provisional claim' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'candidate critical claim', canon: true });
    await setTier(sql, canon, { authority_level: 'candidate', stakes: 'critical', volatility: 'steady' });   // with operational it would be burden 4, quorum 3
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'one dissent against candidate' });
    const oc = await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG });
    console.log(`[FINDING candidate-cheap] open.ok=${oc.ok} corroboration=${oc.warrant_weighted_corroboration}`);
    expect(oc.ok).toBe(true);
    const rc = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:solo', org_id: ORG });
    expect(rc.executed).toBe(true);
    expect(rc.required).toBe(1);
  });

  test('operational critical: still burden 4 + quorum 3 (the strong defence stays)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-oper';
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'r']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'load-bearing claim' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'operational critical claim', canon: true });
    await setTier(sql, canon, { authority_level: 'operational', stakes: 'critical', volatility: 'steady' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'dissent one operational' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:c', topic: 'dissent two operational' });
    const oc = await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG });
    console.log(`[FINDING operational-strong] open.ok=${oc.ok} required=${oc.required} (would have opened if it were a candidate)`);
    expect(oc.ok).toBe(false);
    expect(oc.required).toBe(4);
  });
});

describe('canon lifecycle — REST (human promotion gate + exposure query)', () => {
  test('POST /api/canon/operational (canon:ratify) + GET /api/canon/exposure', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cl-rest';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    await seedOrg(sql, ORG, ['a']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'policy' });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'candidate belief' });
    await promoteToCanon(sql, b, 'agent:a');
    await recordCanonExposure(sql, { org_id: ORG, canon_id: b, event: 'USED_BY_DECISION', source: 'agent:a' });

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const reader = await mk(['memory:read']);
    const ratifier = await mk(['canon:ratify', 'memory:read']);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    try {
      const exp = await (await fetch(`${base}/api/canon/exposure?canon_id=${b}`, { headers: H(reader) })).json() as any;
      expect(exp.exposure.USED_BY_DECISION).toBe(1);
      expect((await fetch(`${base}/api/canon/operational`, { method: 'POST', headers: H(reader), body: JSON.stringify({ memory_id: b }) })).status).toBe(403);
      expect((await fetch(`${base}/api/canon/operational`, { method: 'POST', headers: H(ratifier), body: JSON.stringify({ memory_id: b }) })).status).toBe(200);
      expect((await getCanonBeliefs(sql, ORG))[0]!.authority_level).toBe('operational');
    } finally {
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
