import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { ensureOrg } from '../src/perms.ts';
import {
  setObjective, registerMetric, setMetricValue, defineKR, updateKR, proposeKR,
  listKRs, leavesCommitted, isTypeDowngrade,
} from '../src/okr.ts';
import { createOrgNode } from '../src/org-node.ts';
import { injectBudget, spendBudget, adjustBudget, getBalance } from '../src/budget.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

describe('kr_type reclassification — only the direction that releases the gate needs Authority', () => {
  test('`leavesCommitted` reports the **gate change**; `isTypeDowngrade` is only a label', () => {
    // Rules 1 and 4 and OFF_TRACK convening eligibility apply only to committed — aspirational→learning is a downgrade but releases no discipline.
    expect(leavesCommitted('committed', 'learning')).toBe(true);
    expect(leavesCommitted('committed', 'aspirational')).toBe(true);
    expect(leavesCommitted('aspirational', 'learning')).toBe(false);
    expect(isTypeDowngrade('aspirational', 'learning')).toBe(true);
    expect(leavesCommitted('learning', 'committed')).toBe(false);
  });

  test('raising a KR to committed cannot skip Rule 4 (measurability)', async () => {
    const sql = await openTestDb();
    const org = 'org:sw1a';
    await ensureOrg(sql, org, org);
    await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'o', description: 'o' });
    // A learning KR with neither metric nor target — a definition that cannot pass Rule 4.
    const id = await defineKR(sql, { org_id: org, objective_ref: 'O1', description: '탐색해본다', kr_type: 'learning' });
    await expect(updateKR(sql, id, { kr_type: 'committed', changed_by: 'agent:a' }))
      .rejects.toThrow(/cannot be raised to committed/);
    expect(await updateKR(sql, id, { kr_type: 'aspirational', changed_by: 'agent:a' })).toBe(true);
    expect((await listKRs(sql, org)).find(k => k.id === id)!.kr_type).toBe('aspirational');
    await expect(updateKR(sql, id, { kr_type: 'committed', changed_by: 'agent:a' }))
      .rejects.toThrow(/cannot be raised to committed/);
  });

  test('a transition that releases the gate leaves **leaves_committed** and the reason in the audit log', async () => {
    const sql = await openTestDb();
    const org = 'org:sw1b';
    await ensureOrg(sql, org, org);
    await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'o', description: 'o' });
    await registerMetric(sql, { org_id: org, name: 'm', unit: 'count' });
    await setMetricValue(sql, { org_id: org, name: 'm', value: 1 });
    const id = await defineKR(sql, { org_id: org, objective_ref: 'O1', description: 'raise m', metric: 'm', target: 10, direction: 'increase', baseline: 0 });
    await updateKR(sql, id, { kr_type: 'learning', changed_by: 'agent:auth', reason: '자기참조 지표라 committed 불가' });
    const [row] = await sql<Array<{ meta_json: Record<string, unknown> }>>`
      SELECT meta_json FROM audit_log WHERE target_id = ${id} AND reason LIKE 'kr_type:%'`;
    const ch = row!.meta_json['kr_type_changed'] as Record<string, unknown>;
    expect(ch['leaves_committed']).toBe(true);
    expect(ch['reason']).toContain('자기참조');
  });

  test('the surfaces gate the two directions differently (REST requires Authority, the CLI refuses the leaving direction)', () => {
    const s = read('src/server.ts');
    const i = s.indexOf("app.post('/api/planning/krs/:id/reclassify'");
    expect(i).toBeGreaterThan(-1);
    const route = s.slice(i, i + 1600);
    expect(route).toContain('leavesCommitted');
    expect(route).toContain("anyGovCap(c, 'okr:write', 'okr:ratify')");
    expect(route).toContain("anyCap(capsOf(c), 'planning:propose', 'okr:write')");
    expect(route).toContain('reason required');
  });

  test('the CLI **actually** refuses leaving committed (a string check would not catch it)', async () => {
    // toContain still passes if the check is switched off with `if (false && …)` — run the CLI to confirm the refusal.
    const sql = await openTestDb();
    const org = 'org:sw1cli';
    await ensureOrg(sql, org, org);
    await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'o', description: 'o' });
    // With the gate off, defineKR makes the KR committed without adjudication — the starting point for moving it off committed.
    const id = await defineKR(sql, { org_id: org, objective_ref: 'O1', description: 'x', kr_type: 'committed' });
    const proc = Bun.spawnSync({
      cmd: ['bun', 'run', 'src/cli.ts', 'kr', 'update', id, '--type', 'learning', '--user', org],
      cwd: new URL('../', import.meta.url).pathname,
      env: { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']! },
    });
    const err = new TextDecoder().decode(proc.stderr);
    expect(proc.exitCode, `the CLI allowed leaving committed\n${err}`).toBe(2);
    expect(err).toContain('is not possible from the CLI');
    expect((await listKRs(sql, org)).find(k => k.id === id)!.kr_type).toBe('committed');
  });
});

