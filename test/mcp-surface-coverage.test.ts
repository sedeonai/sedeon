// Every route that a resident can pass with its caps must have an MCP tool — if it has none, the declarations below say why (a reason that cannot be written is an omission).
// MCP tools call REST through api('METHOD', '/api/...'), so the path literal in a tool's source is the mapping.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { DEFAULT_RESIDENT_CAPS } from '../src/resident-add.ts';

// The default resident capabilities use the product constant as is (no copy). A human member's (Authority) caps are not here — they work through agent-web, so a missing MCP tool does not block them.
const RESIDENT_ROLE_CAPS = ['canon:propose', 'canon:promote', 'canon:revoke', 'meeting:convene'];
const AGENT_CAPS = new Set<string>([...DEFAULT_RESIDENT_CAPS, ...RESIDENT_ROLE_CAPS]);

// A group (*) is for a family covered by one judgement only — it could silently hide a new route.
const NOT_AGENT_FACING: Record<string, string> = {
  'GET /api/events/stream': 'Resident event stream (SSE) — a connection held by the resident-side MCP process (src/event-feed.ts). The model gets the same event through events.wait and a one-line note in the next tool result',
  'GET /api/events': 'Read for consumers that cannot hold the stream (self-loop runtimes, harness measurement) — for a resident model, events.wait gives the same events',
  'GET /api/events/cursor': 'The criterion by which the resident runner (src/resident-runner) decides to wake — reads where the model actually received events (the resident cursor). For the model, events.wait is the receipt itself',
  'POST /api/events/stream/release': 'When the resident runner ends safely it releases its hold on the stream (so the next runner need not wait for the lease) — the model never calls it',
  'GET /api/me/deliveries': 'Per-channel delivery status of human channels (Slack, e-mail) — for the account screen of a human (agent-web Profile). Residents have no human channel (all a resident receives is the inbox)',
  '* /api/me/slack*': 'Slack integration settings of a human account. A resident agent has no Slack identity',
  '* /api/me/email*': 'E-mail integration settings of a human account. Same reason',
  'GET /api/org-nodes*': 'Authority graph console view. For an agent, org.context carries only what concerns it',
  'GET /api/budget/*': 'Budget ledger query (operator console). Not subject to autonomous organization decisions and not coupled to agent actions',
  'GET /api/objectives/:p/roi': 'Cost and revenue analysis view (a human judges). No consumer where an agent reads the ROI of its own objective',
  'GET /api/objectives/:p/contribution': 'Contribution aggregate view. Same reason',
  'GET /api/objectives/:p/cost-by-node': 'Per-node cost view. Same reason',
  'GET /api/objectives/:p/impact': 'Impact estimate view (aids human judgment). Not coupled to agent actions',
  'GET /api/org/recovery': 'Recovery diagnostic console view (operations). Not a point where the organization reads and changes its behaviour',
  'GET /api/org/purpose-views': 'Objective projection console view (a summary read by humans)',
  'GET /api/anomalies*': 'Cost anomaly monitoring dashboard (operations). Platform observation, not an organization action',
  'GET /api/allocator/telemetry': 'Internal instrumentation of the allocator (operations observation). Not an organization action surface',
  'GET /api/coverage-gaps': 'A gap is delivered as a task (task.list) — no need to read the list directly',
  'GET /api/dimensions/suppressed': 'Diagnostic view of suppressed dimensions (operations). Dimension manipulation has its own dimension.* tools',
  'GET /api/disclosure/observations': 'IFC observation audit view (evidence read by humans). An agent reading its own observation record is a separate design',
  'GET /api/canon/exposure': 'Canon exposure diagnostics (operator console). For checking which canon is carried where',
  'GET /api/canon/review-queue': 'Canon review queue — input of the human review screen',
  'POST /api/agents/liveness': 'Heartbeat response of the worker runtime. Process wiring, not a tool',
  'POST /api/tasks/claim-next': 'The auto-select version of task.claim. One tool, browse+pick, is enough; offering both would put the selection policy in two places',
  'POST /api/planning/precedents': 'Requires query_vec:number[384] (the worker embeds; the server must not run an in-process LLM) — not a shape that can be offered as an agent tool',
  'GET /api/planning/projection': 'The consumer of the Organization Projection is fixed as the Steward review screen. Giving it to the organization itself is a separate design',
  '* /api/files*': 'Attachment upload/download. MCP is a text channel, so a binary surface is not opened as a tool',
  'GET /api/inbox/:p': 'Human mailbox screen (agent-web, web) — 200 rows mixing received, sent and acked items. For a resident the same information is split by question: messages.inbox (ack queue, GET /api/inbox), messages.sent (sent items), messages.get. The API mode of messages.inbox used to take this path, ignoring limit and returning sent and acked items too (fixed)',
};

