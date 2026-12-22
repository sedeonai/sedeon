import { mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { audit } from './perms.ts';
import { orgClaimRequired } from './token-policy.ts';
import { checkProfileCompat, resolveKeyRef, type LLMCapability } from './llm-provider.ts';
import { SHUTDOWN_SETTLE_MS, SHUTDOWN_EXIT_MS } from './resident-runner/runner.ts';

export type BackendKind = 'external' | 'process' | 'docker' | 'k8s';

export interface StandingAgent {
  agent_id: string; org_id: string | null; kind: string;
  backend: BackendKind; standing: boolean; last_seen_at: number | null;
  execution_profile: Record<string, unknown> | null;
  shared_credential?: boolean;
}

export interface ExecutionBackend {
  kind: BackendKind;
  start(agent: StandingAgent): Promise<void>;
  stop(agent_id: string): Promise<void>;
  status(agent: StandingAgent, opts?: { nowTs?: number; livenessMs?: number }): Promise<'running' | 'stopped' | 'unknown'>;
}

export const LIVENESS_STALE_MS = 5 * 60_000;

export const externalBackend: ExecutionBackend = {
  kind: 'external',
  async start() { /* no-op: operator's responsibility */ },
  async stop() { },
  async status(agent, opts = {}) {
    const t = opts.nowTs ?? now();
    const stale = opts.livenessMs ?? LIVENESS_STALE_MS;
    if (agent.last_seen_at == null) return 'stopped';
    return t - agent.last_seen_at <= stale ? 'running' : 'stopped';
  },
};

const BACKENDS = new Map<string, ExecutionBackend>();
export function registerBackend(b: ExecutionBackend): void { BACKENDS.set(b.kind, b); }
export function unregisterBackend(kind: string): void { if (kind !== 'external') BACKENDS.delete(kind); }
export function getBackend(kind: string): ExecutionBackend | undefined { return BACKENDS.get(kind); }
registerBackend(externalBackend);

export const DEFAULT_HARNESS = 'exploration-worker';

export function profileHarness(profile: Record<string, unknown> | null): string {
  const h = profile?.['harness'];
  return typeof h === 'string' && h.trim() ? h : DEFAULT_HARNESS;
}

export function residentBackendRefusal(profile: Record<string, unknown> | null, backend: BackendKind | null): string | null {
  if (!RESIDENT_HARNESSES.has(profileHarness(profile))) return null;
  if (backend === 'docker' || backend === 'external') return null;   // external = outside supervision (the operator starts it — the runner itself refuses to run outside a container)
  return `resident runtime '${profileHarness(profile)}' runs only on the docker backend (got '${backend}') — k8s puts server model keys into the resident pod and the child-process backend runs the resident on the host without a container`;
}

export const RESIDENT_HARNESSES: ReadonlySet<string> = new Set(['claude-cli']);
export const isResidentHarness = (profile: Record<string, unknown> | null): boolean => RESIDENT_HARNESSES.has(profileHarness(profile));
const RESIDENT_RUNNER_ENV_NAMES = ['PATH', 'HOME', 'SEDEON_AGENT_TOKEN', 'SEDEON_API_URL', 'EXPLORATION_PROFILE', 'SEDEON_LLM_API_KEY'] as const;
export const SHARED_RESIDENT_CREDENTIAL_ENV = ['SEDEON_RESIDENT_RUNTIME_CREDENTIAL', 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND'] as const;
export const SHARED_RESIDENT_CREDENTIAL_ORGS_ENV = 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS';
/** Starts with SEDEON_RESIDENT_ but is read only by the supervisor — not passed by name to the resident container (the conversation-record column is given separately by the docker backend as /state). */
const SUPERVISOR_ONLY_RESIDENT_ENV: readonly string[] = ['SEDEON_RESIDENT_STATE_DIR', 'SEDEON_RESIDENT_STATE_HOST_DIR', SHARED_RESIDENT_CREDENTIAL_ORGS_ENV];
const isSharedCredentialEnv = (k: string): boolean => (SHARED_RESIDENT_CREDENTIAL_ENV as readonly string[]).includes(k);
/** A resident's model can read its own env with its own tools — pass only allowed names and the runner's settings, never the server's LLM · embedder keys, DB address or KEK. */
export function residentRunnerEnv(full: Readonly<Record<string, string | undefined>>, opts: { sharedCredential?: boolean } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(full)) {
    if (typeof v !== 'string') continue;
    if (k === SHARED_RESIDENT_CREDENTIAL_ORGS_ENV || (isSharedCredentialEnv(k) && opts.sharedCredential !== true)) continue;
    if ((RESIDENT_RUNNER_ENV_NAMES as readonly string[]).includes(k) || k.startsWith('SEDEON_RESIDENT_')) out[k] = v;
  }
  return out;
}
/** Common credential names are not filtered here — the docker backend checks per resident whether each is allowed and filters then. */
export function residentEnvNamesFromEnv(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env).filter((k) => k.startsWith('SEDEON_RESIDENT_') && !SUPERVISOR_ONLY_RESIDENT_ENV.includes(k) && typeof env[k] === 'string');
}

// Common credentials are the operator's own subscription · keys — running another organization's residents on them would be proxy use that vendor terms forbid, so pass them only to the operator organization and organizations the operator listed.
// If no operator organization is listed, the first-created organization counts — an installation used by one organization runs as is without configuration.
export interface SharedCredentialScope {
  orgs: ReadonlySet<string>;
  operator: string | null;
  operatorFrom: 'SEDEON_PLATFORM_ORG' | 'first_org' | null;
  named: string[];
}

