// The starting values are only the Mission and the starting policies — the metric vocabulary comes from packs, and Objectives/KRs are operational products.
import { test, expect, describe, afterAll } from 'bun:test';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { applyGenesis } from '../src/genesis.ts';
import { listMetrics } from '../src/okr.ts';
import { getActiveOrgMemories } from '../src/org.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:genesis';
const ROOT = join(import.meta.dir, '..');

describe('Core OS v1 #1 — Genesis (Mission + starting policies)', () => {
  test('applyGenesis → Mission + four starting policies · creates no metric or objective · audit origin=genesis', async () => {
    const sql = await openTestDb();
    const r = await applyGenesis(sql, { org_id: ORG, mission: 'Help the organization decide and follow through.', founder: 'agent:ceo' });
    expect(r.origin).toBe('genesis');
    // Policies are read from the same place attention reads them (core · organization scope · kind field) — getActiveOrgMemories picks only mission and okr.
    const kinds = (await sql<Array<{ kind: string }>>`
      SELECT meta_json->>'kind' AS kind FROM memories WHERE org_id = ${ORG} AND agent_id IS NULL AND type = 'core' AND invalid_at IS NULL`).map((m) => m.kind);
    expect(kinds.sort()).toEqual(['approval_policy', 'escalation_policy', 'mission', 'priority_policy', 'resolution_policy']);
    expect(await listMetrics(sql, ORG, { view: 'authority' })).toEqual([]);
    const audits = await sql<Array<{ reason: string; meta_json: Record<string, unknown> }>>`
      SELECT reason, meta_json FROM audit_log WHERE org_id = ${ORG} AND reason LIKE 'genesis seed %' ORDER BY ts, id`;
    expect(audits.map((a) => a.reason).sort()).toEqual(['genesis seed approval policy', 'genesis seed escalation policy', 'genesis seed priority policy', 'genesis seed resolution policy']);
    expect(audits.every((a) => a.meta_json['origin'] === 'genesis' && a.meta_json['genesis'] === true)).toBe(true);
  });

  test('CLI — the old --domain is refused with a pointer to applying a pack (nothing is written) · the old genesis packs is refused too', async () => {
    const sql = await openTestDb();
    const cli = (args: string[]) => {
      const p = Bun.spawnSync(['bun', 'run', 'src/cli.ts', ...args], { cwd: ROOT, env: process.env as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
      return { code: p.exitCode, err: p.stderr.toString() };
    };
    const withDomain = cli(['genesis', 'apply', '--mission', 'm', '--domain', 'anything', '--user', 'org:genesis-cli']);
    expect(withDomain.code).toBe(2);
    expect(withDomain.err).toContain('pack apply --name <pack> --path genesis');
    expect((await getActiveOrgMemories(sql, 'org:genesis-cli')).length).toBe(0);
    const packs = cli(['genesis', 'packs']);
    expect(packs.code).toBe(2);
    expect(packs.err).toContain('genesis apply --mission');
  });
});
