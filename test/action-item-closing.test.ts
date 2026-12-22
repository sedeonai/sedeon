// The owner closes it — if the acceptance gate were copied, every meeting item would need a human and starve.
// Instead the completion is recorded as self-reported, and EXPLORATION Coverage does not count it as verified evidence.
import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { ensureOrg } from '../src/perms.ts';
import { createActionItem, completeActionItem, abandonActionItem, startActionItem, listOpenActions, getActionItem } from '../src/actions.ts';
import { getExplorationCoverage } from '../src/purpose-views.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

describe('a closing path exists', () => {
  test('the owner closes it pending → in_progress → done', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:ai1', 'org:ai1');
    const id = await createActionItem(sql, { org_id: 'org:ai1', description: '조사한다', owner: 'agent:o', source_kind: 'meeting' });
    expect((await listOpenActions(sql, 'org:ai1')).map(a => a.id)).toEqual([id]);
    expect(await startActionItem(sql, id, { actor: 'agent:o' })).toBe(true);
    expect(await completeActionItem(sql, id, { actor: 'agent:o' })).toBe(true);
    expect((await getActionItem(sql, id))!.status).toBe('done');
    expect((await listOpenActions(sql, 'org:ai1')).length).toBe(0);
  });

  test('abandoning needs a reason (dropping silently makes the promise disappear)', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:ai2', 'org:ai2');
    const id = await createActionItem(sql, { org_id: 'org:ai2', description: 'x', owner: 'agent:o' });
    await abandonActionItem(sql, id, { actor: 'agent:o', reason: '전제가 바뀌었다' });
    const [ev] = await sql<Array<{ reason: string | null }>>`
      SELECT reason FROM audit_log WHERE op = 'ACTION_ABANDONED' AND target_id = ${id}`;
    expect(ev!.reason).toContain('전제가 바뀌었다');
    const s = read('src/server.ts');
    const i = s.indexOf("app.post('/api/actions/:id/abandon'");
    expect(s.slice(i, i + 600)).toContain('reason required');
  });

  test('all three surfaces exist and the **owner themselves** is the gate (not a cap)', () => {
    const s = read('src/server.ts');
    for (const v of ['start', 'complete', 'abandon']) expect(s).toContain(`app.post('/api/actions/:id/${v}'`);
    expect(s).toContain("it.owner !== actorOf(c)");
    const m = read('src/mcp-server.ts');
    for (const t of ['action.list', 'action.start', 'action.complete', 'action.abandon']) {
      expect(m).toContain(`registerTool('${t}'`);
    }
    // Gating by cap would keep the resident that took the item from closing it. A single toContain would still pass if one of the three dropped the check, so each tool's body is sliced and checked.
    for (const t of ['action.start', 'action.complete', 'action.abandon']) {
      const i = m.indexOf(`registerTool('${t}'`);
      expect(i, `${t} is missing`).toBeGreaterThan(-1);
      const next = m.indexOf("registerTool('", i + 20);
      const body = m.slice(i, next > 0 ? next : i + 3000);
      expect(body, `${t} has no owner check — someone else's item could be closed`).toContain("only the owner ('");
    }
  });

  test('an item that belongs to someone else cannot be closed', () => {
    // The core does not look at the owner (the caller decides) — the surface checks it.
    const s = read('src/server.ts');
    const i = s.indexOf('const actionActor =');
    expect(i).toBeGreaterThan(-1);
    expect(s.slice(i, i + 700)).toContain('can change its status');
  });
});

describe('self-report is not counted as verified evidence', () => {
  async function seedExploration(org: string, items: Array<{ owner: string; closer: string | null }>): Promise<Awaited<ReturnType<typeof openTestDb>>> {
    const sql = await openTestDb();
    await ensureOrg(sql, org, org);
    for (const it of items) {
      const id = await createActionItem(sql, { org_id: org, description: 'explore', owner: it.owner, execution_purpose: 'EXPLORATION' });
      if (it.closer === null) {
        await completeActionItem(sql, id, {});
      } else {
        await completeActionItem(sql, id, { actor: it.closer });
      }
    }
    return sql;
  }

  test('closed by the owner counts as self_reported', async () => {
    const sql = await seedExploration('org:ai5', [{ owner: 'agent:o', closer: 'agent:o' }]);
    const cov = await getExplorationCoverage(sql, 'org:ai5');
    expect(cov.explored).toBe(1);
    expect(cov.explored_by).toEqual({ self_reported: 1, independently_closed: 0, unattributed: 0 });
    // coverage_rate is the closed ratio, so it is 1, but verified_rate is 0 — self-report is not counted as verified evidence.
    expect(cov.coverage_rate).toBe(1);
    expect(cov.verified_rate).toBe(0);
  });

  test('closed by someone else counts as independently_closed', async () => {
    const sql = await seedExploration('org:ai6', [{ owner: 'agent:o', closer: 'agent:reviewer' }]);
    const cov = await getExplorationCoverage(sql, 'org:ai6');
    expect(cov.explored_by).toEqual({ self_reported: 0, independently_closed: 1, unattributed: 0 });
    expect(cov.verified_rate).toBe(1);
  });

  test('if it is unknown who closed it, it is **counted as unknown** (no pretending to know)', async () => {
    const sql = await seedExploration('org:ai7', [{ owner: 'agent:o', closer: null }]);
    const cov = await getExplorationCoverage(sql, 'org:ai7');
    expect(cov.explored_by).toEqual({ self_reported: 0, independently_closed: 0, unattributed: 1 });
    expect(cov.verified_rate).toBe(0);
  });

  test('the three sum to explored (no column drops out)', async () => {
    const sql = await seedExploration('org:ai8', [
      { owner: 'agent:a', closer: 'agent:a' }, { owner: 'agent:b', closer: 'agent:b' },
      { owner: 'agent:c', closer: 'agent:rev' }, { owner: 'agent:d', closer: null },
    ]);
    const cov = await getExplorationCoverage(sql, 'org:ai8');
    const b = cov.explored_by;
    expect(b.self_reported + b.independently_closed + b.unattributed).toBe(cov.explored);
    expect(b).toEqual({ self_reported: 2, independently_closed: 1, unattributed: 1 });
    expect(cov.verified_rate).toBeCloseTo(1 / 4, 6);
  });

  test('an open item stays in the frontier and falls in none of the branches', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:ai9', 'org:ai9');
    await createActionItem(sql, { org_id: 'org:ai9', description: 'open one', owner: 'agent:o', execution_purpose: 'EXPLORATION' });
    const done = await createActionItem(sql, { org_id: 'org:ai9', description: 'closed one', owner: 'agent:o', execution_purpose: 'EXPLORATION' });
    await completeActionItem(sql, done, { actor: 'agent:o' });
    const cov = await getExplorationCoverage(sql, 'org:ai9');
    expect(cov.frontier).toBe(2);
    expect(cov.pending).toBe(1);
    expect(cov.explored).toBe(1);
    expect(cov.coverage_rate).toBe(0.5);
    expect(cov.verified_rate).toBe(0);
  });

  test('the `action_items` table has no completed_by column (who closed it is an event)', async () => {
    const sql = await openTestDb();
    const cols = (await sql<Array<{ column_name: string }>>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'action_items'`).map(c => c.column_name);
    // status is a projection of state, who closed it is event provenance — do not mix them.
    for (const forbidden of ['completed_by', 'closed_by', 'self_reported']) expect(cols).not.toContain(forbidden);
    expect(cols).toContain('status');
    void now;
  });
});
