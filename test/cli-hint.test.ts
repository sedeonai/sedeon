// A command named in a hint can be pasted as it is (src/cli-hint.ts). There is no `sedeon` executable: through compose a
// command is `docker compose run --rm … server <command>`, from the repository `bun run src/cli.ts <command>`.
import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { cliCommand, cliPrefix, composeForm } from '../src/cli-hint.ts';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair } from '../src/auth.ts';
import { startServer } from '../src/server.ts';

const ROOT = join(import.meta.dir, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
const COMPOSE = { SEDEON_CLI_FORM: 'compose' };
const SOURCE = {};

afterAll(async () => { await closeTestDb(); });

describe('the two forms', () => {
  test('from the repository, bun runs the CLI and a file goes in on standard input', () => {
    expect(cliCommand('token issue', {}, SOURCE)).toBe('bun run src/cli.ts token issue');
    expect(cliCommand('send --to agent:x', { token: true }, SOURCE)).toBe('bun run src/cli.ts send --to agent:x');
    expect(cliCommand('credential put --org o', { token: true, stdin: 'key.json' }, SOURCE))
      .toBe('bun run src/cli.ts credential put --org o < key.json');
  });

  test('through compose, only what the command needs crosses into the container', () => {
    expect(cliCommand('token issue', {}, COMPOSE)).toBe('docker compose run --rm server token issue');
    expect(cliCommand('pack apply --name p', { token: true }, COMPOSE))
      .toBe('docker compose run --rm -e SEDEON_AGENT_TOKEN server pack apply --name p');
    expect(cliCommand('credential put --org o', { token: true, stdin: 'key.json' }, COMPOSE))
      .toBe('docker compose run --rm -T -e SEDEON_AGENT_TOKEN server credential put --org o < key.json');
  });

  test('only the value compose sets selects the compose form', () => {
    expect(composeForm(COMPOSE)).toBe(true);
    for (const env of [SOURCE, { SEDEON_CLI_FORM: '' }, { SEDEON_CLI_FORM: 'docker' }]) expect(composeForm(env)).toBe(false);
  });

  test('the compose forms are the ones the install guide has the reader run', () => {
    const install = read('doc/install.md');
    expect(install).toContain(`${cliPrefix({}, COMPOSE)} init-admin`);
    expect(install).toContain(`${cliPrefix({}, COMPOSE)} token issue`);
    expect(install).toContain(`${cliPrefix({ token: true, stdin: 'x' }, COMPOSE)} credential put`);
  });
});

describe('compose selects the compose form', () => {
  const compose = read('compose.yaml');
  const block = (name: string): string => {
    const lines = compose.split('\n');
    const start = lines.findIndex(l => l === `  ${name}:`);
    const rest = lines.slice(start + 1);
    const end = rest.findIndex(l => /^ {2}[a-z][\w-]*:\s*$/.test(l) || /^\S/.test(l));
    return start < 0 ? '' : rest.slice(0, end < 0 ? undefined : end).join('\n');
  };

  test('the server (and so `docker compose run --rm server …`) and the supervisor set it', () => {
    for (const name of ['server', 'supervisor']) expect(block(name)).toMatch(/^ {6}SEDEON_CLI_FORM: compose$/m);
  });

  test('the CLI prints the form of its environment', () => {
    const help = (env: Record<string, string>): string => {
      const p = Bun.spawnSync({ cmd: [process.execPath, 'run', 'src/cli.ts', 'help'], cwd: ROOT, env: { ...process.env, ...env } });
      return p.stdout.toString();
    };
    expect(help({ SEDEON_CLI_FORM: 'compose' })).toContain('Run a command as:  docker compose run --rm server <command> [flags]');
    expect(help({ SEDEON_CLI_FORM: '' })).toContain('Run a command as:  bun run src/cli.ts <command> [flags]');
  });
});

describe('GET /api/cli — the screens read the form from the server', () => {
  test('answers before login, with the prefixes of the server environment; the exception is this path only', async () => {
    const sql = await openTestDb();
    const { privatePem, publicPem } = await generateTestKeyPair();
    const keys = ['SEDEON_AUTH_PRIVATE_KEY_PEM', 'SEDEON_AUTH_PUBLIC_KEY_PEM', 'SEDEON_API_REQUIRE_TOKEN', 'SEDEON_CLI_FORM'] as const;
    const prev = keys.map(k => process.env[k]);
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 24700 + Math.floor(Math.random() * 1000);
    const handle = await startServer({ sql, port, kek: null });
    try {
      const get = (path: string): Promise<Response> => fetch(`http://localhost:${port}${path}`);
      process.env['SEDEON_CLI_FORM'] = 'compose';
      const r = await get('/api/cli');
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({
        run: 'docker compose run --rm server',
        run_as_caller: 'docker compose run --rm -e SEDEON_AGENT_TOKEN server',
      });
      delete process.env['SEDEON_CLI_FORM'];
      expect(await (await get('/api/cli')).json()).toEqual({ run: 'bun run src/cli.ts', run_as_caller: 'bun run src/cli.ts' });
      expect((await get('/api/cli/x')).status).toBe(401);
      expect((await fetch(`http://localhost:${port}/api/cli`, { method: 'POST' })).status).toBe(401);
    } finally {
      await handle.stop();
      keys.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
    }
  });
});

// No string in the product or on a screen tells the reader to run `sedeon <command>`.
describe('no hint names a sedeon executable', () => {
  const COMMANDS = new Set([...read('src/cli.ts').matchAll(/(?<![_A-Za-z])cmd === '([a-z][a-z0-9-]*)'/g)].map(m => m[1]!));
  // A Slack slash command (/sedeon …) and a log label (sedeon serve → …) are not hints.
  const bare = (line: string): string[] =>
    [...line.matchAll(/(?<![\w/.@-])sedeon ([a-z][a-z0-9-]*)\b(?! →)/g)].map(m => m[1]!).filter(c => COMMANDS.has(c));
  const files = (dir: string): string[] => readdirSync(join(ROOT, dir)).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(join(ROOT, p)).isDirectory()) return files(p);
    return /\.tsx?$/.test(n) ? [p] : [];
  });

  test('the detector', () => {
    expect(COMMANDS.has('token') && COMMANDS.has('init-admin') && COMMANDS.has('send')).toBe(true);
    expect(bare("issue one with 'sedeon token issue'")).toEqual(['token']);
    expect(bare('<code>sedeon init-admin --agent agent:root</code>')).toEqual(['init-admin']);
    expect(bare('`/sedeon link <code>`')).toEqual([]);
    expect(bare('sedeon serve → listening on ws://localhost:8787/ws')).toEqual([]);
    expect(bare('Read what residents have written through sedeon (e.g. a Drive document)')).toEqual([]);
  });

  test('src and the two screens', () => {
    const sources = [...files('src'), ...files('web/src'), ...files('agent-web/src')];
    expect(sources.length).toBeGreaterThan(200);
    const hits: string[] = [];
    for (const f of sources) {
      read(f).split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        for (const c of bare(line)) hits.push(`${relative(ROOT, join(ROOT, f))}:${i + 1} sedeon ${c}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
