import type { DB } from './db.ts';
import { now } from './db.ts';
import { SignJWT, jwtVerify, decodeProtectedHeader } from 'jose';
import { createHash } from 'node:crypto';
import { getActiveSigningKey, getVerifyKey } from './orgkeys.ts';

const ALG = 'EdDSA';

export type ArtifactType = 'belief' | 'fact' | 'message' | 'governance';

export function sha256b64url(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('base64url');
}

export interface SignArtifactInput {
  atype: ArtifactType;
  aid: string;
  org: string;
  content: string;       // only the hash goes into the signature — the receiver gets the content separately and compares
  holder?: string;
}

/** Throws if there is no signing key — the caller calls it only when a KEK exists and signing is required. */
export async function signArtifact(
  sql: DB, input: SignArtifactInput, kek: Buffer, ts: number = now(),
): Promise<string> {
  const key = await getActiveSigningKey(sql, input.org, kek);
  if (!key) throw new Error(`provenance: no active signing key for org ${input.org}`);
  const iat = Math.floor(ts / 1000);
  return await new SignJWT({
    atype: input.atype, aid: input.aid, org: input.org,
    h: sha256b64url(input.content), ...(input.holder ? { holder: input.holder } : {}),
  })
    .setProtectedHeader({ alg: ALG, kid: key.kid })
    .setIssuedAt(iat)
    .sign(key.privateKey);
}

export type VerifyResult =
  | { ok: true; source_org: string; atype: string; aid: string; holder?: string }
  | { ok: false; reason: 'bad_signature' | 'unknown_key' | 'org_mismatch' | 'hash_mismatch' | 'malformed' };

/** Uses only the public key — the receiving node must be able to verify without a KEK. */
export async function verifyArtifact(sql: DB, jws: string, content: string): Promise<VerifyResult> {
  let kid: string | undefined;
  try {
    kid = decodeProtectedHeader(jws).kid;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!kid) return { ok: false, reason: 'malformed' };

  const vk = await getVerifyKey(sql, kid);
  if (!vk) return { ok: false, reason: 'unknown_key' };

  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(jws, vk.publicKey, { algorithms: [ALG] }) as unknown as { payload: Record<string, unknown> });
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }

  // the key's org and the payload's org must match — otherwise A's key could impersonate B's provenance.
  if (payload['org'] !== vk.org_id) return { ok: false, reason: 'org_mismatch' };
  if (payload['h'] !== sha256b64url(content)) return { ok: false, reason: 'hash_mismatch' };

  return {
    ok: true,
    source_org: payload['org'] as string,
    atype: payload['atype'] as string,
    aid: payload['aid'] as string,
    ...(payload['holder'] ? { holder: payload['holder'] as string } : {}),
  };
}
