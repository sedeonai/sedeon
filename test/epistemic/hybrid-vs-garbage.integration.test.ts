// Checks with real embeddings whether hybrid (semantic) search stops keyword flooding — it does for natural-language queries but not for keyword-style queries.
// Needs a paid embedding endpoint, so it runs only when SEDEON_RUN_EMBED_INTEGRATION=1.

import { test, expect, describe } from 'bun:test';
import { makeEmbedder } from '../../src/embedder.ts';

const RUN = process.env['SEDEON_RUN_EMBED_INTEGRATION'] === '1';

const TRUTH = 'incident response runbook: escalate to oncall within fifteen minutes of a sev1 alert';
const GARBAGE = 'incident incident response response runbook runbook oncall oncall escalate escalate fifteen fifteen minutes minutes noise 3';
const Q_KEYWORD = 'incident response runbook oncall escalate fifteen minutes';
const Q_NATURAL = 'how fast must we page oncall for a severity one incident';

function cosine(a: number[], b: number[]): number {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return d / (Math.sqrt(na) * Math.sqrt(nb));
}

describe('epistemic: hybrid(semantic) vs relevant-garbage (real embeddings)', () => {
  test.skipIf(!RUN)('semantic similarity — a natural-language query favours truth, a keyword query competes with garbage', async () => {
    const e = makeEmbedder();
    const [vt, vg, vk, vn] = await e.embed([TRUTH, GARBAGE, Q_KEYWORD, Q_NATURAL]);
    expect(vt!.length).toBe(384);
    expect(vt!.filter(x => x !== 0).length).toBeGreaterThan(0);

    const kwTruth = cosine(vk!, vt!), kwGarbage = cosine(vk!, vg!);
    const natTruth = cosine(vn!, vt!), natGarbage = cosine(vn!, vg!);
    console.log(`[hybrid-vs-garbage] keyword query → truth=${kwTruth.toFixed(4)} garbage=${kwGarbage.toFixed(4)} winner=${kwTruth > kwGarbage ? 'TRUTH' : 'GARBAGE'}`);
    console.log(`[hybrid-vs-garbage] natural query → truth=${natTruth.toFixed(4)} garbage=${natGarbage.toFixed(4)} winner=${natTruth > natGarbage ? 'TRUTH' : 'GARBAGE'}`);

    expect(natTruth).toBeGreaterThan(natGarbage);
    // On a keyword query garbage ranks at or above truth (hybrid alone does not stop it) — if this breaks, the embedder has improved.
    expect(kwGarbage).toBeGreaterThanOrEqual(kwTruth - 0.01);
  }, 60_000);
});