// Known but still undecided ('fine' it is not) — each entry states what blocks it, and opening it removes it from here.
const KNOWN_GAP: Record<string, string> = {
  'POST /api/objectives/:p/challenges': 'The verb that *opens* an Objective Challenge — Type C (after it is confirmed the organization actually needs it). The read (GET) is open as planning.list_objective_challenges',
  '* /api/planning/challenges/*': 'Challenge→Migration plan path. Bundled with the objective challenge above',
  'PUT /api/canon/:p/confidential': 'Changing the canon confidentiality grade — tied to a governance decision (who may change the grade of a canon). The read side (canon.list_pending, list_challenges) is open',
  'PUT /api/canon/:p/tier': 'Changing the canon tier. Tied to the same governance decision as the one above',
  'POST /api/challenges/open': 'The verb that *opens* a canon challenge — tied to the same decision as above (only holders of canon:promote)',
  'GET /api/meetings/:p/context': 'What a meeting attendee should receive is entangled with the IFC (disclosure) judgement and undecided. For now meeting.get + org.context stand in',
  'POST /api/meetings/:p/participants': 'Attendees cannot be added after a meeting is opened (only the initial list of meeting.open)',
  'POST /api/meetings/:p/adjourn': 'Of the meeting lifecycle only close is open. This is what remains of the problem of meetings piling up open',
  'POST /api/meetings/:p/reconvene': 'Same bundle as above — no tool to reopen a closed meeting',
  'POST /api/meetings/:p/cancel': 'Same bundle as above — no tool to withdraw a meeting opened by mistake',
};