export async function sharedCredentialScope(sql: DB, env: Readonly<Record<string, string | undefined>> = process.env): Promise<SharedCredentialScope> {
  const pinned = env['SEDEON_PLATFORM_ORG']?.trim() || null;
  const first = pinned ? null : (await sql<Array<{ id: string }>>`SELECT id FROM orgs ORDER BY created_at, id LIMIT 1`)[0]?.id ?? null;
  const operator = pinned ?? first;
  const named = [...new Set((env[SHARED_RESIDENT_CREDENTIAL_ORGS_ENV] ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
  return { orgs: new Set([...(operator ? [operator] : []), ...named]), operator, operatorFrom: pinned ? 'SEDEON_PLATFORM_ORG' : first ? 'first_org' : null, named };
}

/** Only vault references count as the resident's own credentials — the supervisor does not resolve env · file references on its behalf, so inside the container they cannot be credentials. */
export function ownResidentCredential(profile: Record<string, unknown> | null): boolean {
  const ref = profile?.['key_ref'];
  return typeof ref === 'string' && ref.startsWith('infisical:');
}

export const sharedCredentialAllowed = (agent: Pick<StandingAgent, 'org_id'>, scope: SharedCredentialScope): boolean =>
  !!agent.org_id && scope.orgs.has(agent.org_id);

export function sharedCredentialRefusal(agent: Pick<StandingAgent, 'org_id' | 'execution_profile'>, scope: SharedCredentialScope): string | null {
  if (!isResidentHarness(agent.execution_profile) || ownResidentCredential(agent.execution_profile) || sharedCredentialAllowed(agent, scope)) return null;
  return `organization '${agent.org_id ?? '(none)'}' is not this server's operator organization (SEDEON_PLATFORM_ORG, or else the first organization created on this server), `
    + `so the operator's shared resident credential (SEDEON_RESIDENT_RUNTIME_CREDENTIAL) is not used for its residents — `
    + `give the resident its own credential (execution profile key_ref: a vault reference), or name the organization in ${SHARED_RESIDENT_CREDENTIAL_ORGS_ENV}`;
}
/** A volume with a fixed name per resident — the conversation record carries over after restarts · token replacement. */
export const residentStateVolume = (agent_id: string): string => 'sedeon-resident-' + runtimeName(agent_id);
/** Add the time (10 s) for releasing its hold on the event stream to the runner's safe-shutdown limit — if it cannot finish within this, docker sends SIGKILL. */
export const RESIDENT_STOP_GRACE_SEC = Math.ceil((SHUTDOWN_SETTLE_MS + SHUTDOWN_EXIT_MS) / 1000) + 10;
export const DOCKER_STOP_GRACE_SEC = 10;

/** harness is only a name and the executable is looked up only in the map the deployment sets — so a DB profile cannot launch an arbitrary executable; throw rather than fall back to a default if absent. */
export function resolveHarnessExecutable(profile: Record<string, unknown> | null, map: Record<string, string>): string {
  const h = profileHarness(profile);
  const exec = map[h];
  if (!exec) throw new Error(`unknown harness "${h}" — deployment map has [${Object.keys(map).join(', ')}]`);
  return exec;
}

/**
 * The id with every character outside A-Z a-z 0-9 _ . - made '-' (one per character, not per UTF-16 unit) — the name a resident's container and
 * state volume are made from. Two ids with the same name, ignoring case, cannot both be registered (uq_agents_runtime_name), so a name stands
 * for one principal.
 */
export function runtimeName(agent_id: string): string {
  return agent_id.replace(/[^A-Za-z0-9_.-]/gu, '-');
}

/** Used in vault folder names — ':' cannot be used in a folder name. */
export function agentVaultSlug(agent_id: string): string {
  return runtimeName(agent_id).toLowerCase();
}

/** key_ref is DB data — if it points outside that principal's drawer (<env>/agents/<slug>/…), throw so a profile cannot extract another's vault secret. */
export function assertAgentVaultNamespace(ref: string, agent_id: string): void {
  const rest = ref.slice('infisical:'.length).replace(/^\//, '');
  const parts = rest.split('/').filter(Boolean);
  const slug = agentVaultSlug(agent_id);
  // A '.' or '..' step would lead the vault out of the drawer the check below names.
  if (parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`vault namespace violation: a vault reference may not contain '.' or '..' steps (got "${ref}")`);
  }
  // [env, 'agents', slug, …, NAME] — agents/<slug> must come before the name, so at least four parts.
  if (parts.length < 4 || parts[1] !== 'agents' || parts[2] !== slug) {
    throw new Error(`vault namespace violation: agent "${agent_id}" may only use infisical:<env>/agents/${slug}/… (got "${ref}")`);
  }
}

/** The value a worker reads for a profile field — a string that is not blank; anything else the worker ignores (examples/*: profStr). */
const profileString = (profile: Record<string, unknown> | null, key: string): string | undefined => {
  const v = profile?.[key];
  return typeof v === 'string' && v.trim() ? v : undefined;
};

/**
 * key_ref and base_url in an execution profile are the organization's data — any of its admins writes them. key_ref may name only a
 * secret in the agent's own vault drawer: a worker reads an environment or file reference where it runs, among the supervisor's own
 * secrets. base_url is where a worker sends its model key, so it is accepted only with such a key of its own — the operator's model
 * keys never go to an address an organization chose.
 */
export function profileCredentialRefusal(profile: Record<string, unknown> | null, agent_id: string): string | null {
  const ref = profileString(profile, 'key_ref');
  if (ref !== undefined) {
    if (!ref.startsWith('infisical:')) {
      return `execution profile key_ref must be a vault reference in the agent's own drawer (infisical:<env>/agents/${agentVaultSlug(agent_id)}/<NAME>) — `
        + `a worker would read an environment or file reference among the supervisor's own secrets (got "${ref}")`;
    }
    try { assertAgentVaultNamespace(ref, agent_id); } catch (e) { return (e as Error).message; }
  }
  if (ref === undefined && profileString(profile, 'base_url') !== undefined) {
    return "execution profile base_url needs the agent's own model key (key_ref: a vault reference in its drawer) — the operator's model keys are not sent to an address a profile names";
  }
  return null;
}

// The supervisor resolves vault references and passes only the value — the credential for vault access does not enter the worker space.
// Any other reference is refused (profileCredentialRefusal) — a worker would resolve it among the supervisor host's secrets.
export async function prepareWorkerSecrets(
  agent: Pick<StandingAgent, 'agent_id' | 'execution_profile'>,
): Promise<{ profile: Record<string, unknown>; env: Record<string, string> }> {
  const refused = profileCredentialRefusal(agent.execution_profile, agent.agent_id);
  if (refused) throw new Error(refused);
  const profile = { ...(agent.execution_profile ?? {}) };
  const ref = typeof profile['key_ref'] === 'string' ? (profile['key_ref'] as string) : undefined;
  if (!ref?.startsWith('infisical:')) return { profile, env: {} };
  assertAgentVaultNamespace(ref, agent.agent_id);
  const value = await resolveKeyRef(ref);
  if (!value) throw new Error(`prepareWorkerSecrets: key_ref "${ref}" resolved to nothing (no such secret in the vault, or no permission)`);
  profile['key_ref'] = 'SEDEON_LLM_API_KEY';   // the child gets it as a plain env ref (the value is injected via env below)
  return { profile, env: { SEDEON_LLM_API_KEY: value } };
}

/** The operator's model and embedding settings and keys (run-workers: operatorEnv) go to a worker other than a resident only when its
 *  organization may use the operator's credentials (sharedCredentialScope — the scope of the resident credential) and it has no key of its own. */
export function operatorEnvFor(
  agent: Pick<StandingAgent, 'shared_credential'>, ownKey: boolean, operatorEnv: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  return agent.shared_credential === true && !ownKey ? { ...(operatorEnv ?? {}) } : {};
}

const WORKER_HOST_ENV_NAMES = ['PATH', 'HOME', 'TMPDIR', 'NODE_EXTRA_CA_CERTS'] as const;
/**
 * The env of a child process the process backend starts on the supervisor's host. The resident loop gets only its contract names; another
 * worker gets what a container gets — its contract (token, profile, server address, its own key) and, when allowed, the operator's model
 * settings and keys — and the names a process needs to run. Neither gets the rest of the supervisor's env (DB address, KEK, signing key,
 * vault access): a worker reads from its env whatever key its profile names.
 */
export function processChildEnv(
  agent: Pick<StandingAgent, 'execution_profile' | 'shared_credential'>,
  contract: Readonly<Record<string, string>>,
  operatorEnv: Readonly<Record<string, string>>,
  full: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  if (isResidentHarness(agent.execution_profile)) return residentRunnerEnv({ ...full, ...contract });
  const out: Record<string, string> = {};
  for (const k of WORKER_HOST_ENV_NAMES) { const v = full[k]; if (typeof v === 'string') out[k] = v; }
  return { ...out, ...operatorEnvFor(agent, !!contract['SEDEON_LLM_API_KEY'], operatorEnv), ...contract };
}

const EMBEDDER_PASSTHROUGH = ['SEDEON_EMBEDDER', 'SEDEON_EMBEDDER_BASE_URL', 'SEDEON_EMBEDDING_MODEL', 'SEDEON_EMBEDDING_DIM'] as const;

/** This key_ref is the operator's env, not DB data, so no drawer scope is asserted (unlike a profile's key_ref). */
export async function resolveEmbedderEnv(): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const k of EMBEDDER_PASSTHROUGH) if (process.env[k]) env[k] = process.env[k]!;
  const ref = process.env['SEDEON_EMBEDDER_KEY_REF'];
  if (!ref) {
    const nameEnv = process.env['SEDEON_EMBEDDER_API_KEY_ENV'];
    if (nameEnv && process.env[nameEnv]) { env['SEDEON_EMBEDDER_API_KEY_ENV'] = nameEnv; env[nameEnv] = process.env[nameEnv]!; }
    return env;
  }
  const value = await resolveKeyRef(ref);
  if (!value) throw new Error(`resolveEmbedderEnv: SEDEON_EMBEDDER_KEY_REF "${ref}" resolved to nothing (no such secret in the vault, or no permission)`);
  env['SEDEON_EMBEDDER_API_KEY'] = value;
  env['SEDEON_EMBEDDER_API_KEY_ENV'] = 'SEDEON_EMBEDDER_API_KEY';
  return env;
}

export function defaultBackendForKind(kind: string): BackendKind | null {
  if (kind === 'external') return 'external';
  if (kind === 'service') return 'process';
  return null;
}

/** Residents default to docker — with the kind default (process), a standing declaration that chose no backend would always be refused. */
export function defaultStandingBackend(kind: string, profile: Record<string, unknown> | null): BackendKind | null {
  const base = defaultBackendForKind(kind);
  return base === 'process' && isResidentHarness(profile) ? 'docker' : base;
}

// The backend does not run the model · prompt · tools inside the server process — it launches the worker as a child process · container and only supervises.
export interface ChildHandle { pid: number; kill(): void; alive(): boolean }

export function createProcessBackend(spawn: (agent: StandingAgent) => ChildHandle | Promise<ChildHandle>): ExecutionBackend & { managed(): string[] } {
  const kids = new Map<string, ChildHandle>();
  return {
    kind: 'process',
    async start(agent) {
      if (kids.get(agent.agent_id)?.alive()) return;
      kids.set(agent.agent_id, await spawn(agent));
    },
    async stop(agent_id) { const h = kids.get(agent_id); if (h) { try { h.kill(); } catch { /* already dead */ } kids.delete(agent_id); } },
    async status(agent) { return kids.get(agent.agent_id)?.alive() ? 'running' : 'stopped'; },
    managed() { return [...kids.keys()]; },
  };
}

export interface DockerRunResult { ok: boolean; stdout: string }
/** env: values for the docker command's own environment — `-e NAME` reads each one there, so no value is on the command line. */
export type DockerRunner = (args: string[], env?: Readonly<Record<string, string>>) => Promise<DockerRunResult>;

async function defaultDocker(args: string[], env?: Readonly<Record<string, string>>): Promise<DockerRunResult> {
  const p = Bun.spawn(['docker', ...args], { stdout: 'pipe', stderr: 'pipe', ...(env ? { env: { ...process.env, ...env } } : {}) });
  const stdout = await new Response(p.stdout).text();
  return { ok: (await p.exited) === 0, stdout };
}

const containerName = (agent_id: string) => 'sedeon-worker-' + runtimeName(agent_id);

/** Limits for every container the supervisor starts. A resident that a text talks into a fork bomb, a memory leak or a busy loop
 *  stops at its own container's limits instead of taking down the database and the server that every organization on the host uses. */
export interface ContainerLimits {
  /** docker --memory (for example 4g), also the --memory-swap ceiling, so the container gets no swap on top; null: no limit. */
  memory: string | null;
  /** CPUs, as a CFS quota — docker refuses --cpus above the host's CPU count and does not check a quota; null: no limit. */
  cpus: number | null;
  /** docker --pids-limit, processes and threads together; null: no limit. */
  pids: number | null;
  /** --cap-drop ALL and no-new-privileges: no Linux capabilities, and a setuid program cannot raise them. */
  dropPrivileges: boolean;
}
export const DEFAULT_CONTAINER_LIMITS: Readonly<ContainerLimits> = Object.freeze({ memory: '4g', cpus: 2, pids: 1024, dropPrivileges: true });
const CPU_PERIOD_US = 100_000;
// docker's own size syntax: a number, an optional space, then k, m, g, t or p with an optional i and b.
const DOCKER_SIZE = /^(\d+(?:\.\d+)?) ?([kmgtp])?i?b?$/i;
const MIN_CONTAINER_MEMORY_BYTES = 6 * 1024 * 1024;   // docker refuses less

/** The limits from SEDEON_WORKER_MEMORY, SEDEON_WORKER_CPUS, SEDEON_WORKER_PIDS_LIMIT and SEDEON_WORKER_DROP_PRIVILEGES: unset or empty
 *  keeps the default, off lifts it. A value docker would refuse throws here, so the supervisor stops at its start instead of failing
 *  every container it starts. */
export function containerLimitsFromEnv(env: Readonly<Record<string, string | undefined>>): ContainerLimits {
  const read = (name: string): string | undefined => env[name]?.trim() || undefined;
  const isOff = (v: string | undefined): boolean => v?.toLowerCase() === 'off';
  const limits: ContainerLimits = { ...DEFAULT_CONTAINER_LIMITS };
  const memory = read('SEDEON_WORKER_MEMORY');
  if (isOff(memory)) limits.memory = null;
  else if (memory !== undefined) {
    const m = DOCKER_SIZE.exec(memory);
    const bytes = m ? Number(m[1]) * 1024 ** ' kmgtp'.indexOf((m[2] ?? ' ').toLowerCase()) : NaN;
    if (!(bytes >= MIN_CONTAINER_MEMORY_BYTES)) throw new Error(`SEDEON_WORKER_MEMORY: "${memory}" is not a memory size of at least 6m — for example 4g or 512m, or off`);
    limits.memory = memory.replace(' ', '');
  }
  const cpus = read('SEDEON_WORKER_CPUS');
  if (isOff(cpus)) limits.cpus = null;
  else if (cpus !== undefined) {
    const n = /^\d+(\.\d+)?$/.test(cpus) ? Number(cpus) : NaN;
    if (!(n >= 0.01)) throw new Error(`SEDEON_WORKER_CPUS: "${cpus}" is not a number of CPUs of at least 0.01 — for example 2 or 1.5, or off`);
    limits.cpus = n;
  }
  const pids = read('SEDEON_WORKER_PIDS_LIMIT');
  if (isOff(pids)) limits.pids = null;
  else if (pids !== undefined) {
    const n = /^\d+$/.test(pids) ? Number(pids) : NaN;
    if (!(n >= 1)) throw new Error(`SEDEON_WORKER_PIDS_LIMIT: "${pids}" is not a whole number of at least 1 — for example 1024, or off`);
    limits.pids = n;
  }
  const drop = read('SEDEON_WORKER_DROP_PRIVILEGES')?.toLowerCase();
  if (drop !== undefined && drop !== 'on' && drop !== 'off') throw new Error(`SEDEON_WORKER_DROP_PRIVILEGES: "${drop}" — use on or off`);
  limits.dropPrivileges = drop !== 'off';
  return limits;
}

/** The docker run options for the limits. */
export function containerLimitArgs(l: Readonly<ContainerLimits>): string[] {
  return [
    ...(l.memory ? ['--memory', l.memory, '--memory-swap', l.memory] : []),
    ...(l.cpus ? ['--cpu-period', String(CPU_PERIOD_US), '--cpu-quota', String(Math.round(l.cpus * CPU_PERIOD_US))] : []),
    ...(l.pids ? ['--pids-limit', String(l.pids)] : []),
    ...(l.dropPrivileges ? ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'] : []),
  ];
}

export function describeContainerLimits(l: Readonly<ContainerLimits>): string {
  return [
    l.memory ? `memory ${l.memory} without swap` : 'no memory limit',
    l.cpus ? `${l.cpus} CPUs` : 'no CPU limit',
    l.pids ? `${l.pids} processes` : 'no process limit',
    l.dropPrivileges ? 'no Linux capabilities or privilege gain' : "docker's default capabilities",
  ].join(' · ');
}

/** The image is the harness — a harness not in the mapping is thrown on, not silently run with a default image. */
export function createDockerBackend(opts: {
  image: string; apiUrl: string; mintToken: (agent: StandingAgent) => Promise<string>;
  /** The operator's model and embedding settings and keys — a worker other than a resident gets them only as operatorEnvFor allows, a resident only what residentRunnerEnv allows. */
  env?: Record<string, string>; docker?: DockerRunner; images?: Record<string, string>;
  /** Pass only the name, not the value — docker reads the value from the supervisor's env, so the value is not on the command line. */
  residentEnvNames?: readonly string[];
  residentStateHostDir?: string;
  /** A docker volume holding root.crt of the HTTPS proxy's own CA — mounted read-only, and the container trusts it (NODE_EXTRA_CA_CERTS). */
  caVolume?: string;
  /** More names that mean this docker host inside the container — the HTTPS proxy's domain, answered on this host (workerApiTarget). */
  hostAliases?: readonly string[];
  /** Limits for every container it starts — DEFAULT_CONTAINER_LIMITS when not given. */
  limits?: Readonly<ContainerLimits>;
}): ExecutionBackend & { managed(): string[] } {
  const docker = opts.docker ?? defaultDocker;
  const limitArgs = containerLimitArgs(opts.limits ?? DEFAULT_CONTAINER_LIMITS);
  // host.docker.internal is known only to Docker Desktop · OrbStack — bind it to the host gateway so a Linux Docker Engine also finds the server.
  const hostNames = ['host.docker.internal', ...(opts.hostAliases ?? []).filter((h) => h !== 'host.docker.internal')];
  const managed = new Set<string>();
  const stopGrace = new Map<string, number>();
  const residentStateMount = (agent_id: string): string => {
    if (!opts.residentStateHostDir) return residentStateVolume(agent_id);
    const dir = join(opts.residentStateHostDir, residentStateVolume(agent_id));
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return {
    kind: 'docker',
    async start(agent) {
      const harness = profileHarness(agent.execution_profile);
      const image = opts.images?.[harness] ?? (harness === DEFAULT_HARNESS ? opts.image : null);
      if (!image) throw new Error(`docker: no image for harness "${harness}" (deployment images: [${Object.keys(opts.images ?? {}).join(', ')}])`);
      const name = containerName(agent.agent_id);
      const token = await opts.mintToken(agent);
      const sec = await prepareWorkerSecrets(agent);
      await docker(['rm', '-f', name]).catch(() => { /* ignore if no leftover */ });
      const resident = RESIDENT_HARNESSES.has(harness);
      // The operator's credentials go only to the organizations in its scope, and not to one with a key of its own — spread them less.
      const shareCredential = agent.shared_credential === true && !sec.env['SEDEON_LLM_API_KEY'];
      const residentNames = resident ? (opts.residentEnvNames ?? []).filter((n) => !SUPERVISOR_ONLY_RESIDENT_ENV.includes(n) && (shareCredential || !isSharedCredentialEnv(n))) : [];
      // Values go in the docker command's own env and only names on its command line, which the host's process list shows.
      const env: Record<string, string> = {
        ...(opts.caVolume ? { NODE_EXTRA_CA_CERTS: '/sedeon-ca/root.crt' } : {}),
        SEDEON_AGENT_TOKEN: token,
        EXPLORATION_PROFILE: JSON.stringify(sec.profile),
        SEDEON_API_URL: opts.apiUrl,
        ...sec.env,
        ...(resident
          ? { SEDEON_RESIDENT_STATE_DIR: '/state', ...residentRunnerEnv(opts.env ?? {}, { sharedCredential: shareCredential }) }
          : operatorEnvFor(agent, !!sec.env['SEDEON_LLM_API_KEY'], opts.env)),
      };
      const r = await docker(['run', '-d', '--name', name,
        ...limitArgs,
        ...hostNames.flatMap((h) => ['--add-host', `${h}:host-gateway`]),
        ...(opts.caVolume ? ['-v', `${opts.caVolume}:/sedeon-ca:ro`] : []),
        ...(resident ? ['-v', `${residentStateMount(agent.agent_id)}:/state`] : []),
        ...[...new Set([...Object.keys(env), ...residentNames])].flatMap((n) => ['-e', n]),
        image], env);
      if (!r.ok) throw new Error(`docker run failed: ${r.stdout.slice(0, 200)}`);
      managed.add(agent.agent_id);
      stopGrace.set(agent.agent_id, resident ? RESIDENT_STOP_GRACE_SEC : DOCKER_STOP_GRACE_SEC);
    },
    async stop(agent_id) {
      // Do a stop with grace before rm -f (SIGKILL) — if the runner cannot release its hold on the event stream, the new runner waits out that hold.
      const name = containerName(agent_id);
      await docker(['stop', '-t', String(stopGrace.get(agent_id) ?? DOCKER_STOP_GRACE_SEC), name]).catch(() => {});
      await docker(['rm', '-f', name]).catch(() => {});
      managed.delete(agent_id);
      stopGrace.delete(agent_id);
    },
    async status(agent) {
      // docker inspect is the authority (the container's real state). The managed set is for supervise cleanup.
      const r = await docker(['inspect', '-f', '{{.State.Running}}', containerName(agent.agent_id)]).catch(() => ({ ok: false, stdout: '' }));
      return r.ok && r.stdout.trim() === 'true' ? 'running' : 'stopped';
    },
    managed: () => [...managed],
  };
}

/** Where docker residents reach the server. Unset SEDEON_WORKER_API_URL: the server's port on this host, or — when SEDEON_PUBLIC_URL is
 *  https — the HTTPS proxy of this deployment: its domain (SEDEON_DOMAIN) is mapped to this host inside the container (an IP needs no
 *  mapping — the container reaches it as it is), and unless SEDEON_TLS
 *  names a Let's Encrypt account the proxy's own CA signed the certificate, so residents trust its root certificate from the volume the
 *  compose file names (SEDEON_WORKER_CA_VOLUME, default sedeon_ca). A SEDEON_WORKER_API_URL of your own is used as written: no name
 *  mapping, and the CA volume only when SEDEON_WORKER_CA_VOLUME names one. */
export function workerApiTarget(env: Readonly<Record<string, string | undefined>>): { apiUrl: string; caVolume: string | null; hostAliases: string[] } {
  const own = env['SEDEON_WORKER_API_URL'] || null;
  const publicUrl = (env['SEDEON_PUBLIC_URL'] ?? '').replace(/\/$/, '');
  const viaProxy = !own && publicUrl.startsWith('https://');
  const apiUrl = own ?? (viaProxy ? publicUrl : 'http://host.docker.internal:8787');
  const proxyCa = (env['SEDEON_TLS'] || 'internal') === 'internal';
  const caVolume = apiUrl.startsWith('https://') && proxyCa && (viaProxy || !!env['SEDEON_WORKER_CA_VOLUME']) ? (env['SEDEON_WORKER_CA_VOLUME'] || 'sedeon_ca') : null;
  const domain = env['SEDEON_DOMAIN'] || null;
  const host = ((): string | null => { try { return new URL(apiUrl).hostname; } catch { return null; } })();
  return { apiUrl, caVolume, hostAliases: viaProxy && domain && host === domain && !isIP(domain) ? [domain] : [] };
}

export type KubectlRunner = (args: string[]) => Promise<DockerRunResult>;

async function defaultKubectl(args: string[]): Promise<DockerRunResult> {
  const p = Bun.spawn(['kubectl', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const stdout = await new Response(p.stdout).text();
  return { ok: (await p.exited) === 0, stdout };
}

// A Pod name must be RFC1123 (lowercase alnum + '-') — stricter than docker containerName.
const podName = (agent_id: string) =>
  ('sedeon-worker-' + agent_id.toLowerCase().replace(/[^a-z0-9-]/g, '-')).replace(/-+/g, '-').replace(/-$/, '');

/** The default imagePullPolicy is Never — assumes the cluster shares locally built images; registry deployments change it with pullPolicy. */
export function createK8sBackend(opts: {
  image: string; apiUrl: string; mintToken: (agent: StandingAgent) => Promise<string>;
  env?: Record<string, string>; kubectl?: KubectlRunner; images?: Record<string, string>;
  namespace?: string; context?: string; pullPolicy?: string;
}): ExecutionBackend & { managed(): string[] } {
  const kc = opts.kubectl ?? defaultKubectl;
  const base = [...(opts.context ? ['--context', opts.context] : []), '-n', opts.namespace ?? 'default'];
  const managed = new Set<string>();
  return {
    kind: 'k8s',
    async start(agent) {
      const harness = profileHarness(agent.execution_profile);
      const image = opts.images?.[harness] ?? (harness === DEFAULT_HARNESS ? opts.image : null);
      if (!image) throw new Error(`k8s: no image for harness "${harness}" (deployment images: [${Object.keys(opts.images ?? {}).join(', ')}])`);
      const name = podName(agent.agent_id);
      const token = await opts.mintToken(agent);
      const sec = await prepareWorkerSecrets(agent);
      await kc([...base, 'delete', 'pod', name, '--ignore-not-found']).catch(() => { /* ignore if no leftover */ });
      // kubectl run takes values only as arguments, so on this backend the host's process list shows them (known limitations).
      const r = await kc([...base, 'run', name, `--image=${image}`, '--restart=Never',
        `--image-pull-policy=${opts.pullPolicy ?? 'Never'}`,
        '--labels=app=sedeon-worker',
        `--env=SEDEON_AGENT_TOKEN=${token}`,
        `--env=EXPLORATION_PROFILE=${JSON.stringify(sec.profile)}`,
        `--env=SEDEON_API_URL=${opts.apiUrl}`,
        ...Object.entries(sec.env).map(([k, v]) => `--env=${k}=${v}`),
        ...Object.entries(operatorEnvFor(agent, !!sec.env['SEDEON_LLM_API_KEY'], opts.env)).map(([k, v]) => `--env=${k}=${v}`),
      ]);
      if (!r.ok) throw new Error(`kubectl run failed: ${r.stdout.slice(0, 200)}`);
      managed.add(agent.agent_id);
    },
    async stop(agent_id) { await kc([...base, 'delete', 'pod', podName(agent_id), '--ignore-not-found', '--wait=false']).catch(() => {}); managed.delete(agent_id); },
    async status(agent) {
      const r = await kc([...base, 'get', 'pod', podName(agent.agent_id), '-o', 'jsonpath={.status.phase}']).catch(() => ({ ok: false, stdout: '' }));
      return r.ok && r.stdout.trim() === 'Running' ? 'running' : 'stopped';
    },
    managed: () => [...managed],
  };
}

const SUPERVISED_KINDS: BackendKind[] = ['process', 'docker', 'k8s'];
type Supervising = ExecutionBackend & { managed(): string[] };
function supervisingBackend(kind: string): Supervising | undefined {
  const b = getBackend(kind) as Supervising | undefined;
  return b && typeof b.managed === 'function' ? b : undefined;
}

export const WORKER_TOKEN_ROTATE_MARGIN_MS = 60 * 60_000;

export async function superviseStandingAgents(
  sql: DB,
  opts: {
    org_id?: string;
    /** A worker gets its token only once at start — relaunch with a new token before it expires. */
    tokenExpiresAt?: (agent_id: string) => number | undefined;
    tokenIssuedAt?: (agent_id: string) => number | undefined;
    rotateMarginMs?: number;
    t?: number;
    sharedCredential?: SharedCredentialScope;
  } = {},
): Promise<{
  started: string[]; stopped: string[]; rotated: string[];
  incompatible: Array<{ agent_id: string; provider: string; registered: boolean; missing: LLMCapability[] }>;
  failed: Array<{ agent_id: string; error: string }>;
}> {
  const standing = await listStandingAgents(sql, opts.org_id ? { org_id: opts.org_id } : {});
  const t = opts.t ?? now();
  // If the token was issued before the principal's cutoff time, the server refuses — swap it before the worker gets 401 and stalls while 'running'.
  const cutoffs = new Map<string, number>();
  if (opts.tokenIssuedAt && standing.length > 0) {
    for (const r of await sql<Array<{ sub: string; not_before: string | number }>>`
      SELECT sub, not_before FROM subject_token_cutoffs WHERE sub = ANY(${standing.map(a => a.agent_id)})`) cutoffs.set(r.sub, Number(r.not_before));
  }
  const margin = opts.rotateMarginMs ?? WORKER_TOKEN_ROTATE_MARGIN_MS;
  const started: string[] = [], stopped: string[] = [], rotated: string[] = [];
  const incompatible: Array<{ agent_id: string; provider: string; registered: boolean; missing: LLMCapability[] }> = [];
  const failed: Array<{ agent_id: string; error: string }> = [];
  const wantedBy = new Map<string, Set<string>>();
  let scope: SharedCredentialScope | undefined;
  for (const a of standing) {
    const b = supervisingBackend(a.backend);
    if (!b) continue;
    // Blocking at declaration and at writing does not cover rows that got in before them or were edited directly in the DB — the supervisor blocks again and records the reason.
    const refused = residentBackendRefusal(a.execution_profile, a.backend) ?? profileCredentialRefusal(a.execution_profile, a.agent_id);
    if (refused) { failed.push({ agent_id: a.agent_id, error: refused }); continue; }
    // The server refuses a token of a principal with no organization — launching would get 401 and stall while 'running'.
    if (!a.org_id && orgClaimRequired()) { failed.push({ agent_id: a.agent_id, error: 'belongs to no organization — its worker token would be rejected by the server (no_org_claim); register it in an organization' }); continue; }
    // The operator's credentials — the resident credential, and the model and embedding keys other workers get — go only to the organizations in its scope.
    scope ??= opts.sharedCredential ?? await sharedCredentialScope(sql);
    const credRefused = sharedCredentialRefusal(a, scope);
    if (credRefused) { failed.push({ agent_id: a.agent_id, error: credRefused }); continue; }
    const target: StandingAgent = { ...a, shared_credential: sharedCredentialAllowed(a, scope) };
    const compat = checkProfileCompat(a.execution_profile);
    if (compat && !compat.ok) { incompatible.push({ agent_id: a.agent_id, provider: compat.provider, registered: compat.registered, missing: compat.missing }); continue; }
    try {
      const running = await b.status(target) === 'running';
      const exp = opts.tokenExpiresAt?.(a.agent_id);
      const iat = opts.tokenIssuedAt?.(a.agent_id);
      const cut = cutoffs.get(a.agent_id);
      // A worker that an earlier supervisor process started has a token whose expiry this process does not know, and was started under the rules
      // of then — it is started again, so this process holds and rotates its token and the refusals above have been applied to it.
      const leftBehind = running && !b.managed().includes(a.agent_id);
      if (running && (leftBehind || (exp != null && exp - t <= margin) || (iat != null && cut != null && iat < cut))) {
        // start issues a new token — suspension · capability source · isolation mask are checked again then.
        await b.stop(a.agent_id);
        await b.start(target);
        rotated.push(a.agent_id);
      } else if (!running) { await b.start(target); started.push(a.agent_id); }
    } catch (e) {
      failed.push({ agent_id: a.agent_id, error: (e as Error).message.slice(0, 200) });
      continue;
    }
    (wantedBy.get(a.backend) ?? wantedBy.set(a.backend, new Set()).get(a.backend)!).add(a.agent_id);
  }
  for (const kind of SUPERVISED_KINDS) {
    const b = supervisingBackend(kind);
    if (!b) continue;
    const wanted = wantedBy.get(kind) ?? new Set<string>();
    for (const id of b.managed()) if (!wanted.has(id)) { await b.stop(id); stopped.push(id); }
  }
  return { started, stopped, rotated, incompatible, failed };
}

export async function setAgentStanding(
  sql: DB, opts: { agent_id: string; standing: boolean; backend?: BackendKind; actor: string; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ kind: string; execution_profile: Record<string, unknown> | null }>>`
    SELECT kind, execution_profile FROM agents WHERE agent_id = ${opts.agent_id}`;
  const a = rows[0];
  if (!a) return false;
  let backend: BackendKind | null = null;
  if (opts.standing) {
    if (!a.execution_profile) throw new Error('standing: agent has no execution_profile (not a runnable worker)');
    backend = opts.backend ?? defaultStandingBackend(a.kind, a.execution_profile);
    if (!backend) throw new Error(`standing: kind '${a.kind}' has no execution backend`);
    const refused = residentBackendRefusal(a.execution_profile, backend) ?? profileCredentialRefusal(a.execution_profile, opts.agent_id);
    if (refused) throw new Error(`standing: ${refused}`);
  }
  await sql`UPDATE agents SET standing = ${opts.standing}, backend = ${backend}, updated_at = ${ts} WHERE agent_id = ${opts.agent_id}`;
  await audit(sql, { actor: opts.actor, op: 'AGENT_STANDING_SET', target_kind: 'agent', target_id: opts.agent_id, ts, meta: { standing: opts.standing, backend } });
  return true;
}

export async function recordAgentLiveness(sql: DB, agent_id: string, ts: number = now()): Promise<boolean> {
  const r = await sql<Array<{ agent_id: string }>>`
    UPDATE agents SET last_seen_at = ${ts} WHERE agent_id = ${agent_id} RETURNING agent_id`;
  return r.length > 0;
}

export async function listStandingAgents(sql: DB, opts: { org_id?: string } = {}): Promise<StandingAgent[]> {
  const rows = await sql<Array<{ agent_id: string; org_id: string | null; kind: string; backend: string | null; last_seen_at: number | null; execution_profile: Record<string, unknown> | null }>>`
    SELECT agent_id, org_id, kind, backend, last_seen_at, execution_profile FROM agents
     WHERE standing = TRUE AND status = 'active'
       AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
     ORDER BY agent_id`;
  // status = 'active' excludes suspended principals so the supervisor takes that worker down — loosening this condition would bring a suspended principal back up.
  return rows.map(r => ({
    agent_id: r.agent_id, org_id: r.org_id, kind: r.kind, standing: true,
    backend: (r.backend as BackendKind) ?? defaultBackendForKind(r.kind) ?? 'external',
    last_seen_at: r.last_seen_at, execution_profile: r.execution_profile,
  }));
}

export interface RuntimeDebt { standing: number; running: number; stalled: number; debt: number; stalled_agents: string[] }

export async function runtimeDebt(sql: DB, org_id: string, opts: { nowTs?: number; livenessMs?: number } = {}): Promise<RuntimeDebt> {
  const agents = await listStandingAgents(sql, { org_id });
  let running = 0; const stalled: string[] = [];
  for (const a of agents) {
    const b = getBackend(a.backend) ?? externalBackend;
    const st = await b.status(a, opts);
    if (st === 'running') running++; else stalled.push(a.agent_id);
  }
  return { standing: agents.length, running, stalled: stalled.length, debt: stalled.length, stalled_agents: stalled };
}

export const RUNTIME_DEBT_THRESHOLD = 1;
export async function surfaceRuntimeDebt(
  sql: DB, org_id: string, opts: { nowTs?: number; livenessMs?: number; threshold?: number } = {},
): Promise<RuntimeDebt & { surfaced: boolean }> {
  const t = opts.nowTs ?? now();
  const d = await runtimeDebt(sql, org_id, opts);
  const surfaced = d.debt >= (opts.threshold ?? RUNTIME_DEBT_THRESHOLD);
  if (surfaced) {
    await audit(sql, { actor: 'system:runtime', op: 'RUNTIME_DEBT_HIGH', target_kind: 'agent', target_id: org_id, ts: t, org_id, meta: { debt: d.debt, stalled: d.stalled_agents } });
  }
  return { ...d, surfaced };
}
