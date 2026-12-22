// Enforced: expiry required · resident suspension = key suspension · audit the use, not the value · tenant ⊥ resident.
// The cache must follow the credential — after a rotation the old token is not used.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  putCredential, resolveCredential, listCredentials, revokeCredential,
  credentialFingerprint, credentialsEnabled,
} from '../src/agent-credentials.ts';
import { registerAgent } from '../src/principals.ts';
import { cliCommand } from '../src/cli-hint.ts';
import type { DB } from '../src/db.ts';
import {
  makeGoogleDriveDbSAKeyProvider, makeGoogleDriveDbCredentialProvider,
  setGoogleDriveHttp, resetGoogleDriveTokenCache, resetGoogleDriveCredentialWarnings,
} from '../src/adapters/google-drive.ts';

/** agents.status is the projection of an active isolation — these tests set the projection directly to exercise the readers of it. */
async function setStatusProjection(sql: DB, agent_id: string, status: 'active' | 'suspended'): Promise<void> {
  await sql`UPDATE agents SET status = ${status} WHERE agent_id = ${agent_id}`;
}

const KEK = Buffer.alloc(32, 7);
const DAY = 86_400_000;
const SECRET = '{"client_email":"bot@x.iam.gserviceaccount.com","private_key":"PEM-SECRET-MATERIAL","token_uri":"https://oauth2.googleapis.com/token"}';

afterAll(async () => { await closeTestDb(); });
beforeEach(() => { resetGoogleDriveTokenCache(); resetGoogleDriveCredentialWarnings(); setGoogleDriveHttp(null); });

describe('expiry · rotation', () => {
  test('a credential with no expiry or one in the past **cannot even be registered**', async () => {
    const sql = await openTestDb();
    const t = now();
    const base = { org_id: 'org:a', adapter: 'google_drive', kind: 'sa_key' as const, secret: SECRET, ts: t };
    expect(putCredential(sql, { ...base, expires_at: t - 1 }, KEK)).rejects.toThrow(/expires_at/);
    expect(putCredential(sql, { ...base, expires_at: t }, KEK)).rejects.toThrow(/expires_at/);
    expect(putCredential(sql, { ...base, expires_at: NaN }, KEK)).rejects.toThrow(/expires_at/);
    await putCredential(sql, { ...base, expires_at: t + DAY }, KEK);
    expect((await resolveCredential(sql, { org_id: 'org:a', adapter: 'google_drive' }, KEK, t)).cred).not.toBeNull();
  });

  test('an expired credential is refused **with a reason, not a silent null**', async () => {
    const sql = await openTestDb();
    const t = now();
    await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'raw_token', secret: 'tok', expires_at: t + 1000, ts: t }, KEK);
    const ok = await resolveCredential(sql, { org_id: 'org:a', adapter: 'google_drive' }, KEK, t);
    expect(ok.cred?.secret).toBe('tok');
    const late = await resolveCredential(sql, { org_id: 'org:a', adapter: 'google_drive' }, KEK, t + 2000);
    expect(late.cred).toBeNull();
    expect(late.miss).toBe('expired');
  });

  test('putting it in again for the same scope is a **rotation** — the previous one is revoked and the chain remains', async () => {
    const sql = await openTestDb();
    const t = now();
    const put = (secret: string) => putCredential(sql, {
      org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive', kind: 'sa_key', secret, expires_at: t + DAY, actor: 'agent:root',
    }, KEK);
    const first = await put('K1');
    const second = await put('K2');
    expect(first.rotated_from).toBeNull();
    expect(second.rotated_from).toBe(first.id);
    expect(second.fingerprint).not.toBe(first.fingerprint);
    const all = await listCredentials(sql, { include_revoked: true });
    expect(all.filter(r => r.status === 'active')).toHaveLength(1);
    expect(all.find(r => r.id === first.id)!.revoked_at).not.toBeNull();
    expect((await resolveCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive' }, KEK)).cred!.secret).toBe('K2');
  });
});

