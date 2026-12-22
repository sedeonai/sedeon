// A hint that names a CLI command prints it the way the reader runs it, so it can be pasted as it is. compose.yaml
// sets SEDEON_CLI_FORM=compose: there a command goes through `docker compose run`, which passes nothing from the
// shell and no host file unless the command line says so. Anything else is a run from the repository with bun.

export interface CliNeeds {
  /** The command acts as the caller in SEDEON_AGENT_TOKEN. */
  token?: boolean;
  /** The command reads this file on standard input. */
  stdin?: string;
}

type Env = Record<string, string | undefined>;

export function composeForm(env: Env = process.env): boolean {
  return env['SEDEON_CLI_FORM'] === 'compose';
}

/** What comes before the command name. */
export function cliPrefix(needs: CliNeeds = {}, env: Env = process.env): string {
  if (!composeForm(env)) return 'bun run src/cli.ts';
  return ['docker compose run --rm', ...(needs.stdin ? ['-T'] : []), ...(needs.token ? ['-e SEDEON_AGENT_TOKEN'] : []), 'server']
    .join(' ');
}

export function cliCommand(command: string, needs: CliNeeds = {}, env: Env = process.env): string {
  return `${cliPrefix(needs, env)} ${command}${needs.stdin ? ` < ${needs.stdin}` : ''}`;
}
