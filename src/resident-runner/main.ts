import { join } from 'node:path';
import { appendFileSync, mkdirSync } from 'node:fs';
import { now } from '../db.ts';
import { homedir } from 'node:os';
import { ResidentRunner } from './runner.ts';
import { claudeCodeAdapter } from './claude-code.ts';
import { residentMcpEnv } from './resident-env.ts';
import { residentHostGuard } from './host-guard.ts';
import type { RuntimeAdapter } from './runtime.ts';

const ADAPTERS: Record<string, RuntimeAdapter> = { 'claude-code': claudeCodeAdapter };

export function resolveCredential(env: Readonly<Record<string, string | undefined>>, profile: Readonly<Record<string, unknown>>): { value: string; kind: 'oauth' | 'api_key' } | null {
  const sources: Array<[string, 'oauth' | 'api_key' | null]> = [['SEDEON_LLM_API_KEY', null], ['SEDEON_RESIDENT_RUNTIME_CREDENTIAL', null], ['CLAUDE_CODE_OAUTH_TOKEN', 'oauth'], ['ANTHROPIC_API_KEY', 'api_key']];
  for (const [name, implied] of sources) {
    const value = env[name];
    if (!value) continue;
    // SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND describes the shared credential and nothing else — applied to the resident's own key,
    // it passed that key to the runtime under the wrong variable.
    const declared = profile['credential_kind'] ?? (name === 'SEDEON_RESIDENT_RUNTIME_CREDENTIAL' ? env['SEDEON_RESIDENT_RUNTIME_CREDENTIAL_KIND'] : undefined);
    const kind: 'oauth' | 'api_key' = declared === 'oauth' || declared === 'api_key' ? declared : implied ?? (value.startsWith('sk-ant-oat') ? 'oauth' : 'api_key');
    return { value, kind };
  }
  return null;
}

export function pauseFromEnv(env: NodeJS.ProcessEnv = process.env): { pauseAtUtilization: number; resumeAtUtilization: number } | null {
  const raw = (env['SEDEON_RESIDENT_PAUSE_AT'] ?? '').trim();
  if (raw === 'off') return null;
  const pauseAt = raw === '' ? 0.8 : Number(raw);
  if (!Number.isFinite(pauseAt) || pauseAt <= 0) return null;
  const r = Number(env['SEDEON_RESIDENT_RESUME_AT']);
  return { pauseAtUtilization: pauseAt, resumeAtUtilization: Number.isFinite(r) && (env['SEDEON_RESIDENT_RESUME_AT'] ?? '') !== '' ? r : Math.max(0, pauseAt - 0.3) };
}

