import { existsSync, readFileSync } from 'node:fs';

export interface FsProbe { exists(p: string): boolean; read(p: string): string }
const realFs: FsProbe = { exists: existsSync, read: (p) => readFileSync(p, 'utf8') };

/** A container without a marker (k8s on cgroup v2 etc.) gives false — then it is passed with --allow-host. */
export function inContainer(probe: FsProbe = realFs, env: NodeJS.ProcessEnv = process.env): boolean {
  if (probe.exists('/.dockerenv') || probe.exists('/run/.containerenv')) return true;
  if (env['container']) return true;
  try { return /(docker|kubepods|containerd|libpod|lxc)/.test(probe.read('/proc/1/cgroup')); } catch { return false; }
}

export interface HostGuard { refuse: boolean; warn: boolean; message: string }

export function residentHostGuard(o: { allowHost: boolean; container?: boolean }): HostGuard {
  const container = o.container ?? inContainer();
  if (container) return { refuse: false, warn: false, message: '' };
  if (!o.allowHost) {
    return { refuse: true, warn: false, message: 'refusing to run a resident outside a container — the resident runtime runs in permission-bypass mode, so the container is its only boundary. '
      + 'Run it through the supervisor (docker backend), or pass --allow-host if you really mean to run it on this host.' };
  }
  return { refuse: false, warn: true, message: 'running a resident outside a container (--allow-host) — the resident runtime can use this host\'s shell and files. Recorded in the runner ledger as host_mode.' };
}
