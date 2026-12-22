import { test, expect, describe, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, jwtVerify } from 'jose';
import { keysInit, KeysExistError, KEY_FILES } from '../src/keys-init.ts';
import { loadKeysFromEnv, keyFingerprint } from '../src/auth.ts';
import { loadKek } from '../src/orgkeys.ts';

const made: string[] = [];
const freshDir = (): string => { const d = mkdtempSync(join(tmpdir(), 'keys-init-')); made.push(d); return d; };
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const readAll = (dir: string) => Object.fromEntries(Object.values(KEY_FILES).map(f => [f.name, readFileSync(join(dir, f.name), 'utf8')]));

describe('keys init', () => {
  test('KI-1 the three files load with the server loaders, sign and verify, and the fingerprint matches', async () => {
    const dir = join(freshDir(), 'keys');
    const r = await keysInit(dir);
    const text = readAll(dir);
    const { privateKey, publicKey } = await loadKeysFromEnv({
      SEDEON_AUTH_PRIVATE_KEY_PEM: text[KEY_FILES.privatePem.name]!.trim(),
      SEDEON_AUTH_PUBLIC_KEY_PEM: text[KEY_FILES.publicPem.name]!.trim(),
    });
    const jwt = await new SignJWT({ caps: [] }).setProtectedHeader({ alg: 'EdDSA' }).setSubject('agent:x').sign(privateKey);
    expect((await jwtVerify(jwt, publicKey)).payload.sub).toBe('agent:x');
    expect(loadKek({ SEDEON_KEK: text[KEY_FILES.kek.name]!.trim() })!.length).toBe(32);
    expect(r.fingerprint).toBe(await keyFingerprint(publicKey));
    expect(text[KEY_FILES.privatePem.name]).toContain('BEGIN PRIVATE KEY');
    expect(text[KEY_FILES.publicPem.name]).toContain('BEGIN PUBLIC KEY');
  });

  test('KI-2 modes: private key and KEK 0600 · public key 0644 · a directory it creates 0700', async () => {
    const dir = join(freshDir(), 'nested', 'keys');
    await keysInit(dir);
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, KEY_FILES.privatePem.name))).toBe(0o600);
    expect(mode(join(dir, KEY_FILES.kek.name))).toBe(0o600);
    expect(mode(join(dir, KEY_FILES.publicPem.name))).toBe(0o644);
  });

  test('KI-3 a second run refuses and leaves every byte as it was', async () => {
    const dir = freshDir();
    await keysInit(dir);
    const before = readAll(dir);
    let err: unknown = null;
    try { await keysInit(dir); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(KeysExistError);
    expect((err as KeysExistError).existing.length).toBe(3);
    expect(readAll(dir)).toEqual(before);
  });

  test('KI-4 one existing file (only a KEK) is enough to refuse — and no half set is written next to it', async () => {
    const dir = freshDir();
    writeFileSync(join(dir, KEY_FILES.kek.name), 'old-kek\n', { mode: 0o600 });
    let err: unknown = null;
    try { await keysInit(dir); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(KeysExistError);
    expect(readFileSync(join(dir, KEY_FILES.kek.name), 'utf8')).toBe('old-kek\n');
    expect(existsSync(join(dir, KEY_FILES.privatePem.name))).toBe(false);
    expect(existsSync(join(dir, KEY_FILES.publicPem.name))).toBe(false);
  });

  test('KI-5 the CLI runs with no reachable database, prints no key material, and refuses a second run', async () => {
    const home = freshDir();
    const dir = join(home, 'k');
    // An unreachable database: if the command opened it (or ran the schema), it would fail instead of exit 0.
    const env = { PATH: process.env['PATH'] ?? '', HOME: home, SEDEON_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' };
    const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
    const run = async (...args: string[]) => {
      const p = Bun.spawn(['bun', cli, 'keys', 'init', '--dir', dir, ...args], { env, cwd: home, stdout: 'pipe', stderr: 'pipe' });
      const [out, errOut, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, errOut, code };
    };
    const first = await run();
    expect(first.code).toBe(0);
    const text = readAll(dir);
    const kek = text[KEY_FILES.kek.name]!.trim();
    for (const s of [first.out, first.errOut]) {
      expect(s).not.toContain('PRIVATE KEY');
      expect(s).not.toContain(kek);
      expect(s).not.toContain(text[KEY_FILES.privatePem.name]!.split('\n')[1]!);   // a body line of the private key
    }
    expect(first.out).toContain(KEY_FILES.kek.envName);
    expect(first.out).toContain(`export ${KEY_FILES.privatePem.envName}=`);

    const second = await run('--json');
    expect(second.code).toBe(1);
    expect(second.errOut).toContain('never overwrites');
    expect(readAll(dir)).toEqual(text);
  });
});
