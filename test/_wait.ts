// Wait for a condition instead of a fixed sleep — when the budget is short under load it fails intermittently, and that hides real regressions.
// To confirm that something does not happen, polling is meaningless, so settle spends the real time.

export async function waitFor(
  cond: () => boolean | Promise<boolean>,
  opts: { label: string; timeoutMs?: number; stepMs?: number },
): Promise<void> {
  const timeout = opts.timeoutMs ?? 5_000;
  const step = opts.stepMs ?? 5;
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await cond()) return;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out (${timeout}ms): ${opts.label}`);
    }
    await new Promise((r) => setTimeout(r, step));
  }
}

export async function waitValue<T>(
  get: () => T | null | undefined,
  opts: { label: string; timeoutMs?: number; stepMs?: number },
): Promise<T> {
  await waitFor(() => get() != null, opts);
  return get() as T;
}

/** Deliberate wait to confirm that nothing happens — too short gives a false pass, so say in `why` what must not happen. */
export async function settle(ms: number, why: string): Promise<void> {
  void why;   // documentation only — read at the call site
  await new Promise((r) => setTimeout(r, ms));
}
