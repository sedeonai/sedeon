// The compose server mounts ./plugins read-only at /app/plugins — if the repository has no ./plugins, Docker creates it owned by root.
import { test, expect, describe } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pluginsDirFor } from '../src/extension-package.ts';

const ROOT = join(import.meta.dir, '..');
const COMPOSE = readFileSync(join(ROOT, 'compose.yaml'), 'utf8');
const DOCKERFILE = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');

function serviceBlock(name: string): string {
  const lines = COMPOSE.split('\n');
  const start = lines.findIndex(l => l === `  ${name}:`);
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => /^ {2}[a-z][\w-]*:\s*$/.test(l) || /^\S/.test(l));
  return rest.slice(0, end < 0 ? undefined : end).join('\n');
}

describe('compose mount of extension packages', () => {
  test('the server mounts ./plugins read-only at /app/plugins', () => {
    const server = serviceBlock('server');
    expect(server).toContain('command: ["serve"]');
    const mounts = [...server.matchAll(/^\s+- (\S+)\s*$/gm)].map(m => m[1]!);
    expect(mounts).toContain('./plugins:/app/plugins:ro');
  });

  test('under the server working directory /app, plugins/<kind> is the default directory of each of the three kinds', () => {
    const workdirs = [...DOCKERFILE.matchAll(/^WORKDIR\s+(\S+)/gm)].map(m => m[1]!);
    expect(workdirs.at(-1)).toBe('/app');
    const saved: Record<string, string | undefined> = {};
    const envs = ['SEDEON_PACK_PLUGINS_DIR', 'SEDEON_ADAPTER_PLUGINS_DIR', 'SEDEON_CONNECTOR_PLUGINS_DIR'];
    for (const k of envs) { saved[k] = process.env[k]; delete process.env[k]; }
    try {
      for (const kind of ['pack', 'adapter', 'connector'] as const) {
        expect(relative(process.cwd(), pluginsDirFor(kind)).startsWith('plugins/')).toBe(true);
      }
    } finally {
      for (const k of envs) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  });

  test('the repository has ./plugins — so Docker does not create the mount source owned by root on first start', () => {
    expect(existsSync(join(ROOT, 'plugins', 'README.md'))).toBe(true);
    const readme = readFileSync(join(ROOT, 'plugins', 'README.md'), 'utf8');
    for (const dir of ['packs/', 'adapters/', 'connectors/']) expect(readme).toContain(dir);
  });
});
