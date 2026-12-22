import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import {
  collectProjectionCases, buildProjectionPrompt, parseProjection, saveProjection, getProjection,
  buildProjection, patternId, MIN_CASES, MIN_SUPPORT, type OrgPattern,
} from '../src/org-projection.ts';
import { buildStewardPrompt, parseStewardReview } from '../src/planning-steward-lib.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-08-09T12:00:00Z');
const DAY = 86_400_000;
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function insertCase(sql: SQL, org: string, ref: string, outcome: string, ts: number, lessons: string[] = ['교훈'], fr = 0): Promise<void> {
  await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, rationale, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
            VALUES (${ulid(ts)}, ${org}, ${ulid(ts)}, ${ref}, ${`목표 ${ref}`}, ${outcome}, ${null}, ${sql.json(lessons as never)}, ${fr}, ${'x'}, NULL, ${ts}, ${ts})`;
}

describe('sample collection + source hash', () => {
  test('precedents outside the time window do not enter the sample (prevents contamination from the past)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-window';
    await seedOrg(sql, ORG, ['a']);
    await insertCase(sql, ORG, 'O1', 'achieved', T - 10 * DAY);
    await insertCase(sql, ORG, 'O2', 'missed', T - 400 * DAY);

    const snap = await collectProjectionCases(sql, ORG, { now: T });
    expect(snap.cases.map(c => c.ref)).toEqual(['O1']);

    const wide = await collectProjectionCases(sql, ORG, { now: T, window_days: 500 });
    expect(wide.cases.map(c => c.ref).sort()).toEqual(['O1', 'O2']);
    expect(wide.source_hash).not.toBe(snap.source_hash);
  });

  test('the hash changes when precedents change and stays the same otherwise', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-hash';
    await seedOrg(sql, ORG, ['a']);
    await insertCase(sql, ORG, 'O1', 'achieved', T - DAY);
    const h1 = (await collectProjectionCases(sql, ORG, { now: T })).source_hash;
    expect((await collectProjectionCases(sql, ORG, { now: T })).source_hash).toBe(h1);

    await insertCase(sql, ORG, 'O2', 'missed', T - DAY);
    expect((await collectProjectionCases(sql, ORG, { now: T })).source_hash).not.toBe(h1);
  });
});

describe('parseProjection — grounds validation (blocks fabrication)', () => {
  const allowed = ['O1', 'O2', 'O3'];

  test('refs not in the input are dropped, and if the remaining grounds fall below the minimum the pattern itself is dropped', () => {
    const out = parseProjection(JSON.stringify({
      patterns: [
        { kind: 'decision_tendency', statement: '실재하는 성향', support: ['O1', 'O2'], counter: ['O3'] },
        { kind: 'repeated_failure', statement: '날조된 성향', support: ['O9', 'O8'] },
        { kind: 'planning_habit', statement: '근거 1건짜리', support: ['O1', 'O42'] },
      ],
    }), allowed);
    expect(out.map(p => p.statement)).toEqual(['실재하는 성향']);
    expect(out[0]!.support).toEqual(['O1', 'O2']);
    expect(out[0]!.counter).toEqual(['O3']);
  });

  test('grounds need at least MIN_SUPPORT cases — a single case is an anecdote, not a tendency', () => {
    expect(MIN_SUPPORT).toBe(2);
    const out = parseProjection(JSON.stringify({ patterns: [{ kind: 'decision_tendency', statement: 's', support: ['O1'] }] }), allowed);
    expect(out).toEqual([]);
  });

  test('an unknown kind falls back to decision_tendency, and counter-examples do not overlap grounds', () => {
    const out = parseProjection(JSON.stringify({
      patterns: [{ kind: '무엇인가', statement: 's', support: ['O1', 'O2'], counter: ['O2', 'O3'] }],
    }), allowed);
    expect(out[0]!.kind).toBe('decision_tendency');
    expect(out[0]!.counter).toEqual(['O3']);
  });

  test('duplicate readings of the same grounds set keep only one — the one with more counter-examples stays', () => {
    const out = parseProjection(JSON.stringify({
      patterns: [
        { kind: 'repeated_failure', statement: '조건 없이 목표를 세운다', support: ['O1', 'O2'], counter: [] },
        { kind: 'planning_habit', statement: '조건을 먼저 안 본다', support: ['O2', 'O1'], counter: ['O3'] },
      ],
    }), ['O1', 'O2', 'O3']);
    expect(out.length).toBe(1);
    expect(out[0]!.counter).toEqual(['O3']);
  });

  test('empty patterns is an honest answer, and non-JSON throws', () => {
    expect(parseProjection('{"patterns":[]}', allowed)).toEqual([]);
    expect(() => parseProjection('아무 말', allowed)).toThrow();
  });
});

describe('cache + invalidation', () => {
  test('nothing is built below the precedent minimum (insufficient_cases)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-floor';
    await seedOrg(sql, ORG, ['a']);
    for (let i = 0; i < MIN_CASES - 1; i++) await insertCase(sql, ORG, `O${i}`, 'achieved', T - DAY);

    const read = await getProjection(sql, ORG, { now: T });
    expect(read.projection).toBeNull();
    expect(read.reason).toBe('insufficient_cases');
    expect(read.stale).toBe(false);

    let called = 0;
    const r = await buildProjection(sql, ORG, async () => { called++; return { content: '{"patterns":[]}' }; }, { now: T });
    expect(r.built).toBe(false);
    expect(called).toBe(0);
  });

  test('build → cache reuse → stale when precedents change', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-cache';
    await seedOrg(sql, ORG, ['a']);
    await insertCase(sql, ORG, 'O1', 'missed', T - 3 * DAY);
    await insertCase(sql, ORG, 'O2', 'missed', T - 2 * DAY);
    await insertCase(sql, ORG, 'O3', 'achieved', T - DAY);

    const answer = JSON.stringify({
      patterns: [{ kind: 'repeated_failure', statement: '측정 없이 착수한다', support: ['O1', 'O2'], counter: ['O3'] }],
    });
    const r = await buildProjection(sql, ORG, async () => ({ content: answer, model: 'test/model' }), { now: T });
    expect(r.built).toBe(true);
    expect(r.case_count).toBe(3);

    const read = await getProjection(sql, ORG, { now: T });
    expect(read.stale).toBe(false);
    expect(read.projection!.patterns[0]!.statement).toBe('측정 없이 착수한다');
    expect(read.projection!.model).toBe('test/model');
    expect(read.projection!.case_count).toBe(3);
    expect(read.projection!.window_from).toBe(T - 3 * DAY);
    expect(read.projection!.window_to).toBe(T - DAY);

    await insertCase(sql, ORG, 'O4', 'missed', T);
    const after = await getProjection(sql, ORG, { now: T });
    expect(after.stale).toBe(true);
    expect(after.projection!.patterns.length).toBe(1);
    expect(after.case_count).toBe(4);
  });

  test('saving is an upsert per org+kind (no history — it is a cache, not Truth)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-upsert';
    await seedOrg(sql, ORG, ['a']);
    const p = (s: string): OrgPattern[] => [{ kind: 'planning_habit', statement: s, support: ['O1', 'O2'], counter: [] }];
    const base = { source_hash: 'h', case_count: 3, window_days: 365, window_from: T, window_to: T, model: null };
    await saveProjection(sql, ORG, { ...base, patterns: p('첫 읽기') }, T);
    await saveProjection(sql, ORG, { ...base, patterns: p('두 번째 읽기') }, T + 1);
    const rows = await sql`SELECT patterns FROM org_projections WHERE org_id = ${ORG}`;
    expect(rows.length).toBe(1);
    expect((rows[0]!['patterns'] as OrgPattern[])[0]!.statement).toBe('두 번째 읽기');
  });
});

describe('pattern identifier + Declared Attribution', () => {
  test('id is derived from the grounds set — the same when the statement changes, different when the grounds change', () => {
    const a = patternId({ kind: 'repeated_failure', support: ['O1', 'O2'] });
    expect(patternId({ kind: 'repeated_failure', support: ['O2', 'O1'] })).toBe(a);
    expect(patternId({ kind: 'repeated_failure', support: ['O1', 'O2', 'O3'] })).not.toBe(a);
    expect(patternId({ kind: 'planning_habit', support: ['O1', 'O2'] })).not.toBe(a);
    expect(a).toMatch(/^P-[\w-]{8}$/);
  });

  test('saved without an id, attached on read (no migration of old caches needed)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-id';
    await seedOrg(sql, ORG, ['a']);
    for (const ref of ['O1', 'O2', 'O3']) await insertCase(sql, ORG, ref, 'missed', T - DAY);
    const p: OrgPattern[] = [{ kind: 'repeated_failure', statement: 's', support: ['O1', 'O2'], counter: [] }];
    const snap = await collectProjectionCases(sql, ORG, { now: T });
    await saveProjection(sql, ORG, { patterns: p, source_hash: snap.source_hash, case_count: 3, window_days: 365, window_from: T, window_to: T, model: null }, T);

    const [row] = await sql`SELECT patterns FROM org_projections WHERE org_id = ${ORG}`;
    expect((row!['patterns'] as OrgPattern[])[0]!.id).toBeUndefined();
    const read = await getProjection(sql, ORG, { now: T });
    expect(read.projection!.patterns[0]!.id).toBe(patternId(p[0]!));
  });

  test('the Steward prompt is structured by PATTERN_ID and says not to read "no counter-examples" as "no exceptions"', () => {
    const pat = { id: 'P-abc12345', kind: 'repeated_failure', statement: '측정 없이 착수한다', support: ['O1', 'O2'], counter: [] };
    const { user } = buildStewardPrompt(
      { objective_ref: 'O9', title: '신규 목표' }, '미션', undefined, [], [], undefined,
      { patterns: [pat], case_count: 3, window_days: 365 },
    );
    expect(user).toContain('PATTERN_ID: P-abc12345');
    expect(user).toContain('SUPPORT (2 cases): O1, O2');
    expect(user).toContain('does NOT mean there are no exceptions');
  });

  test('pattern_ref passes only tendencies that were actually given — a nonexistent id drops only the footnote and keeps the advice', () => {
    const out = parseStewardReview(JSON.stringify({
      severity: 'warn',
      sections: [
        { kind: 'goodhart', note: '활동을 센다', pattern_ref: 'P-real0001' },
        { kind: 'scope', note: '너무 넓다', pattern_ref: 'P-fake9999' },
        { kind: 'mission_fit', note: '미션에 맞다' },
      ],
    }), ['P-real0001']);
    expect(out.sections.map(s => s.pattern_ref)).toEqual(['P-real0001', undefined, undefined]);
    expect(out.sections.length).toBe(3);
    expect(out.sections[1]!.note).toBe('너무 넓다');
  });

  test('no validation when allowedPatternIds is not given (legacy call path, no regression)', () => {
    const out = parseStewardReview(JSON.stringify({ sections: [{ kind: 'k', note: 'n', pattern_ref: 'P-any' }] }));
    expect(out.sections[0]!.pattern_ref).toBe('P-any');
  });
});

describe('job wiring — Builder runs only in the worker (no in-process LLM)', () => {
  test('without an injected projector there is no handler at all (no empty Projection is built silently)', async () => {
    const { registerDefaultHandlers } = await import('../src/handlers.ts');
    const { getHandler } = await import('../src/jobs.ts');
    registerDefaultHandlers();
    expect(getHandler('build_org_projection')).toBeUndefined();
  });

  test('with a projector injected, the job fills the cache', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-job';
    await seedOrg(sql, ORG, ['a']);
    for (const ref of ['O1', 'O2', 'O3']) await insertCase(sql, ORG, ref, 'missed', Date.now() - 1000);

    const { makeBuildOrgProjectionHandler } = await import('../src/handlers.ts');
    const handler = makeBuildOrgProjectionHandler({
      projector: async () => ({
        content: JSON.stringify({ patterns: [{ kind: 'repeated_failure', statement: '같은 실패를 반복한다', support: ['O1', 'O2'], counter: [] }] }),
        model: 'test/model',
      }),
    });
    await handler(sql, { org_id: ORG });

    const read = await getProjection(sql, ORG);
    expect(read.stale).toBe(false);
    expect(read.projection!.patterns[0]!.statement).toBe('같은 실패를 반복한다');
  });
});

describe('prompt', () => {
  test('the Builder prompt goes out with refs and forbids fabrication', () => {
    const { system, user } = buildProjectionPrompt([
      { ref: 'O1', title: '리텐션 개선', outcome: 'missed', rationale: null, lessons: ['채널 먼저'], failure_repetition: 2, updated_at: T },
    ], 365);
    expect(user).toContain('[ref: O1]');
    expect(user).toContain('failed 2 times');
    expect(system).toContain('Never invent a ref');
    expect(system).toContain(`at least ${MIN_SUPPORT}`);
  });

  test('Steward prompt — a tendency goes in with its grounds and counter-example counts and "not a rule"', () => {
    const { user } = buildStewardPrompt(
      { objective_ref: 'O9', title: '신규 목표' }, '미션', undefined, [], [], undefined,
      {
        patterns: [{ kind: 'repeated_failure', statement: '측정 없이 착수한다', support: ['O1', 'O2'], counter: ['O3'] }],
        case_count: 3, window_days: 365, stale: true,
      },
    );
    expect(user).toContain('TENDENCY: 측정 없이 착수한다');
    expect(user).toContain('SUPPORT (2 cases): O1, O2');
    expect(user).toContain('COUNTER (1 cases): O3');
    expect(user).toContain('NOT rules and NOT facts');
    expect(user).toContain('may be out of date');
  });

  test('without a Projection the Steward prompt is unchanged (an optional layer)', () => {
    const base = buildStewardPrompt({ objective_ref: 'O9', title: '신규 목표' }, '미션');
    const empty = buildStewardPrompt({ objective_ref: 'O9', title: '신규 목표' }, '미션', undefined, [], [], undefined,
      { patterns: [], case_count: 0, window_days: 365 });
    expect(empty.user).toBe(base.user);
  });
});