export async function main(argv: readonly string[]): Promise<number> {
  const arg = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  // This is a check against misconfiguration, not a security boundary — an operator can pass it with --allow-host, and the fact that they did is recorded in the ledger.
  const host = residentHostGuard({ allowHost: argv.includes('--allow-host') });
  if (host.refuse) { console.error(`resident run: ${host.message}`); return 2; }
  if (host.warn) console.error(`resident run: WARNING — ${host.message}`);
  const token = process.env['SEDEON_AGENT_TOKEN'] ?? '';
  const apiUrl = process.env['SEDEON_API_URL'] ?? '';
  if (!token || !apiUrl) { console.error('resident run: SEDEON_AGENT_TOKEN and SEDEON_API_URL are required (the supervisor passes them)'); return 2; }
  let profile: Record<string, unknown> = {};
  const rawProfile = process.env['SEDEON_RESIDENT_PROFILE'] ?? process.env['EXPLORATION_PROFILE'];
  if (rawProfile) { try { profile = JSON.parse(rawProfile) as Record<string, unknown>; } catch { console.error('resident run: the profile env is not JSON — ignored'); } }
  const runtimeName = arg('--runtime') ?? (typeof profile['runtime'] === 'string' ? profile['runtime'] as string : 'claude-code');
  const adapter = ADAPTERS[runtimeName];
  if (!adapter) { console.error(`resident run: unknown runtime '${runtimeName}' — known: ${Object.keys(ADAPTERS).join(', ')}`); return 2; }
  // Identity and organization are not taken as arguments but asked of the server with the token — so the name the runner claims cannot diverge from the token's identity.
  const me = await fetch(`${apiUrl.replace(/\/$/, '')}/api/me`, { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
  if (!me?.ok) { console.error(`resident run: GET /api/me failed (${me?.status ?? 'no response'}) — is the server up and the token valid?`); return 3; }
  const who = await me.json() as { sub: string; org: string | null };
  const org = who.org ?? '';
  if (!org) { console.error('resident run: the token has no org claim — a resident belongs to an organization'); return 2; }
  const credential = resolveCredential(process.env, profile);
  const stateDir = process.env['SEDEON_RESIDENT_STATE_DIR'] ?? join(homedir(), '.sedeon', 'residents', who.sub.replace(/[^A-Za-z0-9_.-]/g, '_'));
  if (host.warn) {
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(join(stateDir, 'runner-ledger.jsonl'), JSON.stringify({ t: now(), resident: who.sub, event: 'host_mode', reason: 'allow_host_flag' }) + '\n');
  }
  let mcpCommand = ['bun', 'run', join(import.meta.dir, '..', 'cli.ts'), 'mcp'];
  if (process.env['SEDEON_RESIDENT_MCP_COMMAND']) { try { mcpCommand = JSON.parse(process.env['SEDEON_RESIDENT_MCP_COMMAND']) as string[]; } catch { console.error('resident run: SEDEON_RESIDENT_MCP_COMMAND must be a JSON array — using the default'); } }
  const num = (k: string): number | undefined => { const v = process.env[k]; return v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined; };
  const pause = pauseFromEnv(process.env);
  const runner = new ResidentRunner({
    resident: who.sub, apiUrl, token, adapter, stateDir,
    persona: typeof profile['system_prompt'] === 'string' ? profile['system_prompt'] as string : `You are ${who.sub}.`,
    ...(typeof profile['runner_start_prompt'] === 'string' ? { startPrompt: profile['runner_start_prompt'] as string } : {}),
    ...(typeof profile['model'] === 'string' ? { model: profile['model'] as string } : {}),
    mcp: { command: mcpCommand, env: residentMcpEnv(process.env, { token, apiUrl }) },
    credential,
    ...(num('SEDEON_RESIDENT_MAX_TURNS') !== undefined ? { maxTurns: num('SEDEON_RESIDENT_MAX_TURNS')! } : {}),
    ...(num('SEDEON_RESIDENT_BREAKER_PER_HOUR') !== undefined ? { breakerPerHour: num('SEDEON_RESIDENT_BREAKER_PER_HOUR')! } : {}),
    ...(num('SEDEON_RESIDENT_TICK_MS') !== undefined ? { tickMs: num('SEDEON_RESIDENT_TICK_MS')! } : {}),
    ...(num('SEDEON_RESIDENT_HANG_MIN') !== undefined ? { hangMs: num('SEDEON_RESIDENT_HANG_MIN')! * 60_000 } : {}),
    ...(num('SEDEON_RESIDENT_WAKE_NORMAL_PER_HOUR') !== undefined || num('SEDEON_RESIDENT_WAKE_URGENT_PER_HOUR') !== undefined
      ? { wakePerHour: { normal: num('SEDEON_RESIDENT_WAKE_NORMAL_PER_HOUR') ?? 20, urgent: num('SEDEON_RESIDENT_WAKE_URGENT_PER_HOUR') ?? 10 } } : {}),
    ...(pause ?? {}),
    ...(num('SEDEON_RESIDENT_CONFLICT_GIVE_UP_SEC') !== undefined ? { conflictGiveUpMs: num('SEDEON_RESIDENT_CONFLICT_GIVE_UP_SEC')! * 1000 } : {}),
    ...(num('SEDEON_RESIDENT_BACKOFF_MS') !== undefined ? { backoffMs: num('SEDEON_RESIDENT_BACKOFF_MS')! } : {}),
  });
  const onSignal = (sig: string): void => { void runner.stop(sig); };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  console.error(`resident run: ${who.sub} · ${org} · runtime ${adapter.name} · state ${stateDir}`);
  const r = await runner.run();
  console.error(`resident run: ended — ${r.why}`);
  return /^denied|another runner/.test(r.why) ? 4 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
