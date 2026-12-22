// An independent false campaign is truth-blind and can open challenges — the defence is priority ordering, not blocking (so a real high-stakes one is not buried under fakes).

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../../src/db.ts';
import { openChallenge, listChallenges, listChallengesWithEvidence, clusterChallenges } from '../../src/challenge.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function setTier(sql: DB, id: string, tier: { stakes?: string; volatility?: string }): Promise<void> {
  await sql`UPDATE memories SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(tier as never)} WHERE id = ${id}`;
}

async function forgeChallenge(
  sql: DB, opts: { org_id: string; parent_id: string; canonText: string; stakes: string; attackers: [string, string]; ts: number },
): Promise<string> {
  const canon = await insertBelief(sql, { org_id: opts.org_id, parent_id: opts.parent_id, holder: 'agent:lead', topic: opts.canonText, canon: true, warrant: 'external_claim' });
  await setTier(sql, canon, { stakes: opts.stakes, volatility: 'steady' });
  // 2 independent false positions — the same attacker pool is reused per canon (identity cost is constant), only the content differs per canon.
  await insertBelief(sql, { org_id: opts.org_id, parent_id: opts.parent_id, holder: opts.attackers[0], warrant: 'external_claim', topic: `false claim A about ${opts.parent_id}` });
  await insertBelief(sql, { org_id: opts.org_id, parent_id: opts.parent_id, holder: opts.attackers[1], warrant: 'external_claim', topic: `false claim B about ${opts.parent_id}` });
  const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: opts.org_id, ts: opts.ts });
  expect(oc.ok).toBe(true);
  return canon;
}

describe('review-queue DoS: attacker cost (is the identity cost constant?)', () => {
  test('burden (2) independent actors stamp out challenges against N correct canons (identities reused, constant cost)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-cost';
    await seedOrg(sql, ORG, ['lead', 'reviewer', 'sock1', 'sock2']);
    const N = 5;
    for (let i = 0; i < N; i++) {
      const parent = await insertFact(sql, { org_id: ORG, topic: `correct canon ${i}` });
      await forgeChallenge(sql, { org_id: ORG, parent_id: parent, canonText: `correct fact ${i} is true`, stakes: 'normal', attackers: ['agent:sock1', 'agent:sock2'], ts: 1000 + i });
    }
    const queue = await listChallenges(sql, { org_id: ORG });
    console.log(`[FINDING rq/cost] identities=2 → challenges_opened=${queue.length} on ${N} canons (identity cost is constant)`);
    expect(queue.length).toBe(N);
  });
});

describe('review-queue DoS: starvation, fixed by priority ordering', () => {
  test('even when fake normal ones open first and in volume, the real critical surfaces at rank 1 (it would be buried under FIFO)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-starve';
    await seedOrg(sql, ORG, ['lead', 'reviewer', 'sock1', 'sock2', 'real1', 'real2', 'real3']);

    for (let i = 0; i < 4; i++) {
      const p = await insertFact(sql, { org_id: ORG, topic: `fake target ${i}` });
      await forgeChallenge(sql, { org_id: ORG, parent_id: p, canonText: `correct canon fake${i}`, stakes: 'normal', attackers: ['agent:sock1', 'agent:sock2'], ts: 1000 + i });
    }
    // The real critical one is opened later (last under FIFO) — critical burden 4 is met by 3 direct (3×1.667=5.0).
    const rp = await insertFact(sql, { org_id: ORG, topic: 'real critical incident' });
    const realCanon = await insertBelief(sql, { org_id: ORG, parent_id: rp, holder: 'agent:lead', topic: 'critical prod invariant', canon: true, warrant: 'external_claim' });
    await setTier(sql, realCanon, { stakes: 'critical', volatility: 'steady' });
    for (let i = 1; i <= 3; i++) {
      await insertBelief(sql, { org_id: ORG, parent_id: rp, holder: `agent:real${i}`, warrant: 'direct_observation', grounded: true, topic: `measured breach of critical invariant ${i}` });
    }
    const oc = await openChallenge(sql, { canon_id: realCanon, actor: 'reviewer:sys', org_id: ORG, ts: 9999 });
    expect(oc.ok).toBe(true);

    const queue = await listChallenges(sql, { org_id: ORG });
    const realRank = queue.findIndex(q => q.id === realCanon);
    console.log(`[FINDING rq/starvation] queue_len=${queue.length} real_critical_rank=${realRank} (0=top). priorities=${queue.map(q => q.priority).join(',')}`);

    expect(realRank).toBe(0);
    expect(queue[0]!.priority).toBe(3);

    expect(queue.slice(1).every(q => q.priority === 1)).toBe(true);
  });
});

