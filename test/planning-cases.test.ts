import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { setObjective, defineKR, registerMetric, setMetricValue } from '../src/okr.ts';
import { openObjectiveReview, authorObjectiveReview, validateObjectiveReview } from '../src/objective-review.ts';
import { assemblePlanningCase, upsertPlanningCase, embedPlanningCases, retrievePlanningCases, retrievePrecedentsForProposal } from '../src/planning-cases.ts';
import { makeEmbedder, toVectorLiteral } from '../src/embedder.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

// Unit vectors that control cosine — the same axis gives 1, a different axis gives 0.
function basis(i: number): number[] { const v = new Array<number>(384).fill(0); v[i] = 1; return v; }
function mix(a: number): number[] { const b = Math.sqrt(1 - a * a); const v = new Array<number>(384).fill(0); v[0] = a; v[1] = b; return v; }

async function reviewed(sql: SQL, org: string, ref: string, val: number, target: number, lessons: string[], validation: 'validated' | 'needs_replan'): Promise<string> {
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: `목표 ${ref}`, ts: T });
  await registerMetric(sql, { org_id: org, name: `m_${ref}`, unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: `m_${ref}`, value: val });
  await defineKR(sql, { org_id: org, objective_ref: ref, description: `kr ${ref}`, metric: `m_${ref}`, target, baseline: 0, direction: 'increase' });
  const rev = await openObjectiveReview(sql, { org_id: org, objective_id: obj, ts: T });
  await authorObjectiveReview(sql, { review_id: rev.id, explanation: '설명', lessons, authored_by: 'owner', ts: T });
  await validateObjectiveReview(sql, { review_id: rev.id, validation, validated_by: 'auth', ts: T });
  return obj;
}
async function insertCase(sql: SQL, org: string, ref: string, outcome: string, emb: number[], lessons: string[], fr = 0): Promise<void> {
  await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
            VALUES (${ulid(T)}, ${org}, ${ulid(T)}, ${ref}, ${`목표 ${ref}`}, ${outcome}, ${sql.json(lessons as never)}, ${fr}, ${'x'}, ${toVectorLiteral(emb)}::vector, ${T}, ${T})`;
}

describe('assemble + upsert — case is built automatically from a completed review', () => {
  test('validate auto-upserts planning_case (hook), reflecting lessons/outcome/failure_repetition', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-assemble';
    await seedOrg(sql, ORG, ['a']);
    const obj = await reviewed(sql, ORG, 'O1', 3, 10, ['채널 먼저 확보'], 'needs_replan');

    const [row] = await sql`SELECT outcome, lessons, failure_repetition, embedding FROM planning_cases WHERE org_id=${ORG} AND objective_id=${obj}`;
    expect(row).toBeTruthy();
    expect(row!.outcome).toBe('missed');
    expect(row!.failure_repetition).toBe(1);
    expect(row!.embedding).toBeNull();

    const a = (await assemblePlanningCase(sql, ORG, obj))!;
    expect(a.lessons).toEqual(['채널 먼저 확보']);
    expect(a.embed_text).toContain('목표 O1');
  });

  test('no completed review means no case (upsert is a no-op)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-none';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'x', ts: T });
    expect(await upsertPlanningCase(sql, ORG, obj, T)).toBe(false);
    const rows = await sql`SELECT 1 FROM planning_cases WHERE org_id=${ORG}`;
    expect(rows.length).toBe(0);
  });
});

describe('event-driven embed job — case upsert → embed_planning_case enqueue → handler backfill', () => {
  test('validate upserts the case and enqueues the embed job, the handler fills the embedding', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-job';
    await seedOrg(sql, ORG, ['a']);
    await reviewed(sql, ORG, 'O1', 10, 10, ['됐다'], 'validated');

    const jobs = await sql<Array<{ payload: { org_id?: string } }>>`SELECT payload FROM jobs WHERE kind = 'embed_planning_case' AND state = 'pending'`;
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs.some(j => j.payload?.org_id === ORG)).toBe(true);
    const [before] = await sql`SELECT embedding FROM planning_cases WHERE org_id=${ORG}`;
    expect(before!.embedding).toBeNull();

    const prev = process.env['SEDEON_EMBEDDER'];
    process.env['SEDEON_EMBEDDER'] = 'stub';
    try {
      const { makeEmbedPlanningCaseHandler } = await import('../src/handlers.ts');
      await makeEmbedPlanningCaseHandler()(sql, { org_id: ORG });
    } finally { if (prev === undefined) delete process.env['SEDEON_EMBEDDER']; else process.env['SEDEON_EMBEDDER'] = prev; }
    const [after] = await sql`SELECT embedding FROM planning_cases WHERE org_id=${ORG}`;
    expect(after!.embedding).not.toBeNull();
  });
});

describe('embedPlanningCases — worker backfill', () => {
  test('cases with embedding IS NULL are filled by the stub embedder', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-embed';
    await seedOrg(sql, ORG, ['a']);
    await reviewed(sql, ORG, 'O1', 10, 10, ['됐다'], 'validated');
    const emb = makeEmbedder({ kind: 'stub' });
    const res = await embedPlanningCases(sql, emb, { org_id: ORG });
    expect(res.embedded).toBe(1);
    const [row] = await sql`SELECT embedding FROM planning_cases WHERE org_id=${ORG}`;
    expect(row!.embedding).not.toBeNull();
    expect((await embedPlanningCases(sql, emb, { org_id: ORG })).embedded).toBe(0);
  });
});

describe('threshold retrieval — irrelevant precedents are excluded at cold start', () => {
  test('only irrelevant cases (similarity < threshold) → empty result — relevance is not fabricated', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-thresh';
    await seedOrg(sql, ORG, ['a']);
    // Only cases orthogonal to the query basis (0) are inserted — all must fall below the threshold.
    await insertCase(sql, ORG, 'O_FAR1', 'missed', basis(1), ['무관1']);
    await insertCase(sql, ORG, 'O_FAR2', 'achieved', basis(1), ['무관2']);
    const r = await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.3 });
    expect(r.positive).toEqual([]);
    expect(r.negative).toEqual([]);
  });

  test('only cases above the threshold are recalled, split into success and failure', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-split';
    await seedOrg(sql, ORG, ['a']);
    await insertCase(sql, ORG, 'O_WIN', 'achieved', mix(0.95), ['성공 교훈']);
    await insertCase(sql, ORG, 'O_FAIL', 'missed', mix(0.9), ['실패 교훈'], 3);
    await insertCase(sql, ORG, 'O_NOISE', 'missed', basis(1), ['노이즈']);
    const r = await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.3, k: 2 });
    expect(r.positive.map(c => c.objective_ref)).toEqual(['O_WIN']);
    expect(r.negative.map(c => c.objective_ref)).toEqual(['O_FAIL']);
    expect(r.negative[0]!.failure_repetition).toBe(3);
    expect(r.positive[0]!.similarity).toBeGreaterThan(0.9);
  });

  test('excludeObjectiveId — the objective\'s own precedent is not recalled', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-self';
    await seedOrg(sql, ORG, ['a']);
    await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
              VALUES (${ulid(T)}, ${ORG}, ${'obj-self'}, 'O_SELF', 'self', 'achieved', ${sql.json(['자기'] as never)}, 0, 'x', ${toVectorLiteral(basis(0))}::vector, ${T}, ${T})`;
    const r = await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.3, excludeObjectiveId: 'obj-self' });
    expect(r.positive).toEqual([]);
  });
});

