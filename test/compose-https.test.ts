// HTTPS in docker compose: the proxy, the server and the supervisor agree on names that are written in more than one place — the server
// the Caddyfile passes requests to, the proxy the server believes, the CA volume the supervisor mounts and the file the proxy copies there.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { workerApiTarget, createDockerBackend, type DockerRunResult } from '../src/execution-backend.ts';

const ROOT = join(import.meta.dir, '..');
interface Service { image?: string; profiles?: string[]; ports?: string[]; networks?: string[]; volumes?: string[];
  environment?: Record<string, string>; command?: string[]; depends_on?: Record<string, { condition?: string; required?: boolean }>;
  healthcheck?: { test?: string[] } }
const COMPOSE = Bun.YAML.parse(readFileSync(join(ROOT, 'compose.yaml'), 'utf8')) as { services: Record<string, Service>; volumes: Record<string, { name?: string } | null> };
const CADDYFILE = readFileSync(join(ROOT, 'infra/caddy/Caddyfile'), 'utf8');
const proxy = COMPOSE.services['proxy']!;
const server = COMPOSE.services['server']!;
const script = (proxy.command ?? []).join('\n');

test('the proxy runs only with the https profile, from an image pinned by digest', () => {
  expect(proxy.profiles).toEqual(['https']);
  expect(proxy.image).toMatch(/^caddy:[0-9.]+@sha256:[0-9a-f]{64}$/);
});

test('a client that connects by IP address sends no server name — the proxy answers it with the site certificate', () => {
  expect(CADDYFILE).toMatch(/^\s*default_sni \{\$SEDEON_DOMAIN\}\s*$/m);
});

test('the proxy offers only what compose publishes — TCP, so no HTTP/3 offer to a UDP port nobody answers', () => {
  expect((proxy.ports ?? []).every((p) => !p.endsWith('/udp'))).toBe(true);
  expect(CADDYFILE).toMatch(/servers \{\s*protocols h1 h2\s*\}/);
});

test('the Caddyfile passes requests to the server service on its container port, over a network both join', () => {
  const m = /reverse_proxy\s+([a-z0-9_-]+):(\d+)/.exec(CADDYFILE);
  expect(m).not.toBeNull();
  const upstream = COMPOSE.services[m![1]!];
  expect(upstream).toBe(server);
  expect(server.ports!.some((p) => p.endsWith(`:${m![2]}`))).toBe(true);
  expect((proxy.networks ?? []).filter((n) => (server.networks ?? []).includes(n)).length).toBeGreaterThan(0);
});

test('while SEDEON_DOMAIN is set the server believes forwarded addresses from the proxy service only, and answers plain HTTP on this host only', () => {
  const trusted = /\$\{SEDEON_DOMAIN:\+([a-z0-9_-]+)\}/.exec(server.environment!['SEDEON_TRUSTED_PROXY'] ?? '')?.[1];
  expect(trusted).toBeDefined();
  expect(COMPOSE.services[trusted!]).toBe(proxy);
  expect(/\$\{SEDEON_DOMAIN:\+([0-9.]+)\}/.exec(server.ports![0]!)?.[1]).toBe('127.0.0.1');
});

test('the proxy refuses to start while the public address is not the one it answers', () => {
  expect(proxy.environment!['SEDEON_PUBLIC_URL']).toBeDefined();
  expect(script).toContain('want="https://$$SEDEON_DOMAIN"');
  expect(script).toMatch(/\[ "\$\$\{SEDEON_PUBLIC_URL%\/\}" = "\$\$want" \] \|\| \{[^}]*exit 1; \}/);
  const port = /\$\{SEDEON_HTTPS_PORT:-(\d+)\}:443/.exec(proxy.ports![0]!)?.[1];
  expect(proxy.environment!['SEDEON_HTTPS_PORT']).toBe(`\${SEDEON_HTTPS_PORT:-${port}}`);
});

test("the CA volume: the proxy copies its root certificate where residents look, under the volume name the supervisor uses", async () => {
  const caMount = (proxy.volumes ?? []).find((v) => v.startsWith('ca:'))!;
  const dir = caMount.split(':')[1]!;
  expect(script).toContain(`cp /data/caddy/pki/authorities/local/root.crt ${dir}/root.crt && chmod 644 ${dir}/root.crt`);   // residents read it as another user
  expect(proxy.healthcheck!.test!.join(' ')).toContain(`-f ${dir}/root.crt`);
  const named = /^\$\{SEDEON_WORKER_CA_VOLUME:-([a-z0-9_]+)\}$/.exec(COMPOSE.volumes['ca']?.name ?? '')?.[1];
  const target = workerApiTarget({ SEDEON_PUBLIC_URL: 'https://sedeon.test', SEDEON_DOMAIN: 'sedeon.test' });
  expect(target.caVolume).toBe(named!);
  const runs: string[][] = [];
  const runEnvs: Array<Readonly<Record<string, string>>> = [];
  const docker = async (args: string[], env?: Readonly<Record<string, string>>): Promise<DockerRunResult> => { if (args[0] === 'run') { runs.push(args); runEnvs.push(env ?? {}); } return { ok: true, stdout: '' }; };
  await createDockerBackend({ image: 'sedeon-worker', apiUrl: target.apiUrl, mintToken: async () => 'tok', docker, caVolume: target.caVolume!, hostAliases: target.hostAliases })
    .start({ agent_id: 'agent:ca-probe', org_id: 'org:ca', kind: 'service', backend: 'docker', standing: true, last_seen_at: null, execution_profile: { tools: [] } });
  const mount = runs[0]!.find((a) => a.startsWith(`${named}:`))!;
  expect(runs[0]!).toContain('NODE_EXTRA_CA_CERTS');
  const caFile = runEnvs[0]!['NODE_EXTRA_CA_CERTS']!;
  expect(caFile).toBe(`${mount.split(':')[1]}/root.crt`);
});

test('the supervisor waits for the proxy when HTTPS is on, and starts without it otherwise', () => {
  expect(COMPOSE.services['supervisor']!.depends_on!['proxy']).toEqual({ condition: 'service_healthy', required: false });
});
