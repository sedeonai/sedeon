import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  recordExplorationTask, completeDeterministic,
  explorationDebt, surfaceExplorationDebt, EXPLORATION_STALE_MS_DEFAULT,
} from '../src/exploration.ts';
import { claimTask, submitTask, listAvailableTasks } from '../src/execqueue.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:expl';

describe('Exploration Debt Projection (execution_tasks)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('recordExplorationTask — dedup (does not create a duplicate for a live task with the same org,ref,mode)', async () => {
    const sql = await openTestDb();
    const a = await recordExplorationTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'd1', lane: 'explore', mode: 'internal_recall' });
    const b = await recordExplorationTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'd1', lane: 'explore', mode: 'internal_recall' });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.id).toBe(a.id);
  });

  test('ED-2: lifecycle — pending→claimed→submitted, Worker seam(execqueue)', async () => {
    const sql = await openTestDb();
    const { id } = await recordExplorationTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'd2', lane: 'explore', mode: 'internal_recall' });
    expect(await claimTask(sql, { id, worker_id: 'agent:research-bot' })).not.toBeNull();
    expect(await claimTask(sql, { id, worker_id: 'agent:x' })).toBeNull();
    expect(await submitTask(sql, { id, agent_id: 'agent:research-bot', observations: [{ content: 'done' }] })).toBe(1);
    const d = await explorationDebt(sql, ORG);
    // submitted is neither done nor debt — the observation is recorded and what remains is the acceptor's pending verdict.
    expect(d.submitted).toBe(1);
    expect(d.done).toBe(0);
    expect(d.pending + d.claimed).toBe(0);
    expect(d.debt).toBe(0);
  });

  test('deterministic mode auto-completion → Debt decreases / actor mode (pending) → Debt accumulates', async () => {
    const sql = await openTestDb();
    const t = now();
    const old = t - EXPLORATION_STALE_MS_DEFAULT - 1000;
    await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, label, lane, mode, status, created_at, updated_at)
              VALUES ('e-det', ${ORG}, 'active_dimension','d3',null,'explore','recluster','pending',${old},${old}),
                     ('e-act', ${ORG}, 'active_dimension','d4',null,'explore','internal_recall','pending',${old},${old})`;
    expect(await completeDeterministic(sql, { org_id: ORG, ref: 'd3', mode: 'recluster' })).toBe(1);
    const d = await explorationDebt(sql, ORG, { nowTs: t });
    expect(d.done).toBe(1);
    expect(d.debt).toBe(1);
    expect(d.oldest_pending_age_ms).toBeGreaterThan(EXPLORATION_STALE_MS_DEFAULT);
  });

  test('surfaceExplorationDebt — EXPLORATION_DEBT_HIGH audit when over the threshold', async () => {
    const sql = await openTestDb();
    const t = now();
    const old = t - EXPLORATION_STALE_MS_DEFAULT - 1000;
    for (const ref of ['a', 'b', 'c', 'd']) {
      await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, lane, mode, status, created_at, updated_at)
                VALUES (${'e-' + ref}, ${ORG}, 'active_dimension', ${ref}, 'explore', 'internal_recall', 'pending', ${old}, ${old})`;
    }
    const r = await surfaceExplorationDebt(sql, ORG, { nowTs: t });
    expect(r.debt).toBe(4);
    expect(r.surfaced).toBe(true);
    const aud = (await queryAudit(sql, { op: 'EXPLORATION_DEBT_HIGH' })).filter(a => a.target_id === ORG);
    expect(aud.length).toBe(1);
  });

  test('debt counts only what is past stale — a freshly created unfulfilled one is not debt (propagation margin)', async () => {
    const sql = await openTestDb();
    const t = now();
    await recordExplorationTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'fresh', lane: 'explore', mode: 'internal_recall' }, t);
    const d = await explorationDebt(sql, ORG, { nowTs: t });
    expect(d.pending).toBe(1);
    expect(d.debt).toBe(0);
  });

  test('Worker path — list→claim→submit → observation recorded + submitted (Debt↓)', async () => {
    const sql = await openTestDb();
    const { id } = await recordExplorationTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'dim-x', label: 'explore dim-x', lane: 'explore', mode: 'internal_recall' });
    const claimable = await listAvailableTasks(sql, { org_id: ORG });
    expect(claimable.map(r => r.id)).toContain(id);
    expect(await claimTask(sql, { id, worker_id: 'agent:research-bot' })).not.toBeNull();
    const n = await submitTask(sql, { id, agent_id: 'agent:research-bot', observations: [{ content: 'explored dim-x: found evidence Y', observation_type: 'external_claim' }] });
    expect(n).toBe(1);
    const d = await explorationDebt(sql, ORG);
    expect(d.submitted).toBe(1);
    expect(d.pending + d.claimed).toBe(0);
    expect(d.debt).toBe(0);
    const obs = await sql`SELECT * FROM events WHERE org_id=${ORG} AND kind='observation' AND meta_json->>'execution_task_id' = ${id}`;
    expect(obs.length).toBe(1);
    expect((obs[0] as { meta_json: { observation_type: string } }).meta_json.observation_type).toBe('external_claim');
    let err: Error | null = null;
    try { await submitTask(sql, { id, agent_id: 'agent:x', observations: [{ content: 'dup' }] }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toContain('already submitted');
  });
});
