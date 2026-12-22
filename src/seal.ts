// So that extension code in the same process cannot call a registration function directly after boot (in a timer or handler) and hijack a built-in, the registration entry points throw once sealed.
// The seal is not lifted until the process ends — it blocks only the registration path; env, the DB and global monkey patching stay open.

let SEALED = false;

export class SealedError extends Error {
  constructor(public readonly what: string, detail?: string) {
    super(`sealed: '${what}' cannot change after boot${detail ? ` (${detail})` : ''} — extensions register only through the installer`);
  }
}

export function isSealed(): boolean { return SEALED; }

/** Put on the first line of a function to be sealed — the guard test looks for this call to tell whether it is sealed. */
export function assertUnsealed(what: string): void {
  if (SEALED) throw new SealedError(what);
}

/** Modules that register built-ins at top level — if first imported after sealing, that registration throws and the module breaks, so load them before sealing. */
export const PRELOAD_BEFORE_SEAL = ['./connectors.ts', './llm-provider.ts', './memory-ask.ts'] as const;

const CHECKS: Array<() => string | null> = [];
export function onSeal(check: () => string | null): void { CHECKS.push(check); }

/** If any check fails, it does not seal and throws — the caller then does not load installed packages. */
export async function sealBuiltins(): Promise<void> {
  if (SEALED) return;
  // Change together with PRELOAD_BEFORE_SEAL — written as literals instead of an import with a variable path, and a test compares the two.
  await import('./connectors.ts'); await import('./llm-provider.ts'); await import('./memory-ask.ts');
  const problems = CHECKS.map(c => c()).filter((p): p is string => !!p);
  if (problems.length) throw new Error(`seal refused — ${problems.join('; ')}`);
  SEALED = true;
}
