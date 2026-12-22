import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { readPackage, admitExtension, type PackageRead } from '../src/extension-package.ts';
import { recordInstall, currentInstall, installHistory, setInstallEnabled, livePointers, auditRefusal, admitContext } from '../src/extension-installs.ts';
import { putCredential } from '../src/agent-credentials.ts';
import { queryAudit } from '../src/perms.ts';
import { seedOrg } from './adversarial/_helpers.ts';

const KEK = Buffer.alloc(32, 7);
let ROOT = '';
const io = { method: 'GET', host: 'api.acme.example', path: '/v1/items' };
const manifest = (version: string, tools: unknown[] = [{ name: 'acme.list', effect: 'read', description: 'reads items', requests: [io] }]) => JSON.stringify({
  manifest_version: 1, kind: 'adapter', host_api: 1, name: 'acme', version, license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [],
  tools, data_processing: { receives: ['item records'], purpose: 'listing', sends_to: [], retention: 'none', deletion: 'n/a' },
});
function pkg(dir: string, version: string, code = 'export default {};\n'): PackageRead {
  const d = path.join(ROOT, dir);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'manifest.json'), manifest(version));
  fs.writeFileSync(path.join(d, 'index.ts'), code);
  return readPackage('adapter', dir, ROOT);
}
const attestation = { sub: 'operator:test', jti: 'j1', reason: '운영자가 직접 둔 패키지', authorized: true };
function admitted(r: PackageRead) {
  const a = admitExtension('adapter', r, { status: 'none' }, { reservedNames: new Set() }, { expect_sha256: r.content_sha256, attestation });
  if (!a.admitted) throw new Error(`fixture not admitted: ${a.reason} ${a.message}`);
  return a;
}
const install = (sql: DB, r: PackageRead, ts?: number) =>
  recordInstall(sql, { kind: 'adapter', read: r, admission: admitted(r), installed_by: 'operator:test', installed_jti: 'j1', ...(ts ? { ts } : {}) });