describe('resident lifecycle = key lifecycle', () => {
  test('the credential of a suspended resident is not resolved (a reversible coupling)', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:bot', kind: 'service', org_id: 'org:a' });
    await putCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive', kind: 'sa_key', secret: SECRET, expires_at: now() + DAY }, KEK);
    expect((await resolveCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive' }, KEK)).cred).not.toBeNull();

    await setStatusProjection(sql, 'agent:bot', 'suspended');
    const s = await resolveCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive' }, KEK);
    expect(s.cred).toBeNull();
    expect(s.miss).toBe('agent_suspended');
    await setStatusProjection(sql, 'agent:bot', 'active');
    expect((await resolveCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive' }, KEK)).cred).not.toBeNull();
  });
});

describe('audit the use, not the value', () => {
  test('the plaintext is in neither the DB, the audit, nor the list — only the fingerprint remains', async () => {
    const sql = await openTestDb();
    const r = await putCredential(sql, {
      org_id: 'org:a', adapter: 'google_drive', kind: 'sa_key', secret: SECRET,
      expires_at: now() + DAY, actor: 'agent:root', reason: 'live check',
    }, KEK);
    const [row] = await sql<Array<{ enc: string }>>`SELECT enc FROM agent_credentials WHERE id = ${r.id}`;
    expect(row!.enc).not.toContain('PEM-SECRET-MATERIAL');
    expect(row!.enc).not.toContain('private_key');

    const auditRows = await sql<Array<{ meta_json: unknown; op: string }>>`
      SELECT op, meta_json FROM audit_log WHERE target_id = ${r.id}`;
    expect(auditRows.map(a => a.op)).toContain('CREDENTIAL_PUT');
    expect(JSON.stringify(auditRows)).not.toContain('PEM-SECRET-MATERIAL');
    expect(JSON.stringify(auditRows)).toContain(r.fingerprint);

    const listed = await listCredentials(sql, { org_id: 'org:a' });
    expect(JSON.stringify(listed)).not.toContain('PEM-SECRET-MATERIAL');
    expect(listed[0]).not.toHaveProperty('enc');
    expect(listed[0]!.fingerprint).toBe(credentialFingerprint(SECRET));
  });

  test('a usage trace remains (the basis for a rotation decision)', async () => {
    const sql = await openTestDb();
    const r = await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'raw_token', secret: 'tok', expires_at: now() + DAY }, KEK);
    expect((await listCredentials(sql, {}))[0]!.last_used_at).toBeNull();
    await resolveCredential(sql, { org_id: 'org:a', adapter: 'google_drive' }, KEK);
    expect((await listCredentials(sql, {}))[0]!.last_used_at).not.toBeNull();
    expect((await listCredentials(sql, {}))[0]!.id).toBe(r.id);
  });

  test('once revoked it is not resolved', async () => {
    const sql = await openTestDb();
    const r = await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'raw_token', secret: 'tok', expires_at: now() + DAY }, KEK);
    expect(await revokeCredential(sql, { id: r.id }, { actor: 'agent:root' })).toBe(1);
    expect((await resolveCredential(sql, { org_id: 'org:a', adapter: 'google_drive' }, KEK)).cred).toBeNull();
    expect(await revokeCredential(sql, { id: r.id }, {})).toBe(0);
  });
});

