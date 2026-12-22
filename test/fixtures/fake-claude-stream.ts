// Fake claude (-p --input-format stream-json) — emits stream-json for each user message on stdin.
// FAKE_MODE: rest (default) · wait (calls events.wait and never gets a return) · crash (dies after the first input, once only: marker file in FAKE_STATE_DIR) ·
//   limit (session limit error) · hot (5-hour usage 0.9) · maxturns (error_max_turns) · runaway (error_max_turns after FAKE_RUNAWAY_N times; ends normally if FAKE_RUNAWAY_END=success) ·
//   refused (the API refuses the credential — the lines Claude Code writes for it; only the inputs numbered in FAKE_REFUSE_AT, if set) · apierror (the API fails with 500)
// Input arriving during a turn is queued; on an interrupt request the turn ends with error_during_execution and then the queued input is handled (as the real claude does).
// FAKE_END_ON: input containing that text is answered and the turn ended even in wait mode. FAKE_ARGS_OUT · FAKE_INPUTS_OUT: write the received arguments · input to that path.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const mode = process.env['FAKE_MODE'] ?? 'rest';
const resident = process.env['RESIDENT'] ?? 'agent:t';
const stateDir = process.env['FAKE_STATE_DIR'] ?? '/tmp';
const endOn = process.env['FAKE_END_ON'] ?? '';
const runawayN = Number(process.env['FAKE_RUNAWAY_N'] ?? 50);
const refuseAt = (process.env['FAKE_REFUSE_AT'] ?? '').split(',').filter(Boolean).map(Number);
const session = `s-${Date.now()}`;
const out = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + '\n'); };
out({ type: 'system', subtype: 'init', session_id: session, model: 'fake', tools: [] });
let n = 0;
let msg = 0;
let buf = '';
let inTurn = false;
let stdinEnded = false;
const queue: string[] = [];
const assistant = (content: unknown[]): void => { msg += 1; out({ type: 'assistant', message: { id: `m${msg}`, content } }); };

function handleInput(line: string): void {
  n += 1;
  if (process.env['FAKE_INPUTS_OUT']) {
    let content = '';
    try { content = String((JSON.parse(line) as { message?: { content?: unknown } }).message?.content ?? ''); } catch { /* leave as is */ }
    appendFileSync(process.env['FAKE_INPUTS_OUT'], JSON.stringify({ t: Date.now(), n, content }) + '\n');
  }
  if (n === 1 && process.env['FAKE_ARGS_OUT']) {
    writeFileSync(join(process.env['FAKE_ARGS_OUT'], 'args.json'), process.env['RESIDENT_ARGS_JSON'] ?? '[]');
    writeFileSync(join(process.env['FAKE_ARGS_OUT'], 'first-input.json'), line);
  }
  const crashMark = join(stateDir, `crashed-${resident.replace(/:/g, '_')}`);
  if (mode === 'crash' && !existsSync(crashMark)) { writeFileSync(crashMark, '1'); process.exit(1); }
  if (mode === 'hot') out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.9 }, seven_day: { utilization: 0.2 } } } });
  if (mode === 'runaway') {
    for (let k = 0; k < runawayN; k++) assistant([{ type: 'text', text: `spin ${k}` }]);
    const okEnd = process.env['FAKE_RUNAWAY_END'] === 'success';
    out({ type: 'result', subtype: okEnd ? 'success' : 'error_max_turns', is_error: !okEnd, result: okEnd ? 'done' : null, session_id: session });
    return;
  }
  if ((mode === 'refused' && (refuseAt.length === 0 || refuseAt.includes(n))) || mode === 'apierror') {
    const [code, status, text] = mode === 'refused' ? ['authentication_failed', 401, 'Invalid API key · Fix external API key'] : ['server_error', 500, 'API Error: 500 Internal server error'];
    msg += 1;
    out({ type: 'assistant', error: code, api_error_status: status, is_api_error_message: true, message: { id: `m${msg}`, model: '<synthetic>', content: [{ type: 'text', text }] } });
    out({ type: 'result', subtype: 'success', is_error: true, api_error_status: status, result: text, session_id: session });
    return;
  }
  assistant([{ type: 'text', text: `ok ${n}` }]);
  const ends = endOn !== '' && line.includes(endOn);
  if (mode === 'wait' && !ends) { inTurn = true; assistant([{ type: 'tool_use', id: `tu${n}`, name: 'mcp__sedeon__events.wait', input: { timeout_s: 600 } }]); return; }
  if (mode === 'limit') { out({ type: 'result', subtype: 'error', is_error: true, result: "You've hit your session limit · resets 5pm" }); return; }
  if (mode === 'maxturns') { out({ type: 'result', subtype: 'error_max_turns', is_error: true, result: null, session_id: session }); return; }
  out({ type: 'result', subtype: 'success', is_error: false, result: `done ${n}`, session_id: session });
}

function drain(): void {
  while (!inTurn && queue.length) handleInput(queue.shift()!);
  if (!inTurn && stdinEnded) process.exit(0);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const o = JSON.parse(line) as { type?: string; request_id?: string; request?: { subtype?: string } };
    if (o.type === 'control_request' && o.request?.subtype === 'interrupt') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: o.request_id, response: { still_queued: [] } } });
      if (inTurn) { inTurn = false; out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: null, session_id: session }); }
      drain();
      continue;
    }
    queue.push(line);
    drain();
  }
});
process.stdin.on('end', () => { stdinEnded = true; drain(); });
