import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { generateKeyPair, exportPKCS8, exportSPKI } from 'jose';
import { loadKeysFromEnv, keyFingerprint } from './auth.ts';
import { loadKek } from './orgkeys.ts';

export const KEY_FILES = {
  privatePem: { name: 'sedeon-auth-private.pem', envName: 'SEDEON_AUTH_PRIVATE_KEY_PEM', mode: 0o600 },
  publicPem: { name: 'sedeon-auth-public.pem', envName: 'SEDEON_AUTH_PUBLIC_KEY_PEM', mode: 0o644 },
  kek: { name: 'sedeon-kek.b64', envName: 'SEDEON_KEK', mode: 0o600 },
} as const;
type KeyFile = keyof typeof KEY_FILES;

export class KeysExistError extends Error {
  constructor(public readonly existing: string[]) {
    super(`refusing to overwrite existing key file(s): ${existing.join(', ')}`);
    this.name = 'KeysExistError';
  }
}

export interface KeysInitResult {
  dir: string;
  files: Record<KeyFile, string>;
  /** RFC 7638 thumbprint prefix — the only key-derived value in the result; `keys init --json` prints the result whole, so never add key material. */
  fingerprint: string;
  dir_open_to_others: boolean;
}

export async function keysInit(dir: string): Promise<KeysInitResult> {
  const files = Object.fromEntries(
    (Object.keys(KEY_FILES) as KeyFile[]).map(k => [k, join(dir, KEY_FILES[k].name)]),
  ) as Record<KeyFile, string>;
  const existing = Object.values(files).filter(p => existsSync(p));
  if (existing.length) throw new KeysExistError(existing);

  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const body: Record<KeyFile, string> = {
    privatePem: await exportPKCS8(privateKey),
    publicPem: await exportSPKI(publicKey),
    kek: randomBytes(32).toString('base64'),
  };
  // Load them with the server's own loaders before anything touches the disk.
  const loaded = await loadKeysFromEnv({
    [KEY_FILES.privatePem.envName]: body.privatePem, [KEY_FILES.publicPem.envName]: body.publicPem,
  });
  if (loadKek({ [KEY_FILES.kek.envName]: body.kek })?.length !== 32) throw new Error('keys init: the generated KEK did not load');

  const dirExisted = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const written: string[] = [];
  try {
    for (const k of ['kek', 'privatePem', 'publicPem'] as KeyFile[]) {
      const text = body[k].endsWith('\n') ? body[k] : `${body[k]}\n`;
      // Never overwrite: a lost KEK makes stored credentials unrecoverable and a new signing key voids every issued token.
      // 'wx' = create only, so a file that appeared after the check above still stops us.
      writeFileSync(files[k], text, { mode: KEY_FILES[k].mode, flag: 'wx' });
      written.push(files[k]);
    }
  } catch (e) {
    for (const p of written) { try { unlinkSync(p); } catch { /* best effort — leave no half set behind */ } }
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new KeysExistError(Object.values(files).filter(p => existsSync(p)));
    throw e;
  }
  return {
    dir, files,
    fingerprint: await keyFingerprint(loaded.publicKey),
    dir_open_to_others: dirExisted && (statSync(dir).mode & 0o077) !== 0,
  };
}
