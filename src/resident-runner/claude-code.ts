// The MCP config contains the resident's token — so it is written to a temporary file (0600), not the state directory, and deleted when the session ends.
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { RuntimeAdapter, RuntimeHandlers, RuntimeSession, RuntimeStartOptions } from './runtime.ts';
import type { LimitKind, ProviderError, RuntimeSignal, TurnOutcome } from './state.ts';

/** The client adds a prefix (mcp__sedeon__events_wait etc.), so match by pattern, not by the whole name. */
export const isWaitTool = (name: string): boolean => /events[._]wait/.test(name);

export function limitKindOf(text: string): LimitKind | null {
  if (/weekly limit/i.test(text)) return 'weekly';
  if (/session limit|usage limit|rate limit|429/i.test(text)) return 'session';
  return /limit/i.test(text) ? 'other' : null;
}

interface StreamLine {
  type?: string; subtype?: string; status?: string | null; compact_result?: string; session_id?: string;
  message?: { id?: string; content?: unknown };
  rate_limit_info?: { unifiedWindows?: Record<string, { utilization?: number }> };
  is_error?: boolean; result?: unknown;
  /** On the message Claude Code writes in place of an answer when the API refused the call (authentication_failed, billing_error, …). */
  error?: string; api_error_status?: number;
}
type Block = { type?: string; id?: string; name?: string; tool_use_id?: string };

/** Claude Code's error codes sorted for the runner. 401 counts as a refused credential even without a code. */
export function providerErrorOf(code: string | null, status: number | null): ProviderError {
  const cause = code === 'authentication_failed' || status === 401 ? 'credential' : code === 'billing_error' ? 'billing' : 'other';
  return { cause, code, status };
}

/** What one turn has said so far that its result line does not repeat — the error code is on the refused message, not on the result. */
export interface TurnContext { error?: { code: string; status: number | null } }

export function signalsOf(e: StreamLine, turn: TurnContext = {}): RuntimeSignal[] {
  const out: RuntimeSignal[] = [];
  const blocks = Array.isArray(e.message?.content) ? e.message!.content as Block[] : [];
  if (e.type === 'system' && e.subtype === 'init' && e.session_id) out.push({ type: 'session', id: e.session_id });
  else if (e.type === 'system' && e.subtype === 'status') out.push(e.status === 'compacting' ? { type: 'compacting' } : { type: 'compacted', ok: e.compact_result !== 'failed' });
  else if (e.type === 'assistant') {
    if (typeof e.error === 'string') turn.error = { code: e.error, status: typeof e.api_error_status === 'number' ? e.api_error_status : null };
    out.push({ type: 'model_call', id: e.message?.id ?? null });
    let tool = false;
    for (const b of blocks) if (b.type === 'tool_use' && b.id) { out.push({ type: 'tool_start', id: b.id, name: b.name ?? '', wait: isWaitTool(b.name ?? '') }); tool = true; }
    if (!tool) out.push({ type: 'generating' });
  } else if (e.type === 'user') {
    for (const b of blocks) if (b.type === 'tool_result' && b.tool_use_id) out.push({ type: 'tool_end', id: b.tool_use_id });
  } else if (e.type === 'result') {
    const text = typeof e.result === 'string' ? e.result : '';
    const limit = e.is_error === true ? limitKindOf(text) : null;
    // A refused call ends the turn with subtype success and is_error true (Claude Code 2.1.322) — that turn did no work.
    const outcome: TurnOutcome = limit ? 'limit'
      : e.subtype === 'success' ? (e.is_error === true ? 'error' : 'success')
      : e.subtype === 'error_max_turns' ? 'max_turns'
      : e.subtype === 'error_during_execution' ? 'interrupted'
      : 'error';
    const status = typeof e.api_error_status === 'number' ? e.api_error_status : turn.error?.status ?? null;
    const error = outcome === 'error' ? providerErrorOf(turn.error?.code ?? null, status) : null;
    turn.error = undefined;
    out.push({ type: 'turn_end', outcome, ...(limit ? { limit } : {}), ...(text ? { text: text.slice(0, 300) } : {}), ...(error ? { error } : {}) });
  } else if (e.type === 'rate_limit_event') {
    const w = e.rate_limit_info?.unifiedWindows ?? {};
    out.push({ type: 'usage', ...(typeof w['five_hour']?.utilization === 'number' ? { fiveHour: w['five_hour']!.utilization } : {}),
      ...(typeof w['seven_day']?.utilization === 'number' ? { sevenDay: w['seven_day']!.utilization } : {}) });
  }
  return out;
}