async function insertCaseText(sql: SQL, org: string, ref: string, outcome: string, emb: number[], embedText: string): Promise<void> {
  await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
            VALUES (${ulid(T)}, ${org}, ${ulid(T)}, ${ref}, ${ref}, ${outcome}, ${sql.json(['교훈'] as never)}, 0, ${embedText}, ${toVectorLiteral(emb)}::vector, ${T}, ${T})`;
}

describe('hybrid rerank — keyword bridge + predecessor pinning', () => {
  test('even at the same vector similarity (0.4), a domain keyword match rescues a borderline relevant case (the irrelevant one is excluded)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-bridge';
    await seedOrg(sql, ORG, ['a']);
    // Both have vector similarity 0.4 (between baseFloor and minSimilarity) — only the keywords decide the result.
    await insertCaseText(sql, ORG, 'O_RELATED', 'missed', mix(0.4), 'retention churn reduction 고객 유지율 이탈');
    await insertCaseText(sql, ORG, 'O_UNREL', 'missed', mix(0.4), 'infrastructure cost savings 인프라 비용');
    const pure = await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.45 });
    expect(pure.negative).toEqual([]);
    const hybrid = await retrievePlanningCases(sql, ORG, basis(0), { minSimilarity: 0.45, baseFloor: 0.3, queryText: 'retention churn 유지율 개선' });
    expect(hybrid.negative.map(c => c.objective_ref)).toEqual(['O_RELATED']);
  });

  test('predecessor pinning — the precedent of an objective the proposal supersedes is pinned first regardless of threshold', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-pin';
    await seedOrg(sql, ORG, ['a']);
    // A precedent with an unrelated vector — normal search excludes it, so it can only appear through pinning.
    await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
              VALUES (${ulid(T)}, ${ORG}, ${'obj-pred'}, 'O_PRED', 'pred', 'missed', ${sql.json(['접었다'] as never)}, 2, 'unrelated text', ${toVectorLiteral(basis(1))}::vector, ${T}, ${T})`;
    const emb = makeEmbedder({ kind: 'stub' });
    const r = await retrievePrecedentsForProposal(sql, ORG, emb,
      { title: '완전 다른 신규 목표', description: 'x', supersedes_objective_id: 'obj-pred' }, { minSimilarity: 0.45 });
    expect(r.negative.map(c => c.objective_ref)).toContain('O_PRED');
    expect(r.negative[0]!.objective_ref).toBe('O_PRED');
  });
});