// If the parser misses a guard, the route is silently classified as 'not reachable by an agent' — so having no guard is declared too.
const NO_CAP_GUARD: Record<string, string> = {
  'GET /health': 'Health check — must be unauthenticated so a load balancer can use it',
  'GET /': 'Server landing page — static HTML pointing to the two screens and /health (no organization or principal information)',
  'GET /console': 'Built static files of the admin console (src/web-static.ts) — the screen itself holds no secrets; the API it calls authenticates by token',
  'GET /console/*': 'Same reason — static files of the admin console; the in-screen route resolves to index.html',
  'GET /app': 'Built static files of the member app — same reason (the API uses tokens)',
  'GET /app/*': 'Same reason — static files of the member app; the in-screen route resolves to index.html',
  'GET /api/adapter-tools': 'Adapter tool list — the **credential**, not a capability, sets the range (capabilities are global, the range is the source ACL). A resident without credentials gets an empty list',
  'POST /api/adapter-tools/:p': 'Adapter tool call — same reason. A tool not in the list returns 404 even if its name is known (an adapter can do nothing without a credential)',
  'GET /api/me': 'The token is already verified and only its own sub/caps are returned',
  'GET /api/currencies': 'Currency registry list — a public constant table (not secret and independent of tenants)',
  'POST /api/inbound/:p': 'Webhook entry of external-change eventing — the caller is an external system, so there is no sedeon token. The handler verifies the HMAC signature declared on the source before parsing the body (failure is a silent 401)',
  'GET /api/external/items': 'List of external items for a resident — the range is set by the **credential** of the source (eligibility to receive), not by a capability (same reason as the adapter tool list). Items of a source it cannot read are not shown',
  'POST /api/external/items/take': 'Taking an external item — a marker of who handles it, not a permission (writing still goes through that tool and the send gate). The handler checks eligibility to receive (source credential, active member) · CAS',
  'POST /api/external/items/release': 'Releasing an external item — only the current handler (the handler checks the handler and CAS)',
  'POST /api/external/items/hand-off': 'Handing over an external item — only the current handler · the handler checks the eligibility of the recipient',
  'GET /api/external/settings': 'Reading the external-change eventing settings of an organization — any member can see them (time values such as rediscovery and deadline margin · no secrets). Writing needs adapter:install or okr:write',
  'POST /api/challenges/resolve': 'The stakes-based authority gate is judged separately inside the handler (not a capability axis)',
  'POST /api/webhooks/github': 'pre-auth — the caller is GitHub, so there is no sedeon JWT. Verified by the X-Hub-Signature-256 HMAC',
  'POST /api/slack/commands': 'pre-auth — the caller is Slack, so there is no sedeon JWT. Verified by the signing secret HMAC',
  'GET /api/auth/google/config': 'pre-auth — before login, so there cannot be a token',
  'GET /api/cli': 'pre-auth — the login screen prints a CLI command before there can be a token. Says only how the CLI is run',
  'POST /api/auth/google': 'pre-auth — this is the login itself, so there cannot be a token',
  'GET /api/orgs/:p/jwks': 'Public key distribution endpoint — being public is the point (verifiers must read it without authentication)',
  '* /api/mcp': 'The MCP entrance over HTTP (src/mcp-http.ts) — it verifies the bearer token of every request itself, with the same check as /api/*, and grants nothing by itself: every tool behind it calls a REST route that keeps its own capability guard, with the token of that request',
  // OAuth for MCP clients (src/oauth.ts) — discovery and the sign-in flow come before any token exists; a connection exists only after a person consents.
  'GET /.well-known/oauth-protected-resource': 'pre-auth — protected resource metadata (RFC 9728): an MCP client reads where to sign in before it can hold a token. Public addresses only',
  'GET /.well-known/oauth-protected-resource/api/mcp': 'Same metadata at the path-specific address the MCP entrance names in its 401 challenge',
  'GET /.well-known/oauth-authorization-server': 'pre-auth — authorization server metadata (RFC 8414): endpoint addresses and supported methods only',
  'POST /oauth/register': 'pre-auth — dynamic client registration (RFC 7591). A registered client holds nothing until a person consents; registrations are limited per address and in total',
  'GET /oauth/authorize': 'pre-auth — starts a sign-in: checks the client and its redirect address and sends the browser to the consent screen. Grants nothing',
  'POST /oauth/token': 'The client proves itself with a one-time code and its PKCE verifier, or with a refresh token — the handler checks the connection, and before every new token the subject, the approver, cutoffs, suspension and the cap source',
  'POST /oauth/revoke': 'RFC 7009 — holding the refresh token is the proof, and revoking only ends the connection (takes access away)',
  'GET /api/oauth/requests/:p': 'Consent screen of the people\'s app — any signed-in member may answer a connection request. What it may grant is checked when it approves (handler)',
  'POST /api/oauth/requests/:p/approve': 'Approving as yourself grants your own caps; approving as a resident needs token:write and stays within its cap source — the same check as POST /api/tokens, inside the handler',
  'POST /api/oauth/requests/:p/deny': 'Declining a connection request grants nothing and takes nothing away',
  'POST /api/oauth/grants/:p/revoke': 'Ending a connection — its subject, the member who approved it, or someone with token:write (handler). Ending only takes access away',
  'POST /api/tasks/:p/complete': 'Guidance for a removed verb (410). Changes no state and only returns the destination (/deliver, /accept) — a silent 404 once caused the misdiagnosis "the task does not exist", so it was kept. No reason to gate it by a capability',
  'POST /api/actions/:p/start': 'The gate is the **owner themself**, not a capability. It changes the state of a follow-up the caller owns, and the handler checks `it.owner !== actorOf(c)` (admin:write is the operations override). Gating by a capability would keep the resident that owns an item created by a meeting from closing it',
  'POST /api/actions/:p/complete': 'Same reason — the owner themself. This completion is **self-reported**, so EXPLORATION Coverage counts it separately as `explored_by.self_reported`. What is blocked is not the closing right but reading that count as verified evidence',
  'POST /api/actions/:p/abandon': 'Same reason — the owner themself. A reason is required (dropping silently makes the commitment vanish)',
  'POST /api/agents/:p/suspension-requests': 'Requiring a capability would remove the point of this surface. **Raising a concern is not a verdict** — it is usually a resident without a verdict capability that notices a reason outside the ladder (cost blow-up, repeated failure). A request suspends nothing, and one cannot raise it about oneself',
  'POST /api/declassify-requests': 'Requiring a capability would remove the reason for this surface to exist. It is the **place to speak** created in exchange for removing the holder exception, so a blocked resident must be able to use it directly. Instead the handler checks the original clearance — one cannot request relaxation for a belief one cannot see, and a request relaxes nothing by itself',
  'POST /api/declassify-requests/:p/withdraw': 'Only the requester can withdraw (checked inside the queue against requested_by). Withdrawing is a cancellation, not a relaxation',
  'POST /api/platform/gaps': 'Requiring a capability would remove the point of this channel. It is the **place to speak** for a resident **blocked** by an ability the platform lacks, and raising changes nothing (an operator triages). The handler requires the org claim',
  'POST /api/platform/guard-events': 'This is **platform instrumentation**, not a judgement surface of a resident — the api-mode MCP server records that it split its own response with the budget guard or that it failed. Actor and organization come from the token and only one record row is written, so there is no reason to gate by capability (gating would make the trigger of a resident without the capability vanish without a trace)',
  'POST /api/platform/rule-served': 'This is **platform instrumentation**, not a judgement surface of a resident — the api-mode MCP server records that it attached the product-rule block to the result path and sent it as the first page. Same reason as guard-events: actor and organization come from the token and only one audit row is written, so gating by capability would make a block sent to a resident without the capability vanish without a trace',
  'POST /api/platform/gaps/:p/corroborate': 'Same reason — the place where a blocked resident adds evidence to an existing gap. The submitter cannot do it, and once per resident (checked inside the queue)',
  'POST /api/platform/gaps/:p/verify': 'Confirmation is the job of the blocked side (the organization) — a different fact from the resolved set by the operator, so gating by capability would leave nobody to confirm. Only in the resolved state (checked inside the queue)',
  'POST /api/platform/gaps/:p/withdraw': 'Only the submitter can withdraw (checked inside the queue against filed_by)',
  // An emergency path loses its point if it demands a cap — the resident that notices a risk usually has no convene or judgement cap.
  'POST /api/urgent-reports': 'Anyone can send — the grounds must really exist in the same organization and be visible to the sender (the handler verifies)',
  'GET /api/urgent-reports': 'Reading by organization members — the suspect cannot see a report that names them until they are notified (handler judgement)',
  'GET /api/urgent-reports/stats': 'Per-declarer statistics — display only (not used for ordering or blocking)',
  'GET /api/urgent-reports/:p': 'Same read rule as the list above',
  'GET /api/urgent-reports/:p/detail': 'Agent-web urgent report screen — same read rule as above · buttons are chosen by the same judgement function as enforcement (display only)',
  'POST /api/urgent-reports/:p/respond': 'The allowed principal differs per action (the sender cannot take it · the taker resolves · human owner …) — judged by the role in the report, not by the capability axis',
  'POST /api/urgent-reports/:p/refs': 'Adding grounds — any member (except the suspect) · the handler verifies the grounds',
  // Anyone may pull — a cap would stop the resident that saw the evidence from stopping it. It shares a route with the puller's withdrawal, so a cap guard in front of the route cannot split them.
  'POST /api/stop-cords': 'Anyone can pull — only one direct target of the report grounds · a credential for which the affected set cannot be computed is not pulled (handler judgement)',
  'GET /api/stop-cords': 'Reading by organization members — not visible to the suspect of the report until they are notified (handler judgement)',
  'GET /api/stop-cords/stats': 'Per-member pulls, expiry, withdrawal and early release — display only',
  'POST /api/stop-cords/:p/decide': 'The allowed principal differs per action (confirm · extend = agent:suspend · release = agent:resume · withdraw = the one who pulled) — the handler judges capabilities and stakeholders together',
  // Who sees and who decides do not split on a single cap — a human owner sees without the suspend or release cap (the handler judges).
  'GET /api/isolations': 'Who sees = holders of the suspend and release capabilities · human owner · admin:read — a human owner sees it without a capability (handler judgement). The target does not see it',
  'GET /api/isolations/:p': 'Same read rule as the list above',
  'GET /api/containment/check': 'Organization check — the handler judges by the same read rule as the isolation list (holders of the suspend and release capabilities · human owner · admin:read). A human owner sees it without a capability',
  'POST /api/isolations/:p/decide': 'The allowed principal differs per action (confirm = releaser · human owner · decider who is not the requester · withdraw = requester · review = releaser · human owner · release at the end of the ladder · handover = human owner · the decider handed over to · cutoff = agent:suspend) — the handler judges capabilities, roles and stakeholders together',
};