describe('do not mix the two axes', () => {
  test('tenant (observer) ⊥ resident (robot) — neither pulls in the other', async () => {
    const sql = await openTestDb();
    const t = now();
    await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'raw_token', secret: 'OBSERVER', expires_at: t + DAY }, KEK);
    await putCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive', kind: 'sa_key', secret: 'ROBOT', expires_at: t + DAY }, KEK);
    expect((await resolveCredential(sql, { org_id: 'org:a', adapter: 'google_drive' }, KEK)).cred!.secret).toBe('OBSERVER');
    expect((await resolveCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive' }, KEK)).cred!.secret).toBe('ROBOT');
    expect((await resolveCredential(sql, { org_id: 'org:a', agent_id: 'agent:other', adapter: 'google_drive' }, KEK)).cred).toBeNull();
  });

  test('tenants do not leak into each other', async () => {
    const sql = await openTestDb();
    await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'raw_token', secret: 'A-ONLY', expires_at: now() + DAY }, KEK);
    expect((await resolveCredential(sql, { org_id: 'org:b', adapter: 'google_drive' }, KEK)).cred).toBeNull();
    expect((await resolveCredential(sql, { org_id: 'org:a', adapter: 'linear' }, KEK)).cred).toBeNull();
  });

  test('envelope — it cannot be opened with a different KEK. But it comes back as a **reason, not an exception**', async () => {
    const sql = await openTestDb();
    await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'raw_token', secret: 'tok', expires_at: now() + DAY }, KEK);
    // If it leaked as an exception, observeAccess would absorb it as an observation failure and become a silent deny — a deployment incident would go unseen.
    const r = await resolveCredential(sql, { org_id: 'org:a', adapter: 'google_drive' }, Buffer.alloc(32, 9));
    expect(r.cred).toBeNull();
    expect(r.miss).toBe('undecryptable');
  });

  test('without a KEK a DB credential is impossible in principle — that is the switch', () => {
    expect(credentialsEnabled({ } as NodeJS.ProcessEnv)).toBe(false);
    expect(credentialsEnabled({ SEDEON_KEK: KEK.toString('base64') } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe('adapter backend — the injected credential is actually used', () => {
  test('a resident without a key is **refused instead of falling back to env** (the core of the identity model)', async () => {
    const sql = await openTestDb();
    await putCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive', kind: 'sa_key', secret: SECRET, expires_at: now() + DAY }, KEK);
    const prov = makeGoogleDriveDbSAKeyProvider(sql, KEK);
    const key = await prov.getKey('org:a', 'agent:bot', 'google_drive');
    expect(key!.client_email).toBe('bot@x.iam.gserviceaccount.com');
    expect(await prov.getKey('org:a', 'agent:bot', 'linear')).toBeNull();

    // Even with an SA key in env, it does not fall back to someone else's identity — if the fallback were alive, a resident without a key would silently read as another robot.
    const prevEnv = process.env['GOOGLE_SA_KEY_B64'];
    process.env['GOOGLE_SA_KEY_B64'] = Buffer.from(SECRET, 'utf8').toString('base64');
    const said: string[] = [];
    const orig = console.error; console.error = (...a: unknown[]) => { said.push(a.join(' ')); };
    try {
      expect(await prov.getKey('org:a', 'agent:nokey', 'google_drive')).toBeNull();
    } finally {
      console.error = orig;
      if (prevEnv === undefined) delete process.env['GOOGLE_SA_KEY_B64']; else process.env['GOOGLE_SA_KEY_B64'] = prevEnv;
    }
    expect(said.join('\n')).toMatch(/refusing/);
    expect(said.join('\n')).toContain(cliCommand('credential put --org org:a --agent agent:nokey --adapter google_drive --kind sa_key --expires-days 90',
      { token: true, stdin: 'key.json' }));
    expect(said.join('\n')).toMatch(/agent:nokey/);
  });

  test('the observer is the same — without it in the DB it does not fall back to env and is refused', async () => {
    const sql = await openTestDb();
    const prov = makeGoogleDriveDbCredentialProvider(sql, KEK);
    const prevRaw = process.env['GOOGLE_DRIVE_TOKEN'];
    process.env['GOOGLE_DRIVE_TOKEN'] = 'env-token-that-must-not-be-used';
    const said: string[] = [];
    const orig = console.error; console.error = (...a: unknown[]) => { said.push(a.join(' ')); };
    try {
      expect(await prov.getToken('org:no-cred', 'google_drive')).toBeNull();
    } finally {
      console.error = orig;
      if (prevRaw === undefined) delete process.env['GOOGLE_DRIVE_TOKEN']; else process.env['GOOGLE_DRIVE_TOKEN'] = prevRaw;
    }
    expect(said.join('\n')).toMatch(/refusing/);
    expect(said.join('\n')).toMatch(/org:no-cred/);
  });

  test('the SA token cache also reflects **key rotation** (splitting by principal only would use the old key for an hour)', async () => {
    const sql = await openTestDb();
    const { generateKeyPairSync } = await import('node:crypto');
    const { mintServiceAccountToken, setGoogleDriveSAKeyProvider, resetGoogleSaTokenCache } = await import('../src/adapters/google-drive.ts');
    const saJson = (tag: string) => JSON.stringify({
      client_email: `bot-${tag}@x.iam.gserviceaccount.com`,
      private_key: generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey,
      token_uri: 'https://oauth2.googleapis.com/token',
    });
    let minted = 0;
    setGoogleDriveHttp(async () => ({ status: 200, async json() { return { access_token: `sa-${++minted}`, expires_in: 3600 }; } }));
    resetGoogleSaTokenCache();
    const scope = { org_id: 'org:a', agent_id: 'agent:bot' };
    try {
      setGoogleDriveSAKeyProvider(makeGoogleDriveDbSAKeyProvider(sql, KEK));
      await putCredential(sql, { ...scope, adapter: 'google_drive', kind: 'sa_key', secret: saJson('v1'), expires_at: now() + DAY }, KEK);
      expect(await mintServiceAccountToken(undefined, Date.now(), scope)).toBe('sa-1');
      expect(await mintServiceAccountToken(undefined, Date.now(), scope)).toBe('sa-1');
      // Rotation — the principal stays and only the key changes. If the cache looked at the principal only, the old token would come out.
      await putCredential(sql, { ...scope, adapter: 'google_drive', kind: 'sa_key', secret: saJson('v2'), expires_at: now() + DAY }, KEK);
      expect(await mintServiceAccountToken(undefined, Date.now(), scope)).toBe('sa-2');
    } finally { setGoogleDriveSAKeyProvider(null); resetGoogleSaTokenCache(); }
  });

  test('the observer token cache **follows the credential** — after a rotation the old token is not used', async () => {
    const sql = await openTestDb();
    const t = now();
    const bundle = (rt: string) => JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: rt });
    let minted = 0;
    setGoogleDriveHttp(async () => ({ status: 200, async json() { return { access_token: `tok-${++minted}`, expires_in: 3600 }; } }));
    await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'oauth_refresh', secret: bundle('rt1'), expires_at: t + DAY }, KEK);
    const prov = makeGoogleDriveDbCredentialProvider(sql, KEK);
    expect(await prov.getToken('org:a', 'google_drive')).toBe('tok-1');
    expect(await prov.getToken('org:a', 'google_drive')).toBe('tok-1');

    await putCredential(sql, { org_id: 'org:b', adapter: 'google_drive', kind: 'oauth_refresh', secret: bundle('rt2'), expires_at: t + DAY }, KEK);
    expect(await prov.getToken('org:b', 'google_drive')).toBe('tok-2');

    await putCredential(sql, { org_id: 'org:a', adapter: 'google_drive', kind: 'oauth_refresh', secret: bundle('rt3'), expires_at: t + DAY }, KEK);
    expect(await prov.getToken('org:a', 'google_drive')).toBe('tok-3');
  });
});