const rows = async (sql: DB): Promise<number> => (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM extension_installs`)[0]!.n;

beforeAll(() => { ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-ext-ledger-')); });
afterAll(async () => { fs.rmSync(ROOT, { recursive: true, force: true }); await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

describe('single writer of the install ledger', () => {
  test('first install = one ledger row + pointer + audit', async () => {
    const sql = await openTestDb();
    const r = pkg('acme', '1.0.0');
    const out = await install(sql, r);
    expect(out.unchanged).toBe(false);
    const [ptr] = await sql`SELECT provider, module, version, enabled, install_id FROM adapter_packages WHERE provider = 'acme'`;
    expect(ptr).toEqual({ provider: 'acme', module: 'acme/index.ts', version: '1.0.0', enabled: true, install_id: out.install_id });
    const cur = await currentInstall(sql, 'adapter', 'acme');
    expect(cur.legacy).toBe(false);
    expect(cur.install).toMatchObject({ id: out.install_id, package_id: 'local/acme', origin_tier: 'local', origin_basis: 'operator_attested',
      reason: '운영자가 직접 둔 패키지', signature_status: 'none', conformance_status: 'not_run', isolation_status: 'not_applied',
      content_sha256: r.content_sha256, installed_by: 'operator:test', installed_jti: 'j1', replaces_install_id: null });
    const aud = await queryAudit(sql, { op: 'ADAPTER_INSTALLED' });
    expect(aud).toHaveLength(1);
    expect(aud[0]!.meta_json).toMatchObject({ install_id: out.install_id, package_id: 'local/acme', origin_tier: 'local', origin_basis: 'operator_attested', previous: null });
  });

  test('reinstalling the same bytes adds no new row (enables it if it was off) · different bytes = new row + chain + previous', async () => {
    const sql = await openTestDb();
    const v1 = pkg('acme', '1.0.0');
    const a = await install(sql, v1);
    expect(await setInstallEnabled(sql, 'adapter', 'acme', false, 'operator:test', '점검')).toBe(true);
    const again = await install(sql, v1);
    expect(again).toEqual({ install_id: a.install_id, unchanged: true });
    expect(await rows(sql)).toBe(1);
    expect((await sql`SELECT enabled FROM adapter_packages WHERE provider = 'acme'`)[0]!.enabled).toBe(true);
    const v2 = pkg('acme', '1.1.0', 'export default { v: 2 };\n');
    const b = await install(sql, v2);
    expect(b.unchanged).toBe(false);
    expect(await rows(sql)).toBe(2);
    const hist = await installHistory(sql, 'adapter', 'acme');
    expect(hist.map(h => [h.version, h.replaces_install_id])).toEqual([['1.1.0', a.install_id], ['1.0.0', null]]);
    const last = (await queryAudit(sql, { op: 'ADAPTER_INSTALLED' })).at(-1)!;
    expect(last.meta_json).toMatchObject({ install_id: b.install_id, previous: { install_id: a.install_id, version: '1.0.0', content_sha256: v1.content_sha256 } });
  });

  test('a rolling-back reinstall is also a new row', async () => {
    const sql = await openTestDb();
    const v1 = pkg('acme', '1.0.0');
    const a = await install(sql, v1, now() - 2000);
    await install(sql, pkg('acme', '1.1.0', 'export default { v: 2 };\n'), now() - 1000);
    const back = await install(sql, pkg('acme', '1.0.0'));
    expect(back.unchanged).toBe(false);
    expect(back.install_id).not.toBe(a.install_id);
    expect(await rows(sql)).toBe(3);
  });

  test('legacy pointer · the source of truth for turning off is the DB', async () => {
    const sql = await openTestDb();
    const t = now();
    await sql`INSERT INTO adapter_packages (provider, module, enabled, installed_at, updated_at) VALUES ('old', 'old.ts', TRUE, ${t}, ${t})`;
    expect(await currentInstall(sql, 'adapter', 'old')).toEqual({ install: null, enabled: true, legacy: true, module: 'old.ts' });
    expect(await currentInstall(sql, 'adapter', 'none')).toEqual({ install: null, enabled: null, legacy: false, module: null });
    const a = await install(sql, pkg('acme', '1.0.0'));
    expect(await setInstallEnabled(sql, 'adapter', 'acme', false, 'operator:test')).toBe(true);
    const live = await livePointers(sql, 'adapter', ['acme', 'old', 'missing']);
    expect([...live.entries()].sort()).toEqual([['acme', { install_id: a.install_id, enabled: false }], ['old', { install_id: null, enabled: true }]]);
    const dis = (await queryAudit(sql, { op: 'ADAPTER_DISABLED' })).at(-1)!;
    expect(dis.meta_json).toEqual({ install_id: a.install_id });
    expect(await setInstallEnabled(sql, 'adapter', 'missing', true, 'operator:test')).toBe(false);
  });

  test('a refusal audit is written once per hour for the same (op, name, reason, bytes)', async () => {
    const sql = await openTestDb();
    const base = { kind: 'adapter' as const, name: 'acme', reason: 'hash_mismatch' as const, message: 'x', package_dir: 'acme', observed_sha256: 'a'.repeat(64), host_role: 'mcp', actor: 'system:boot' };
    const t = now();
    expect(await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', base, t)).toBe(true);
    expect(await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', base, t + 60_000)).toBe(false);
    expect(await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', { ...base, observed_sha256: 'b'.repeat(64) }, t + 60_000)).toBe(true);
    expect(await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', base, t + 3_700_000)).toBe(true);
    // A refusal that did not read the bytes (no observed) follows the same rule — comparing with = makes NULLs unequal, so rows pile up on every boot.
    const legacy = { ...base, reason: 'legacy_no_install_record' as const, observed_sha256: null };
    expect(await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', legacy, t)).toBe(true);
    expect(await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', legacy, t + 60_000)).toBe(false);
    expect(await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', { ...legacy, kind: 'connector' }, t + 60_000)).toBe(true);
    expect(await queryAudit(sql, { op: 'EXTENSION_LOAD_REFUSED' })).toHaveLength(5);
  });

  test('DB facts for the verdict — previous version tools · hash of the same version · active credentials · bytes a third-party signature was seen on', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:ledger', ['agent:s1', 'agent:s2', 'agent:s3']);
    const v1 = pkg('acme', '1.0.0');
    const a = await install(sql, v1);
    const base = { org_id: 'org:ledger', agent_id: 'agent:s1', adapter: 'acme', kind: 'raw_token' as const, actor: 'op' };
    await putCredential(sql, { ...base, secret: 'live', expires_at: now() + 86_400_000 }, KEK);
    // Expired ones are not counted — putCredential does not accept a past expiry, so SQL imitates time having passed.
    const exp = await putCredential(sql, { ...base, agent_id: 'agent:s2', secret: 'old', expires_at: now() + 86_400_000 }, KEK);
    await sql`UPDATE agent_credentials SET expires_at = ${now() - 1000} WHERE id = ${exp.id}`;
    const rev = await putCredential(sql, { ...base, agent_id: 'agent:s3', secret: 'gone', expires_at: now() + 86_400_000 }, KEK);
    await sql`UPDATE agent_credentials SET status = 'revoked', revoked_at = ${now()} WHERE id = ${rev.id}`;
    const v2 = pkg('acme', '1.0.0', 'export default { changed: true };\n');
    await auditRefusal(sql, 'EXTENSION_INSTALL_REFUSED', { kind: 'adapter', name: 'acme', reason: 'community_code_requires_isolation', message: 'x', package_dir: 'acme',
      observed_sha256: v2.content_sha256, signature_key: 'k-third', host_role: 'serve', actor: 'operator:test' });
    const ctx = await admitContext(sql, 'adapter', 'acme', v2, new Set(['memory']), 'local/acme');
    expect(ctx).toEqual({
      reservedNames: new Set(['memory']),
      previous: { package_id: 'local/acme', content_sha256: v1.content_sha256, tools: [{ name: 'acme.list', effect: 'read' }] },
      sameVersionHashes: [v1.content_sha256],
      activeCredentials: 1,
      thirdPartySignatureSeen: true,
      packageIdOwner: null,
    });
    // The version-reuse check is within (kind, package_id) — even with the same name and version, facts of a different kind are not counted.
    expect((await admitContext(sql, 'pack', 'acme', v2, new Set(), 'local/acme')).sameVersionHashes).toEqual([]);
    expect(a.unchanged).toBe(false);
    const ad = admitExtension('adapter', v2, { status: 'none' }, ctx, { expect_sha256: v2.content_sha256, attestation });
    expect(ad.admitted ? 'admitted' : ad.reason).toBe('third_party_signature_seen');
  });
});