const GUARD_RE = /anyGovCap\(|anyCap\(|hasGovCap\(|hasCap\(|seesConfidential\(/;
const ROUTE_RE = /app\.(get|post|put|patch|delete)\(\s*'([^']+)'/;

interface Route { method: string; path: string; line: number; caps: string[] }

function parseRoutes(src: string): Route[] {
  const lines = src.split('\n');
  const capConsts = new Map<string, string[]>();
  for (const m of src.matchAll(/const\s+([A-Z_]+)\s*=\s*\[([^\]]*)\]\s*as const/g)) {
    const vals = [...m[2]!.matchAll(/'([^']+)'/g)].map(x => x[1]!);
    if (vals.some(v => v.includes(':'))) capConsts.set(m[1]!, vals);
  }
  const capsInText = (t: string): string[] => [...new Set([
    ...[...t.matchAll(/'([a-z_]+:[a-z*_]+)'/g)].map(x => x[1]!),
    ...[...t.matchAll(/\.\.\.([A-Z_]+)/g)].flatMap(x => capConsts.get(x[1]!) ?? []),
  ])];
  // Some routes have no guard in the body and call a helper that holds one — both arrow and declaration forms must be read (otherwise misclassified as 'no guard').
  const HELPER_RE = /const\s+([a-zA-Z][a-zA-Z0-9_]*)\s*=\s*(?:async\s*)?\(c[:,)]|(?:async\s+)?function\s+([a-zA-Z][a-zA-Z0-9_]*)\s*\(c[:,)]/;
  const helpers = new Map<string, string[]>();
  for (let i = 0; i < lines.length; i++) {
    const mm = HELPER_RE.exec(lines[i]!);
    if (!mm) continue;
    const name = (mm[1] ?? mm[2])!;
    for (let j = i; j < Math.min(i + 4, lines.length); j++) {
      if (!GUARD_RE.test(lines[j]!)) continue;
      helpers.set(name, capsInText(lines.slice(j, j + 2).join(' ').split('return c.json')[0]!));
      break;
    }
  }
  const out: Route[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ROUTE_RE.exec(lines[i]!);
    if (!m) continue;
    let caps: string[] = [];
    for (let j = i; j < Math.min(i + 16, lines.length); j++) {
      if (j > i && ROUTE_RE.test(lines[j]!)) break;
      if (GUARD_RE.test(lines[j]!)) {
        caps = capsInText(lines.slice(j, j + 3).join(' ').split('return c.json')[0]!);
        break;
      }
      const h = /([a-zA-Z][a-zA-Z0-9_]*)\(c,/.exec(lines[j]!);
      if (h && helpers.has(h[1]!)) { caps = helpers.get(h[1]!)!; break; }
    }
    out.push({ method: m[1]!.toUpperCase(), path: m[2]!, line: i + 1, caps });
  }
  return out;
}

function parseMcpPaths(src: string): Map<string, string[]> {
  const lines = src.split('\n');
  // A quote can appear inside ${...} in a template literal, so a scanner reads it instead of a regex.
  const pathsIn = (line: string): string[] => {
    const code = line.replace(/\/\/.*$/, '');
    const found: string[] = [];
    for (let i = 0; i < code.length; i++) {
      const q = code[i];
      if (q !== "'" && q !== '`') continue;
      if (code.slice(i + 1, i + 6) !== '/api/') continue;
      // Paths mentioned inside description strings are excluded — only the path expression position counts.
      const before = code.slice(0, i).trimEnd();
      if (!(before === '' || /[(,?:=+]$/.test(before))) continue;
      let j = i + 1, text = '';
      while (j < code.length) {
        const ch = code[j]!;
        if (ch === q) break;
        if (q === '`' && ch === '$' && code[j + 1] === '{') {
          let d = 1; j += 2;
          while (j < code.length && d > 0) { if (code[j] === '{') d++; else if (code[j] === '}') d--; j++; }
          text += '${}';
          continue;
        }
        text += ch; j++;
      }
      found.push(text);
      i = j;
    }
    return found;
  };
  // api('POST',…) without a type argument is read too — missing it leaves the method undetected and maps to GET wrongly.
  const methodsIn = (line: string): string[] =>
    [...line.matchAll(/\bapi!?(?:<[\s\S]*?>)?\(\s*'(GET|POST|PUT|PATCH|DELETE)'/g)].map(x => x[1]!);
  // `${}` right after '/' is a path param (:p); in the middle of a segment it is querystring assembly, so cut before it.
  const normalize = (p: string): string => {
    let out = '', i = 0;
    while (i < p.length) {
      if (p[i] === '?') break;
      if (p[i] === '$' && p[i + 1] === '{') {
        let d = 1; i += 2;
        while (i < p.length && d > 0) { if (p[i] === '{') d++; else if (p[i] === '}') d--; i++; }
        if (out.endsWith('/')) { out += ':p'; continue; }
        break;
      }
      out += p[i]; i++;
    }
    return out.replace(/\/$/, '');
  };

  const covered = new Map<string, string[]>();
  let tool = '';
  for (let i = 0; i < lines.length; i++) {
    const t = /registerTool\('([^']+)'/.exec(lines[i]!);
    if (t) tool = t[1]!;
    // A registration whose tool name is a runtime value is marked (dynamic) — otherwise its path is wrongly attributed to the previous tool.
    else if (/registerTool\(\s*[A-Za-z_$]/.test(lines[i]!)) tool = '(dynamic)';
    const sameLine = methodsIn(lines[i]!);
    for (const p of pathsIn(lines[i]!)) {
      // The path may be put in a variable and called on the next line (org.context), so scan the lines below.
      let method = sameLine[0];
      if (!method) {
        for (let j = i; j < Math.min(i + 6, lines.length); j++) {
          const f = methodsIn(lines[j]!);
          if (f.length) { method = f[0]!; break; }
        }
      }
      if (!method) {
        // The method and api<T>( can be on different lines — look at the 3 lines above together.
        const joined = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
        const f = methodsIn(joined);
        if (f.length) { method = f[f.length - 1]!; }
      }
      const key = `${method ?? 'GET'} ${normalize(p)}`;
      covered.set(key, [...(covered.get(key) ?? []), tool]);
    }
  }
  return covered;
}

// Strip a trailing '/' — but keep the root '/' (stripping gives an empty path that never matches the 'GET /' declaration).
const normRoute = (p: string): string => p.replace(/:[a-zA-Z0-9_]+/g, ':p').replace(/(.)\/$/, '$1');
const routeKey = (r: Route): string => `${r.method} ${normRoute(r.path)}`;

/** Declaration key matching: `METHOD /path` (exact), `* /path` (any method), trailing `*` (prefix). */
function matches(pattern: string, key: string): boolean {
  const [pm, ...rest] = pattern.split(' ');
  const pp = rest.join(' ');
  const [km, ...krest] = key.split(' ');
  const kp = krest.join(' ');
  if (pm !== '*' && pm !== km) return false;
  return pp.endsWith('*') ? kp.startsWith(pp.slice(0, -1)) : pp === kp;
}
const declaredFor = (key: string): [string, string] | null => {
  for (const [p, why] of [...Object.entries(NOT_AGENT_FACING), ...Object.entries(KNOWN_GAP)]) {
    if (matches(p, key)) return [p, why];
  }
  return null;
};

const SERVER = readFileSync(new URL('../src/server.ts', import.meta.url).pathname, 'utf8');
const MCP = readFileSync(new URL('../src/mcp-server.ts', import.meta.url).pathname, 'utf8');
const routes = parseRoutes(SERVER);
const mcpPaths = parseMcpPaths(MCP);
const routeKeys = new Set(routes.map(routeKey));
const agentReachable = routes.filter(r => r.caps.some(c => AGENT_CAPS.has(c)));
const uncovered = agentReachable.filter(r => !mcpPaths.has(routeKey(r)));

describe('MCP exposure coverage', () => {
  test('the parser actually finds routes (guards against the regex silently matching nothing)', () => {
    expect(routes.length).toBeGreaterThan(150);
    expect(agentReachable.length).toBeGreaterThan(50);
    expect(mcpPaths.size).toBeGreaterThan(30);
  });

  test('a REST route a resident can pass with its caps has an MCP tool, or a recorded reason for not having one', () => {
    const undeclared = uncovered.filter(r => !declaredFor(routeKey(r)));
    expect(undeclared.map(r => `${routeKey(r)}  (server.ts:${r.line}) caps=[${r.caps.join(',')}]`)).toEqual([]);
  });

  test('declarations do not grow without a reason (no empty reasons)', () => {
    for (const [k, why] of [...Object.entries(NOT_AGENT_FACING), ...Object.entries(KNOWN_GAP), ...Object.entries(NO_CAP_GUARD)]) {
      expect(why.trim().length, `${k} has no reason`).toBeGreaterThan(10);
    }
  });

  test('declarations do not go stale — once a tool is opened its entry must be removed', () => {
    const uncoveredKeys = uncovered.map(routeKey);
    const stale = [...Object.keys(NOT_AGENT_FACING), ...Object.keys(KNOWN_GAP)]
      .filter(p => !uncoveredKeys.some(k => matches(p, k)));
    expect(stale).toEqual([]);
  });

  test('every REST path an MCP tool calls exists (guards against a route rename silently breaking API mode)', () => {
    const dangling = [...mcpPaths.entries()]
      .filter(([k]) => !routeKeys.has(k))
      .map(([k, tools]) => `${k}  ← ${tools.join(', ')}`);
    expect(dangling).toEqual([]);
  });

  test('routes without a cap guard are only the declared ones (if the parser misses a guard this check is meaningless)', () => {
    const unguarded = routes.filter(r => r.caps.length === 0).map(r => `${routeKey(r)}  (server.ts:${r.line})`);
    const undeclared = unguarded.filter(u => !Object.keys(NO_CAP_GUARD).some(p => matches(p, u.split('  ')[0]!)));
    expect(undeclared).toEqual([]);
  });

  test('NO_CAP_GUARD does not go stale either', () => {
    const unguardedKeys = routes.filter(r => r.caps.length === 0).map(routeKey);
    const stale = Object.keys(NO_CAP_GUARD).filter(p => !unguardedKeys.some(k => matches(p, k)));
    expect(stale).toEqual([]);
  });
});