describe('budget ADJUST — ledger correction', () => {
  test('a wrongly recorded SPEND is fixed with an offsetting entry (never deleted)', async () => {
    const sql = await openTestDb();
    const org = 'org:sw1c';
    await ensureOrg(sql, org, org);
    const node = await createOrgNode(sql, { trust_domain_id: org, label: 'team' });
    await injectBudget(sql, node, 'USD', 100);
    await spendBudget(sql, node, 'USD', 'exec-1', 30);
    expect((await getBalance(sql, node, 'USD')).remaining).toBe(70);
    await adjustBudget(sql, node, 'USD', 10, '중복 계상된 exec-1 30 중 10 되돌림');
    expect((await getBalance(sql, node, 'USD')).remaining).toBe(80);
    // The ledger is append-only — the SPEND row must remain.
    const rows = await sql<Array<{ entry_type: string; reason: string | null }>>`
      SELECT e.entry_type, e.reason FROM budget_ledger_entries e
        JOIN budget_accounts a ON a.id = e.account_id WHERE a.org_node_id = ${node} ORDER BY e.created_at`;
    expect(rows.map(r => r.entry_type)).toEqual(['ALLOCATE', 'SPEND', 'ADJUST']);
    expect(rows[2]!.reason).toContain('중복 계상');
  });

  test('a correction without a reason is refused (a row holding only an amount cannot be read)', async () => {
    const sql = await openTestDb();
    const org = 'org:sw1d';
    await ensureOrg(sql, org, org);
    const node = await createOrgNode(sql, { trust_domain_id: org, label: 'team' });
    await injectBudget(sql, node, 'USD', 10);
    await expect(adjustBudget(sql, node, 'USD', 5, '   ')).rejects.toThrow(/reason required/);
    await expect(adjustBudget(sql, node, 'USD', 0, 'zero')).rejects.toThrow(/non-zero/);
  });

  test('a correction is not blocked by the balance policy (a ledger wrongly recorded as negative must be fixable)', async () => {
    const sql = await openTestDb();
    const org = 'org:sw1e';
    await ensureOrg(sql, org, org);
    const node = await createOrgNode(sql, { trust_domain_id: org, label: 'team' });
    await injectBudget(sql, node, 'USD', 10);
    // A negative correction larger than remaining must also pass — a correction is not a *proposed spend*.
    await adjustBudget(sql, node, 'USD', -50, '누락된 외부 청구 반영');
    expect((await getBalance(sql, node, 'USD')).remaining).toBe(-40);
  });

  test('REST and CLI surfaces exist and require a reason', () => {
    const s = read('src/server.ts');
    expect(s).toContain("app.post('/api/budget/adjust'");
    const i = s.indexOf("app.post('/api/budget/adjust'");
    expect(s.slice(i, i + 700)).toContain('budgetWrite');
    expect(s.slice(i, i + 700)).toContain('reason required');
    const c = read('src/cli.ts');
    expect(c).toContain("sub === 'adjust'");
    expect(c).toContain('--reason required — a correction with only an amount');
  });
});

describe('what let the CLI skip the ladder', () => {
  test('`kr propose` lands as a proposal (independent of the env gate)', async () => {
    const sql = await openTestDb();
    const org = 'org:sw1f';
    await ensureOrg(sql, org, org);
    await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'o', description: 'o' });
    await registerMetric(sql, { org_id: org, name: 'm2', unit: 'count' });
    await setMetricValue(sql, { org_id: org, name: 'm2', value: 1 });
    const prev = process.env['SEDEON_KR_REVIEW'];
    delete process.env['SEDEON_KR_REVIEW'];
    try {
      const direct = await defineKR(sql, { org_id: org, objective_ref: 'O1', description: 'raise m2 direct', metric: 'm2', target: 10, direction: 'increase', baseline: 0 });
      const [d] = await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${direct}`;
      expect(d!.review_status).toBe('active');

      const r = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: org, objective_ref: 'O1', description: 'raise m2', metric: 'm2', target: 10, direction: 'increase', baseline: 0 });
      expect(r.review_status).not.toBe('active');
      const [p] = await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${r.id}`;
      expect(p!.review_status).not.toBe('active');
    } finally { if (prev !== undefined) process.env['SEDEON_KR_REVIEW'] = prev; }
  });

  test('the CLI kr block has neither a direct route (define) nor ratification (ratification happens where Authority lives)', () => {
    const c = read('src/cli.ts');
    // Look only inside the kr block — ratify also appears in the metric command, so a whole-file search would match the wrong thing.
    const start = c.indexOf("if (cmd === 'kr') {");
    expect(start).toBeGreaterThan(-1);
    const block = c.slice(start, c.indexOf("if (cmd === '", start + 20));
    expect(block).toContain("sub === 'propose'");
    expect(block).not.toContain("sub === 'define'");
    // The CLI talks to the DB directly, so putting ratify here would bypass the Authority gate.
    expect(block).not.toContain("sub === 'ratify'");
    expect(c).toContain('kr <propose|');
  });

  test('record — `sedeon metric ratify` has the same shape and has not been touched yet', () => {
    // Pins the current state where metric can be both proposed and ratified from the CLI — fixing it breaks this test.
    const c = read('src/cli.ts');
    const start = c.indexOf("if (cmd === 'metric') {");
    expect(start).toBeGreaterThan(-1);
    const block = c.slice(start, c.indexOf("if (cmd === '", start + 20));
    expect(block, 'if ratify is gone from the metric CLI, update this record').toContain("sub === 'ratify'");
  });
});