describe('REST surface', () => {
  test('without the cap `credential:write` it cannot be put in · it cannot be put in without expiry · the response has no secret', async () => {
    const sql = await openTestDb();
    const { generateTestKeyPair, issueToken, clearRevokedForTest } = await import('../src/auth.ts');
    const { startServer, clearConnectionsForTest } = await import('../src/server.ts');
    clearRevokedForTest(); clearConnectionsForTest();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = 19500 + Math.floor(Math.random() * 400);
    const prevRequire = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port, kek: KEK });
    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await fetch(`http://localhost:${port}${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    try {
      await registerAgent(sql, { agent_id: 'agent:bot', kind: 'service', org_id: 'org:a' });
      const writer = (await issueToken(sql, { sub: 'agent:root', caps: ['credential:write'], privateKey })).token;
      const reader = (await issueToken(sql, { sub: 'agent:nosy', caps: ['admin:read'], privateKey })).token;
      const path = '/api/service-agents/agent:bot/credentials';
      expect((await call('POST', '/api/service-agents/agent:ghost/credentials', writer,
        { adapter: 'google_drive', kind: 'sa_key', secret: SECRET, expires_days: 30 })).status).toBe(404);
      const payload = { adapter: 'google_drive', kind: 'sa_key', secret: SECRET, expires_days: 30 };

      expect((await call('POST', path, reader, payload)).status).toBe(403);
      const noExp = await call('POST', path, writer, { adapter: 'google_drive', kind: 'sa_key', secret: SECRET });
      expect(noExp.status).toBe(400);
      expect(String(noExp.body['error'])).toMatch(/a credential without an expiry cannot be stored/);

      const ok = await call('POST', path, writer, payload);
      expect(ok.status).toBe(200);
      expect(JSON.stringify(ok.body)).not.toContain('PEM-SECRET-MATERIAL');
      expect(ok.body['fingerprint']).toBe(credentialFingerprint(SECRET));

      const listed = await call('GET', path, reader);
      expect(listed.status).toBe(200);
      expect(JSON.stringify(listed.body)).not.toContain('PEM-SECRET-MATERIAL');
      expect(JSON.stringify(listed.body)).not.toContain('"enc"');

      const tenant = await call('GET', '/api/orgs/org:x/credentials', reader);
      expect((tenant.body['rows'] as unknown[])).toHaveLength(0);

      const credId = ok.body['id'] as string;
      expect((await call('DELETE', `${path}/${credId}`, reader)).status).toBe(403);
      expect((await call('DELETE', `${path}/${credId}`, writer)).status).toBe(200);
      expect((await call('DELETE', `${path}/${credId}`, writer)).status).toBe(404);
    } finally {
      await handle.stop();
      if (prevRequire === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevRequire;
    }
  });

  test('DELETE revokes only a credential of the owner the path names — a known id under another resident or org is a 404 and stays active', async () => {
    const sql = await openTestDb();
    const { generateTestKeyPair, issueToken, clearRevokedForTest } = await import('../src/auth.ts');
    const { startServer, clearConnectionsForTest } = await import('../src/server.ts');
    clearRevokedForTest(); clearConnectionsForTest();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = 19500 + Math.floor(Math.random() * 400);
    const prevRequire = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port, kek: KEK });
    const del = async (path: string, token: string) =>
      (await fetch(`http://localhost:${port}${path}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } })).status;
    const active = async (id: string) =>
      (await listCredentials(sql, { include_revoked: true })).find((r) => r.id === id)?.status === 'active';
    try {
      await registerAgent(sql, { agent_id: 'agent:bot', kind: 'service', org_id: 'org:a' });
      await registerAgent(sql, { agent_id: 'agent:other', kind: 'service', org_id: 'org:a' });
      const t = now();
      const botCred = (await putCredential(sql, { org_id: 'org:a', agent_id: 'agent:bot', adapter: 'google_drive', kind: 'sa_key', secret: SECRET, expires_at: t + DAY }, KEK)).id;
      const orgCred = (await putCredential(sql, { org_id: 'org:a', adapter: 'slack_bot', kind: 'raw_token', secret: 'xoxb-test', expires_at: t + DAY }, KEK)).id;
      const noClaim = (await issueToken(sql, { sub: 'agent:root', caps: ['credential:write'], privateKey })).token;
      const orgB = (await issueToken(sql, { sub: 'agent:root', caps: ['credential:write'], org: 'org:b', privateKey })).token;

      expect(await del(`/api/service-agents/agent:other/credentials/${botCred}`, noClaim)).toBe(404);
      expect(await del(`/api/orgs/org:a/credentials/${botCred}`, noClaim)).toBe(404);
      expect(await del(`/api/orgs/org:b/credentials/${orgCred}`, noClaim)).toBe(404);
      expect(await del(`/api/orgs/org:a/credentials/${orgCred}`, orgB)).toBe(404);
      expect(await del(`/api/service-agents/agent:bot/credentials/${botCred}`, orgB)).toBe(404);
      expect(await active(botCred)).toBe(true);
      expect(await active(orgCred)).toBe(true);

      expect(await del(`/api/service-agents/agent:bot/credentials/${botCred}`, noClaim)).toBe(200);
      expect(await del(`/api/orgs/org:a/credentials/${orgCred}`, noClaim)).toBe(200);
      expect(await active(botCred)).toBe(false);
      expect(await active(orgCred)).toBe(false);
    } finally {
      await handle.stop();
      if (prevRequire === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevRequire;
    }
  });
});
