import { useEffect, useState } from 'react';

/** How this server's CLI is run (GET /api/cli), so that a command shown on a screen can be pasted as it is. */
export interface CliPrefix { run: string; run_as_caller: string }

let loaded: Promise<CliPrefix | null> | null = null;
function load(): Promise<CliPrefix | null> {
  loaded ??= fetch('/api/cli')
    .then(r => (r.ok ? r.json() as Promise<CliPrefix> : null))
    .catch(() => null);
  return loaded;
}

export function useCliPrefix(): CliPrefix | null {
  const [cli, setCli] = useState<CliPrefix | null>(null);
  useEffect(() => {
    let live = true;
    void load().then(v => { if (live) setCli(v); });
    return () => { live = false; };
  }, []);
  return cli;
}

/** A command line. `caller`: the command acts as the holder of SEDEON_AGENT_TOKEN. Until the server answers, the command alone. */
export function cliLine(cli: CliPrefix | null, command: string, opts: { caller?: boolean } = {}): string {
  if (!cli) return command;
  return `${opts.caller ? cli.run_as_caller : cli.run} ${command}`;
}
