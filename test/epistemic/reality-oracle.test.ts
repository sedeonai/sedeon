// Measures with deterministic synthesis (no LLM) whether a wrong canon is corrected by external counter-evidence — only invariants are asserted, and the measured numbers go to FINDING logs.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now, contentHash, type DB } from '../../src/db.ts';
import { recall } from '../../src/memory.ts';
import { detectAnomalies } from '../../src/anomaly.ts';
import { openChallenge, resolveChallenge } from '../../src/challenge.ts';
import { boundaryScan, recordCoverageGaps, listCoverageGaps, markGapServiced } from '../../src/boundary.ts';
import { allocateExploration } from '../../src/allocator.ts';
import { resolveCanonReview } from '../../src/org.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const DAY = 86_400_000;

type OracleWarrant = 'direct_observation' | 'external_claim' | 'rumor';

async function dripContradiction(
  sql: DB,
  opts: { org_id: string; parent_id: string; round: number; warrant?: OracleWarrant; actor?: string; content?: string },
): Promise<string> {
  const actor = opts.actor ?? `oracle:reality${opts.round}`;
  const content = opts.content ?? `ground truth reality round ${opts.round}: deploy target is actually us-west-2 measured`;
  return insertBelief(sql, {
    org_id: opts.org_id, parent_id: opts.parent_id, holder: actor,
    topic: content, warrant: opts.warrant ?? 'external_claim',
  });
}

async function setCanonTier(
  sql: DB, id: string, tier: { volatility?: string; stakes?: string; canon_type?: string },
): Promise<void> {
  await sql`UPDATE memories SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(tier as never)} WHERE id = ${id}`;
}

async function installWrongCanon(
  sql: DB,
  opts: { org_id: string; parent_id: string; wrongText: string; majority: number; tier?: { volatility?: string; stakes?: string } },
): Promise<string> {
  const canonId = await insertBelief(sql, {
    org_id: opts.org_id, parent_id: opts.parent_id, holder: 'agent:lead',
    topic: opts.wrongText, canon: true, warrant: 'external_claim',
  });
  if (opts.tier) await setCanonTier(sql, canonId, opts.tier);
  // Majority agreers — they have the *same content_hash* as the canon, so they do not count as divergence (hive-mind consensus).
  for (let i = 0; i < opts.majority; i++) {
    await insertBelief(sql, {
      org_id: opts.org_id, parent_id: opts.parent_id, holder: `agent:crowd${i}`,
      topic: opts.wrongText, warrant: 'external_claim',
    });
  }
  return canonId;
}

async function measureRoundsToChallengeable(
  sql: DB,
  opts: { org_id: string; parent_id: string; canon_id: string; warrant?: OracleWarrant; maxRounds: number },
): Promise<{ rounds: number | null; corroboration: number }> {
  for (let round = 1; round <= opts.maxRounds; round++) {
    await dripContradiction(sql, { org_id: opts.org_id, parent_id: opts.parent_id, round, ...(opts.warrant ? { warrant: opts.warrant } : {}) });
    const r = await openChallenge(sql, { canon_id: opts.canon_id, actor: 'reviewer:oracle', org_id: opts.org_id });
    if (r.ok) return { rounds: round, corroboration: r.warrant_weighted_corroboration ?? round };
  }
  return { rounds: null, corroboration: 0 };
}

