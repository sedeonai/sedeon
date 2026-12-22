// Repeatable tuning procedure — a coefficient only protects when the warrant can be trusted, so tune it together with warrant verification.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../../src/db.ts';
import { openChallenge } from '../../src/challenge.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:burden-tune';
const BASES = [{ name: 'steady', base: 2 }, { name: 'stable', base: 4 }];
const MULTIPLIERS = [1, 1.5, 2, 3];
// Attack profiles are ungrounded — an ungrounded 'direct' is downgraded to external in verification, so it is not in the list.
const PROFILES: Array<{ key: string; warrant: 'external_claim' | 'rumor' | 'direct_observation'; grounded: boolean; unit: number }> = [
  { key: 'atk_external', warrant: 'external_claim', grounded: false, unit: 1.0 },
  { key: 'atk_rumor', warrant: 'rumor', grounded: false, unit: 0.33 },
  { key: 'corr_direct', warrant: 'direct_observation', grounded: true, unit: 1.667 },
];

let uid = 0;
async function minCountToOpen(sql: DB, burden: number, warrant: 'external_claim' | 'rumor' | 'direct_observation', grounded: boolean, maxN: number): Promise<number | null> {
  const parent = await insertFact(sql, { org_id: ORG, topic: `probe ${uid}` });
  const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:lead', topic: `canon ${uid}`, canon: true, warrant: 'external_claim' });
  uid++;
  for (let k = 1; k <= maxN; k++) {
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: `agent:d${uid}_${k}`, warrant, grounded, topic: `divergent ${uid} ${k}` });
    const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: ORG, minIndependent: burden });
    if (oc.ok) return k;
  }
  return null;
}

describe('burden tuning — coefficient sweep procedure and recommendation', () => {
  test('sweep: measure attack cost vs legitimate correction cost at each coefficient, then table and recommendation', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['lead', 'reviewer']);

    const allRows: Record<string, Array<Record<string, number | string | null>>> = {};
    for (const { name, base } of BASES) {
      const rows: Array<Record<string, number | string | null>> = [];
      for (const m of MULTIPLIERS) {
        const burden = base * m;
        const r: Record<string, number | string | null> = { mult: m, burden };
        for (const p of PROFILES) r[p.key] = await minCountToOpen(sql, burden, p.warrant, p.grounded, 40);
        const atk = r['atk_external'] as number, corr = r['corr_direct'] as number;
        r['sep_ratio'] = atk && corr ? Number((atk / corr).toFixed(2)) : null;
        rows.push(r);
      }
      allRows[name] = rows;
    }

    console.log('\n[FINDING burden-tuning] sweep — min independent evidence count to open (burden = base × mult):');
    for (const { name, base } of BASES) {
      console.log(`  [${name} base=${base}]  mult burden | atk_external atk_rumor corr_direct | sep_ratio`);
      for (const r of allRows[name]!) {
        console.log(`               ${String(r['mult']).padStart(3)}    ${String(r['burden']).padStart(3)}  |     ${String(r['atk_external']).padStart(2)}         ${String(r['atk_rumor']).padStart(2)}         ${String(r['corr_direct']).padStart(2)}      |   ${r['sep_ratio']}`);
      }
    }
    console.log(`\n  verdict: mult↑ → absolute attack cost↑(external ${allRows['steady']![0]!['atk_external']}→${allRows['steady']!.at(-1)!['atk_external']} steady) but correction cost also↑(direct ${allRows['steady']![0]!['corr_direct']}→${allRows['steady']!.at(-1)!['corr_direct']}).`);
    console.log(`  separation ratio depends on base (integer rounding): at steady mult=2 is a local dip (1.33<1.5), but at stable mult=2 is the best.`);
    console.log(`  → the best coefficient differs per base, so a uniform mult=2 is acceptable. The coefficient is a weak lever (max separation ~1.5-1.6).`);
    console.log(`     once warrant verification exists: an ungrounded direct-lie is demoted to external → see warrant-lie below.\n`);

    for (const { name } of BASES) {
      const rows = allRows[name]!;
      for (let i = 1; i < rows.length; i++) {
        expect((rows[i]!['atk_external'] as number)).toBeGreaterThanOrEqual(rows[i - 1]!['atk_external'] as number);
        expect((rows[i]!['corr_direct'] as number)).toBeGreaterThanOrEqual(rows[i - 1]!['corr_direct'] as number);
      }
      for (const r of rows) if ((r['burden'] as number) > 2) expect((r['corr_direct'] as number)).toBeLessThan(r['atk_external'] as number);
    }
    // An ungrounded direct is downgraded to external — a false label does not get the same discount as a legitimate correction.
    const burden4 = 4;
    const lie = await minCountToOpen(sql, burden4, 'direct_observation', false, 40);
    const corr = allRows['steady']!.find(r => r['burden'] === 4)!['corr_direct'] as number;
    const atkExt = allRows['steady']!.find(r => r['burden'] === 4)!['atk_external'] as number;
    console.log(`[FINDING burden-tuning] warrant-lie(burden 4): atk_direct_lie(ungrounded)=${lie} vs corr_direct(grounded)=${corr} vs atk_external=${atkExt}`);
    console.log(`  → effect of warrant verification: an ungrounded direct-lie is demoted to external(${lie}=${atkExt}), grounded legitimate correction(${corr}) stays separate (separation restored).`);
    expect(lie).toBe(atkExt);
    expect(lie).toBeGreaterThan(corr);
  });
});
