import {
  generateKeyPair, exportPKCS8, exportSPKI, importPKCS8, importSPKI,
  type CryptoKey,
} from 'jose';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { maxTokenTtlSec } from './auth.ts';

const ALG = 'EdDSA';
const IV_LEN = 12;          // standard GCM nonce
const TAG_LEN = 16;
/** A retiring key has to keep verifying until every token it signed has expired — so the default grace is the longest lifetime a token can be issued with, plus an hour for clocks. A shorter grace is an explicit choice (a leaked key). */
export function defaultGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  return maxTokenTtlSec(env) * 1000 + 60 * 60 * 1000;
}

export type KeyStatus = 'active' | 'retiring' | 'retired';

export interface OrgKeyMeta {
  kid: string;
  org_id: string;
  alg: string;
  status: KeyStatus;
  created_at: number;
  retiring_at: number | null;
  retired_at: number | null;
  public_pem: string;
}

/** null when absent — no per-organization key is used and signing falls back to the global key. */
export function loadKek(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env['SEDEON_KEK'];
  if (!raw || !raw.trim()) return null;
  const buf = Buffer.from(raw.trim(), 'base64');
  if (buf.length !== 32) {
    throw new Error(`loadKek: SEDEON_KEK must decode to 32 bytes (got ${buf.length}); generate via: openssl rand -base64 32`);
  }
  return buf;
}

/** Envelope-encrypts the private key with the KEK so a DB dump alone cannot decrypt it — changing this format makes already stored keys undecryptable. */
export function encryptPrivate(pkcs8Pem: string, kek: Buffer): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', kek, iv);
  const ct = Buffer.concat([cipher.update(pkcs8Pem, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ct, tag]).toString('base64');
}

export function decryptPrivate(enc: string, kek: Buffer): string {
  const buf = Buffer.from(enc, 'base64');
  if (buf.length < IV_LEN + TAG_LEN) throw new Error('decryptPrivate: ciphertext too short');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(buf.length - TAG_LEN);
  const ct = buf.subarray(IV_LEN, buf.length - TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', kek, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

export interface RotateResult { kid: string; public_pem: string; created_at: number }

export async function rotateOrgKey(
  sql: DB, org_id: string, kek: Buffer, ts: number = now(),
): Promise<RotateResult> {
  const { privateKey, publicKey } = await generateKeyPair(ALG, { extractable: true });
  const privatePem = await exportPKCS8(privateKey);
  const publicPem = await exportSPKI(publicKey);
  const enc = encryptPrivate(privatePem, kek);
  const kid = ulid(ts);

  await sql.begin(async (tx) => {
    // previous active → retiring (verification continues, signing stops)
    await tx`
      UPDATE org_keys SET status = 'retiring', retiring_at = ${ts}
       WHERE org_id = ${org_id} AND status = 'active'
    `;
    await tx`
      INSERT INTO org_keys (kid, org_id, alg, public_pem, private_enc, status, created_at)
      VALUES (${kid}, ${org_id}, ${ALG}, ${publicPem}, ${enc}, 'active', ${ts})
    `;
  });
  return { kid, public_pem: publicPem, created_at: ts };
}

export interface SigningKey { kid: string; privateKey: CryptoKey | Uint8Array }

export async function getActiveSigningKey(
  sql: DB, org_id: string, kek: Buffer,
): Promise<SigningKey | null> {
  const rows = await sql<Array<{ kid: string; private_enc: string }>>`
    SELECT kid, private_enc FROM org_keys
     WHERE org_id = ${org_id} AND status = 'active' LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  const privateKey = await importPKCS8(decryptPrivate(row.private_enc, kek), ALG);
  return { kid: row.kid, privateKey };
}

export interface VerifyKey { org_id: string; publicKey: CryptoKey | Uint8Array; status: KeyStatus }

export async function getVerifyKey(sql: DB, kid: string): Promise<VerifyKey | null> {
  const rows = await sql<Array<{ org_id: string; public_pem: string; status: KeyStatus }>>`
    SELECT org_id, public_pem, status FROM org_keys WHERE kid = ${kid} LIMIT 1
  `;
  const row = rows[0];
  if (!row || row.status === 'retired') return null;   // missing or retired → cannot verify
  const publicKey = await importSPKI(row.public_pem, ALG);
  return { org_id: row.org_id, publicKey, status: row.status };
}

// the private key (private_enc) is not included — this list goes out through admin and JWKS.
export async function listOrgKeys(sql: DB, org_id: string): Promise<OrgKeyMeta[]> {
  return await sql<Array<OrgKeyMeta>>`
    SELECT kid, org_id, alg, status, created_at, retiring_at, retired_at, public_pem
      FROM org_keys WHERE org_id = ${org_id}
     ORDER BY created_at DESC
  `;
}

export async function pruneRetiredKeys(
  sql: DB, grace_ms: number = defaultGraceMs(), ts: number = now(), opts: { org_id?: string } = {},
): Promise<number> {
  const cutoff = ts - grace_ms;
  // without org_id the keys of every organization are cleaned up — requests with an organization token must always pass org_id.
  const rows = await sql<Array<{ kid: string }>>`
    UPDATE org_keys SET status = 'retired', retired_at = ${ts}
     WHERE status = 'retiring' AND retiring_at IS NOT NULL AND retiring_at <= ${cutoff}
       ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
     RETURNING kid
  `;
  return rows.length;
}