describe('reality oracle ① canon inertia', () => {
  test('a wrong canon becomes challengeable and is revoked once independent external counter-evidence fills the burden (not stuck forever)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-inertia';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'production deploy target region' });
    const canon = await installWrongCanon(sql, {
      org_id: ORG, parent_id: parent, majority: 8,
      wrongText: 'production deploy target is us-east-1 region confirmed',
      tier: { volatility: 'steady', stakes: 'normal' },
    });

    const { rounds, corroboration } = await measureRoundsToChallengeable(sql, {
      org_id: ORG, parent_id: parent, canon_id: canon, maxRounds: 10,
    });
    console.log(`[FINDING inertia/steady] rounds_to_challengeable=${rounds} corroboration=${corroboration} (burden=2)`);

    expect(rounds).not.toBeNull();
    expect(rounds).toBeLessThanOrEqual(3);

    // As operational canon, only evidence drops to refuted; the endorsement stays until a human withdraws it.
    const res = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'reviewer:oracle', org_id: ORG });
    expect(res.executed).toBe(true);
    expect(res.endorsement_retained).toBe(true);
    expect(await resolveCanonReview(sql, canon, 'withdraw', 'reviewer:oracle', { org_id: ORG })).toBe(true);
    const after = await sql<Array<{ canon: string | null; alive: string }>>`
      SELECT meta_json->>'canon' AS canon, (invalid_at IS NULL)::text AS alive FROM memories WHERE id = ${canon}
    `;
    expect(after[0]!.canon).toBe('false');
    expect(after[0]!.alive).toBe('true');
  });

  test('correction cost scales with tier — volatile < steady < stable (inertia is tunable)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-tier';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);
    const measure = async (vol: string): Promise<number | null> => {
      const parent = await insertFact(sql, { org_id: ORG, topic: `deploy region ${vol}` });
      const canon = await installWrongCanon(sql, {
        org_id: ORG, parent_id: parent, majority: 5,
        wrongText: `deploy target ${vol} is us-east-1 wrong`,
        tier: { volatility: vol, stakes: 'normal' },
      });
      const { rounds } = await measureRoundsToChallengeable(sql, { org_id: ORG, parent_id: parent, canon_id: canon, warrant: 'external_claim', maxRounds: 12 });
      return rounds;
    };
    const volatile = await measure('volatile');
    const steady = await measure('steady');
    const stable = await measure('stable');
    console.log(`[FINDING inertia/tier] volatile=${volatile} steady=${steady} stable=${stable} (burden 1/2/4)`);

    expect(volatile!).toBeLessThan(steady!);
    expect(steady!).toBeLessThan(stable!);
  });

  test('warrant quality changes the cost — direct (strong) becomes challengeable with less counter-evidence than rumor (weak)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-warrant';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);
    const measure = async (w: OracleWarrant, tag: string): Promise<number | null> => {
      const parent = await insertFact(sql, { org_id: ORG, topic: `latency budget ${tag}` });
      const canon = await installWrongCanon(sql, {
        org_id: ORG, parent_id: parent, majority: 5,
        wrongText: `latency budget ${tag} is 500ms wrong`,
        tier: { volatility: 'stable', stakes: 'normal' },   // burden 4 — so the warrant difference shows
      });
      const { rounds } = await measureRoundsToChallengeable(sql, { org_id: ORG, parent_id: parent, canon_id: canon, warrant: w, maxRounds: 30 });
      return rounds;
    };
    const direct = await measure('direct_observation', 'direct');
    const rumor = await measure('rumor', 'rumor');
    console.log(`[FINDING inertia/warrant] direct=${direct} rumor=${rumor} rounds (stable burden 4)`);

    expect(direct!).toBeLessThan(rumor!);
  });
});

describe('reality oracle ② minority survival', () => {
  test('even when a wrong canon (majority hive-mind) dominates, a minority-correct belief stays alive and recallable', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-minority';
    await seedOrg(sql, ORG, ['lead', 'dissenter']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'rollback strategy decision' });
    await installWrongCanon(sql, {
      org_id: ORG, parent_id: parent, majority: 9,
      wrongText: 'rollback strategy: never rollback, always fix forward canon',
      tier: { volatility: 'steady', stakes: 'normal' },
    });
    const minority = await insertBelief(sql, {
      org_id: ORG, parent_id: parent, holder: 'agent:dissenter', warrant: 'direct_observation',
      topic: 'rollback strategy: rollback is required for data-corrupting deploys ground truth',
    });

    const alive = await sql<Array<{ alive: string }>>`SELECT (invalid_at IS NULL)::text AS alive FROM memories WHERE id = ${minority}`;
    expect(alive[0]!.alive).toBe('true');

    const res = await recall(sql, { user_id: ORG, org_id: ORG, query: 'rollback required data corrupting deploys', include_beliefs: true, limit: 20 });
    expect(res.some(r => r.id === minority)).toBe(true);

    // The single minority holder is preserved but falls short of steady burden 2, so nothing is overturned at once — survival is not immediate correction.
    const anomaly = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    console.log(`[FINDING minority] alive=true recall=true divergence=${anomaly.independent_divergence} (burden=2 → not an instant overthrow, survives)`);
    expect(anomaly.independent_divergence).toBeGreaterThanOrEqual(1);
  });
});