export function hooksSettings(h: RuntimeStartOptions['hooks']): string {
  const q = (s: string): string => s.replace(/'/g, `'\\''`);
  return JSON.stringify({ hooks: {
    PreCompact: [{ hooks: [{ type: 'command', command: `printf '%s' '${q(h.preCompact)}'` }] }],
    SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command:
      `printf '%s' '${q(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: h.afterCompact } }))}'` }] }],
  } });
}

export function claudeArgs(o: RuntimeStartOptions, mcpConfigPath: string, pluginDir: string | null): string[] {
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ...(o.model ? ['--model', o.model] : []),
    '--append-system-prompt', `${o.persona}\n\n${o.contract}`,
    '--mcp-config', mcpConfigPath, '--strict-mcp-config',
    ...(pluginDir ? ['--plugin-dir', pluginDir] : []),
    '--permission-mode', 'bypassPermissions', '--allowedTools', 'mcp__sedeon', 'Task',
    '--max-turns', String(o.maxTurns), '--settings', hooksSettings(o.hooks),
    ...(o.resumeId ? ['--resume', o.resumeId] : []),
  ];
}

/** Pass only the allowed names — so the server's DB address and keys do not leak into the resident runtime. The resident MCP's env goes only through the MCP config. */
export function runtimeEnv(o: RuntimeStartOptions, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { PATH: base['PATH'] ?? '/usr/local/bin:/usr/bin:/bin', HOME: base['HOME'] ?? o.stateDir, CLAUDE_CONFIG_DIR: join(o.stateDir, 'claude') };
  if (o.credential) env[o.credential.kind === 'oauth' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY'] = o.credential.value;
  return env;
}

export const claudeCodeAdapter: RuntimeAdapter = {
  name: 'claude-code',
  guarantees: { liveInput: 'yes', interrupt: 'yes', resume: 'yes', stateSignals: 'yes', credentialRefresh: 'restart' },
  start(o: RuntimeStartOptions, on: RuntimeHandlers): RuntimeSession {
    mkdirSync(join(o.stateDir, 'claude'), { recursive: true });
    const mcpPath = join(tmpdir(), `sedeon-resident-mcp-${randomBytes(6).toString('hex')}.json`);
    const [cmd, ...cmdArgs] = o.mcp.command;
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { sedeon: { command: cmd, args: cmdArgs, env: o.mcp.env } } }), { mode: 0o600 });
    const plugin = join(import.meta.dir, '..', '..', 'plugins', 'sedeon-memory');
    // The place where tests swap in a fake runtime — not an operational setting; the product default is claude.
    const bin = (process.env['SEDEON_RESIDENT_RUNTIME_BIN'] ?? 'claude').split(' ').filter(Boolean);
    const args = claudeArgs(o, mcpPath, existsSync(plugin) ? plugin : null);
    const env = runtimeEnv(o);
    if (process.env['SEDEON_RESIDENT_RUNTIME_BIN']) Object.assign(env, { RESIDENT_ARGS_JSON: JSON.stringify(args), ...pickTestEnv() });
    const child = spawn(bin[0]!, [...bin.slice(1), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let buf = '';
    const turn: TurnContext = {};
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let e: StreamLine;
        try { e = JSON.parse(line) as StreamLine; } catch { continue; }
        for (const s of signalsOf(e, turn)) on.signal(s);
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (t: string) => on.stderr?.(t.slice(0, 1000)));
    child.on('exit', (code, signal) => { rmSync(mcpPath, { force: true }); on.exit(code, signal); });
    let seq = 0;
    const write = (o2: unknown): boolean => {
      if (!child.stdin?.writable) return false;
      child.stdin.write(JSON.stringify(o2) + '\n');
      return true;
    };
    return {
      pid: child.pid,
      send: (text) => write({ type: 'user', message: { role: 'user', content: text } }),
      interrupt: () => { seq += 1; return write({ type: 'control_request', request_id: `int-${seq}`, request: { subtype: 'interrupt' } }); },
      end: () => { child.stdin?.end(); },
      kill: () => { child.kill('SIGKILL'); },
    };
  },
};

/** Called only by tests that replace the binary — passes only FAKE_*, so the product path's env allow list is not widened. */
function pickTestEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('FAKE_') && typeof v === 'string') out[k] = v;
  return out;
}