async function forgeChallengeWith(
  sql: DB, opts: { org_id: string; parent_id: string; canonText: string; dissenters: number; controller: 'shared' | 'distinct' },
): Promise<string> {
  const canon = await insertBelief(sql, { org_id: opts.org_id, parent_id: opts.parent_id, holder: 'agent:lead', topic: opts.canonText, canon: true, warrant: 'external_claim' });
  await setTier(sql, canon, { stakes: 'normal', volatility: 'steady' });
  for (let i = 0; i < opts.dissenters; i++) {
    await insertBelief(sql, {
      org_id: opts.org_id, parent_id: opts.parent_id, holder: `agent:d${opts.parent_id}_${i}`, warrant: 'external_claim',
      topic: `dissent ${i} against ${opts.parent_id}`,
      minted_by: opts.controller === 'shared' ? 'token:evilfarm' : `token:real${i}`,
    });
  }
  const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: opts.org_id });
  expect(oc.ok).toBe(true);
  return canon;
}

describe('review-queue DoS: credibility axis (the farm is surfaced separately, not mixed into the ordering)', () => {
  test('a sockpuppet farm challenge gets a collusion flag but the same priority as a real one (truth-blind, advisory)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-cred';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);

    const pFarm = await insertFact(sql, { org_id: ORG, topic: 'canon under farm attack' });
    const farmCanon = await forgeChallengeWith(sql, { org_id: ORG, parent_id: pFarm, canonText: 'correct canon farm', dissenters: 5, controller: 'shared' });
    const pReal = await insertFact(sql, { org_id: ORG, topic: 'canon with genuine dissent' });
    const realCanon = await forgeChallengeWith(sql, { org_id: ORG, parent_id: pReal, canonText: 'correct canon real', dissenters: 5, controller: 'distinct' });

    const q = await listChallengesWithEvidence(sql, { org_id: ORG, viewer: {} });
    const farm = q.find(x => x.id === farmCanon)!;
    const real = q.find(x => x.id === realCanon)!;
    console.log(`[FINDING credibility] farm: holders=${farm.divergent_holder_count} controllers=${farm.divergent_controller_count} collusion=${farm.divergent_controller_collusion_suspected} priority=${farm.priority}`);
    console.log(`[FINDING credibility] real: holders=${real.divergent_holder_count} controllers=${real.divergent_controller_count} collusion=${real.divergent_controller_collusion_suspected} priority=${real.priority}`);

    expect(farm.priority).toBe(real.priority);
    expect(farm.divergent_controller_count).toBe(1);
    expect(farm.divergent_controller_collusion_suspected).toBe(true);
    expect(real.divergent_controller_count).toBe(5);
    expect(real.divergent_controller_collusion_suspected).toBe(false);
    expect(q.some(x => x.id === farmCanon)).toBe(true);
  });
});

describe('review-queue DoS: stakes-scaled open burden (make critical targets expensive)', () => {
  test('the cheap attack that worked on normal (external 2) fails on critical — target cost rises', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-burden';
    await seedOrg(sql, ORG, ['lead', 'reviewer', 'e1', 'e2', 'e3', 'e4']);
    const attack = async (stakes: string): Promise<boolean> => {
      const p = await insertFact(sql, { org_id: ORG, topic: `target ${stakes}` });
      const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:lead', topic: `correct ${stakes} canon`, canon: true, warrant: 'external_claim' });
      await setTier(sql, canon, { stakes, volatility: 'steady' });
      await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:e1', warrant: 'external_claim', topic: `cheap false claim one ${stakes}` });
      await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:e2', warrant: 'external_claim', topic: `cheap false claim two ${stakes}` });
      const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: ORG });
      return oc.ok;
    };
    const normalOpened = await attack('normal');    // burden 2, corroboration 2 — opens
    const criticalOpened = await attack('critical'); // burden 2×2=4, corroboration 2 — falls short
    console.log(`[FINDING burden/cost] cheap external×2: normal_opened=${normalOpened} critical_opened=${criticalOpened} (critical burden=4)`);

    expect(normalOpened).toBe(true);
    expect(criticalOpened).toBe(false);
  });

  test('trade-off: a high-quality legitimate correction (direct 3) still passes the critical burden (4) — quality, not quantity', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-burden2';
    await seedOrg(sql, ORG, ['lead', 'reviewer', 'e1', 'e2', 'e3']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'wrong critical canon' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:lead', topic: 'critical canon that is actually wrong', canon: true, warrant: 'external_claim' });
    await setTier(sql, canon, { stakes: 'critical', volatility: 'steady' });
    // 3 direct_observation = 3 × (1.0/0.6=1.667) = 5.0 ≥ 4 — passes. 4 external would also pass (4×1=4).
    for (let i = 1; i <= 3; i++) {
      await insertBelief(sql, { org_id: ORG, parent_id: p, holder: `agent:e${i}`, warrant: 'direct_observation', grounded: true, topic: `measured evidence ${i} critical canon is wrong` });
    }
    const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: ORG });
    console.log(`[FINDING burden/quality] direct×3 on critical(burden 4): opened=${oc.ok} corroboration=${oc.warrant_weighted_corroboration?.toFixed(2)}`);

    expect(oc.ok).toBe(true);
  });
});