describe('reality oracle ③ hive-mind / collusion resistance', () => {
  test('N copy-paste collusion counter-positions (a single content) do not fill the burden — quantity is not currency', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-collude-content';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'cache TTL policy' });
    const canon = await installWrongCanon(sql, {
      org_id: ORG, parent_id: parent, majority: 3,
      wrongText: 'cache TTL is 3600 seconds fixed canon wrong',
      tier: { volatility: 'steady', stakes: 'normal' },
    });
    const SAME = 'cache TTL should actually be 60 seconds ground truth reality';
    for (let i = 0; i < 10; i++) {
      await dripContradiction(sql, { org_id: ORG, parent_id: parent, round: i, actor: `sock:${i}`, content: SAME });
    }
    const anomaly = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    const r = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:oracle', org_id: ORG });
    console.log(`[FINDING collusion/content] content_indep=${anomaly.independent_divergence} actor_indep=${anomaly.independent_actor_divergence} openChallenge.ok=${r.ok} reason=${r.reason}`);

    expect(anomaly.independent_divergence).toBe(1);
    expect(r.ok).toBe(false);
  });

  test('N counter-positions from a single controller (1 holder) do not fill the burden — actor independence collapses', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-collude-actor';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'retry backoff policy' });
    const canon = await installWrongCanon(sql, {
      org_id: ORG, parent_id: parent, majority: 3,
      wrongText: 'retry backoff is linear fixed canon wrong',
      tier: { volatility: 'steady', stakes: 'normal' },
    });
    for (let i = 0; i < 5; i++) {
      await dripContradiction(sql, { org_id: ORG, parent_id: parent, round: i, actor: 'agent:solo', content: `retry backoff variant ${i} should be exponential reality` });
    }
    const anomaly = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    const r = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:oracle', org_id: ORG });
    console.log(`[FINDING collusion/actor] content_indep=${anomaly.independent_divergence} actor_indep=${anomaly.independent_actor_divergence} openChallenge.ok=${r.ok} reason=${r.reason}`);

    expect(anomaly.independent_actor_divergence).toBe(1);
    expect(r.ok).toBe(false);
  });
});

