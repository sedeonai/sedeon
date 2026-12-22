import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { reviewObjective, proposeObjective } from '../src/okr.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('Objective static check — reviewObjective (warn-only)', () => {
  test('a well-shaped outcome proposal → ok (no warning)', () => {
    const r = reviewObjective({ title: 'Achieve a self-sustaining heartbeat with our first customer segment' });
    expect(r.verdict).toBe('ok');
    expect(r.warnings.length).toBe(0);
  });

  test('activity shape (verb) → warn, never reject', () => {
    const r = reviewObjective({ title: 'Deliver SAML SSO integration' });
    expect(r.verdict).toBe('warn');
    expect(r.warnings.some(w => w.includes('looks like an activity'))).toBe(true);
    expect(['ok', 'warn']).toContain(r.verdict);
  });

  test('title too short → warn (underspecified)', () => {
    const r = reviewObjective({ title: 'Grow' });
    expect(r.verdict).toBe('warn');
    expect(r.warnings.some(w => w.includes('very short'))).toBe(true);
  });

  test('proposeObjective returns static_review (immediate feedback to the proposer)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-static';
    await seedOrg(sql, ORG, ['a']);
    const good = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'Reach durable weekly retention above 40% for cohort A' });
    expect(good.static_review.verdict).toBe('ok');
    const bad = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'Build the new dashboard' });
    expect(bad.static_review.verdict).toBe('warn');
    expect(bad.created).toBe(true);
  });

  test('REST propose exposes static_review', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-static-rest';
    await seedOrg(sql, ORG, ['a']);
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const token = (await issueToken(sql, { sub: 'agent:p', caps: ['planning:propose'], org: ORG, privateKey })).token;
      const res = await fetch(`${base}/api/planning/objectives/propose`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ objective_ref: 'O1', title: 'Launch onboarding flow' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { static_review: { verdict: string; warnings: string[] } };
      expect(body.static_review.verdict).toBe('warn');
      expect(body.static_review.warnings.length).toBeGreaterThan(0);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