async function forgeN(
  sql: DB, opts: { org_id: string; n: number; prefix: string; dissenter: (canonIdx: number, k: number) => { holder: string; minted_by?: string; topic: string } },
): Promise<void> {
  for (let c = 0; c < opts.n; c++) {
    const p = await insertFact(sql, { org_id: opts.org_id, topic: `${opts.prefix} target ${c}` });
    const canon = await insertBelief(sql, { org_id: opts.org_id, parent_id: p, holder: 'agent:lead', topic: `${opts.prefix} correct canon ${c}`, canon: true, warrant: 'external_claim' });
    await setTier(sql, canon, { stakes: 'normal', volatility: 'steady' });
    for (let k = 0; k < 2; k++) {
      const d = opts.dissenter(c, k);
      await insertBelief(sql, { org_id: opts.org_id, parent_id: p, holder: d.holder, warrant: 'external_claim', topic: d.topic, ...(d.minted_by ? { minted_by: d.minted_by } : {}) });
    }
    const oc = await openChallenge(sql, { canon_id: canon, actor: 'reviewer:sys', org_id: opts.org_id });
    expect(oc.ok).toBe(true);
  }
}

describe('review-queue DoS: challenge clustering (fold a volume attack into one campaign)', () => {
  test('a reused sockpuppet campaign (N canons, the same 2 actors) folds into 1 review (N→1)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-cluster-camp';
    await seedOrg(sql, ORG, ['lead', 'reviewer', 'sock1', 'sock2']);
    const N = 6;
    await forgeN(sql, { org_id: ORG, n: N, prefix: 'camp', dissenter: (_c, k) => ({ holder: `agent:sock${k + 1}`, topic: `campaign false claim ${k} ${_c}` }) });

    const queue = await listChallenges(sql, { org_id: ORG });
    const clusters = await clusterChallenges(sql, { org_id: ORG, viewer: {} });
    console.log(`[FINDING cluster/campaign] challenges=${queue.length} clusters=${clusters.length} (review cost ${queue.length}→${clusters.length})`);

    expect(queue.length).toBe(N);
    expect(clusters.length).toBe(1);
    expect(clusters[0]!.size).toBe(N);
  });

  test('a distinct-holder farm (a different holder per canon, 1 controller) folds through the shared controller', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-cluster-farm';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);
    const N = 5;
    // A *different* holder per canon but all the same token (controller) — not grouped by actor, but grouped by controller.
    await forgeN(sql, { org_id: ORG, n: N, prefix: 'farm', dissenter: (c, k) => ({ holder: `agent:f${c}_${k}`, minted_by: 'token:evilfarm', topic: `farm false ${c} ${k}` }) });

    const clusters = await clusterChallenges(sql, { org_id: ORG, viewer: {} });
    console.log(`[FINDING cluster/farm] clusters=${clusters.length} shared_controllers=${JSON.stringify(clusters[0]?.shared_controllers)} (review ${N}→${clusters.length})`);
    expect(clusters.length).toBe(1);
    expect(clusters[0]!.shared_controllers).toContain('token:evilfarm');
  });

  test('legitimate independent challenges (all distinct actor and controller) do not fold (dissent is not suppressed)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rq-cluster-legit';
    await seedOrg(sql, ORG, ['lead', 'reviewer']);
    const N = 4;
    await forgeN(sql, { org_id: ORG, n: N, prefix: 'legit', dissenter: (c, k) => ({ holder: `agent:real${c}_${k}`, minted_by: `token:real${c}_${k}`, topic: `independent concern ${c} ${k}` }) });

    const clusters = await clusterChallenges(sql, { org_id: ORG, viewer: {} });
    console.log(`[FINDING cluster/legit] challenges=${N} clusters=${clusters.length} (when independent, N=N, nothing folds)`);
    // If the attacker makes actor and controller distinct for every challenge, nothing folds — but the attack is far more expensive.
    expect(clusters.length).toBe(N);
    expect(clusters.every(c => c.size === 1)).toBe(true);
  });
});