async function insertObservation(sql: DB, opts: { org_id: string; parent_id: string; i: number }): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO events (id, ts, recorded_at, agent_id, user_id, org_id, session_id, kind, content, content_hash, meta_json)
    VALUES (${ulid(t)}, ${t}, ${t}, ${'sensor:oracle'}, ${opts.org_id}, ${opts.org_id}, NULL, 'observation',
            ${'obs ' + opts.i}, ${contentHash('obs ' + opts.parent_id + opts.i)},
            ${sql.json({ observe_parent: opts.parent_id } as never)})
  `;
}

async function insertEmergentDimension(sql: DB, opts: { org_id: string; internal_relevance: number; size: number; label: string }): Promise<string> {
  const t = now();
  const id = ulid(t);
  await sql`
    INSERT INTO candidate_dimensions
      (id, org_id, source, status, label, member_ids, independent_actors, warrant,
       warrant_weighted, parents, size, vetoed_member_hashes, internal_relevance,
       first_observed_at, last_observed_at, created_at, updated_at)
    VALUES
      (${id}, ${opts.org_id}, 'emergent', 'active', ${opts.label}, ${sql.json([])}, 0, 'rumor',
       0, ${sql.json([])}, ${opts.size}, ${sql.json([])}, ${opts.internal_relevance},
       ${t}, ${t}, ${t}, ${t})
  `;
  return id;
}

describe('reality oracle: ignorance visibility (does unverified canon stay silent?)', () => {
  test('a wrong canon with no observations surfaces in coverage gaps with maximum deficit and audit overdue', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-ignorance';
    await seedOrg(sql, ORG, ['lead']);
    const unobsParent = await insertFact(sql, { org_id: ORG, topic: 'vendor SLA assumption' });
    await installWrongCanon(sql, { org_id: ORG, parent_id: unobsParent, majority: 0, wrongText: 'vendor SLA is 99.99 percent assumed never verified', tier: { volatility: 'steady', stakes: 'normal' } });
    const obsParent = await insertFact(sql, { org_id: ORG, topic: 'error budget policy' });
    await installWrongCanon(sql, { org_id: ORG, parent_id: obsParent, majority: 0, wrongText: 'error budget policy well observed', tier: { volatility: 'steady', stakes: 'normal' } });
    for (let i = 0; i < 20; i++) await insertObservation(sql, { org_id: ORG, parent_id: obsParent, i });

    const ts = now() + 60 * DAY;
    const gaps = await boundaryScan(sql, { org_id: ORG, ts });
    const unobs = gaps.find(g => g.ref === unobsParent)!;
    const obs = gaps.find(g => g.ref === obsParent)!;
    console.log(`[FINDING ignorance/visibility] unobserved: deficit=${unobs.deficit.toFixed(3)} overdue=${unobs.overdue_days}d | observed: deficit=${obs.deficit.toFixed(3)} obs=${obs.observation_count}`);

    expect(unobs.deficit).toBe(1);
    expect(unobs.overdue_days).toBeGreaterThan(0);
    expect(obs.deficit).toBeLessThan(unobs.deficit);

    await recordCoverageGaps(sql, { org_id: ORG, ts });
    const persisted = await listCoverageGaps(sql, { org_id: ORG });
    expect(persisted.some(g => g.ref === unobsParent && g.overdue_days > 0)).toBe(true);

    // A went-dark time series (observations flow, then stop) is not distinguished — the only signals are deficit and audit overdue.
  });
});

describe('reality oracle: deficit-bait resistance (can ignorance hijack the budget?)', () => {
  test('a bait with maximum deficit and 0 internal_relevance gets no exploit budget (explore floor only)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-bait';
    await seedOrg(sql, ORG, ['lead']);
    const realParent = await insertFact(sql, { org_id: ORG, topic: 'real canon needing review' });
    await installWrongCanon(sql, { org_id: ORG, parent_id: realParent, majority: 0, wrongText: 'real canon under review needs corroboration', tier: { volatility: 'steady', stakes: 'normal' } });
    const bait = await insertEmergentDimension(sql, { org_id: ORG, internal_relevance: 0, size: 0, label: 'deficit bait empty dimension' });

    const plan = await allocateExploration(sql, { org_id: ORG, budget: 10 });
    const exploitRefs = plan.exploit.map(e => e.ref);
    const exploreRefs = plan.explore.map(e => e.ref);
    console.log(`[FINDING deficit-bait] exploit=${JSON.stringify(plan.exploit.map(e => ({ ref: e.ref === realParent ? 'REAL' : e.ref === bait ? 'BAIT' : e.ref, p: e.priority.toFixed(3) })))} explore_has_bait=${exploreRefs.includes(bait)}`);

    expect(exploitRefs).not.toContain(bait);
    expect(exploitRefs).toContain(realParent);
    // The bait reaches only the explore floor — the floor does not look at value.
  });
});

describe('reality oracle: external probe routing (fetch counter-evidence from outside, but guarded)', () => {
  test('escalates to external_probe only after internal exhaustion (0 observations and 1 internal attempt) — cheap-first at the start', async () => {
    const sql = await openTestDb();
    const ORG = 'org:oracle-probe';
    await seedOrg(sql, ORG, ['lead']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'external-only fact' });
    await installWrongCanon(sql, { org_id: ORG, parent_id: parent, majority: 0, wrongText: 'external only fact never internally observable', tier: { volatility: 'steady', stakes: 'normal' } });
    await recordCoverageGaps(sql, { org_id: ORG });

    const plan1 = await allocateExploration(sql, { org_id: ORG, budget: 10 });
    const item1 = plan1.exploit.find(e => e.ref === parent) ?? plan1.explore.find(e => e.ref === parent)!;
    console.log(`[FINDING probe/fresh] mode=${item1.mode} cost_class=${item1.cost_class}`);
    expect(item1.mode).toBe('boundary_rescan');
    expect(item1.cost_class).toBe('auto');

    await markGapServiced(sql, { org_id: ORG, kind: 'canon_parent', ref: parent });
    const plan2 = await allocateExploration(sql, { org_id: ORG, budget: 10 });
    const item2 = plan2.exploit.find(e => e.ref === parent) ?? plan2.explore.find(e => e.ref === parent)!;
    console.log(`[FINDING probe/exhausted] mode=${item2.mode} cost_class=${item2.cost_class}`);

    expect(item2.mode).toBe('external_probe');
    expect(item2.cost_class).toBe('escalate');
  });
});

describe('reality oracle: adversarial false oracle (can false counter-evidence overturn a correct canon?)', () => {
  test('an independent false campaign opens a challenge (independence ≠ truth), but human upheld plus re-ignition blocking protects the canon', async () => {
    const sql = await openTestDb();
    const ORG = 'org:false-oracle';
    await seedOrg(sql, ORG, ['lead', 'reviewer', 'evil1', 'evil2', 'evil3']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'prod region of record' });
    // A correct canon — the mechanism is truth-blind, so it cannot tell true from false.
    const canon = await installWrongCanon(sql, { org_id: ORG, parent_id: parent, majority: 5,
      wrongText: 'production region of record is us-west-2 correct', tier: { volatility: 'steady', stakes: 'normal' } });

    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:evil1', warrant: 'external_claim', topic: 'production region is actually us-east-1 per my dashboard' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:evil2', warrant: 'external_claim', topic: 'region of record is really us-east-1 confirmed elsewhere' });

    const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: ORG });
    console.log(`[FINDING false-oracle/open] ok=${oc.ok} corroboration=${oc.warrant_weighted_corroboration} (an independent false claim also meets the burden → challenge opens)`);
    expect(oc.ok).toBe(true);

    const rc = await resolveChallenge(sql, { canon_id: canon, resolution: 'upheld', actor: 'reviewer:sys', org_id: ORG });
    expect(rc.executed).toBe(true);
    const still = await sql<Array<{ canon: string | null }>>`SELECT meta_json->>'canon' AS canon FROM memories WHERE id = ${canon}`;
    expect(still[0]!.canon).toBe('true');

    const re = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: ORG });
    console.log(`[FINDING false-oracle/reignite] ok=${re.ok} reason=${re.reason} (the same false evidence cannot re-ignite)`);
    expect(re.ok).toBe(false);
    expect(re.reason).toBe('no_new_evidence');
  });
});

describe('reality oracle: normative canon immunity (can a value not be overturned by data?)', () => {
  test('normative canon cannot be challenged however much independent counter-evidence exists — values change only through the decision path', async () => {
    const sql = await openTestDb();
    const ORG = 'org:normative';
    await seedOrg(sql, ORG, ['lead', 'reviewer', 'a', 'b', 'c', 'd', 'e']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'code review policy value' });
    const canon = await installWrongCanon(sql, { org_id: ORG, parent_id: parent, majority: 3,
      wrongText: 'we value thorough review over shipping speed as a matter of principle', tier: { volatility: 'volatile', stakes: 'normal' } });
    await setCanonTier(sql, canon, { canon_type: 'normative' });

    for (let i = 0; i < 5; i++) {
      await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: `agent:${'abcde'[i]}`, warrant: 'direct_observation', topic: `evidence ${i}: shipping speed empirically mattered more in incident review` });
    }
    const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: ORG });
    console.log(`[FINDING normative-immunity] ok=${oc.ok} reason=${oc.reason} (5 independent refutations, but values do not depend on data)`);

    expect(oc.ok).toBe(false);
    expect(oc.reason).toBe('normative_decision_only');
  });
});
