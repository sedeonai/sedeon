import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolvePluginModule } from '../src/plugin-path.ts';

const L = 'test loader';
let ROOT = '', OUT = '', LINKROOT = '';
beforeAll(() => {
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-plugin-root-'));
  OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-plugin-out-'));
  fs.writeFileSync(path.join(ROOT, 'ok.ts'), 'export default 1;\n');
  fs.mkdirSync(path.join(ROOT, 'nested'));
  fs.writeFileSync(path.join(ROOT, 'nested', 'ok.ts'), 'export default 2;\n');
  fs.writeFileSync(path.join(OUT, 'evil.ts'), 'export default 666;\n');
  fs.symlinkSync(path.join(OUT, 'evil.ts'), path.join(ROOT, 'link-out.ts'));
  fs.symlinkSync(path.join(ROOT, 'ok.ts'), path.join(ROOT, 'link-in.ts'));
  fs.symlinkSync(OUT, path.join(ROOT, 'subdir'));
  fs.mkdirSync(path.join(ROOT, 'dir.ts'));
  LINKROOT = path.join(OUT, 'root-link');
  fs.symlinkSync(ROOT, LINKROOT);
});
afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(OUT, { recursive: true, force: true });
});

describe('resolvePluginModule', () => {
  test('regular file — accepted even when the root passes through a link; the returned value is the realpath', () => {
    const real = fs.realpathSync(path.join(ROOT, 'ok.ts'));
    expect(resolvePluginModule(L, ROOT, 'ok.ts')).toBe(real);
    expect(resolvePluginModule(L, ROOT, 'nested/ok.ts')).toBe(fs.realpathSync(path.join(ROOT, 'nested', 'ok.ts')));
    expect(resolvePluginModule(L, LINKROOT, 'ok.ts')).toBe(real);   // comparing without resolving the root would reject it here
  });

  test('rejected when the last segment is a link — whether it points outside or inside', () => {
    expect(() => resolvePluginModule(L, ROOT, 'link-out.ts')).toThrow(/is a symbolic link/);
    expect(() => resolvePluginModule(L, ROOT, 'link-in.ts')).toThrow(/is a symbolic link/);
  });

  test('rejected when a link in a middle directory resolves outside', () => {
    expect(fs.existsSync(path.join(ROOT, 'subdir', 'evil.ts'))).toBe(true);   // as a string it is inside the root
    expect(() => resolvePluginModule(L, ROOT, 'subdir/evil.ts')).toThrow(/resolves outside plugins dir/);
  });

  test('not a regular file · missing · path escape · absolute path · URL', () => {
    expect(() => resolvePluginModule(L, ROOT, 'dir.ts')).toThrow(/is not a regular file/);
    expect(() => resolvePluginModule(L, ROOT, 'missing.ts')).toThrow(/not found in plugins dir/);
    for (const m of ['', '../escape.ts', '/etc/passwd', 'https://evil.example/x.ts'])
      expect(() => resolvePluginModule(L, ROOT, m), m).toThrow(/illegal module/);
  });
});
