// A refusal is checked with try/catch — expect(sql template).rejects can hang.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

type Row = Record<string, unknown>;
const base = (over: Row = {}): Row => ({
  id: 'ei-1', kind: 'adapter', name: 'acme', package_id: 'local/acme', version: '1.0.0', package_dir: 'acme', entry: 'index.ts',
  content_sha256: 'c'.repeat(64), manifest_sha256: 'm'.repeat(64), manifest_raw: '{"name":"acme"}', files: [],
  origin_tier: 'local', origin_basis: 'operator_attested', reason: '운영자가 직접 쓴 어댑터', signature_status: 'none',
  conformance_status: 'not_run', isolation_status: 'not_applied', installed_by: 'operator:test', installed_at: now(), ...over,
});
async function insert(sql: DB, r: Row): Promise<string | null> {
  try {
    await sql`INSERT INTO extension_installs ${sql(r as never, Object.keys(r) as never)}`;
    return null;
  } catch (e) { return (e as Error).message; }
}
async function fails(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; } catch (e) { return (e as Error).message; }
}

describe('extension install ledger — table constraints', () => {
  test('control — one version of a local adapter with operator attestation (with a reason) goes in', async () => {
    const sql = await openTestDb();
    expect(await insert(sql, base())).toBeNull();
    const [row] = await sql`SELECT origin_tier, origin_basis, security_status FROM extension_installs WHERE id = 'ei-1'`;
    expect(row).toEqual({ origin_tier: 'local', origin_basis: 'operator_attested', security_status: 'normal' });
  });

  test('the tier cannot disagree with the scope of package_id', async () => {
    const sql = await openTestDb();
    expect(await insert(sql, base({ package_id: 'official/acme' }))).toMatch(/check constraint/);
    expect(await insert(sql, base({ id: 'ei-2', package_id: 'community/someone/acme', origin_tier: 'community', origin_basis: 'publisher_claimed', reason: null }))).toBeNull();
  });

  test('operator_attested does not hold without a reason', async () => {
    const sql = await openTestDb();
    expect(await insert(sql, base({ reason: null }))).toMatch(/check constraint/);
    expect(await insert(sql, base({ reason: '   ' }))).toMatch(/check constraint/);
  });

  test('a pack has no entry or isolation fields, and code has both', async () => {
    const sql = await openTestDb();
    const pack = { kind: 'pack', entry: null, isolation_status: null, conformance_status: 'passed' };
    expect(await insert(sql, base({ ...pack, id: 'p-ok' }))).toBeNull();
    expect(await insert(sql, base({ ...pack, id: 'p-entry', entry: 'index.ts' }))).toMatch(/check constraint/);
    expect(await insert(sql, base({ ...pack, id: 'p-iso', isolation_status: 'not_applied' }))).toMatch(/check constraint/);
    expect(await insert(sql, base({ id: 'a-noiso', isolation_status: null }))).toMatch(/check constraint/);
  });

  test('append-only — only security_status can change and rows cannot be deleted', async () => {
    const sql = await openTestDb();
    expect(await insert(sql, base())).toBeNull();
    expect(await fails(() => sql`UPDATE extension_installs SET name = 'other' WHERE id = 'ei-1'`)).toMatch(/append-only.*only security_status/);
    expect(await fails(() => sql`UPDATE extension_installs SET reason = '나중에 바꾼 사유' WHERE id = 'ei-1'`)).toMatch(/append-only/);
    expect(await fails(() => sql`DELETE FROM extension_installs WHERE id = 'ei-1'`)).toMatch(/append-only.*cannot be removed/);
    expect(await fails(() => sql`UPDATE extension_installs SET security_status = 'revoked' WHERE id = 'ei-1'`)).toBeNull();
    const [row] = await sql`SELECT name, security_status FROM extension_installs WHERE id = 'ei-1'`;
    expect(row).toEqual({ name: 'acme', security_status: 'revoked' });
  });

  test('the current-version pointer points only at ledger rows · there is a lineage column', async () => {
    const sql = await openTestDb();
    expect(await insert(sql, base())).toBeNull();
    const t = now();
    expect(await fails(() => sql`INSERT INTO adapter_packages (provider, module, enabled, installed_at, updated_at, install_id) VALUES ('acme', 'acme/index.ts', TRUE, ${t}, ${t}, 'ei-1')`)).toBeNull();
    expect(await fails(() => sql`INSERT INTO connector_packages (kind, module, enabled, installed_at, updated_at, install_id) VALUES ('acme_kind', 'acme/index.ts', TRUE, ${t}, ${t}, 'nope')`)).toMatch(/foreign key/);
    const cols = await sql<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.columns
       WHERE column_name = 'extension_install_id' AND table_name IN ('resource_reads', 'resource_writes', 'metric_observations') ORDER BY table_name`;
    expect(cols.map(c => c.table_name)).toEqual(['metric_observations', 'resource_reads', 'resource_writes']);
  });
});
