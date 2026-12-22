import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { enqueueTask, claimTask, deliverTask, acceptTask, submitTask, listAwaitingAcceptance } from '../src/execqueue.ts';
import { scanAttention } from '../src/attention.ts';
import { computeObjectiveBrief } from '../src/objective-review.ts';

afterAll(async () => { await closeTestDb(); });
const O = 'org:ta';

async function mkObjective(sql: Awaited<ReturnType<typeof openTestDb>>, id: string, ref: string) {
  await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, created_at, updated_at)
            VALUES (${id}, ${O}, ${ref}, ${'목표 ' + ref}, 'active', ${now()}, ${now()})`;
}

describe('Task Acceptance — is the acceptance wait visible', () => {
  test('a submitted task surfaces as REVIEW_REQUIRED and closes once accepted', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: O, kind: 'work', ref: 'ta1', label: '보고서 초안' });
    await claimTask(sql, { id, worker_id: 'agent:maker' });

    await scanAttention(sql, O);
    const before = await sql`SELECT count(*)::int AS c FROM attention_items
                              WHERE org_id = ${O} AND type = 'REVIEW_REQUIRED' AND ref_kind = 'execution_task'`;
    expect((before[0] as { c: number }).c).toBe(0);

    await deliverTask(sql, { id, worker_id: 'agent:maker', output: '초안' });
    await scanAttention(sql, O);
    const items = await sql<Array<{ ref_id: string; state: string; meta_json: Record<string, unknown> }>>`
      SELECT ref_id, state, meta_json FROM attention_items
       WHERE org_id = ${O} AND type = 'REVIEW_REQUIRED' AND ref_kind = 'execution_task'`;
    expect(items.length).toBe(1);
    expect(items[0]!.ref_id).toBe(id);
    expect(items[0]!.meta_json['submitted_by']).toBe('agent:maker');

    await acceptTask(sql, { id, actor: 'user:owner', decision: 'accepted' });
    await scanAttention(sql, O);
    const after = await sql<Array<{ state: string }>>`
      SELECT state FROM attention_items WHERE org_id = ${O} AND ref_id = ${id}`;
    expect(after[0]!.state).toBe('closed');
  });

  test('on rework REVIEW_REQUIRED closes (the ball has passed to the organization)', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: O, kind: 'work', ref: 'ta2' });
    await claimTask(sql, { id, worker_id: 'agent:maker' });
    await deliverTask(sql, { id, worker_id: 'agent:maker', output: '초안' });
    await scanAttention(sql, O);
    await acceptTask(sql, { id, actor: 'user:owner', decision: 'rework', note: '근거가 없다' });
    await scanAttention(sql, O);
    const [row] = await sql<Array<{ state: string }>>`
      SELECT state FROM attention_items WHERE org_id = ${O} AND ref_id = ${id}`;
    expect(row!.state).toBe('closed');
  });

  // The retrospective of an objective without end_date must also appear in the queue — if acceptance turns the signal off, no queue remains to show the next stage (writing, verification).
  test('an open retrospective of an objective without end_date also appears in the queue, and its status is distinguished', async () => {
    const sql = await openTestDb();
    await mkObjective(sql, 'o-ta2b', 'O-TA2B');
    const [rv] = await sql<Array<{ id: string }>>`
      INSERT INTO objective_reviews (id, org_id, objective_id, outcome, validation, round, created_at, updated_at)
      VALUES (${'rev-ta2b'}, ${O}, 'o-ta2b', 'unmeasured', 'pending', 1, ${now()}, ${now()}) RETURNING id`;
    await scanAttention(sql, O);
    const [item] = await sql<Array<{ ref_kind: string; meta_json: Record<string, unknown> }>>`
      SELECT ref_kind, meta_json FROM attention_items
       WHERE org_id = ${O} AND type = 'REVIEW_REQUIRED' AND ref_id = ${rv!.id}`;
    expect(item).toBeDefined();
    expect(item!.ref_kind).toBe('objective_review');
    expect(item!.meta_json['waiting_on']).toBe('authoring');

    await sql`UPDATE objective_reviews SET authored_by = 'agent:w' WHERE id = ${rv!.id}`;
    await scanAttention(sql, O);
    const [item2] = await sql<Array<{ meta_json: Record<string, unknown> }>>`
      SELECT meta_json FROM attention_items WHERE org_id = ${O} AND ref_id = ${rv!.id}`;
    expect(item2!.meta_json['waiting_on']).toBe('validation');

    await sql`UPDATE objective_reviews SET validation = 'validated' WHERE id = ${rv!.id}`;
    await scanAttention(sql, O);
    const [item3] = await sql<Array<{ state: string }>>`
      SELECT state FROM attention_items WHERE org_id = ${O} AND ref_id = ${rv!.id}`;
    expect(item3!.state).toBe('closed');
  });

  test('the retrospective brief counts submitted separately from done', async () => {
    const sql = await openTestDb();
    await mkObjective(sql, 'o-ta3', 'O-TA3');
    const a = await enqueueTask(sql, { org_id: O, kind: 'work', ref: 'ta3-a', objective_id: 'o-ta3' });
    const b = await enqueueTask(sql, { org_id: O, kind: 'work', ref: 'ta3-b', objective_id: 'o-ta3' });
    for (const t of [a, b]) await claimTask(sql, { id: t.id, worker_id: 'agent:maker' });
    await deliverTask(sql, { id: a.id, worker_id: 'agent:maker', output: 'x' });
    await deliverTask(sql, { id: b.id, worker_id: 'agent:maker', output: 'y' });
    await acceptTask(sql, { id: a.id, actor: 'user:owner', decision: 'accepted' });

    const brief = await computeObjectiveBrief(sql, O, 'o-ta3');
    expect(brief.observed.tasks).toEqual({ total: 2, done: 1, submitted: 1 });
    const exec = brief.coverage.find(c => c.dimension === 'execution')!;
    expect(exec.note).toContain('1 awaiting acceptance');
  });

  test('listAwaitingAcceptance — the output, the submitter and the earlier rejection come together', async () => {
    const sql = await openTestDb();
    await mkObjective(sql, 'o-ta4', 'O-TA4');
    const { id } = await enqueueTask(sql, { org_id: O, kind: 'work', ref: 'ta4', label: '보고서',
      context: '경쟁사 가격을 정리한다', objective_id: 'o-ta4' });
    await claimTask(sql, { id, worker_id: 'agent:maker' });
    await deliverTask(sql, { id, worker_id: 'agent:maker', output: '초안 v1' });
    await acceptTask(sql, { id, actor: 'user:owner', decision: 'rework', note: '근거 링크가 없다' });
    await deliverTask(sql, { id, worker_id: 'agent:maker', output: '초안 v2 — 링크 추가' });

    const [row] = await listAwaitingAcceptance(sql, { org_id: O });
    expect(row!.id).toBe(id);
    expect(row!.output).toBe('초안 v2 — 링크 추가');
    expect(row!.submitted_by).toBe('agent:maker');
    expect(row!.self_submitted).toBe(true);
    expect(row!.objective_ref).toBe('O-TA4');
    expect(row!.label).toBe('보고서');
    expect(row!.prior.length).toBe(1);
    expect(row!.prior[0]!.decision).toBe('rework');
    expect(row!.prior[0]!.note).toBe('근거 링크가 없다');
    await acceptTask(sql, { id, actor: 'user:owner', decision: 'accepted' });
    expect((await listAwaitingAcceptance(sql, { org_id: O })).length).toBe(0);
  });

  test('a long output also comes in full from the queue (not cut at 500 characters)', async () => {
    const sql = await openTestDb();
    const long = '가'.repeat(1200) + 'END';
    const { id } = await enqueueTask(sql, { org_id: O, kind: 'work', ref: 'ta4b' });
    await claimTask(sql, { id, worker_id: 'agent:maker' });
    await deliverTask(sql, { id, worker_id: 'agent:maker', output: long });
    const [row] = await listAwaitingAcceptance(sql, { org_id: O });
    expect(row!.output).toBe(long);
    expect(row!.output!.endsWith('END')).toBe(true);
  });

  test('listAwaitingAcceptance — for an observation submission the excerpts are the material', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: O, kind: 'dimension', ref: 'ta5', mode: 'external_probe' });
    await claimTask(sql, { id, worker_id: 'agent:probe' });
    await submitTask(sql, { id, agent_id: 'agent:probe', observations: [
      { content: '경쟁사가 가격을 20% 올렸다', observation_type: 'external_claim' },
      { content: '소문 하나', observation_type: 'rumor' },
    ]});
    const [row] = await listAwaitingAcceptance(sql, { org_id: O });
    expect(row!.output).toBeNull();
    expect(row!.observations).toBe(2);
    expect(row!.observation_excerpts).toContain('경쟁사가 가격을 20% 올렸다');
    // The task was claimed before submission — if null, the screen would state the false fact "submitted without a claim".
    expect(row!.self_submitted).toBe(true);
  });
});
