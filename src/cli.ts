#!/usr/bin/env bun
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDb, initSchema, now, connString as defaultConnString, type DB } from './db.ts';
import { remember, recallWindow, compress, forget, findCompressCandidates, embedBackfill, believe, parseEventTs } from './memory.ts';
import { makeEmbedder } from './embedder.ts';
import { makeCompressor } from './compressor.ts';
import { FilesBackend } from './files.ts';
import { migrateFilesToSqlite, type SessionStrategy } from './migrate.ts';
import { enqueueJob, listJobsWindow, runJobs, runJobById, JOBS_LIST_LIMIT } from './jobs.ts';
import { registerDefaultHandlers } from './handlers.ts';
import { evalSessionEnd, runTick, tickOptsFromEnv, turnModuloThresholdFromEnv, importanceCfgFromEnv } from './triggers.ts';
import { makeScorer } from './scorer.ts';
import {
  sendMessage, inboxWindow, inboxNote, inboxRole, ackMessage,
  INBOX_DEFAULT_LIMIT, INBOX_MAX_LIMIT, INBOX_ORDER_TEXT, type InboxOrder,
} from './messages.ts';
import { queryAuditWindow, auditNote, auditResponse, AUDIT_MAX_LIMIT, grantBeliefRead, revokeBeliefRead, canReadBelief, audit } from './perms.ts';
import { windowNote, clipWithMarker, type ListWindow } from './list-window.ts';
import {
  loadKeysFromEnv, issueToken, verifyToken, revokeWithAudit, cutOffSubjectTokens, loadTokenFromEnv, keyFingerprint,
} from './auth.ts';
import { loadKek, rotateOrgKey, getVerifyKey, listOrgKeys, pruneRetiredKeys } from './orgkeys.ts';
import { buildSlackManifest } from './slack-inbound.ts';
import { cliCommand, composeForm } from './cli-hint.ts';
import type { MemoryType, TmtLevel, EventKind, JobKind, JobState } from './types.ts';
import type { SpeechAct } from './types.ts';
import type { AuditOp, AuditTargetKind } from './perms.ts';
import { readFileSync } from 'node:fs';

const DEFAULT_DIR = join(homedir(), '.sedeon');

interface ParsedArgs {
  cmd: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const cmd = argv[0] ?? 'help';
  const rest = argv.slice(1);
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, positional, flags };
}

function need(flags: Record<string, string | boolean>, key: string): string {
  const v = flags[key];
  if (typeof v !== 'string') {
    console.error(`error: --${key} required`);
    process.exit(2);
  }
  return v;
}

function opt(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function intFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = flags[key];
  if (v === undefined) return undefined;
  const n = typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    console.error(`error: --${key} needs a positive integer (got ${typeof v === 'string' ? `'${v}'` : 'no value'})`);
    process.exit(2);
  }
  return n;
}

function msFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = flags[key];
  if (v === undefined) return undefined;
  const n = typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) {
    console.error(`error: --${key} needs epoch milliseconds (got ${typeof v === 'string' ? `'${v}'` : 'no value'})`);
    process.exit(2);
  }
  return n;
}

function limitAppliedNote(requested: number | undefined, w: Pick<ListWindow, 'limit'>, max: number): string | null {
  return requested !== undefined && requested !== w.limit ? `(limit ${w.limit} applied — max ${max})` : null;
}

function usageError(e: unknown): never {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}

function rethrowUnlessUsage(e: unknown, re: RegExp): never {
  if (e instanceof Error && re.test(e.message)) usageError(e);
  throw e;
}

function jobRunLine(id: string, run: { ran: boolean; state: JobState | null; error: string | null }): string {
  if (run.state === null) return `${id}: not found`;
  return `${id}: ${run.state}${run.error ? ` error=${run.error}` : ''}${run.ran ? '' : ` (not run here — it is ${run.state})`}`;
}

// The actor is decided only from the signed token — if taken from a flag, the caller would write the audit record's subject themself.
// With no token, refuse with no fallback (a fallback is the same as trusting the caller).
let actorCache: { sub: string; caps: readonly string[]; org?: string; jti?: string } | null = null;
/** A token signed with an organization key is verified with that key, found by kid — as the server does; without it the global key is tried and a token REST accepts is refused here. Verifying needs only public keys (no KEK). */
function orgKeyResolver(sql: DB) {
  return async (kid: string) => {
    const vk = await getVerifyKey(sql, kid);
    return vk ? { publicKey: vk.publicKey, org_id: vk.org_id } : null;
  };
}

async function resolveCaller(
  sql: DB | null, flags: Record<string, string | boolean>,
): Promise<{ sub: string; caps: readonly string[]; org?: string; jti?: string }> {
  if (actorCache) return actorCache;
  const token = opt(flags, 'token') ?? loadTokenFromEnv();
  if (!token) {
    console.error('error: no capability token — the acting identity comes from a signed token, not a flag.\n'
      + '  Provide one of:  --token <jwt>  |  SEDEON_AGENT_TOKEN=<jwt>  |  SEDEON_AGENT_TOKEN_FILE=<path>  |  ~/.sedeon/token\n'
      + (composeForm() ? `  Through docker compose, pass it in:  ${cliCommand('<command>', { token: true })}\n` : '')
      + `  (mint one with:  ${cliCommand('token issue --sub <agent_id> --caps <a,b> --org <id>')})`);
    process.exit(2);
  }
  const { publicKey } = await loadKeysFromEnv();
  const keyResolver = sql ? orgKeyResolver(sql) : undefined;
  const result = await verifyToken(sql, token, { publicKey, ...(keyResolver ? { keyResolver } : {}), surface: 'cli' });
  if (!result.ok) {
    console.error(`error: token rejected: ${result.reason}${result.detail ? ` (${result.detail})` : ''}`);
    process.exit(2);
  }
  actorCache = { sub: result.claims.sub, caps: result.claims.caps, jti: result.claims.jti,
    ...(result.claims.org ? { org: result.claims.org } : {}) };
  return actorCache;
}

async function callerId(sql: DB | null, flags: Record<string, string | boolean>): Promise<string> {
  return (await resolveCaller(sql, flags)).sub;
}

/** The organization an operator command works in: --org (--user is its older name), or else the only organization on the server.
 *  With several, the command stops and names them — a change written into a guessed organization lands where no one looks. */
async function commandOrg(sql: DB, flags: Record<string, string | boolean>, none?: string): Promise<string> {
  const given = opt(flags, 'org') ?? opt(flags, 'user');
  if (given) return given;
  const { listOrgs } = await import('./perms.ts');
  const orgs = (await listOrgs(sql)).map((o) => o.id).sort();
  if (orgs.length === 1) return orgs[0]!;
  if (orgs.length === 0) {
    console.error(`error: ${none ?? `there is no organization yet — create one with ${cliCommand('init-admin --agent <id> --org <id>')}`}`);
    process.exit(2);
  }
  console.error(`error: this server has ${orgs.length} organizations (${orgs.join(', ')}) — name one with --org <id>`);
  process.exit(2);
}

const HELP = `sedeon — multi-agent organization runtime (memory · OKR governance · execution queue, PG backend)

Run a command as:  ${cliCommand('<command> [flags]')}

Commands:
  The actor comes from the signed token — it is never given as a flag.
    --token <jwt> | SEDEON_AGENT_TOKEN | SEDEON_AGENT_TOKEN_FILE | ~/.sedeon/token
    Without a token, commands that record an action are refused (a caller cannot choose who the audit record names).
  Commands that work in one organization take --org <id>. Without it they use the server's only organization;
    with several they stop and list them.

  remember "<content>"   Append to memory
                         --user <id> --agent <id> [--session <id>] [--kind utterance|tool_call|...]
                         [--ts <epoch_ms|ISO8601>]  when the conversation ACTUALLY happened.
                            Omit for live conversation. Always give it when importing past conversations —
                            without it everything counts as said today, and answers like "two weeks ago" come out wrong.
  recall "<query>"       Search memory by keyword (English by stemmed words; Korean, Japanese and Chinese by two-character pieces)
                         --user <id> [--agent <id>] [--limit 5] [--type ...]
                         [--tmt raw|session|...] [--as-of <epoch_ms>]
                         [--hybrid]   RRF merge of the keyword and vector (pgvector) results
                         Most relevant first (--order-by-confidence: highest confidence first). The first
                         line says how many were shown and whether more matches exist (raise --limit).
                         --storage files: newest matching lines first, with the total that matched.
  compress               Consolidate session events → session memory
                         --user <id> [--session <id>] [--agent <id>]
                         [--llm]           extract topic/type/tmt_level/meta with a model (LLM compress below)
                         [--no-enqueue]    bypass jobs queue (direct call)
                         [--enqueue-only]  enqueue jobs but don't run worker
  forget <memory_id>     Bi-temporal invalidate (soft delete)
  stats                  Show counts (events, memories, jobs)
  migrate                Import markdown files (the files backend) → PG events
                         --root <path> [--db <conn>] [--user <id>] [--agent <id>]
                         [--session-strategy day|gap|single]  (default: day)
                         [--gap-minutes 30]  (only when --session-strategy gap)
                         [--dry-run]

LLM compress (compress --llm):
  SEDEON_COMPRESSOR=openai (default — an OpenAI-compatible API) | stub (no network)
  OpenRouter by default: model deepseek/deepseek-v4-flash, key OPENROUTER_API_KEY.
  SEDEON_COMPRESS_BASE_URL · SEDEON_COMPRESS_MODEL · SEDEON_COMPRESS_API_KEY_ENV change them
  (away from OpenRouter the defaults are gpt-4o-mini and OPENAI_API_KEY).

Embeddings:
  embed-backfill         Fill missing memories.embedding
                         --user <id>             optional filter
                         --batch-size N          default 50
                         (SEDEON_EMBEDDER=openai (default — an OpenAI-compatible API, OpenRouter by
                          default: model openai/text-embedding-3-small, key OPENROUTER_API_KEY) | stub)

Jobs queue:
  run-jobs               Process pending jobs (worker)
                         [--tick]            evaluate idle/cron triggers first
                         [--once]            process at most 1 job
                         [--limit N]         process at most N jobs (default 100)
                         [--idle-minutes N]  override SEDEON_TRIGGER_IDLE_MINUTES
  jobs                   List jobs — newest first (created_at, id)
                         [--state pending|running|done|failed] [--kind ...] [--limit N (default ${JOBS_LIST_LIMIT})]
                         The first line says how many jobs match and how many were not shown.
                         Without --state (or with --state failed) it also lists failed/stuck jobs that
                         belong to no organization — no org alert covers them.
  session end            Signal session_end → enqueue consolidate_session
                         --user <id> --agent <id> --session <id>

Importance trigger:
  reflect                Force-enqueue consolidate_session for a session (debug/test)
                         --user <id> --agent <id> --session <id>
                         [--llm]            payload.llm=true (handler uses compressor)
                         [--enqueue-only]   skip immediate worker run
                         Runs that job (not the oldest pending one) and prints its final state.

Triggers (env vars, default off unless noted):
  SEDEON_TRIGGER_TURN_MODULO=N         in-band on remember(): every Nth utterance (default 1; 'off' or 0 disables)
  SEDEON_TRIGGER_IDLE_MINUTES=N        on \`run-jobs --tick\`: enqueue idle sessions
  SEDEON_TRIGGER_IMPORTANCE_THRESHOLD=N  in-band on remember(): score utterance,
                                       enqueue when accumulated SUM ≥ N
  SEDEON_TRIGGER_IMPORTANCE_LLM=1      pair with above: enqueue with llm=true
  SEDEON_SCORER=openai|stub            scorer backend (default: openai)
  SEDEON_SCORE_MODEL=gpt-4o-mini       OpenAI model for scoring
  (session_end is explicit via \`session end\`; cron is the tick itself)

Admin / auth:
  init-admin             First-run bootstrap — create the first admin agent + login.
                         --agent <id> (e.g. agent:root) [--email <google email>]
                         [--org <id>] [--caps a,b] [--ttl <sec>] [--force]
                         --org names the organization, created if absent — required while the server has none.
                         Registers the id as a person (unless it is already registered),
                         issues an admin token (if signing key set; lasts a week unless
                         --ttl; carries admin:*, reading and sending, and the deciding
                         capabilities, stopping, releasing and urgent meetings included,
                         unless --caps replaces them) and links the Google email for
                         sign-in. Refuses if an admin already exists.
  token issue            Mint a JWT  --sub <id> --caps a,b --ttl <sec> [--iss <s>] [--aud rest|mcp|rest,mcp]
  token verify <jwt>     Verify a JWT      token revoke --jti <id> | --sub <agent> [--reason r]
  isolation emergency <agent> --decision keep|release|transfer --reason <r> [--to <member>] [--org <id>]
                         Owner emergency decision on a member isolation — root path only (needs the
                         signing key). Not an independent decision: recorded with the key fingerprint,
                         announced to the whole organization, marked for post-incident review.
  isolation list --org <id> [--state active|released] [--limit N] [--cursor C]   Member isolations (suspensions, partial).
                         Active first, then newest first; default 100, max 500. The first line says how many
                         match and gives the cursor for the next page.
  isolation check --org <id>   Containment readiness before operations: holders of agent:suspend /
                         agent:resume, whether they can act, independent release paths per member,
                         the owner emergency path and pending post-incident reviews. Display only.
  access-regressions     Diff ACL snapshot history - who lost access to what, and whether
                         any internal decision explains it. Read-only.
                         [--org <id>] [--provider google] [--since-hours N] [--all]
                         [--max-rows N]  compares at most N changed snapshot pairs (default 5000);
                                         when it stops there it says how many pairs were not compared.
                         By default only unattributed reductions are shown (ones no record of ours explains).
  suspension-review      Resident suspension review — system signals · raised requests · suspended and partially isolated residents (with reasons).
                         [--org <id>] [--limit N]  pending requests: newest first, default 100 — the header
                         says how many are pending and how many were not shown.
                         Read-only: suspending and resuming need a cap and are done over REST/MCP or in the app.
  wake list|claim|defer|stats  Wake intents (for runners). Used by a runner, not by residents.
                         list  [--org <id>] [--agent <id>] [--state open|all|pending|claimed|consumed|expired]
                               [--limit N] [--cursor C]
                               default state open (pending + claimed), oldest first (claim order); consumed /
                               expired newest first; all = open first, then newest first. Default 200, max 1000.
                               The first line says how many match and gives the cursor for the next page.
                         claim --executor <name> [--org <id>] [--agent <id>] [--agents a,b] [--lease-sec N]
                               Leases a member's pending intents together. An intent counts as consumed at the member's first action.
                               --agents = only the members this runner can run. The result says why each was woken (brief).
                         defer --executor <name> --org <id> --agent <id> [--note <text>]
                               Cannot wake now because of budget — defers instead of dropping (the first deferral notifies the human owner).
                         stats --org <id>
  declassify-requests    Declassify queue - who asked to lower a belief's sources, and
                         whether anyone who can decide has been seen in this org.
                         [--org <id>] [--state pending|approved|rejected|withdrawn|all] [--limit N] [--cursor C]
                         Default all states, newest first (--state pending: oldest first); default 100,
                         max 500. The first line says how many match and gives the cursor for the next page.
                         Read-only: decisions are made over REST/MCP.
  read-log               What each resident actually obtained - the **upper bound** on the
                         provenance an agent can claim. Read-only, observation only.
                         [--org <id>] [--agent <id>] [--since-hours N] [--via content|memory]
                         No time-window rule: it lists what was read; closeness in time is not taken as cause.
  credential put         Store/rotate a vendor credential (DB envelope, needs SEDEON_KEK).
                         [--org <id>] --adapter <a> --kind sa_key|oauth_refresh|raw_token
                         --expires-days N  (--file <path> | stdin)  [--agent <id>]
                         The secret is never taken from argv (it would show in ps). Without --agent it is the tenant (observer) credential.
  credential list        List credential metadata — never the value
                         [--org <id>] [--agent <id>] [--adapter <a>] [--all]
  credential revoke <id> Revoke a credential  [--reason <t>]
  keys init              Create the server keys — no database needed: Ed25519 token signing key pair
                         + 32-byte KEK.  [--dir <path>] (default ~/.sedeon/keys)  [--json]
                         Never overwrites existing key files. Prints paths and the public-key
                         fingerprint only, never key material.
  keys rotate <org>      Rotate org signing key (needs SEDEON_KEK)
  keys list <org>        List org keys (kid/status; no private material)
  keys prune             Retire keys past grace  [--grace-hours N]  (cron entry point)
  grant                  organization→agent grant  [--org <id>] --agent <id>
  org member add <org_id> <agent_id> [--role <name>]
                         Root path (database access): add a subject to an organization, including one that
                         already belongs to another organization (an organization's own token cannot add
                         such a subject). Either organization can then suspend it, and a suspension applies
                         on the whole server. Does not create the organization.
  serve                  Start the HTTP/WS API  [--port 8787]

Org governance memory:
  set-mission            Set the tenant mission (always-in-context).
                         "<text>" | --file mission.md  [--org <id>]
  set-okr                Set the current OKRs.
                         "<text>" | --file okrs.md  [--quarter 2026-q2] [--org <id>]
  org-context            Print the mission+OKR+canon preamble for an organization [--org <id>]
  canon adopt <id>       Promote a belief to canon
  canon revoke <id>      Demote a canon belief
  canon list             List canon beliefs [--org <id>]
  canon review-queue     List canon under review (evidence refuted, endorsement retained) [--org <id>]
  canon review <id> <continue|withdraw>   Resolve the human review gate
  objective set <ref> <title>   First-class Objective [--quarter q --start d --end YYYY-MM-DD --status s --description t]
                         --end is a calendar date (a datetime keeps its date part); a quarter label goes in --quarter
  objective list         List objectives (active only; --all for every status) [--org <id>]
  objective status <ref> <draft|active|closed|archived>   Lifecycle (active only → preamble)
  org-node create <label>   Authority Flow hierarchy node [--kind team|division|.. --parent <id>]
  org-node list          Print the org tree [--org <id>]
  org-node reparent <id> <parent_id|root>   Move a node (farm/cycle guarded)
  org-node endorse <node_id> <objective_id>   Node endorses an objective (Authority)
  org-node set-primary-owner <objective_id> <node_id>   Cost center = the node accountable for the objective (must have endorsed it)
  org-node member <add|remove|list> <node_id> [agent_id]   Node membership (input to routing · RACI · cost centers)
  objective align <child_id> <parent_id>   Planning edge "in service of" (no cycles, no cross-org)
  objective unalign <child_id> [parent_id]   Remove an alignment (every parent when parent is omitted)
  objective alignment <objective_id>   Show parents · children · ancestors
  budget inject <node> <currency> <amount>   Inject an external budget (root node)
  budget allocate <from> <to> <currency> <amount>   Split from parent to child (conserved)
  budget adjust <node> <currency> <amount> --reason <text>   Ledger correction (+ reverses an over-recorded spend, − records a missed one). Reason required
  budget balance <node> <currency>   Projection: allocated/spent/remaining
  roi <objective_id>     Objective ROI: reality + cost + roi(Vector) [--rollup: include the aligned tree below]
  roi contribution <objective_id>   Cost contribution and share per agent [--rollup]

Messaging / audit:
  send                   Send a message  --to <id> --act <speech_act> --scope <s>
                         [--subject s] [--body t] [--reply-to <id>] [--default-action-at <ts>]
  inbox                  Open an agent's inbox  --agent <id> [--limit N] [--since <ts>] [--order oldest|newest]
                         Open messages sent to or cc'd to the agent (cc rows are marked "(cc)").
                         Order: ${INBOX_ORDER_TEXT.oldest} (--order newest: newest first after the pinned ones).
                         Default ${INBOX_DEFAULT_LIMIT}, max ${INBOX_MAX_LIMIT}. The first line says how many are open and how many were
                         not shown. A message stays until it is acked (ack <id>).
                         --json prints the rows array; --json-envelope prints { note, rows, window, newest_omitted_ts }.
  ack <message_id>       Acknowledge a message
  audit                  Query audit_log  [--actor <id>]  ← a filter (whose actions to see), not the actor
                         [--target <id>] [--target-kind k]
                         [--op READ|WRITE|...] [--since MS] [--until MS] [--limit N (default 100, max ${AUDIT_MAX_LIMIT})]
                         [--asc] [--cursor C] [--org ORG]
                         Newest first by default (--asc: oldest first); prints how many rows match and the
                         cursor for the next page. --json prints { note, window, next_cursor, total, rows }.
  brief                  Enqueue a briefing job  --user <id> --agent <id> [--since ts]
                         [--enqueue-only]
                         Runs that job (not the oldest pending one) and prints its final state.

OKR operations (metric registry + KR lifecycle):
  metric <sub>           register | propose | ratify | bind | refresh | list | history | deprecate
                         Metric governance — the propose→ratify ladder is the canonical path
  kr <sub>               propose | create | update | set | status | resolve | retire | list | history
                         list = active KRs with progress (says how many proposed/retired/rejected/withdrawn
                         KRs it left out); list --all = active, proposed and retired, tagged with review status
                         update includes --type (reclassify) — moving a KR out of committed is not possible from the CLI (Authority)
                         There is propose but no define — the CLI only proposes (ratification belongs to Authority).
                         retire = normal end of an active KR  --reason "<why>" [--superseded-by <kr_id>]

Belief / grant:
  belief <sub>           grant | revoke | can-read | declassify   --belief-id <id> --viewer <id>
  revoke-grant           Withdraw an organization→agent grant  [--org <id>] --agent <id>

Runtime / operations:
  mcp                    MCP server (stdio) — entry point for Claude Desktop/Cursor/Cline.
                         env: SEDEON_API_URL (through the server — without it the database is opened directly, operators only)
                         token: SEDEON_AGENT_TOKEN | SEDEON_AGENT_TOKEN_FILE (not ~/.sedeon/token)
  run-workers            Watch and restart standing agents (ExecutionBackend process) [--interval 30]
  resident run           Resident runner — holds one resident's runtime session and opens a new turn when an event reaches the idle session [--runtime claude-code]
                         env: SEDEON_AGENT_TOKEN · SEDEON_API_URL (set by the supervisor · runs the claude-cli resident loop)
  resident add <agent:id>  Attach a resident to your organization through the server (no database access): register it,
                         add it to the directory, declare it standing on the docker backend. Safe to run again.
                         [--prompt TEXT | --prompt-file F] [--name N] [--purpose P] [--role R] [--caps a,b]
                         [--model M] [--credential-kind api_key|oauth] [--key-ref infisical:PATH] [--no-standing]
                         token: --token | SEDEON_AGENT_TOKEN | SEDEON_AGENT_TOKEN_FILE | ~/.sedeon/token (needs admin:write)
                         server: --api URL | SEDEON_API_URL (default http://localhost:8787)
  send-gate check        Check the send-gate settings — reads the same env (SEDEON_SEND_GATE*), sends one probe request and prints the calibration key to add (does not start the server)
  heartbeat              Enqueue one tick for an organization  [--org <id>] [--run]
  genesis apply          Organization Genesis (mission · starting policies) — the metric vocabulary comes from a pack: pack apply --name N --path genesis
  connector <sub>        install | enable | disable | reload | list — metric connector runtime
  adapter <sub>          preview | install --package P --sha256 H | history | enable | disable | list — third-party adapter packages (resident tool providers; strict cap adapter:install)
                         check-changes --package DIR [--credential-file F] [--fixture F.json] [--push-sample F.json] [--pages N] — check a change source (before install · no database writes)
  pack <sub>             preview --package P | install --package P --sha256 H [--reason R] | enable|disable --name N | list
                         — install domain packs (operator · strict cap pack:install). A local pack requires --reason (the operator's statement)
  pack apply|items|decide  apply --name N [--path genesis|adoption] (mission:write) · items --application A · decide --candidate C --decision D (okr:write)
                         — the founder side (strict caps). Metric items are decided with metric ratify|reject (the lifecycle functions record the pack decision audit)
  recovery               INCIDENT recovery projection (rate/MTTR/outcome distribution) [--org <id>]
  plan-embed             Backfill planning_cases embeddings [--org <id>] [--batch-size N]
  slack manifest         Print the Slack app manifest  (--socket | --url <request-url>)

Flags:
  --storage files|pg         Backend (default: pg)
  --db <connString>          PG connection (default: \$SEDEON_DATABASE_URL or
                             postgres://sedeon:sedeon@localhost:55432/sedeon)
  --root <path>              Files root (default: ~/.sedeon/files)
  --json                     Output JSON
`;

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv.slice(2));
  // 'sqlite' is an alias of the old name — migration compatibility
  const storageRaw = (flags['storage'] as string | undefined) ?? 'pg';
  const storage = storageRaw === 'sqlite' ? 'pg' : storageRaw;
  const wantJson = flags['json'] === true;

  if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
    console.log(HELP);
    return;
  }

  // keys init runs before the database is opened: a first install makes the server keys before Postgres exists.
  // It prints paths and the public-key fingerprint only — never key material.
  if (cmd === 'keys' && positional[0] === 'init') {
    const { keysInit, KeysExistError, KEY_FILES } = await import('./keys-init.ts');
    const { resolve } = await import('node:path');
    const dir = resolve(opt(flags, 'dir') ?? join(DEFAULT_DIR, 'keys'));
    let r;
    try {
      r = await keysInit(dir);
    } catch (e) {
      if (e instanceof KeysExistError) {
        console.error(`error: ${e.message}\n  keys init never overwrites keys: a lost KEK makes stored credentials unrecoverable, and a new signing key invalidates every issued token.\n  Pick another --dir, or move the old files away yourself.`);
        process.exit(1);
      }
      throw e;
    }
    if (wantJson) { console.log(JSON.stringify(r)); return; }
    console.log(`✓ server keys written to ${r.dir}`);
    console.log(`  ${KEY_FILES.privatePem.name.padEnd(26)} token signing key (Ed25519, PKCS8)        → ${KEY_FILES.privatePem.envName}`);
    console.log(`  ${KEY_FILES.publicPem.name.padEnd(26)} token verification key (SPKI)            → ${KEY_FILES.publicPem.envName}`);
    console.log(`  ${KEY_FILES.kek.name.padEnd(26)} key-encryption key (32 bytes, base64)    → ${KEY_FILES.kek.envName}`);
    console.log(`  public key fingerprint: ${r.fingerprint} (the value audit records carry)`);
    if (r.dir_open_to_others) console.log(`  warning: ${r.dir} can be read or entered by other users — consider chmod 700`);
    console.log('\nLoad them into the server environment, for example:');
    for (const k of ['privatePem', 'publicPem', 'kek'] as const) {
      console.log(`  export ${KEY_FILES[k].envName}="$(cat '${r.files[k]}')"`);
    }
    console.log('\nBack these files up now. Without the KEK, stored external credentials cannot be decrypted;\nwithout the signing key, every issued token has to be issued again.');
    return;
  }

  if (storage === 'files') {
    const root = (flags['root'] as string | undefined) ?? join(DEFAULT_DIR, 'files');
    const fb = new FilesBackend(root);
    if (cmd === 'remember') {
      const content = positional[0];
      if (!content) { console.error('error: content required'); process.exit(2); }
      const ts = fb.remember(content, {
        user_id: need(flags, 'user'),
        agent_id: need(flags, 'agent'),
        kind: opt(flags, 'kind'),
      });
      console.log(wantJson ? JSON.stringify({ ts }) : `ok ${ts}`);
      return;
    }
    if (cmd === 'recall') {
      const query = positional[0];
      if (!query) { console.error('error: query required'); process.exit(2); }
      const limit = intFlag(flags, 'limit') ?? 5;
      const { rows: hits, window } = fb.recallWindow({
        user_id: opt(flags, 'user'),
        agent_id: opt(flags, 'agent'),
        query, limit,
      });
      const note = windowNote(window, 'lines', window.more ? 'raise --limit' : undefined);
      if (wantJson) { console.error(note); console.log(JSON.stringify(hits, null, 2)); return; }
      console.log(note);
      if (hits.length === 0) { console.log('(no hits)'); return; }
      for (const h of hits) console.log(`[${h.user_id}/${h.agent_id}:${h.line_no}] ${h.line.trim()}`);
      return;
    }
    if (cmd === 'compress' || cmd === 'forget' || cmd === 'stats') {
      console.error(`error: '${cmd}' needs the pg backend (use --storage pg)`);
      process.exit(2);
    }
    console.error(`error: unknown command '${cmd}'`); process.exit(2);
  }

  // MCP through the server does not open the DB — split this off before the PG block below, so a server-routed resident does not attach to the DB.
  if (cmd === 'mcp' && process.env['SEDEON_API_URL']) {
    const { runMcpStdio } = await import('./mcp-server.ts');
    await runMcpStdio({ sealExtensions: true });
    return;
  }

  // A direct (DB) mode resident MCP is filtered before opening the DB — if it passes, it continues to the direct branch below.
  if (cmd === 'mcp' && !process.env['SEDEON_API_URL']) {
    const { directMcpGuard } = await import('./mcp-direct-guard.ts');
    const { loadTokenFromEnv } = await import('./auth.ts');
    let tok: string | null = null;
    try { tok = loadTokenFromEnv(process.env, { homeDefault: false }); } catch { tok = null; }
    const g = directMcpGuard(tok, flags['allow-direct-db'] === true);
    if (g.refuse) { console.error(`error: ${g.message}`); process.exit(2); }
    if (g.warn) console.error(`[mcp] warning: ${g.message}`);
  }

  // Attaching a resident calls the server REST and does not open the DB — the server guards capabilities and the organization boundary.
  if (cmd === 'resident' && positional[0] === 'add') {
    const { residentAdd, formatResidentAdd } = await import('./resident-add.ts');
    const agent_id = positional[1];
    if (!agent_id) { console.error(`error: resident add <agent:id> [--prompt TEXT | --prompt-file F] [--caps a,b] … (see ${cliCommand('help')})`); process.exit(2); }
    let token: string | null = opt(flags, 'token') ?? null;
    if (!token) { try { token = loadTokenFromEnv(); } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(2); } }
    if (!token) { console.error('error: no token — pass --token, or set SEDEON_AGENT_TOKEN / SEDEON_AGENT_TOKEN_FILE, or write ~/.sedeon/token (init-admin prints an admin token)'); process.exit(2); }
    const promptFile = opt(flags, 'prompt-file');
    if (promptFile !== undefined && opt(flags, 'prompt') !== undefined) { console.error('error: use --prompt or --prompt-file, not both'); process.exit(2); }
    let system_prompt = opt(flags, 'prompt');
    if (promptFile !== undefined) {
      try { system_prompt = readFileSync(promptFile, 'utf8'); } catch (e) { console.error(`error: cannot read --prompt-file ${promptFile}: ${(e as Error).message}`); process.exit(2); }
    }
    for (const k of ['prompt', 'prompt-file', 'name', 'purpose', 'role', 'caps', 'model', 'credential-kind', 'key-ref', 'api', 'token']) {
      if (flags[k] === true) { console.error(`error: --${k} needs a value`); process.exit(2); }
    }
    const capsFlag = opt(flags, 'caps');
    const r = await residentAdd({
      apiUrl: opt(flags, 'api') ?? process.env['SEDEON_API_URL'] ?? 'http://localhost:8787', token, agent_id,
      ...(opt(flags, 'name') !== undefined ? { display_name: opt(flags, 'name')! } : {}),
      ...(opt(flags, 'purpose') !== undefined ? { purpose: opt(flags, 'purpose')! } : {}),
      ...(system_prompt !== undefined ? { system_prompt } : {}),
      ...(capsFlag !== undefined ? { caps: capsFlag.split(',').map((c) => c.trim()).filter(Boolean) } : {}),
      ...(opt(flags, 'model') !== undefined ? { model: opt(flags, 'model')! } : {}),
      ...(opt(flags, 'credential-kind') !== undefined ? { credential_kind: opt(flags, 'credential-kind')! } : {}),
      ...(opt(flags, 'key-ref') !== undefined ? { key_ref: opt(flags, 'key-ref')! } : {}),
      ...(opt(flags, 'role') !== undefined ? { directory_role: opt(flags, 'role')! } : {}),
      standing: flags['no-standing'] !== true,
    });
    if (!r.ok) { console.error(`error: ${r.error}`); process.exit(r.exitCode); }
    console.log(wantJson ? JSON.stringify({ ...r, profile: { ...r.profile, ...(typeof r.profile['system_prompt'] === 'string' ? { system_prompt: `(${(r.profile['system_prompt'] as string).length} characters)` } : {}) } }) : formatResidentAdd(r));
    return;
  }

  const conn = (flags['db'] as string | undefined) ?? defaultConnString();
  const sql = openDb(conn);
  await initSchema(sql);

  try {
    if (cmd === 'remember') {
      const content = positional[0];
      if (!content) { console.error('error: content required'); process.exit(2); }

      if (opt(flags, 'kind') === 'belief') {
        const holder = opt(flags, 'holder');
        const parent = opt(flags, 'parent');
        const confStr = opt(flags, 'confidence');
        if (!holder) { console.error('error: --holder required for belief (e.g. --holder agent:pat)'); process.exit(2); }
        if (!parent) { console.error(`error: --parent <fact_id> required for belief. Find one with:  ${cliCommand('recall "<subject>"')}`); process.exit(2); }
        if (!confStr) { console.error('error: --confidence required for belief (0~1)'); process.exit(2); }
        const isPrivate = flags['is-private-default'] === true;
        const id = await believe(sql, {
          user_id: need(flags, 'user'),
          holder,
          parent_id: parent,
          content,
          confidence: Number(confStr),
          agent_id: opt(flags, 'agent'),
          ...(isPrivate ? { is_private_default: true } : {}),
        });
        console.log(wantJson
          ? JSON.stringify({ id, kind: 'belief', holder, parent_id: parent, is_private_default: isPrivate })
          : `ok belief ${id} (holder=${holder}, parent=${parent}${isPrivate ? ', private' : ''})`);
        return;
      }

      const turnModulo = turnModuloThresholdFromEnv();
      const impCfg = importanceCfgFromEnv();
      if (turnModulo || impCfg) {
        const compressor = impCfg?.llm_consolidate ? makeCompressor() : undefined;
        registerDefaultHandlers({ compressor });
      }
      const trigger: NonNullable<Parameters<typeof remember>[2]['trigger']> = {};
      if (turnModulo) trigger.turn_modulo = turnModulo;
      if (impCfg) {
        trigger.importance = {
          threshold: impCfg.threshold,
          scorer: makeScorer(),
          llm_consolidate: impCfg.llm_consolidate,
        };
      }
      const tsFlag = opt(flags, 'ts');
      let ts: number | undefined;
      if (tsFlag !== undefined) {
        try { ts = parseEventTs(tsFlag); }
        catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(2); }
      }
      const id = await remember(sql, content, {
        user_id: need(flags, 'user'),
        agent_id: need(flags, 'agent'),
        session_id: opt(flags, 'session'),
        kind: opt(flags, 'kind') as EventKind | undefined,
        ...(ts !== undefined ? { ts } : {}),
        trigger: (turnModulo || impCfg) ? trigger : undefined,
      });
      console.log(wantJson ? JSON.stringify({ id }) : `ok ${id}`);
      return;
    }

    if (cmd === 'recall') {
      const query = positional[0];
      if (!query) { console.error('error: query required'); process.exit(2); }
      const hybrid = flags['hybrid'] === true;
      const embedder = hybrid ? makeEmbedder() : undefined;
      const kindFlag = opt(flags, 'kind');
      const beliefKind = kindFlag === 'fact' || kindFlag === 'belief' ? kindFlag : undefined;
      // Without --agent this is an operator lookup that skips the visibility gate (belief capability, source ACL) entirely.
      // Direct DB access means it is not a security boundary (the same is visible with SQL), but it is announced rather than left silent.
      const cliViewer = opt(flags, 'agent');
      if (!cliViewer) {
        console.error('[recall] no --agent → the visibility gate is not applied (operator lookup). '
          + 'Beliefs behind belief permissions or source ACLs are shown as they are.');
      }
      const { rows: hits, window } = await recallWindow(sql, {
        query,
        user_id: need(flags, 'user'),
        agent_id: cliViewer,
        ...(cliViewer ? { viewer_agent_id: cliViewer } : {}),
        limit: intFlag(flags, 'limit') ?? 5,
        type: opt(flags, 'type') as MemoryType | undefined,
        tmt_level: opt(flags, 'tmt') as TmtLevel | undefined,
        as_of: msFlag(flags, 'as-of'),
        hybrid, embedder,
        kind: beliefKind,
        holder: opt(flags, 'holder'),
        include_beliefs: flags['include-beliefs'] === true,
        order_by_confidence: flags['order-by-confidence'] === true,
      });
      const note = windowNote(window, 'memories', window.more ? 'raise --limit for lower-ranked matches, or narrow the query' : undefined);
      if (wantJson) { console.error(note); console.log(JSON.stringify(hits, null, 2)); return; }
      console.log(note);
      if (hits.length === 0) { console.log('(no hits)'); return; }
      for (const h of hits) {
        const beliefTag = h.kind === 'belief' ? ` [belief by ${h.holder} conf=${h.confidence}]` : '';
        console.log(`[${h.id}] (${h.type}/${h.tmt_level})${beliefTag} ${h.topic_summary}`);
        console.log(`  ↪ ${h.fts_snippet.replace(/\n/g, ' ⏎ ')}`);
      }
      return;
    }

    if (cmd === 'compress') {
      const useLlm = flags['llm'] === true;
      const compressor = useLlm ? makeCompressor() : undefined;
      const compressOpts = {
        user_id: need(flags, 'user'),
        agent_id: opt(flags, 'agent'),
        session_id: opt(flags, 'session'),
        llm: useLlm,
        compressor,
      };
      const noEnq = flags['no-enqueue'] === true;
      const enqOnly = flags['enqueue-only'] === true;

      // --llm calls directly without going through the queue — a job is idempotent by (kind, payload), so it merges into a pending job of the same session.
      if (noEnq || useLlm) {
        const res = await compress(sql, compressOpts);
        const llmTag = useLlm ? ` [llm=${compressor!.kind}:${compressor!.model}]` : '';
        console.log(wantJson ? JSON.stringify(res) :
          `compressed ${res.sessions_processed} session(s) → ${res.memories_created} memory(ies) (${res.events_consumed} events)${llmTag}`);
        return;
      }

      registerDefaultHandlers();
      const candidates = await findCompressCandidates(sql, compressOpts);
      let enqueued = 0;
      const ids: string[] = [];
      for (const c of candidates) {
        const r = await enqueueJob(sql, 'consolidate_session', c, 'manual');
        if (r.created) enqueued++;
        ids.push(r.id);
      }

      if (enqOnly) {
        console.log(wantJson ? JSON.stringify({ enqueued }) : `enqueued ${enqueued} job(s)`);
        return;
      }

      // Run only the jobs just enqueued — runJobs picks the oldest job in the queue and would print the result of another backlogged job as this command's result.
      const r = { claimed: 0, done: 0, failed: 0, errors: [] as Array<{ job_id: string; kind: string; error: string }> };
      let notRun = 0;
      for (const id of new Set(ids)) {
        const run = await runJobById(sql, id);
        if (!run.ran) { notRun++; continue; }
        r.claimed++;
        if (run.state === 'done') r.done++;
        else { r.failed++; r.errors.push({ job_id: id, kind: 'consolidate_session', error: run.error ?? '' }); }
      }
      console.log(wantJson ? JSON.stringify({ enqueued, ...r, not_run_here: notRun }) :
        `enqueued ${enqueued} → done ${r.done}, failed ${r.failed}${notRun ? `, ${notRun} not run here (another worker has it or it already finished)` : ''}`);
      return;
    }

    if (cmd === 'run-jobs') {
      { const { registerExtensions } = await import('./extension-bootstrap.ts'); await registerExtensions(sql, 'run-jobs', { seal: true }); }
      const projector = await (async () => {
        const { makeOrgProjector } = await import('./org-projection-llm.ts');
        return makeOrgProjector();
      })();
      registerDefaultHandlers({ ...(projector ? { projector } : {}) });
      const tickResult = flags['tick'] === true ? await (async () => {
        const tickOpts = tickOptsFromEnv();
        if (typeof flags['idle-minutes'] === 'string') {
          tickOpts.idle_minutes = Number(flags['idle-minutes']);
        }
        return runTick(sql, tickOpts);
      })() : null;
      const limit = flags['once'] === true ? 1 : Number(opt(flags, 'limit') ?? 100);
      const r = await runJobs(sql, { limit });
      if (wantJson) {
        console.log(JSON.stringify({ tick: tickResult, ...r }));
      } else {
        if (tickResult) console.log(`tick: ${tickResult.enqueued_idle} idle, ${tickResult.enqueued_exploration} exploration enqueued · meetings swept ${tickResult.swept_meetings}, invites repaired ${tickResult.meeting_invites_repaired}, unresponsive ${tickResult.meeting_unresponsive}, unsent uploads removed ${tickResult.removed_unsent_files}, proposals enqueued ${tickResult.enqueued_proposals}, proposals due left ${tickResult.proposals_due_left}`);
        console.log(`worker: claimed ${r.claimed}, done ${r.done}, failed ${r.failed}`);
        if (r.errors.length > 0) {
          console.log(`errors:`);
          for (const e of r.errors) console.log(`  [${e.job_id}] ${e.kind}: ${e.error}`);
        }
      }
      return;
    }

    if (cmd === 'jobs') {
      const state = opt(flags, 'state');
      if (state !== undefined && !['pending', 'running', 'done', 'failed'].includes(state)) {
        console.error(`error: --state must be pending, running, done or failed (got '${state}')`); process.exit(2);
      }
      const kind = opt(flags, 'kind') as JobKind | undefined;
      const limit = intFlag(flags, 'limit');
      const w = await listJobsWindow(sql, {
        ...(state ? { state: state as JobState } : {}),
        ...(kind ? { kind } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      const note = windowNote(w.window, 'jobs', w.window.more ? 'pass --limit N to see more' : undefined);
      const unattributed = state === undefined || state === 'failed'
        ? await (async () => {
            const { scanUnattributedFailures } = await import('./watchdog.ts');
            const u = await scanUnattributedFailures(sql, { window_ms: null });
            const keep = <T extends { kind: string }>(xs: T[]): T[] => (kind ? xs.filter(x => x.kind === kind) : xs);
            return { failed: keep(u.failed), stuck: state === 'failed' ? [] : keep(u.stuck) };
          })()
        : null;
      if (wantJson) {
        console.log(JSON.stringify({ note, window: w.window, rows: w.rows, ...(unattributed ? { unattributed } : {}) }, null, 2));
        return;
      }
      console.log(note);
      if (w.rows.length === 0) console.log('(no jobs)');
      for (const j of w.rows) {
        const finishedAt = j.finished_at !== null ? Number(j.finished_at) : null;
        const createdAt = Number(j.created_at);
        const dur = finishedAt !== null ? `${finishedAt - createdAt}ms` : '-';
        const errTag = j.error ? ` err=${j.error}` : '';
        console.log(`[${j.id}] ${j.kind} ${j.state} (${j.triggered_by}) ${dur}${errTag}`);
        console.log(`  ${JSON.stringify(j.payload)}`);
      }
      if (unattributed && (unattributed.failed.length > 0 || unattributed.stuck.length > 0)) {
        console.log(`\n${unattributed.failed.length} failed / ${unattributed.stuck.length} stuck jobs belong to no organization — no org alert covers them:`);
        // Print the full id — the first 8 characters of an id are the creation time (ms), so jobs from the same ms collide (there is no distinguishing payload line here either).
        for (const f of unattributed.failed) console.log(`  ${f.id}  ${f.kind} failed${f.error ? ` err=${f.error}` : ''}`);
        for (const s of unattributed.stuck) console.log(`  ${s.id}  ${s.kind} running${s.started_at !== null ? ` (since ${new Date(s.started_at).toISOString()})` : ''}`);
      }
      return;
    }

    if (cmd === 'session') {
      registerDefaultHandlers();
      const sub = positional[0];
      if (sub !== 'end') {
        console.error(`error: unknown session subcommand '${sub}'. expected: end`);
        process.exit(2);
      }
      const r = await evalSessionEnd(sql, {
        user_id: need(flags, 'user'),
        agent_id: need(flags, 'agent'),
        session_id: need(flags, 'session'),
      });
      console.log(wantJson ? JSON.stringify(r) :
        (r.enqueued ? `session_end → enqueued` : `session_end → already pending/running/done`));
      return;
    }

    if (cmd === 'reflect') {
      const useLlm = flags['llm'] === true;
      const compressor = useLlm ? makeCompressor() : undefined;
      registerDefaultHandlers({ compressor });
      const payload: { user_id: string; agent_id: string; session_id: string; llm?: boolean } = {
        user_id: need(flags, 'user'),
        agent_id: need(flags, 'agent'),
        session_id: need(flags, 'session'),
      };
      if (useLlm) payload.llm = true;
      const r = await enqueueJob(sql, 'consolidate_session', payload, 'manual');
      if (flags['enqueue-only'] === true) {
        console.log(wantJson ? JSON.stringify({ enqueued: r.created, id: r.id, run: null })
          : r.created ? `reflect → enqueued ${r.id} (worker not run)` : `reflect → already pending/running for session (${r.id})`);
        return;
      }
      const run = await runJobById(sql, r.id);
      console.log(wantJson ? JSON.stringify({ enqueued: r.created, id: r.id, run }) : `reflect → ${jobRunLine(r.id, run)}`);
      return;
    }

    if (cmd === 'send-gate') {
      if (positional[0] !== 'check') { console.error('error: send-gate <check>'); process.exit(2); }
      const { loadSendGateConfig, describeSendGate } = await import('./send-gate/config.ts');
      const { probeSendGate } = await import('./send-gate/gate.ts');
      const cfg = await loadSendGateConfig(process.env);
      const probe = cfg.state === 'on' ? await probeSendGate(cfg) : null;
      const out = {
        line: describeSendGate(cfg),
        ...(cfg.state === 'error' && cfg.needed ? { calibration_key: cfg.needed } : {}),
        ...(cfg.state === 'on' ? { calibration: cfg.calibration } : {}),
        ...(probe ? { probe } : {}),
      };
      if (wantJson) console.log(JSON.stringify(out, null, 2));
      else {
        console.log(out.line);
        if ('calibration_key' in out) console.log(`add to calibration in SEDEON_SEND_GATE_FILE (with threshold or label_only, and source):\n${JSON.stringify(out.calibration_key, null, 2)}`);
        if (cfg.state === 'on') console.log(`threshold: ${cfg.calibration.threshold ?? 'label_only'} — ${cfg.calibration.source}`);
        if (probe) console.log(probe.ok ? `probe: ok (${probe.ms}ms)` : `probe: FAILED (${probe.class}) — ${probe.message}`);
      }
      process.exit(cfg.state === 'error' || (probe && !probe.ok) ? 1 : 0);
    }

    if (cmd === 'mcp') {
      const { runMcpStdio } = await import('./mcp-server.ts');
      await runMcpStdio({ sealExtensions: true });
      return;
    }

    if (cmd === 'grant') {
      const user_id = await commandOrg(sql, flags);
      const agent_id = need(flags, 'agent');
      const actor = await callerId(sql, flags);
      const { grantUserAgent } = await import('./perms.ts');
      await grantUserAgent(sql, { user_id, agent_id, actor });
      console.log(wantJson
        ? JSON.stringify({ ok: true, user_id, agent_id, actor })
        : `grant ok: ${user_id} → ${agent_id} (by ${actor})`);
      return;
    }

    if (cmd === 'init-admin') {
      // A fresh system has no admin, so no one can mint tokens through the API — this root path (DB + signing key) creates the first one.
      const agent_id = need(flags, 'agent');
      const email = opt(flags, 'email');
      // The server refuses a token with no organization claim, so the first admin is also put in as an organization member and the token carries that organization.
      // The organization is also the tenant the first admin's grant is kept under — the console lists grants by the token's organization. Create it if absent.
      // On a server with no organization yet, init-admin is what creates the first one, so it needs the name.
      const org_id = await commandOrg(sql, flags, `init-admin creates the first organization — name it with --org <id> (${cliCommand('init-admin --agent user:admin --org acme')})`);
      // admin:* does not include governance capabilities — a capability missing here cannot be used by anyone in the organization even if the route is open.
      // A capability only a holder can give to others, like suspend or release, is received by no one if the first admin cannot get it here.
      // Reading and sending are named although admin:* already lets this token through those checks: a capability passes on only by name. An MCP
      // client the first admin connects as themself carries the named caps that are also in the cap source — never admin:* — so without these it
      // could read nothing.
      const FIRST_ADMIN_DEFAULT_CAPS = [
        'admin:*', 'messages:read', 'messages:send', 'memory:read',
        'mission:write', 'okr:write', 'okr:ratify', 'canon:propose', 'canon:promote', 'canon:ratify', 'canon:revoke',
        'task:complete', 'task:cancel', 'dimension:veto', 'reality:mutate', 'agent:suspend', 'agent:resume', 'meeting:convene',
      ];
      const capsStr = opt(flags, 'caps') ?? FIRST_ADMIN_DEFAULT_CAPS.join(',');
      const caps = capsStr.split(',').map(s => s.trim()).filter(Boolean);
      const ttlStr = opt(flags, 'ttl');
      // With the default of other issuance (1 hour), a console used after install would get 401 an hour later — the server's maximum lifetime always wins (issueToken shortens it).
      const FIRST_ADMIN_TTL_SEC = 7 * 86_400;
      // The capability source for human registration — the permissions other members can issue to this human, and the ones the readiness check counts.
      const FIRST_ADMIN_PERSON_CAPS = FIRST_ADMIN_DEFAULT_CAPS.filter(c => c !== 'admin:*');
      const force = flags['force'] === true;

      const { listIdentities, linkIdentity } = await import('./oidc.ts');
      const { grantUserAgent, addOrgMember } = await import('./perms.ts');

      const admins = (await listIdentities(sql)).filter(
        i => i.caps.includes('admin:*') || i.caps.includes('admin:write'),
      );
      if (admins.length > 0 && !force) {
        console.error(`error: an admin login already exists (${admins.map(a => `${a.email} → ${a.agent_id}`).join(', ')}).`);
        console.error('init-admin is first-run only. Use --force to add another admin.');
        process.exit(1);
      }

      await grantUserAgent(sql, { user_id: org_id, agent_id, actor: 'system:init-admin' });
      await addOrgMember(sql, org_id, agent_id, 'system:init-admin');
      // The human owner who receives urgent reports counts only humans in the registry (kind human) — if none is registered, a new organization starts with 0 recipients.
      // An already registered id is not overwritten (kind and capability source are not changed).
      const { getAgent, registerAgent } = await import('./principals.ts');
      const prior = await getAgent(sql, agent_id);
      if (!prior) {
        await registerAgent(sql, {
          agent_id, kind: 'human', org_id, created_by: 'system:init-admin',
          execution_profile: { caps: FIRST_ADMIN_PERSON_CAPS },
          writer: { actor: 'system:init-admin', kind: 'init-admin' },
        });
      } else if (prior.kind !== 'human') {
        console.error(`note: ${agent_id} is already registered as ${prior.kind}, and init-admin left it that way. Urgent reports reach registered people only: register it again with "kind": "human" (POST /api/service-agents) to make it a person.`);
      }
      if (email) await linkIdentity(sql, email, agent_id, caps, now(), org_id, { actor: 'system:init-admin', kind: 'init-admin' });
      let token: string | undefined;
      let exp: number | undefined;
      // No key in the environment skips the token (the admin and the login link are still made). A key that is set but
      // unreadable, or a failed issue, is an error — reporting it as 'no signing key' sent people to the wrong fix.
      if (process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] || process.env['SEDEON_AUTH_PUBLIC_KEY_PEM']) {
        try {
          const { privateKey, publicKey } = await loadKeysFromEnv();
          // The issuing actor is the bootstrap path (root) — do not record the recipient as the issuer.
          const result = await issueToken(sql, {
            sub: agent_id, caps, ttl_sec: ttlStr ? Number(ttlStr) : FIRST_ADMIN_TTL_SEC, privateKey, org: org_id,
            actor: 'system:init-admin', issuer_kind: 'init-admin', key_fp: await keyFingerprint(publicKey), aud: 'rest',
          });
          token = result.token;
          exp = result.exp;
          if (result.clamped_from) console.error(`warning: --ttl ${result.clamped_from}s exceeds the maximum token lifetime — issued with exp=${result.exp} instead`);
        } catch (e) {
          console.error(`error: ${agent_id} is set up, but its token was not issued: ${(e as Error).message}`);
          console.error(`Fix the signing key, then run \`${cliCommand('token issue')}\`.`);
          process.exit(1);
        }
      }

      const registeredPerson = !prior;
      const expiresAt = exp !== undefined ? new Date(exp * 1000).toISOString() : null;
      if (wantJson) {
        console.log(JSON.stringify({ ok: true, agent_id, user_id: org_id, org_id, caps, email: email ?? null, token: token ?? null, expires_at: expiresAt, registered_person: registeredPerson }));
      } else {
        console.log(`✓ admin agent created: ${agent_id}  (caps: ${caps.join(',')}, organization: ${org_id})`);
        if (registeredPerson) console.log(`✓ registered as a person — cap source: ${FIRST_ADMIN_PERSON_CAPS.join(',')}`);
        if (email) console.log(`✓ Google login linked: ${email} → ${agent_id}`);
        if (token) {
          console.log('\nAdmin access token — paste into the admin console (or send as Authorization: Bearer):');
          console.log(token);
          console.log(`(expires ${expiresAt} — issue a new one with \`${cliCommand('token issue')}\`)`);
        } else {
          console.log(`\n(no signing key in env → token not issued. Set SEDEON_AUTH_PRIVATE_KEY_PEM then run \`${cliCommand('token issue')}\`, or use Google login.)`);
        }
      }
      return;
    }

    if (cmd === 'set-mission' || cmd === 'set-okr') {
      const kind = cmd === 'set-mission' ? 'mission' : 'okr';
      const file = opt(flags, 'file');
      const content = file ? await Bun.file(file).text() : positional[0];
      if (!content || !content.trim()) {
        console.error(`error: ${cmd} needs content — pass a string or --file <path.md>`);
        process.exit(2);
      }
      const user_id = await commandOrg(sql, flags);
      const quarter = opt(flags, 'quarter');
      const { setOrgMemory } = await import('./org.ts');
      const id = await setOrgMemory(sql, { user_id, kind, content, ...(quarter ? { quarter } : {}) });
      console.log(wantJson
        ? JSON.stringify({ ok: true, id, kind, user_id, ...(quarter ? { quarter } : {}) })
        : `✓ ${kind} set for organization '${user_id}'${quarter ? ` (${quarter})` : ''}  id=${id}`);
      return;
    }

    if (cmd === 'org') {
      // This is a root path, so a principal belonging to another organization is also added — a principal spanning two organizations can be suspended by either, and suspension applies server-wide, so announce it.
      // Do not create a nonexistent organization (so a typo does not create one) — addOrgMember creates the organization, so check first.
      if (positional[0] !== 'member' || positional[1] !== 'add') { console.error('error: org member add <org_id> <agent_id> [--role <name>]'); process.exit(2); }
      const org_id = positional[2], agent_id = positional[3];
      if (!org_id || !agent_id) { console.error('error: org member add <org_id> <agent_id> [--role <name>]'); process.exit(2); }
      const roleFlag = flags['role'];
      const role = typeof roleFlag === 'string' ? roleFlag.trim() : undefined;
      if (roleFlag !== undefined && (!role || role.length > 64)) { console.error('error: --role must be a non-empty string of at most 64 characters'); process.exit(2); }
      if ((await sql<Array<{ x: number }>>`SELECT 1 AS x FROM orgs WHERE id = ${org_id}`).length === 0) {
        console.error(`error: organization '${org_id}' does not exist — check the id (an organization is created with its first admin: ${cliCommand('init-admin --agent <agent_id> --org <org_id>')})`);
        process.exit(1);
      }
      const { addOrgMember, memberOrgIds } = await import('./perms.ts');
      const others = (await memberOrgIds(sql, agent_id)).filter((o) => o !== org_id);
      await addOrgMember(sql, org_id, agent_id, 'system:operator', undefined, role ? { directory_role: role } : {});
      if (wantJson) {
        console.log(JSON.stringify({ ok: true, org_id, agent_id, ...(role ? { directory_role: role } : {}), other_orgs: others }));
      } else {
        console.log(`✓ ${agent_id} → ${org_id}${role ? ` (${role})` : ''}`);
        if (others.length) console.log(`  note: ${agent_id} also belongs to ${others.join(', ')}. Each of these organizations can suspend it, and a suspension applies on the whole server.`);
      }
      return;
    }

    if (cmd === 'org-context') {
      const user_id = await commandOrg(sql, flags);
      const { getOrgPreamble } = await import('./org.ts');
      const preamble = await getOrgPreamble(sql, user_id);
      console.log(preamble || '(no mission/okr set for this organization)');
      return;
    }

    if (cmd === 'metric') {
      const sub = positional[0];
      const okr = await import('./okr.ts');
      if (sub === 'register') {
        const org_id = await commandOrg(sql, flags);
        const name = positional[1];
        if (!name) { console.error('error: metric register <name> [--unit u] [--desc d]'); process.exit(2); }
        const id = await okr.registerMetric(sql, { org_id, name, unit: opt(flags, 'unit'), description: opt(flags, 'desc') });
        console.log(wantJson ? JSON.stringify({ ok: true, id, name }) : `✓ metric '${name}' registered  id=${id}`);
      // A metric set where a person enters the value is deliberately absent — that value would decide a committed KR's attainment with no source grade.
      // Values enter only from an observer (connector).
      } else if (sub === 'list') {
        const org_id = await commandOrg(sql, flags);
        const metrics = await okr.listMetrics(sql, org_id, { view: 'authority' });
        console.log(wantJson ? JSON.stringify(metrics) : (metrics.length
          ? metrics.map(m => `${m.name}${m.unit ? ` (${m.unit})` : ''}: ${m.current_value ?? '(no data)'}`
              + `${m.status === 'active' ? '' : ` [${m.status}]`}`
              + `  src=${m.source_kind ?? '-'} evidence=${m.evidence_grade ?? 'ungraded'}${m.evidence_ceiling ? `/ceil ${m.evidence_ceiling}` : ''}${m.source_class ? `(${m.source_class})` : ''}`).join('\n')
          : '(no metrics)'));
      } else if (sub === 'propose' || sub === 'ratify' || sub === 'deprecate' || sub === 'history') {
        const name = positional[1];
        if (sub === 'propose') {
          const org_id = await commandOrg(sql, flags);
          if (!name) { console.error('error: metric propose <name> [--unit u] [--desc d]'); process.exit(2); }
          const id = await okr.proposeMetric(sql, { org_id, name, unit: opt(flags, 'unit'), description: opt(flags, 'desc'), proposed_by: await callerId(sql, flags) });
          console.log(wantJson ? JSON.stringify({ ok: true, id }) : `✓ metric '${name}' proposed (ratify makes it active)`);
        } else {
          const metric_id = positional[1];
          if (!metric_id) { console.error(`error: metric ${sub} <metric_id>`); process.exit(2); }
          const actor = await callerId(sql, flags);
          if (sub === 'ratify') {
            const [m] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM metrics WHERE id = ${metric_id}`;
            if (!m) { console.error(`error: no metric ${metric_id}`); process.exit(1); }
            // The decision is told in the metric's own organization — only a metric without one needs the command's.
            const org_id = m.org_id ?? await commandOrg(sql, flags);
            const ok = await okr.ratifyMetric(sql, metric_id, actor);
            if (!ok) { console.error("error: metric not found or not in 'proposed'"); process.exit(1); }
            const { notifyMetricDecision } = await import('./decision-notify.ts');
            await notifyMetricDecision(sql, { org_id, metric_id, actor, kind: 'ratified' });
            console.log(wantJson ? JSON.stringify({ ok: true, metric_id }) : `✓ metric ${metric_id} ratified → active`);
          } else if (sub === 'deprecate') {
            const r = await okr.deprecateMetric(sql, metric_id, actor, { ...(flags['force'] === true ? { force: true } : {}) });
            if (typeof r === 'object' && r.blocked) {
              console.error(`${r.krs.length} active KR(s) depend on this metric — handle them first or use --force:`);
              for (const k of r.krs) console.error(`  ${k.objective_ref} ${k.id} ${clipWithMarker(k.description, 60, 'kr history <id>')}`);
              process.exit(1);
            }
            const ok = r;
            if (!ok) { console.error('error: metric not found or already deprecated'); process.exit(1); }
            console.log(wantJson ? JSON.stringify({ ok: true, metric_id }) : `✓ metric ${metric_id} deprecated (tombstone — the row is kept)`);
          } else {
            const hist = await okr.getMetricDefHistory(sql, metric_id);
            console.log(wantJson ? JSON.stringify(hist) : (hist.length
              ? hist.map(r => `${r.invalid_at == null ? '● ' : '○ '}[${r.status}] ${r.name} src=${r.source_kind ?? '-'} (${r.change_kind ?? '-'}${r.changed_by ? ' by ' + r.changed_by : ''})`).join('\n')
              : '(no definition history)'));
          }
        }
      } else if (sub === 'bind') {
        const org_id = await commandOrg(sql, flags);
        const name = positional[1];
        const source_kind = opt(flags, 'source');
        if (!name || !source_kind) { console.error("error: metric bind <name> --source <kind> [--config '<json>']"); process.exit(2); }
        let source_config: Record<string, unknown> = {};
        const cfg = opt(flags, 'config');
        if (cfg) { try { source_config = JSON.parse(cfg); } catch { console.error('error: --config must be valid JSON'); process.exit(2); } }
        const ok = await okr.bindMetricSource(sql, { org_id, name, source_kind, source_config, changed_by: await callerId(sql, flags) });
        if (!ok) { console.error(`error: metric '${name}' not found (register it first)`); process.exit(1); }
        const bound = (await okr.listMetrics(sql, org_id, { view: 'authority' })).find(m => m.name === name);
        console.log(wantJson ? JSON.stringify({ ok: true, name, source_kind, source_class: bound?.source_class ?? null, evidence_grade: bound?.evidence_grade ?? null })
          : `✓ metric '${name}' bound to connector '${source_kind}'`
            + `  → evidence=${bound?.evidence_grade ?? 'ungraded'} (ceiling ${bound?.evidence_ceiling ?? '-'}${bound?.source_class ? `, ${bound.source_class}` : ''})`
            + `${bound?.evidence_ceiling === 'weak' ? ' weak: cannot back a committed KR (ratify rejects it; a decision cannot raise the ceiling)' : ''}`);
      } else if (sub === 'refresh') {
        const org_id = await commandOrg(sql, flags);
        { const { registerExtensions } = await import('./extension-bootstrap.ts'); await registerExtensions(sql, 'cli-metric', { seal: true }); }
        const results = await okr.refreshOrgMetrics(sql, org_id);
        console.log(wantJson ? JSON.stringify(results) : (results.length
          ? results.map(r => `${r.name}: ${r.value ?? (r.state === 'connector_unavailable' ? '(connector not loaded in this process)' : '(no value — connector returned null)')}`).join('\n')
          : '(no source-bound metrics)'));
      } else {
        console.error('error: metric <register|list|bind|refresh|propose|ratify|deprecate|history>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'connector') {
      const sub = positional[0];
      const cl = await import('./connector-loader.ts');
      if (sub === 'preview') {
        console.log(JSON.stringify(await cl.previewConnectorPackage(sql, need(flags, 'package')), null, 2));
      } else if (sub === 'install' || sub === 'reload') {
        if (opt(flags, 'module')) { console.error('error: connector install takes --package <dir> --sha256 <hash> now (preview first: connector preview --package <dir>)'); process.exit(2); }
        const caller = await resolveCaller(sql, flags);
        if (!caller.caps.includes('connector:install')) { console.error(`error: connector ${sub} needs cap connector:install (strict — admin:* does not pass)`); process.exit(2); }
        const reason = opt(flags, 'reason');
        const attestation = reason ? { attestation: { reason, authorized: true } } : {};
        const { ExtensionRefused } = await import('./extension-installs.ts');
        try {
          const r = sub === 'install'
            ? await cl.installConnectorPackage(sql, { package: need(flags, 'package'), expect_sha256: need(flags, 'sha256'), installed_by: caller.sub, installed_jti: caller.jti ?? null,
                ...(opt(flags, 'replace-package') ? { replace_package: opt(flags, 'replace-package')! } : {}), ...attestation })
            : await cl.reloadConnectorPackage(sql, need(flags, 'kind'), caller.sub, { expect_sha256: need(flags, 'sha256'), installed_jti: caller.jti ?? null, ...attestation });
          console.log(JSON.stringify(r));
        } catch (e) {
          if (e instanceof ExtensionRefused) { console.error(`refused: ${e.reason} — ${e.message}`); process.exit(1); }
          throw e;
        }
      } else if (sub === 'history') {
        console.log(JSON.stringify(await cl.connectorHistory(sql, need(flags, 'kind')), null, 2));
      } else if (sub === 'enable' || sub === 'disable') {
        const { ExtensionRefused } = await import('./extension-installs.ts');
        try {
          const ok = await cl.setConnectorEnabled(sql, need(flags, 'kind'), sub === 'enable', await callerId(sql, flags));
          console.log(JSON.stringify({ ok, kind: opt(flags, 'kind'), enabled: sub === 'enable' }));
        } catch (e) {
          if (e instanceof ExtensionRefused) { console.error(`refused: ${e.reason} — ${e.message}`); process.exit(1); }
          throw e;
        }
      } else if (sub === 'list') {
        console.log(JSON.stringify(await cl.listConnectorPackages(sql), null, 2));
      } else {
        console.error('error: connector <preview --package P | install --package P --sha256 H [--replace-package ID] [--reason R] | reload --kind K --sha256 H [--reason R] | history --kind K | enable --kind K | disable --kind K | list>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'adapter') {
      // Changes only this process's registration — a running server reads the packages enabled at boot, so change it through REST or restart it.
      const sub = positional[0];
      const al = await import('./adapter-loader.ts');
      if (sub === 'check-changes') {
        const pkgArg = need(flags, 'package');
        const fs = await import('node:fs');
        const pathMod = await import('node:path');
        const dir = fs.existsSync(pkgArg) ? pkgArg : pathMod.join(process.env['SEDEON_ADAPTER_PLUGINS_DIR'] ?? pathMod.join(process.cwd(), 'plugins', 'adapters'), pkgArg);
        const readJson = (k: string): unknown => { const f = opt(flags, k); return f ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; };
        const credFile = opt(flags, 'credential-file');
        const { checkChangeSource } = await import('./external-check.ts');
        const report = await checkChangeSource({ dir,
          ...(credFile ? { secret: fs.readFileSync(credFile, 'utf8').trim() } : {}),
          ...(opt(flags, 'credential-kind') ? { credential_kind: opt(flags, 'credential-kind')! } : {}),
          ...(readJson('fixture') ? { fixture: readJson('fixture') as unknown[] } : {}),
          ...(readJson('push-sample') ? { push_sample: readJson('push-sample') as { headers: Record<string, string>; body: string; secret: string } } : {}),
          ...(opt(flags, 'pages') ? { pages: Number(opt(flags, 'pages')) } : {}) });
        console.log(JSON.stringify(report, null, 2));
        process.exit(report.ok ? 0 : 1);
      } else if (sub === 'preview') {
        console.log(JSON.stringify(await al.previewAdapterPackage(sql, need(flags, 'package')), null, 2));
      } else if (sub === 'install') {
        if (opt(flags, 'module')) { console.error('error: adapter install takes --package <dir> --sha256 <hash> now (preview first: adapter preview --package <dir>)'); process.exit(2); }
        const caller = await resolveCaller(sql, flags);
        if (!caller.caps.includes('adapter:install')) { console.error('error: adapter install needs cap adapter:install (strict — admin:* does not pass)'); process.exit(2); }
        const list = (k: string): string[] | undefined => opt(flags, k)?.split(',').map(x => x.trim()).filter(Boolean);
        const reason = opt(flags, 'reason');
        const { ExtensionRefused } = await import('./extension-installs.ts');
        try {
          console.log(JSON.stringify(await al.installAdapterPackage(sql, { package: need(flags, 'package'), expect_sha256: need(flags, 'sha256'),
            ...(list('approve-writes') ? { approve_writes: list('approve-writes')! } : {}), ...(list('approve-downgrades') ? { approve_downgrades: list('approve-downgrades')! } : {}),
            ...(opt(flags, 'replace-package') ? { replace_package: opt(flags, 'replace-package')! } : {}), ...(flags['approve-credential-transfer'] === true ? { approve_credential_transfer: true } : {}),
            ...(flags['approve-changes'] === true ? { approve_changes: true } : {}),
            installed_by: caller.sub, installed_jti: caller.jti ?? null, ...(reason ? { attestation: { reason, authorized: true } } : {}) })));
        } catch (e) {
          if (e instanceof ExtensionRefused) { console.error(`refused: ${e.reason} — ${e.message}`); process.exit(1); }
          throw e;
        }
      } else if (sub === 'history') {
        console.log(JSON.stringify(await al.adapterHistory(sql, need(flags, 'provider')), null, 2));
      } else if (sub === 'enable' || sub === 'disable') {
        const { ExtensionRefused } = await import('./extension-installs.ts');
        try {
          const ok = await al.setAdapterEnabled(sql, need(flags, 'provider'), sub === 'enable', await callerId(sql, flags));
          console.log(JSON.stringify({ ok, provider: opt(flags, 'provider'), enabled: sub === 'enable' }));
        } catch (e) {
          if (e instanceof ExtensionRefused) { console.error(`refused: ${e.reason} — ${e.message}`); process.exit(1); }
          throw e;
        }
      } else if (sub === 'list') {
        console.log(JSON.stringify(await al.listAdapterPackages(sql), null, 2));
      } else {
        console.error('error: adapter <preview --package P | install --package P --sha256 H [--approve-writes a,b] [--approve-downgrades x] [--replace-package ID] [--approve-credential-transfer] [--approve-changes] [--reason R] | history --provider P | enable --provider P | disable --provider P | list>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'pack') {
      const sub = positional[0];
      const pl = await import('./pack-loader.ts');
      if (sub === 'preview') {
        console.log(JSON.stringify(await pl.previewPack(sql, need(flags, 'package')), null, 2));
      } else if (sub === 'install' || sub === 'enable' || sub === 'disable') {
        const caller = await resolveCaller(sql, flags);
        if (!caller.caps.includes('pack:install')) { console.error('error: pack ' + sub + ' needs cap pack:install (strict — admin:* does not pass)'); process.exit(2); }
        if (sub === 'install') {
          const reason = opt(flags, 'reason');
          try {
            console.log(JSON.stringify(await pl.installPack(sql, { package: need(flags, 'package'), expect_sha256: need(flags, 'sha256'), installed_by: caller.sub,
              installed_jti: caller.jti ?? null, ...(opt(flags, 'replace-package') ? { replace_package: opt(flags, 'replace-package')! } : {}), ...(reason ? { attestation: { reason, authorized: true } } : {}) })));
          } catch (e) {
            if (e instanceof pl.ExtensionRefused) { console.error(`refused: ${e.reason} — ${e.message}`); process.exit(1); }
            throw e;
          }
        } else {
          const ok = await pl.setPackEnabled(sql, need(flags, 'name'), sub === 'enable', caller.sub);
          console.log(JSON.stringify({ ok, name: opt(flags, 'name'), enabled: sub === 'enable' }));
        }
      } else if (sub === 'list') {
        console.log(JSON.stringify(await pl.listPacks(sql), null, 2));
      } else if (sub === 'apply' || sub === 'decide' || sub === 'items') {
        // decide passes an empty value if the token has no jti so that decidePackNeed refuses. The audit is recorded inside the pack-apply function, not here.
        const pa = await import('./pack-apply.ts');
        const caller = await resolveCaller(sql, flags);
        const needCap = sub === 'apply' ? 'mission:write' : sub === 'decide' ? 'okr:write' : null;
        if (needCap && !caller.caps.includes(needCap)) { console.error(`error: pack ${sub} needs cap ${needCap} (strict — admin:* does not pass)`); process.exit(2); }
        try {
          if (sub === 'apply') {
            const org = opt(flags, 'org') ?? caller.org;
            if (!org) { console.error('error: pack apply needs --org or a token with an org'); process.exit(2); }
            const path = opt(flags, 'path') ?? 'genesis';
            if (path !== 'genesis' && path !== 'adoption') { console.error("error: --path genesis|adoption"); process.exit(2); }
            console.log(JSON.stringify(await pa.applyPack(sql, { org_id: org, name: need(flags, 'name'), path, applied_by: caller.sub, applied_jti: caller.jti ?? null }), null, 2));
          } else if (sub === 'items') {
            console.log(JSON.stringify(await pa.listPackItems(sql, need(flags, 'application')), null, 2));
          } else {
            const decision = need(flags, 'decision');
            if (!['accept', 'modify', 'reject', 'defer'].includes(decision)) { console.error('error: --decision accept|modify|reject|defer'); process.exit(2); }
            const after = opt(flags, 'after');
            console.log(JSON.stringify(await pa.decidePackNeed(sql, { candidate_id: need(flags, 'candidate'), decision: decision as 'accept' | 'modify' | 'reject' | 'defer',
              ...(after ? { after: JSON.parse(after) } : {}), ...(opt(flags, 'reason') ? { reason: opt(flags, 'reason')! } : {}), ...(opt(flags, 'rule') ? { rule_id: opt(flags, 'rule')! } : {}),
              decided_by: caller.sub, decided_jti: caller.jti ?? '' })));
          }
        } catch (e) {
          if (e instanceof pa.PackApplyError) { console.error(`refused: ${e.reason} — ${e.message}`); process.exit(1); }
          throw e;
        }
      } else if (sub === 'needs' || sub === 'link' || sub === 'unlink' || sub === 'retire-need' || sub === 'revive-need') {
        const nd = await import('./needs.ts');
        const caller = await resolveCaller(sql, flags);
        const org = opt(flags, 'org') ?? caller.org;
        if (!org) { console.error(`error: pack ${sub} needs --org or a token with an org`); process.exit(2); }
        try {
          if (sub === 'needs') {
            const view = opt(flags, 'view') ?? 'operator';
            if (!['resident', 'governance', 'operator'].includes(view)) { console.error('error: --view resident|governance|operator'); process.exit(2); }
            console.log(JSON.stringify(await nd.describeNeeds(sql, org, { view: view as 'resident' | 'governance' | 'operator', include_retired: flags['include-retired'] !== undefined }), null, 2));
          } else if (sub === 'link') {
            const kind = need(flags, 'kind');
            if (!caller.caps.includes(`${kind}:install`)) { console.error(`error: pack link needs cap ${kind}:install (strict — admin:* does not pass)`); process.exit(2); }
            console.log(JSON.stringify(await nd.linkNeedImplementation(sql, { org_id: org, need_id: need(flags, 'need'), kind, name: need(flags, 'name'), linked_by: caller.sub })));
          } else if (sub === 'unlink') {
            const link = need(flags, 'link');
            const kind = await nd.needLinkKind(sql, org, link);
            if (!kind) { console.error(`error: link ${link} not found in this org`); process.exit(1); }
            if (!caller.caps.includes(`${kind}:install`)) { console.error(`error: pack unlink needs cap ${kind}:install (strict — admin:* does not pass)`); process.exit(2); }
            console.log(JSON.stringify(await nd.unlinkNeedImplementation(sql, { org_id: org, link_id: link, reason: need(flags, 'reason'), actor: caller.sub })));
          } else if (sub === 'revive-need') {
            if (!caller.caps.includes('okr:write')) { console.error('error: pack revive-need needs cap okr:write (strict — admin:* does not pass)'); process.exit(2); }
            const reason = opt(flags, 'reason');
            console.log(JSON.stringify(reason ? await nd.reviveNeed(sql, { org_id: org, need_id: need(flags, 'need'), reason, actor: caller.sub })
              : { preview: await nd.previewReviveNeed(sql, { org_id: org, need_id: need(flags, 'need') }) }));
          } else {
            if (!caller.caps.includes('okr:write')) { console.error('error: pack retire-need needs cap okr:write (strict — admin:* does not pass)'); process.exit(2); }
            console.log(JSON.stringify({ ok: await nd.retireNeed(sql, { org_id: org, need_id: need(flags, 'need'), reason: need(flags, 'reason'), actor: caller.sub }) }));
          }
        } catch (e) {
          if (e instanceof nd.NeedError) { console.error(`refused: ${e.reason} — ${e.message}`); process.exit(1); }
          throw e;
        }
      } else {
        console.error('error: pack <preview --package P | install --package P --sha256 H [--reason R] | enable --name N | disable --name N | list | apply --name N [--path genesis|adoption] [--org O] | items --application A | decide --candidate C --decision D [--reason R] [--rule R] [--after JSON] | needs [--view resident|governance|operator] [--org O] | link --need N --kind adapter|connector --name X [--org O] | unlink --link L --reason R [--org O] | retire-need --need N --reason R [--org O] | revive-need --need N [--reason R] [--org O]>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'resident') {
      if (positional[0] !== 'run') { console.error('error: resident run [--runtime claude-code] | resident add <agent:id> …'); process.exit(2); }
      const { main: residentMain } = await import('./resident-runner/main.ts');
      process.exit(await residentMain(process.argv.slice(process.argv.indexOf('run') + 1)));
    }

    if (cmd === 'run-workers') {
      const { createProcessBackend, createDockerBackend, createK8sBackend, registerBackend, superviseStandingAgents, resolveHarnessExecutable, resolveEmbedderEnv, DEFAULT_HARNESS, processChildEnv, containerLimitsFromEnv, describeContainerLimits } = await import('./execution-backend.ts');
      // A limit docker would refuse stops the supervisor here, before it starts anything.
      let containerLimits: import('./execution-backend.ts').ContainerLimits;
      try { containerLimits = containerLimitsFromEnv(process.env); } catch (e) { console.error(`run-workers: ${(e as Error).message}`); process.exit(2); }
      const apiUrl = process.env['SEDEON_API_URL'] ?? 'http://localhost:8787';
      const intervalSec = Number(opt(flags, 'interval') ?? 30);
      const { privateKey, publicKey } = await loadKeysFromEnv();
      const supervisorKeyFp = await keyFingerprint(publicKey);
      // The name → executable map is decided by the deployment (env) — a profile only picks a name, so a registry value cannot launch an arbitrary file.
      const parseMap = (name: string): Record<string, string> => {
        try { const m: unknown = JSON.parse(process.env[name] ?? '{}'); return m && typeof m === 'object' ? m as Record<string, string> : {}; }
        catch { console.error(`${name}: invalid JSON — ignored`); return {}; }
      };
      const harnessScripts: Record<string, string> = {
        [DEFAULT_HARNESS]: process.env['SEDEON_WORKER_SCRIPT'] ?? 'examples/exploration-worker.ts',
        'planning-steward': 'examples/planning-steward.ts',
        'claude-cli': 'src/resident-runner/main.ts',
        ...parseMap('SEDEON_HARNESS_SCRIPTS'),
      };
      const DEFAULT_WORKER_CAPS = ['exploration:respond', 'memory:read', 'task:claim', 'planning:propose'];
      // A worker receives its token once, through the environment at start, so swapping = restarting with a new token.
      // So set the lifetime to one day and restart one hour before expiry.
      const workerTtlSec = Number(process.env['SEDEON_WORKER_TOKEN_TTL_SEC'] ?? 86_400);
      const workerTokenExp = new Map<string, number>();
      // If the principal's cutoff rises (partial isolation, capability source reduction), a token issued before it is invalid — remember the issue time and restart with a new token.
      const workerTokenIat = new Map<string, number>();
      const mint = async (agent: { agent_id: string; org_id: string | null; execution_profile?: Record<string, unknown> | null }) => {
        const pc = agent.execution_profile?.['caps'];
        const caps = Array.isArray(pc) && pc.every(c => typeof c === 'string') && pc.length > 0 ? pc as string[] : DEFAULT_WORKER_CAPS;
        const issuedAt = Date.now();   // the same value as the token's iat_ms — compared directly with the cutoff
        const issued = await issueToken(sql, {
          sub: agent.agent_id, caps, ttl_sec: workerTtlSec, ...(agent.org_id ? { org: agent.org_id } : {}), privateKey,
          actor: 'system:supervisor', issuer_kind: 'supervisor', key_fp: supervisorKeyFp, aud: 'rest', ts: issuedAt,
        });
        workerTokenExp.set(agent.agent_id, issued.exp * 1000);
        workerTokenIat.set(agent.agent_id, issuedAt);
        return issued.token;
      };
      // The vault resolver is raised only in the supervisor — the worker gets the resolved values, not a vault pass.
      const { registerInfisicalFromEnv } = await import('./adapters/infisical.ts');
      if (registerInfisicalFromEnv()) console.error('run-workers → infisical secret resolver registered (supervisor-side)');
      const { prepareWorkerSecrets } = await import('./execution-backend.ts');
      const embedderEnv = await resolveEmbedderEnv();
      if (embedderEnv['SEDEON_EMBEDDER_API_KEY_ENV']) {
        console.error(`run-workers → embedder=${embedderEnv['SEDEON_EMBEDDER'] ?? 'openai'} model=${embedderEnv['SEDEON_EMBEDDING_MODEL'] ?? 'text-embedding-3-small'} (credentials passed only to workers of organizations that may use the operator's credentials)`);
      }
      // The operator's model and embedding settings and keys for workers other than residents — each backend passes them only to a worker
      // whose organization may use the operator's credentials and that has no key of its own (operatorEnvFor).
      // Pass not only the key values but also the provider and key names (…_PROVIDER, …_API_KEY_ENV) — if omitted, the worker falls back to its own default provider and fails silently.
      const operatorEnv: Record<string, string> = { ...embedderEnv };
      for (const k of ['OPENAI_API_KEY', 'OPENROUTER_API_KEY',
        'SEDEON_RESEARCH_BASE_URL', 'SEDEON_RESEARCH_MODEL',
        'SEDEON_RESEARCH_PROVIDER', 'SEDEON_RESEARCH_API_KEY_ENV']) if (process.env[k]) operatorEnv[k] = process.env[k]!;
      const researchKeyEnv = process.env['SEDEON_RESEARCH_API_KEY_ENV'];
      if (researchKeyEnv && process.env[researchKeyEnv]) operatorEnv[researchKeyEnv] = process.env[researchKeyEnv]!;
      // A child of the process backend runs on this host and gets only what processChildEnv allows — never the supervisor's DB address, KEK,
      // signing key or vault access. Residents are refused on this backend anyway.
      const spawn = async (agent: { agent_id: string; org_id: string | null; execution_profile: Record<string, unknown> | null; shared_credential?: boolean }) => {
        const script = resolveHarnessExecutable(agent.execution_profile, harnessScripts);
        const sec = await prepareWorkerSecrets(agent);
        const contract = { SEDEON_AGENT_TOKEN: await mint(agent), EXPLORATION_PROFILE: JSON.stringify(sec.profile), SEDEON_API_URL: apiUrl, ...sec.env };
        const proc = Bun.spawn(['bun', script], { env: processChildEnv(agent, contract, operatorEnv), stdout: 'inherit', stderr: 'inherit' });
        console.error(`  spawned ${agent.agent_id} (pid ${proc.pid})`);
        return { pid: proc.pid ?? -1, kill: () => proc.kill(), alive: () => proc.exitCode == null };
      };
      registerBackend(createProcessBackend(spawn));
      const { residentEnvNamesFromEnv, sharedCredentialScope, SHARED_RESIDENT_CREDENTIAL_ORGS_ENV } = await import('./execution-backend.ts');
      const residentEnvNames = residentEnvNamesFromEnv(process.env);
      if (process.env['SEDEON_RESIDENT_RUNTIME_CREDENTIAL']) {
        const s = await sharedCredentialScope(sql);
        console.error(`run-workers → shared resident credential: used for the residents of ${s.operator ? `'${s.operator}' (this server's operator organization — ${s.operatorFrom === 'SEDEON_PLATFORM_ORG' ? 'SEDEON_PLATFORM_ORG' : 'the first organization created'})` : "this server's operator organization (no organization yet)"}`
          + (s.named.length ? ` and of ${s.named.map((n) => `'${n}'`).join(', ')} (${SHARED_RESIDENT_CREDENTIAL_ORGS_ENV})` : '')
          + ' — residents of other organizations need their own credential');
      }
      const { workerApiTarget } = await import('./execution-backend.ts');
      const target = workerApiTarget(process.env);
      if (target.apiUrl.startsWith('https://')) console.error(`run-workers → residents reach the server at ${target.apiUrl}`
        + (target.hostAliases.length ? ` (${target.hostAliases.join(', ')} = this docker host)` : '')
        + (target.caVolume ? ` and trust the root certificate in the volume ${target.caVolume}` : ''));
      registerBackend(createDockerBackend({
        image: process.env['SEDEON_WORKER_IMAGE'] ?? 'sedeon-worker',
        images: parseMap('SEDEON_HARNESS_IMAGES'),
        apiUrl: target.apiUrl,
        mintToken: mint, env: operatorEnv, residentEnvNames,
        ...(process.env['SEDEON_RESIDENT_STATE_HOST_DIR'] ? { residentStateHostDir: process.env['SEDEON_RESIDENT_STATE_HOST_DIR'] } : {}),
        ...(target.caVolume ? { caVolume: target.caVolume } : {}),
        hostAliases: target.hostAliases,
        limits: containerLimits,
      }));
      console.error(`run-workers → docker containers: ${describeContainerLimits(containerLimits)}`);
      registerBackend(createK8sBackend({
        image: process.env['SEDEON_WORKER_IMAGE'] ?? 'sedeon-worker',
        images: parseMap('SEDEON_HARNESS_IMAGES'),
        apiUrl: process.env['SEDEON_WORKER_API_URL_K8S'] ?? process.env['SEDEON_WORKER_API_URL'] ?? 'http://host.docker.internal:8787',
        mintToken: mint, env: operatorEnv,
        ...(process.env['SEDEON_K8S_CONTEXT'] ? { context: process.env['SEDEON_K8S_CONTEXT'] } : {}),
        ...(process.env['SEDEON_K8S_NAMESPACE'] ? { namespace: process.env['SEDEON_K8S_NAMESPACE'] } : {}),
        ...(process.env['SEDEON_K8S_PULL_POLICY'] ? { pullPolicy: process.env['SEDEON_K8S_PULL_POLICY'] } : {}),
      }));
      console.error(`run-workers → supervising standing(sedeon) agents every ${intervalSec}s → ${apiUrl}`);
      for (;;) {
        try {
          const r = await superviseStandingAgents(sql, { tokenExpiresAt: (id) => workerTokenExp.get(id), tokenIssuedAt: (id) => workerTokenIat.get(id) });
          if (r.started.length || r.stopped.length || r.rotated.length) console.error(`reconcile: started=[${r.started}] stopped=[${r.stopped}] rotated=[${r.rotated}]`);
          for (const i of r.incompatible) console.error(`  incompatible (not spawned): ${i.agent_id} — `
            + (i.registered ? `provider "${i.provider}" lacks [${i.missing.join(', ')}]`
              : `provider "${i.provider}" is not registered (a typo in the name, or it is not in the registry)`));
          for (const f of r.failed) console.error(`  failed (start error): ${f.agent_id} — ${f.error}`);
        } catch (e) { console.error('supervise error:', (e as Error).message); }
        await new Promise(res => setTimeout(res, intervalSec * 1000));
      }
    }

    if (cmd === 'kr') {
      const sub = positional[0];
      const okr = await import('./okr.ts');
      const dir = opt(flags, 'direction') as ('increase' | 'decrease' | 'maintain' | undefined);
      const numOpt = (k: string): number | undefined => { const v = opt(flags, k); return v == null ? undefined : Number(v); };
      if (sub === 'propose') {
        const org_id = await commandOrg(sql, flags);
        // Only a proposal is made here — the CLI holds the DB directly, so an escape hatch to ratify or make it active at once would bypass the Authority gate.
        const objective_ref = positional[1];
        const description = positional[2];
        if (!objective_ref || !description) { console.error('error: kr propose <objective_ref> <description> --relation new|supersedes [--supersedes <kr_id> --supersede-reason "<what changed>"] [--metric name] [--target n] [--direction increase|decrease|maintain] [--baseline n] [--deadline q]'); process.exit(2); }
        // --relation is required, with no default — with a default, on re-proposal nobody decides the relation to the old version and it piles up as proposed.
        const proposer = await callerId(sql, flags);
        const relFlag = opt(flags, 'relation');
        const supersedes = opt(flags, 'supersedes');
        let relation: import('./okr.ts').KRRelation;
        if (relFlag === 'new') {
          relation = 'new';
        } else if (relFlag === 'supersedes' || supersedes) {
          const why = opt(flags, 'supersede-reason');
          if (!supersedes) { console.error('error: --supersedes <kr_id> required with --relation supersedes'); process.exit(2); }
          if (!why) { console.error('error: --supersede-reason "<what you changed>" required — only the proposer knows how the versions differ'); process.exit(2); }
          relation = { supersedes: supersedes!, reason: why! };
        } else {
          const pending = await okr.myPendingKRs(sql, { org_id, objective_ref, proposed_by: proposer });
          console.error("error: --relation new|supersedes required — 'new' is a KR that stands alone, 'supersedes' replaces your own pending version"
            + (pending.length ? `\n  your pending proposals (${pending.length}):\n` + pending.map(k => `    ${k.id}  ${k.description}`).join('\n') : ''));
          process.exit(2);
        }
        let r: Awaited<ReturnType<typeof okr.proposeKR>>;
        try {
          r = await okr.proposeKR(sql, { org_id, objective_ref, description, relation, proposed_by: proposer,
            metric: opt(flags, 'metric'), target: numOpt('target'), direction: dir, baseline: numOpt('baseline'), deadline: opt(flags, 'deadline') });
        } catch (e) {
          console.error(`error: ${(e as Error).message}`); process.exit(2);
        }
        console.log(wantJson ? JSON.stringify({ ok: true, ...r }) : `✓ KR ${r.review_status}  id=${r.id}`
          + (opt(flags, 'metric') ? '' : ' (unresolved — no metric bound)')
          + (r.review_status === 'proposed' ? '\n  Authority ratifies it — on the Planning page in the app, or POST /api/planning/krs/<id>/ratify' : '')
          + (r.withdrew ? `\n  the old version ${r.withdrew} was withdrawn (this version replaces it)` : '')
          + (r.supersede_failed ? `\n  ★${r.supersede_failed}` : ''));
      } else if (sub === 'resolve') {
        const org_id = await commandOrg(sql, flags);
        const kr_id = positional[1];
        if (!kr_id || !opt(flags, 'metric')) { console.error('error: kr resolve <kr_id> --metric <name> [--target n] [--direction d] [--baseline n]'); process.exit(2); }
        const ok = await okr.resolveKR(sql, kr_id, { org_id, metric: opt(flags, 'metric'), target: numOpt('target'), direction: dir, baseline: numOpt('baseline') });
        if (!ok) { console.error('error: KR not found or metric unresolvable'); process.exit(1); }
        console.log(wantJson ? JSON.stringify({ ok: true, kr_id }) : `✓ KR ${kr_id} bound to metric '${opt(flags, 'metric')}'`);
      } else if (sub === 'update') {
        const kr_id = positional[1];
        if (!kr_id) { console.error('error: kr update <kr_id> [--target n] [--description text] [--direction d] [--baseline n] [--deadline q] [--type committed|aspirational|learning]'); process.exit(2); }
        // A transition out of committed is an Authority act that removes Rule 1·4 and the OFF_TRACK convening eligibility, so it is blocked in the CLI, which holds the DB.
        // The inbound direction can stay open, since updateKR reruns Rule 1·4 and blocks it.
        const toType = opt(flags, 'type') as 'committed' | 'aspirational' | 'learning' | undefined;
        if (toType && toType !== 'committed' && toType !== 'aspirational' && toType !== 'learning') {
          console.error('error: --type committed|aspirational|learning'); process.exit(2);
        }
        if (toType) {
          const org_id = await commandOrg(sql, flags);
          const cur = (await okr.listKRs(sql, org_id)).find(k => k.id === kr_id);
          if (!cur) { console.error('error: KR not found'); process.exit(1); }
          if (okr.leavesCommitted(cur.kr_type, toType)) {
            console.error(`error: committed → ${toType} is not possible from the CLI — it is an Authority act that removes Rule 1·4 and OFF_TRACK convening eligibility.`
              + '\n  Use the Planning page in the app, or POST /api/planning/krs/<id>/reclassify (reason required)');
            process.exit(2);
          }
        }
        const ok = await okr.updateKR(sql, kr_id, {
          description: opt(flags, 'description'), target: numOpt('target'),
          direction: dir, baseline: numOpt('baseline'), deadline: opt(flags, 'deadline'),
          changed_by: await callerId(sql, flags), ...(toType ? { kr_type: toType } : {}),
        });
        if (!ok) { console.error('error: KR not found'); process.exit(1); }
        console.log(wantJson ? JSON.stringify({ ok: true, kr_id }) : `✓ KR ${kr_id} updated (change recorded as belief supersede)`);
      } else if (sub === 'history') {
        const kr_id = positional[1];
        if (!kr_id) { console.error('error: kr history <kr_id>'); process.exit(2); }
        const hist = await okr.getKRHistory(sql, kr_id);
        console.log(wantJson ? JSON.stringify(hist) : (hist.length
          ? hist.map(r => `${r.invalid_at == null ? '● ALIVE     ' : '○ superseded'}  target=${r.target ?? '?'} "${r.description}" [${r.change_kind ?? '-'}${r.changed_by ? ' by ' + r.changed_by : ''}]`).join('\n')
          : '(no definition history — legacy KR without belief backing)'));
      } else if (sub === 'list') {
        const org_id = await commandOrg(sql, flags);
        const c = await okr.countKRsByReviewStatus(sql, org_id);
        const others = [...new Set(['proposed', 'retired', 'rejected', 'withdrawn', ...Object.keys(c)])].filter(s => s !== 'active');
        const counts = others.map(s => `${c[s] ?? 0} ${s}`).join(', ');
        const leftOut = others.some(s => (c[s] ?? 0) > 0);
        if (flags['all'] === true) {
          const all = await okr.listKRs(sql, org_id);
          if (wantJson) { console.log(JSON.stringify(all)); return; }
          console.log(`KRs (active, proposed, retired) — ${all.length}`);
          for (const k of all) console.log(`[${k.review_status}] ${k.objective_ref} :: ${k.description}${k.target == null ? '' : `  (target ${k.target})`}  id=${k.id}`);
          if ((c['rejected'] ?? 0) + (c['withdrawn'] ?? 0) > 0) {
            console.log(`(${c['rejected'] ?? 0} rejected, ${c['withdrawn'] ?? 0} withdrawn not listed — they are in the KR proposals list: console Planning screen or GET /api/planning/krs/proposals)`);
          }
          return;
        }
        const krs = await okr.getKRsWithProgress(sql, org_id);
        if (wantJson) { console.log(JSON.stringify(krs)); return; }
        if (krs.length === 0) { console.log(`(no active KRs — ${counts}; kr list --all)`); return; }
        console.log(`active KRs — ${krs.length}`);
        console.log(krs.map(k => k.status === 'unresolved'
          ? `[unresolved] ${k.objective_ref} :: ${k.description}`
          : `${k.objective_ref} :: ${k.description}: ${k.current_value ?? 'no data'}/${k.target ?? '?'}${k.progress == null ? '' : ` (${Math.round(k.progress * 100)}%)`}`).join('\n'));
        if (leftOut) console.log(`(not listed: ${counts}; kr list --all)`);
      } else if (sub === 'retire') {
        const kr_id = positional[1];
        const reason = opt(flags, 'reason');
        if (!kr_id || !reason) { console.error('error: kr retire <kr_id> --reason "<why it ends now>" [--superseded-by <kr_id>]'); process.exit(2); }
        const ok = await okr.retireKR(sql, kr_id, await callerId(sql, flags),
          { reason, ...(opt(flags, 'superseded-by') ? { superseded_by: opt(flags, 'superseded-by')! } : {}) });
        if (!ok) { console.error('error: KR not found or not active — only an active KR can be retired (a proposed one is rejected)'); process.exit(1); }
        console.log(wantJson ? JSON.stringify({ ok: true, kr_id }) : `✓ KR ${kr_id} retired`);
      } else {
        console.error('error: kr <propose|resolve|update|retire|history|list>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'objective') {
      const sub = positional[0];
      const okr = await import('./okr.ts');
      if (sub === 'set') {
        const org_id = await commandOrg(sql, flags);
        const objective_ref = positional[1];
        const title = positional[2];
        if (!objective_ref || !title) { console.error('error: objective set <objective_ref> <title> [--description t] [--quarter q] [--start d] [--end d (YYYY-MM-DD; a datetime keeps its date part)] [--status draft|active|closed|archived]'); process.exit(2); }
        const status = opt(flags, 'status') as ('draft' | 'active' | 'closed' | 'archived' | undefined);
        let id: string;
        try {
          id = await okr.setObjective(sql, {
            org_id, objective_ref, title,
            description: opt(flags, 'description'), quarter: opt(flags, 'quarter'),
            start_date: opt(flags, 'start'), end_date: opt(flags, 'end'), status,
          });
        } catch (e) {
          if (e instanceof Error && e.message.startsWith('end_date must be a calendar date')) usageError(e);
          throw e;
        }
        console.log(wantJson ? JSON.stringify({ ok: true, id }) : `✓ objective set  ${objective_ref}  id=${id}`);
      } else if (sub === 'status') {
        const org_id = await commandOrg(sql, flags);
        const objective_ref = positional[1];
        const status = positional[2] as 'draft' | 'active' | 'closed' | 'archived';
        if (!objective_ref || !['draft', 'active', 'closed', 'archived'].includes(status)) {
          console.error('error: objective status <objective_ref> <draft|active|closed|archived>'); process.exit(2);
        }
        const ok = await okr.setObjectiveStatus(sql, org_id, objective_ref, status);
        if (!ok) { console.error('error: objective not found'); process.exit(1); }
        console.log(wantJson ? JSON.stringify({ ok: true, objective_ref, status }) : `✓ objective ${objective_ref} → ${status}`);
      } else if (sub === 'list') {
        const org_id = await commandOrg(sql, flags);
        const objs = await okr.getObjectives(sql, org_id, { activeOnly: flags['all'] !== true });
        console.log(wantJson ? JSON.stringify(objs) : (objs.length
          ? objs.map(o => `[${o.status}] ${o.objective_ref} :: ${o.title}${o.quarter ? ` (${o.quarter})` : ''}`).join('\n')
          : '(no objectives)'));
      } else if (sub === 'align' || sub === 'unalign' || sub === 'alignment') {
        // Attach objective subcommands to this block — creating a new cmd block for the same one would leave the later one unreachable dead code.
        try {
          if (sub === 'align') {
            const child = positional[1], parent = positional[2];
            if (!child || !parent) { console.error('error: objective align <child_id> <parent_id>'); process.exit(2); }
            await okr.alignObjective(sql, child, parent);
            console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ ${child} → ${parent}`);
          } else if (sub === 'unalign') {
            const child = positional[1], parent = positional[2];
            if (!child) { console.error('error: objective unalign <child_id> [parent_id]'); process.exit(2); }
            const removed = parent ? await okr.unalignObjective(sql, child, parent) : await okr.unalignObjective(sql, child);
            console.log(wantJson ? JSON.stringify({ removed }) : (removed ? '✓ removed' : 'there was no alignment'));
          } else {
            const id = positional[1];
            if (!id) { console.error('error: objective alignment <objective_id>'); process.exit(2); }
            const out = {
              parents: await okr.getObjectiveParents(sql, id),
              children: await okr.getObjectiveChildren(sql, id),
              ancestors: await okr.getAlignmentAncestors(sql, id),
            };
            if (wantJson) console.log(JSON.stringify(out));
            else {
              console.log(`parents: ${out.parents.join(', ') || '(none)'}`);
              console.log(`children: ${out.children.join(', ') || '(none)'}`);
              console.log(`ancestors (ROI rollup path): ${out.ancestors.join(' → ') || '(none)'}`);
            }
          }
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else {
        console.error('error: objective <set|status|list|align|unalign|alignment>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'org-node') {
      const sub = positional[0];
      const on = await import('./org-node.ts');
      if (sub === 'create') {
        const trust_domain_id = await commandOrg(sql, flags);
        const label = positional[1];
        if (!label) { console.error('error: org-node create <label> [--kind team|division|...] [--parent <id>]'); process.exit(2); }
        try {
          const id = await on.createOrgNode(sql, { trust_domain_id, label, ...(opt(flags, 'kind') ? { kind: opt(flags, 'kind') } : {}), parent_node_id: opt(flags, 'parent') ?? null });
          console.log(wantJson ? JSON.stringify({ ok: true, id }) : `✓ org-node created  id=${id}`);
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else if (sub === 'list') {
        const trust_domain_id = await commandOrg(sql, flags);
        const nodes = await on.getOrgNodes(sql, trust_domain_id);
        const edges = await on.getOrgContainsEdges(sql, trust_domain_id);
        if (wantJson) { console.log(JSON.stringify({ nodes, edges })); return; }
        const childrenOf = new Map<string | null, string[]>();
        const parent = new Map(edges.map(e => [e.child_node_id, e.parent_node_id]));
        for (const n of nodes) { const p = parent.get(n.id) ?? null; (childrenOf.get(p) ?? childrenOf.set(p, []).get(p)!).push(n.id); }
        const byId = new Map(nodes.map(n => [n.id, n]));
        const render = (id: string, depth: number): string => {
          const n = byId.get(id)!;
          return `${'  '.repeat(depth)}- ${n.label} [${n.kind}] (${n.id})` + (childrenOf.get(id) ?? []).map(c => '\n' + render(c, depth + 1)).join('');
        };
        const roots = childrenOf.get(null) ?? [];
        console.log(roots.length ? roots.map(r => render(r, 0)).join('\n') : '(no org nodes)');
      } else if (sub === 'reparent') {
        const id = positional[1]; const parentArg = positional[2];
        if (!id || !parentArg) { console.error('error: org-node reparent <id> <parent_id|root>'); process.exit(2); }
        try {
          const ok = await on.setOrgNodeParent(sql, id, parentArg === 'root' ? null : parentArg);
          if (!ok) { console.error('error: node not found'); process.exit(1); }
          console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ reparented ${id} → ${parentArg}`);
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else if (sub === 'endorse') {
        const node_id = positional[1]; const objective_id = positional[2];
        if (!node_id || !objective_id) { console.error('error: org-node endorse <node_id> <objective_id>'); process.exit(2); }
        try {
          await on.endorseObjective(sql, node_id, objective_id);
          console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ ${node_id} endorses ${objective_id}`);
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else if (sub === 'set-primary-owner') {
        const objective_id = positional[1]; const node_id = positional[2];
        if (!objective_id || !node_id) { console.error('error: org-node set-primary-owner <objective_id> <node_id>'); process.exit(2); }
        try {
          const okr = await import('./okr.ts');
          const ok = await okr.setPrimaryOwner(sql, objective_id, node_id);
          if (!ok) { console.error('error: objective not found'); process.exit(1); }
          console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ primary owner of ${objective_id} = ${node_id}`);
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else if (sub === 'delete') {
        const id = positional[1];
        if (!id) { console.error('error: org-node delete <id>'); process.exit(2); }
        const ok = await on.deleteOrgNode(sql, id);
        if (!ok) { console.error('error: node not found'); process.exit(1); }
        console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ deleted subtree at ${id}`);
      } else if (sub === 'member') {
        const act = positional[1], nodeId = positional[2], agentId = positional[3];
        if (!act || !nodeId) { console.error('error: org-node member <add|remove|list> <node_id> [agent_id]'); process.exit(2); }
        try {
          if (act === 'list') {
            const members = await on.getNodeMembers(sql, nodeId);
            console.log(wantJson ? JSON.stringify({ members }) : (members.join('\n') || '(no members)'));
          } else if (act === 'add') {
            if (!agentId) { console.error('error: org-node member add <node_id> <agent_id>'); process.exit(2); }
            await on.addNodeMember(sql, nodeId, agentId);
            console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ ${agentId} → ${nodeId}`);
          } else if (act === 'remove') {
            if (!agentId) { console.error('error: org-node member remove <node_id> <agent_id>'); process.exit(2); }
            const ok = await on.removeNodeMember(sql, nodeId, agentId);
            console.log(wantJson ? JSON.stringify({ removed: ok }) : (ok ? `✓ ${agentId} ✗ ${nodeId}` : 'was not a member'));
          } else { console.error('error: org-node member <add|remove|list>'); process.exit(2); }
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else {
        console.error('error: org-node <create|list|reparent|endorse|set-primary-owner|member|delete>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'budget') {
      const sub = positional[0];
      const bg = await import('./budget.ts');
      if (sub === 'inject') {
        const node = positional[1], currency = positional[2], amount = Number(positional[3]);
        if (!node || !currency || !Number.isFinite(amount)) { console.error('error: budget inject <node> <currency> <amount>'); process.exit(2); }
        try {
          await bg.injectBudget(sql, node, currency, amount);
          console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ injected ${amount} ${currency} → ${node}`);
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else if (sub === 'allocate') {
        const from = positional[1], to = positional[2], currency = positional[3], amount = Number(positional[4]);
        if (!from || !to || !currency || !Number.isFinite(amount)) { console.error('error: budget allocate <from> <to> <currency> <amount>'); process.exit(2); }
        try {
          await bg.allocateBudget(sql, from, to, currency, amount);
          console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ allocated ${amount} ${currency} ${from} → ${to}`);
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else if (sub === 'adjust') {
        const node = positional[1], curr = positional[2], amt = positional[3];
        const reason = opt(flags, 'reason');
        if (!node || !curr || !amt) { console.error('error: budget adjust <node> <currency> <amount> --reason <text>'); process.exit(2); }
        if (!reason?.trim()) { console.error('error: --reason required — a correction with only an amount cannot be understood later'); process.exit(2); }
        try {
          await bg.adjustBudget(sql, node, curr, Number(amt), reason);
          console.log(wantJson ? JSON.stringify({ ok: true }) : `✓ ADJUST ${amt} ${curr} @ ${node}  (${reason})`);
        } catch (e) { console.error(`error: ${(e as Error).message}`); process.exit(1); }
      } else if (sub === 'balance') {
        const node = positional[1], currency = positional[2];
        if (!node || !currency) { console.error('error: budget balance <node> <currency>'); process.exit(2); }
        const bal = await bg.getBalance(sql, node, currency);
        console.log(wantJson ? JSON.stringify({ balance: bal }) : `${node} ${currency}: allocated=${bal.allocated} spent=${bal.spent} remaining=${bal.remaining}`);
      } else {
        console.error('error: budget <inject|allocate|adjust|balance>'); process.exit(2);
      }
      return;
    }

    if (cmd === 'roi') {
      const rollup = flags['rollup'] === true;
      if (positional[0] === 'contribution') {
        const objId = positional[1];
        if (!objId) { console.error('error: roi contribution <objective_id> [--rollup]'); process.exit(2); }
        const { getObjectiveContribution } = await import('./budget.ts');
        const contribution = await getObjectiveContribution(sql, objId, { rollup });
        if (wantJson) { console.log(JSON.stringify({ contribution })); }
        else if (contribution.length === 0) { console.log('(no contributions — no execution cost recorded)'); }
        else for (const co of contribution) {
          const parts = Object.entries(co.cost).map(([cur, amt]) => `${cur}=${amt}(${Math.round((co.share[cur] ?? 0) * 100)}%)`);
          console.log(`${co.agent_id}: ${parts.join(' ')}`);
        }
      } else {
        const objId = positional[0];
        if (!objId) { console.error('error: roi <objective_id> [--rollup]  |  roi contribution <objective_id> [--rollup]'); process.exit(2); }
        const { getObjectiveROI } = await import('./roi.ts');
        const r = await getObjectiveROI(sql, objId, { rollup });
        if (wantJson) { console.log(JSON.stringify({ roi: r })); }
        else {
          console.log(`reality: ${r.reality == null ? 'n/a (cannot be measured)' : r.reality} (KR ${r.kr_count})`);
          console.log(`cost:    ${Object.entries(r.cost).map(([c, a]) => `${c}=${a}`).join(' ') || '(none)'}`);
          console.log(`roi:     ${Object.entries(r.roi).map(([c, a]) => `${c}=${a.toPrecision(3)}`).join(' ') || '(reality null or cost 0)'}`);
        }
      }
      return;
    }

    if (cmd === 'recovery') {
      const org_id = await commandOrg(sql, flags);
      const { getIncidentRecovery } = await import('./recovery.ts');
      const r = await getIncidentRecovery(sql, org_id);
      if (wantJson) { console.log(JSON.stringify({ recovery: r })); }
      else {
        console.log(`raised:   ${r.raised} incidents (REALITY_TXN)`);
        console.log(`resolved: ${r.resolved} (rate ${r.resolution_rate == null ? 'n/a' : Math.round(r.resolution_rate * 100) + '%'})`);
        console.log(`outcome:  abandon=${r.by_resolution.abandon} reconcile=${r.by_resolution.reconcile} inverse=${r.by_resolution.inverse}  (abandon = stopped ≠ reconcile/inverse = actually fixed)`);
        console.log(`MTTR:     ${r.mttr_ms == null ? 'n/a' : Math.round(r.mttr_ms / 60000) + 'min (sim-time)'}`);
        console.log(`cost:     ${Object.entries(r.recovery_cost).map(([c, a]) => `${c}=${a}`).join(' ') || '(none)'}`);
      }
      return;
    }

    if (cmd === 'genesis') {
      const sub = positional[0];
      if (sub === 'apply') {
        const org_id = await commandOrg(sql, flags);
        if (opt(flags, 'domain') !== undefined) {
          console.error(`error: genesis no longer carries domain seeds — the metric vocabulary comes from a pack: ${cliCommand('pack apply --name <pack> --path genesis', { token: true })}`);
          process.exit(2);
        }
        const mission = opt(flags, 'mission');
        if (!mission) { console.error('error: genesis apply --mission "..."'); process.exit(2); }
        const g = await import('./genesis.ts');
        const r = await g.applyGenesis(sql, { org_id, mission, founder: await callerId(sql, flags) });
        console.log(wantJson ? JSON.stringify(r) : [
          `✓ Genesis applied — mission · starting policies (priority · resolution · approval · escalation) set`,
          `  the metric vocabulary comes from a pack: ${cliCommand('pack apply --name <pack> --path genesis', { token: true })} · objectives and KRs come later, during operation`,
        ].join('\n'));
      } else {
        console.error('error: genesis apply --mission "..."'); process.exit(2);
      }
      return;
    }

    if (cmd === 'heartbeat') {
      const org_id = await commandOrg(sql, flags);
      registerDefaultHandlers();
      const r = await enqueueJob(sql, 'org_heartbeat', { org_id }, 'cron');
      if (flags['run'] === true) {
        // Draining the queue runs any job kind, so this process boots as a job runner does.
        { const { registerExtensions } = await import('./extension-bootstrap.ts'); await registerExtensions(sql, 'run-jobs', { seal: true }); }
        const jr = await runJobs(sql, { limit: 100 });
        console.log(wantJson ? JSON.stringify({ enqueued: r.created, ...jr }) :
          `heartbeat(${org_id}): tick ${r.created ? 'enqueued' : 'already pending'} → done ${jr.done}, failed ${jr.failed}`);
      } else {
        console.log(wantJson ? JSON.stringify({ enqueued: r.created, id: r.id }) :
          `heartbeat(${org_id}): tick ${r.created ? 'enqueued' : 'already pending'} (${r.id})`);
      }
      return;
    }

    if (cmd === 'canon') {
      // This is an operator break-glass, so it does not check capabilities — the product paths (REST, MCP) enforce them.
      const sub = positional[0];
      const { proposeCanon, adoptCanon, supersedeCanon, revokeCanon, getCanonBeliefs, getCanonReviewQueue, resolveCanonReview } = await import('./org.ts');
      if (sub === 'propose' || sub === 'adopt' || sub === 'revoke') {
        const id = positional[1];
        if (!id) { console.error(`error: canon ${sub} <belief-id> required`); process.exit(2); }
        const actor = await callerId(sql, flags);
        let ok: boolean, why = '';
        if (sub === 'propose') {
          const fc = opt(flags, 'falsification');
          if (!fc) { console.error('error: --falsification "<what would have to be different for this to be false>" required'); process.exit(2); }
          ok = await proposeCanon(sql, id, actor, { falsification_condition: fc });
        } else if (sub === 'adopt') {
          const r = await adoptCanon(sql, id, actor);
          ok = r.ok; why = r.reason === 'self_adoption' ? ` (the proposer ${r.proposer} cannot adopt their own proposal — run it with another resident's token)` : r.reason ? ` (${r.reason})` : '';
        } else {
          ok = await revokeCanon(sql, id, undefined, { reason: 'revoked', actor });
        }
        if (ok) {
          const { audit, memoryOrgAudit } = await import('./perms.ts');
          await audit(sql, { actor, op: 'WRITE', target_kind: 'memory', target_id: id, ...(await memoryOrgAudit(sql, id)), meta: { canon: sub } });
        }
        console.log(ok ? `✓ canon ${sub}: ${id}` : `error: canon ${sub} failed${why || ' (not found / not a belief)'}`);
        if (!ok) process.exit(1);
        return;
      }
      if (sub === 'supersede') {
        const [, oldId, newId] = positional;
        if (!oldId || !newId) { console.error('error: canon supersede <old-id> <new-id> required'); process.exit(2); }
        const actor = await callerId(sql, flags);
        const r = await supersedeCanon(sql, { old_id: oldId, new_id: newId, actor });
        if (r.ok) {
          const { audit, memoryOrgAudit } = await import('./perms.ts');
          await audit(sql, { actor, op: 'WRITE', target_kind: 'memory', target_id: oldId, ...(await memoryOrgAudit(sql, oldId)), meta: { canon: 'supersede', superseded_by: newId } });
        }
        console.log(r.ok ? `✓ canon supersede: ${oldId} → ${newId}` : `error: canon supersede failed (${r.reason})`);
        if (!r.ok) process.exit(1);
        return;
      }
      if (sub === 'list') {
        const user_id = await commandOrg(sql, flags);
        const rows = await getCanonBeliefs(sql, user_id);
        console.log(wantJson
          ? JSON.stringify(rows)
          : (rows.length ? rows.map(r => `- ${r.text}  [${r.id}]`).join('\n') : '(no canon beliefs)'));
        return;
      }
      if (sub === 'review-queue') {
        const user_id = await commandOrg(sql, flags);
        const rows = await getCanonReviewQueue(sql, user_id);
        console.log(wantJson
          ? JSON.stringify(rows)
          : (rows.length ? rows.map(r => `- ${r.text}  [${r.id}]  (${r.review_reason ?? 'review'})`).join('\n') : '(no canon under review)'));
        return;
      }
      if (sub === 'review') {
        const id = positional[1];
        const decision = positional[2];
        if (!id || (decision !== 'continue' && decision !== 'withdraw')) {
          console.error('error: canon review <belief-id> <continue|withdraw> required'); process.exit(2);
        }
        const actor = await callerId(sql, flags);
        const ok = await resolveCanonReview(sql, id, decision, actor);
        if (ok) {
          const { audit, memoryOrgAudit } = await import('./perms.ts');
          await audit(sql, { actor, op: 'WRITE', target_kind: 'memory', target_id: id, ...(await memoryOrgAudit(sql, id)), meta: { canon_review: decision } });
        }
        console.log(ok ? `✓ canon review ${decision}: ${id}` : `error: canon review failed (not a canon belief under review)`);
        if (!ok) process.exit(1);
        return;
      }
      console.error('error: canon subcommand required (adopt|revoke|list|review-queue|review)');
      process.exit(2);
    }

    if (cmd === 'revoke-grant') {
      const user_id = await commandOrg(sql, flags);
      const agent_id = need(flags, 'agent');
      const actor = await callerId(sql, flags);
      const { revokeUserAgent } = await import('./perms.ts');
      const closed = await revokeUserAgent(sql, { user_id, agent_id, actor });
      if (closed === 0) {
        console.error(`error: no active grant ${user_id} → ${agent_id} — nothing was revoked. Check the ids: the console's Grants page lists the grants of ${user_id}.`);
        process.exit(1);
      }
      console.log(wantJson
        ? JSON.stringify({ ok: true, user_id, agent_id, actor })
        : `revoke ok: ${user_id} ↛ ${agent_id} (by ${actor})`);
      return;
    }

    if (cmd === 'belief') {
      const sub_cmd = positional[0];
      if (!sub_cmd) {
        console.error('error: belief subcommand required (grant|revoke|can-read)');
        process.exit(2);
      }
      if (sub_cmd === 'grant') {
        const belief_id = need(flags, 'belief-id');
        const viewer = need(flags, 'viewer');
        const actor = await callerId(sql, flags);
        const scope = opt(flags, 'scope');
        await grantBeliefRead(sql, {
          belief_memory_id: belief_id,
          viewer_agent_id: viewer,
          actor,
          ...(scope ? { scope } : {}),
        });
        if (wantJson) console.log(JSON.stringify({ granted: { belief_id, viewer } }));
        else console.log(`belief grant → ${belief_id} → viewer=${viewer}`);
        return;
      }
      if (sub_cmd === 'revoke') {
        const belief_id = need(flags, 'belief-id');
        const viewer = need(flags, 'viewer');
        const actor = await callerId(sql, flags);
        await revokeBeliefRead(sql, {
          belief_memory_id: belief_id,
          viewer_agent_id: viewer,
          actor,
        });
        if (wantJson) console.log(JSON.stringify({ revoked: { belief_id, viewer } }));
        else console.log(`belief revoke → ${belief_id} → viewer=${viewer}`);
        return;
      }
      if (sub_cmd === 'can-read') {
        const belief_id = need(flags, 'belief-id');
        const viewer = need(flags, 'viewer');
        const viewer_user = opt(flags, 'user');
        const res = await canReadBelief(sql, {
          belief_memory_id: belief_id,
          viewer_agent_id: viewer,
          ...(viewer_user ? { viewer_user_id: viewer_user } : {}),
        });
        if (wantJson) console.log(JSON.stringify(res));
        else console.log(`belief can-read → ${res.allowed ? 'ALLOW' : 'DENY'} (reason=${res.reason})`);
        if (!res.allowed) process.exit(1);
        return;
      }
      if (sub_cmd === 'declassify') {
        // If --to is empty, lower to fully public (empty ℛ) — leave the original as is and create a new lowered derived belief.
        const belief_id = need(flags, 'belief-id');
        const actor = await callerId(sql, flags);
        const toStr = opt(flags, 'to') ?? '';
        const to_resources = toStr.split(',').map((s) => s.trim()).filter(Boolean);
        const reason = opt(flags, 'reason');
        const { declassify } = await import('./disclosure.ts');
        const derivedId = await declassify(sql, { belief_memory_id: belief_id, to_resources, actor, ...(reason ? { reason } : {}) });
        if (wantJson) console.log(JSON.stringify({ derived_belief_id: derivedId }));
        else console.log(`belief declassify → derived ${derivedId} (ℛ=[${to_resources.join(',')}])`);
        return;
      }
      console.error(`error: unknown belief subcommand '${sub_cmd}' (grant|revoke|can-read|declassify)`);
      process.exit(2);
    }

    if (cmd === 'serve') {
      const { startServer } = await import('./server.ts');
      const portStr = opt(flags, 'port');
      const handle = await startServer({
        sql,
        ...(portStr ? { port: Number(portStr) } : {}),
        sealExtensions: true,
      });
      const port = handle.server.port;
      console.error(`sedeon serve → listening on ws://localhost:${port}/ws (health: http://localhost:${port}/health)`);

      const slackAppToken = process.env['SEDEON_SLACK_APP_TOKEN'];
      if (slackAppToken) {
        try {
          const { startSlackSocket } = await import('./slack-socket.ts');
          await startSlackSocket({ sql, appToken: slackAppToken });
          console.error('sedeon serve → Slack Socket Mode connected');
        } catch (err) {
          console.error('sedeon serve → Slack Socket Mode failed (server continues):',
            err instanceof Error ? err.message : err);
        }
      }

      // Wait on purpose so it never ends — if main returned, finally would close the DB connection the server uses.
      await new Promise(() => { });
      return;
    }

    if (cmd === 'slack') {
      const sub_cmd = positional[0];
      if (sub_cmd !== 'manifest') {
        console.error('error: slack subcommand required (manifest)');
        process.exit(2);
      }
      const socket = flags['socket'] === true;
      const url = opt(flags, 'url');
      if (!socket && !url) {
        console.error('error: slack manifest needs --socket or --url <request-url>');
        process.exit(2);
      }
      const manifest = buildSlackManifest({
        socketMode: socket, ...(url ? { requestUrl: url } : {}), ...(opt(flags, 'name') ? { appName: opt(flags, 'name')! } : {}),
      });
      console.log(JSON.stringify(manifest, null, 2));
      console.error(`# Paste the JSON above into https://api.slack.com/apps → Your App → App Manifest (${socket ? 'Socket Mode' : 'HTTP'}).`);
      return;
    }

    if (cmd === 'keys') {
      // Do not put the key's private material in any output.
      const sub_cmd = positional[0];
      if (!sub_cmd) {
        console.error('error: keys subcommand required (init|rotate|list|prune)');
        process.exit(2);
      }
      if (sub_cmd === 'rotate') {
        const org = positional[1] ?? need(flags, 'org');
        const kek = loadKek();
        if (!kek) { console.error('error: SEDEON_KEK not set (base64 32 bytes)'); process.exit(1); }
        const r = await rotateOrgKey(sql, org, kek);
        await audit(sql, { actor: await callerId(sql, flags), op: 'KEY_ROTATED', target_kind: 'org_key', target_id: r.kid, org_id: org, meta: { org_id: org } });
        if (wantJson) console.log(JSON.stringify({ kid: r.kid, created_at: r.created_at }));
        else console.log(`✓ rotated org '${org}' → new active key ${r.kid}`);
        return;
      }
      if (sub_cmd === 'list') {
        const org = positional[1] ?? need(flags, 'org');
        const rows = (await listOrgKeys(sql, org)).map(k => ({
          kid: k.kid, status: k.status, created_at: k.created_at, retiring_at: k.retiring_at, retired_at: k.retired_at,
        }));
        if (wantJson) console.log(JSON.stringify({ rows }));
        else {
          if (!rows.length) console.log(`(no keys for org '${org}')`);
          for (const k of rows) console.log(`${k.status.padEnd(9)} ${k.kid}  created=${k.created_at}`);
        }
        return;
      }
      if (sub_cmd === 'prune') {
        const graceHours = opt(flags, 'grace-hours');
        const graceMs = graceHours ? Number(graceHours) * 3600 * 1000 : undefined;
        const pruned = await pruneRetiredKeys(sql, graceMs);
        if (pruned > 0) await audit(sql, { actor: await callerId(sql, flags), op: 'KEY_PRUNED', target_kind: 'org_key', target_id: 'prune', meta: { pruned } });
        if (wantJson) console.log(JSON.stringify({ pruned }));
        else console.log(`✓ pruned ${pruned} retiring key(s) → retired`);
        return;
      }
      console.error(`error: unknown keys subcommand '${sub_cmd}' (init|rotate|list|prune)`);
      process.exit(2);
    }

    if (cmd === 'access-regressions') {
      const { detectAccessRegressions, summarize, observationStaleness, blindLines } = await import('./access-regression.ts');
      const sinceStr = opt(flags, 'since-hours');
      if (sinceStr !== undefined && !(Number(sinceStr) > 0)) { console.error(`error: --since-hours needs a positive number (got '${sinceStr}')`); process.exit(2); }
      const maxRows = intFlag(flags, 'max-rows');
      { const { registerExtensions } = await import('./extension-bootstrap.ts'); await registerExtensions(sql, 'access-regressions', { seal: true }); }
      const r = await detectAccessRegressions(sql, {
        ...(opt(flags, 'org') ? { org_id: opt(flags, 'org')! } : {}),
        ...(opt(flags, 'provider') ? { provider: opt(flags, 'provider')! } : {}),
        ...(sinceStr ? { since: now() - Number(sinceStr) * 3600_000 } : {}),
        ...(maxRows !== undefined ? { max_rows: maxRows } : {}),
      });
      if (wantJson) { console.log(JSON.stringify(r)); return; }
      const shown = flags['all'] === true ? r.regressions : r.regressions.filter(x => x.unattributed.length > 0);
      if (shown.length === 0) {
        console.log((r.blind.truncated ? 'no reductions (within the range compared — see the limit line below)' : 'no reductions')
          + (flags['all'] === true ? '' : ' (unattributed only — --all shows everything)'));
      }
      for (const x of shown) {
        console.log(summarize(x));
        if (x.attributed.length > 0) console.log(`    explained: ${x.attributed.map(a => `${a.subject}←${a.op} by ${a.actor}`).join(' · ')}`);
        if (x.unattributed.length > 0) console.log(`    how to fix: ${x.remedy}`);
        if (x.sample_memory_ids.length > 0) console.log(`    affected memories, for example: ${x.sample_memory_ids.join(', ')}`);
      }
      const explained = r.regressions.length - shown.length;
      if (shown.length > 0 && explained > 0) console.log(`(${explained} explained reduction(s) hidden — --all shows everything)`);
      const bl = blindLines(r.blind);
      console.log('\n' + bl[0]);
      for (const l of bl.slice(1)) console.log(l);
      const stale = await observationStaleness(sql, opt(flags, 'org') ? { org_id: opt(flags, 'org')! } : {});
      if (stale.length > 0) {
        const oldest = stale[0]!;
        console.log(`oldest observation: ${oldest.resource_id} — ${Math.round(oldest.age_ms / 3600_000)}h ago`
          + ' (observations refresh only when someone reads — the older one is, the later a reduction is seen)');
      }
      return;
    }

    if (cmd === 'wake') {
      const { listWakeIntentsWindow, wakeListNote, WAKE_LIST_MAX_LIMIT, claimWakeIntents, deferWakeIntents, describeWakeIntents, wakeStats, DEFAULT_WAKE_LEASE_MS } = await import('./wake-intents.ts');
      type WakeListState = import('./wake-intents.ts').WakeListState;
      const sub = positional[0];
      const org = opt(flags, 'org');
      const agent = opt(flags, 'agent');
      if (sub === 'list') {
        const state = opt(flags, 'state');
        const limit = intFlag(flags, 'limit');
        const cursor = opt(flags, 'cursor');
        let page: Awaited<ReturnType<typeof listWakeIntentsWindow>>;
        try {
          page = await listWakeIntentsWindow(sql, {
            ...(org ? { org_id: org } : {}), ...(agent ? { agent_id: agent } : {}),
            ...(state ? { state: state as WakeListState } : {}),
            ...(limit !== undefined ? { limit } : {}), ...(cursor ? { cursor } : {}),
          });
        } catch (e) { rethrowUnlessUsage(e, /^unknown state|cursor is not a cursor/); }
        const note = wakeListNote(page);
        if (wantJson) { console.log(JSON.stringify({ note, rows: page.rows, window: page.window, next_cursor: page.next_cursor, state: page.state })); return; }
        console.log(note);
        const applied = limitAppliedNote(limit, page.window, WAKE_LIST_MAX_LIMIT);
        if (applied) console.log(applied);
        for (const r of page.rows) console.log(`${r.id}  ${r.state.padEnd(8)} ${r.org_id}  ${r.agent_id}  ${r.reason}  ${r.source_kind}:${r.source_id}`);
        if (page.rows.length === 0) console.log('(none)');
        if (page.next_cursor) console.log(`  next page: --cursor ${page.next_cursor}`);
        return;
      }
      if (sub === 'claim') {
        const leaseSec = opt(flags, 'lease-sec');
        const agents = (opt(flags, 'agents') ?? '').split(',').map(x => x.trim()).filter(Boolean);
        const claim = await claimWakeIntents(sql, {
          executor: need(flags, 'executor'), ...(org ? { org_id: org } : {}), ...(agent ? { agent_id: agent } : {}),
          ...(agents.length > 0 ? { agent_ids: agents } : {}),
          lease_ms: leaseSec ? Number(leaseSec) * 1000 : DEFAULT_WAKE_LEASE_MS,
        });
        const brief = claim ? await describeWakeIntents(sql, claim.intents) : [];
        if (wantJson) { console.log(JSON.stringify(claim ? { ...claim, brief } : null)); return; }
        if (!claim) { console.log('(no intents to claim)'); return; }
        console.log(`claimed: ${claim.agent_id} (${claim.org_id}) · lease → ${new Date(claim.lease_until).toISOString()}`);
        for (const l of brief) console.log(`  ${l}`);
        return;
      }
      if (sub === 'defer') {
        if (!org || !agent) { console.error('error: --org <id> --agent <id> required'); process.exit(2); }
        const note = opt(flags, 'note');
        const r = await deferWakeIntents(sql, { org_id: org, agent_id: agent, executor: need(flags, 'executor'), ...(note ? { note } : {}) });
        if (wantJson) { console.log(JSON.stringify(r)); return; }
        console.log(`deferred: ${agent} · ${r.deferred} pending intent(s) (${r.newly_deferred} deferred for the first time) · notified ${r.notified.length ? r.notified.join(', ') : 'nobody'}`);
        return;
      }
      if (sub === 'stats') {
        if (!org) { console.error('error: --org <id> required'); process.exit(2); }
        console.log(JSON.stringify(await wakeStats(sql, { org_id: org }), null, wantJson ? 0 : 2));
        return;
      }
      console.error(`usage: ${cliCommand('wake list|claim|defer|stats')}`);
      process.exit(2);
    }

    if (cmd === 'suspension-review') {
      const { suspensionReviewWindow } = await import('./agent-suspension.ts');
      const org = await commandOrg(sql, flags);
      const limit = intFlag(flags, 'limit');
      const r = await suspensionReviewWindow(sql, { org_id: org, operator: true, ...(limit !== undefined ? { requests_limit: limit } : {}) });
      if (wantJson) { console.log(JSON.stringify(r)); return; }
      const sc = r.signals_scope;
      console.log(`① System signals (Risk Engine observations, last ${Math.round(sc.window_ms / 3600_000)}h · ${sc.min_level} and above) — ${r.signals.length}`
        + ` (${sc.below_threshold} of ${sc.observed} observed residents are below the threshold and not listed)`);
      for (const s2 of r.signals) console.log(`  [${s2.level}] ${s2.agent_id}  score=${s2.score.toFixed(2)} denied ${s2.denied}`);
      if (r.signals.length === 0) console.log('  (none)');
      // The count is the total for the same condition — not counted from the length of the truncated list.
      const rw = r.requests_window;
      console.log(`\n② Raised review requests (pending) — ${rw.total ?? r.requests.length}`);
      if (rw.more) console.log(`  ${windowNote(rw, 'pending requests', 'raise --limit')}`);
      for (const q of r.requests) {
        console.log(`  ${q.agent_id}  ← ${q.requested_by}: ${q.reason}`);
        if (q.evidence.length > 0) console.log(`      evidence: ${q.evidence.map(e => `${e.kind}${e.ref ? ' ' + e.ref : ''}`).join(' · ')}`);
      }
      if (r.requests.length === 0) console.log('  (none)');
      const partial = r.suspended.filter(a => a.kind === 'partial').length;
      console.log(`\n③ Suspended and partially isolated residents — ${r.suspended.length} (suspended ${r.suspended.length - partial} · partially isolated ${partial})`);
      for (const a of r.suspended) {
        const age = a.suspended_at ? `${Math.round((now() - a.suspended_at) / 3600_000)}h ago` : 'time unknown';
        const kindTag = a.kind === 'partial' ? `  [partial — masked ${a.mask.join(',')}]` : '';
        console.log(`  ${a.agent_id}${kindTag}  (${a.suspended_by ?? 'not recorded'}, ${age})`);
        console.log(`      reason: ${a.reason ?? '(none — this suspension happened outside these surfaces)'}`);
      }
      if (r.suspended.length === 0) console.log('  (none)');
      console.log('\nNeither a signal nor a request suspends anything by itself — agent:suspend decides.');
      return;
    }

    if (cmd === 'declassify-requests') {
      const { listDeclassifyRequestsPage, declassifyListView, declassifyListNote, queueHealth, DECLASSIFY_CAPS, DECLASSIFY_LIST_MAX_LIMIT } = await import('./declassify-queue.ts');
      const org = opt(flags, 'org');
      const view = declassifyListView({ can_decide: false, state: opt(flags, 'state') ?? null });
      if ('error' in view) { console.error(`error: --state: ${view.error}`); process.exit(2); }
      const limit = intFlag(flags, 'limit');
      const cursor = opt(flags, 'cursor');
      let page: Awaited<ReturnType<typeof listDeclassifyRequestsPage>>;
      try {
        page = await listDeclassifyRequestsPage(sql, {
          ...(org ? { org_id: org } : {}), ...(view.state ? { state: view.state } : {}), order: view.order,
          ...(limit !== undefined ? { limit } : {}), ...(cursor ? { cursor } : {}),
        });
      } catch (e) { rethrowUnlessUsage(e, /invalid cursor/); }
      const rows = page.rows;
      const state = view.state;
      const note = declassifyListNote(page, view.state);
      const health = org ? await queueHealth(sql, { org_id: org }) : null;
      if (wantJson) {
        console.log(JSON.stringify({ note, window: page.window, rows, next_cursor: page.next_cursor, total_matching: page.total_matching, health }));
        return;
      }
      console.log(note);
      const applied = limitAppliedNote(limit, page.window, DECLASSIFY_LIST_MAX_LIMIT);
      if (applied) console.log(applied);
      if (rows.length === 0) console.log('no requests' + (state ? ` (state=${state})` : ''));
      for (const r of rows) {
        const age = Math.round((now() - r.created_at) / 60_000);
        console.log(`${r.state === 'pending' ? '⏳' : r.state === 'approved' ? '✓' : r.state === 'rejected' ? '✗' : '–'} ${r.id}  ${r.state}  (${age}m ago)`);
        console.log(`    belief ${r.belief_memory_id} → ℛ(m) ${r.to_resources.length ? r.to_resources.join(', ') : '[] (fully public)'}`);
        console.log(`    requested by ${r.requested_by}: ${r.reason}`);
        if (r.reject_reason) console.log(`    rejected (${r.decided_by}): ${r.reject_reason}`);
        if (r.derived_belief_id) console.log(`    approved (${r.decided_by}) → derived ${r.derived_belief_id}`);
      }
      if (page.next_cursor) console.log(`  next page: --cursor ${page.next_cursor}`);
      if (health) {
        console.log(`\npending ${health.pending}`
          + (health.oldest_age_ms !== null ? ` · oldest ${Math.round(health.oldest_age_ms / 60_000)}m` : ''));
        if (health.serviceability.unserviceable) {
          console.log(`No cap holder has been seen — no resident in this org has presented one of ${DECLASSIFY_CAPS.join(' / ')}.`
            + '\n  (This is an observation, so a lower bound: a holder who has the token but never called is not visible. Still better than a silent zero.)');
        } else {
          console.log(`cap holders (seen): ${health.serviceability.seen_agents.join(', ')}`);
        }
        if (health.unserviceable_pending > 0) {
          const more = health.unserviceable_pending - health.unserviceable_ids.length;
          console.log(`${health.unserviceable_pending} request(s) that no resident can handle`
            + ` — residents may hold the cap, but none can see the source (${health.unserviceable_ids.join(', ')}${more > 0 ? ` … +${more} more — listed by --state pending` : ''})`
            + '\n  The fix is not in sedeon but in the source\'s permissions: give the deciding resident access to that resource, or give the cap to a resident that can see it.');
        }
      }
      return;
    }

    if (cmd === 'read-log') {
      const { resourcesReadBy, readLogEnabled } = await import('./resource-reads.ts');
      if (!readLogEnabled()) console.error('warning: SEDEON_READ_LOG=off — recording is paused (only past records are shown)');
      const agent = opt(flags, 'agent');
      const org = opt(flags, 'org');
      const sinceH = opt(flags, 'since-hours');
      const via = opt(flags, 'via') as 'content' | 'memory' | undefined;
      if (via && via !== 'content' && via !== 'memory') { console.error("error: --via must be content|memory"); process.exitCode = 1; return; }
      const agents = agent ? [agent] : (await sql<Array<{ agent_id: string }>>`
        SELECT DISTINCT agent_id FROM resource_reads
         WHERE (${org ?? null}::text IS NULL OR org_id = ${org ?? null}) ORDER BY agent_id`).map(r => r.agent_id);
      if (agents.length === 0) { console.log('no records' + (org ? ` (org=${org})` : '')); return; }
      const out: Array<{ agent_id: string; resources: Array<{ resource_id: string; via: string; count: number; last_read_at: number }> }> = [];
      for (const a of agents) {
        const rows = await resourcesReadBy(sql, {
          agent_id: a, ...(org ? { org_id: org } : {}),
          ...(sinceH ? { since: now() - Number(sinceH) * 3600_000 } : {}), ...(via ? { via } : {}),
        });
        const by = new Map<string, { resource_id: string; via: string; count: number; last_read_at: number }>();
        for (const r of rows) {
          const k = `${r.resource_id}|${r.via}`;
          const cur = by.get(k);
          if (cur) { cur.count++; cur.last_read_at = Math.max(cur.last_read_at, r.read_at); }
          else by.set(k, { resource_id: r.resource_id, via: r.via, count: 1, last_read_at: r.read_at });
        }
        out.push({ agent_id: a, resources: [...by.values()].sort((x, y) => y.last_read_at - x.last_read_at) });
      }
      if (wantJson) { console.log(JSON.stringify(out)); return; }
      for (const o of out) {
        console.log(`\n${o.agent_id}  — upper bound: ${new Set(o.resources.map(r => r.resource_id)).size} resource(s)`);
        for (const r of o.resources) {
          const age = Math.round((now() - r.last_read_at) / 60_000);
          console.log(`  ${r.via === 'content' ? 'content' : 'derived'}  ${r.resource_id}  ×${r.count}  (${age}m ago)`);
        }
      }
      console.log('\nThis is the upper bound of what could be read, not "what it was made from".'
        + ' Only the agent knows the cause. Evidence is stronger for content than for derived (memory) reads.'
        + '\nReads through tools outside sedeon are not captured — the bound covers only what went through sedeon.');
      return;
    }

    if (cmd === 'credential') {
      // A plaintext secret is not taken via argv (it shows in ps and stays in shell history) — take it only from a file or stdin, print the value nowhere, and leave only a fingerprint.
      const sub_cmd = positional[0];
      if (!sub_cmd) {
        console.error('error: credential subcommand required (put|list|revoke)');
        process.exit(2);
      }
      const cred = await import('./agent-credentials.ts');
      if (sub_cmd === 'put') {
        const kek = loadKek();
        if (!kek) { console.error('error: SEDEON_KEK not set (openssl rand -base64 32)'); process.exit(1); }
        const org = await commandOrg(sql, flags);
        const adapter = need(flags, 'adapter');
        const kind = need(flags, 'kind') as 'sa_key' | 'oauth_refresh' | 'raw_token';
        if (!['sa_key', 'oauth_refresh', 'raw_token'].includes(kind)) {
          console.error(`error: --kind must be sa_key|oauth_refresh|raw_token (got '${kind}')`); process.exit(2);
        }
        const file = opt(flags, 'file');
        if (!file && process.stdin.isTTY) {
          console.error('error: give --file <path> or pipe the secret on stdin (argv is not accepted — it would show in ps)');
          process.exit(2);
        }
        const secret = file
          ? readFileSync(file, 'utf8').trim()
          : (await Bun.stdin.text()).trim();
        if (!secret) { console.error('error: the secret is empty (--file <path> or stdin)'); process.exit(2); }
        const daysStr = opt(flags, 'expires-days');
        if (!daysStr) { console.error('error: --expires-days required — a credential without an expiry cannot be stored'); process.exit(2); }
        const r = await cred.putCredential(sql, {
          org_id: org, ...(opt(flags, 'agent') ? { agent_id: opt(flags, 'agent')! } : {}),
          adapter, kind, secret, expires_at: now() + Number(daysStr) * 86_400_000,
          actor: await callerId(sql, flags), ...(opt(flags, 'reason') ? { reason: opt(flags, 'reason')! } : {}),
        }, kek);
        if (wantJson) console.log(JSON.stringify(r));
        else console.log(`✓ ${r.rotated_from ? 'rotated' : 'stored'} ${adapter} ${kind} for org='${org}'`
          + `${opt(flags, 'agent') ? ` agent='${opt(flags, 'agent')}'` : ' (tenant observer)'}`
          + `  id=${r.id} fingerprint=${r.fingerprint} expires=${new Date(r.expires_at).toISOString().slice(0, 10)}`
          + `${r.rotated_from ? `  (previous ${r.rotated_from} revoked)` : ''}`);
        if (file) console.error(`# The plaintext is still in ${file} — delete it now that it is stored.`);
        return;
      }
      if (sub_cmd === 'list') {
        const rows = await cred.listCredentials(sql, {
          ...(opt(flags, 'org') ? { org_id: opt(flags, 'org')! } : {}),
          ...(opt(flags, 'agent') ? { agent_id: opt(flags, 'agent')! } : {}),
          ...(opt(flags, 'adapter') ? { adapter: opt(flags, 'adapter')! } : {}),
          include_revoked: flags['all'] === true,
        });
        if (wantJson) console.log(JSON.stringify({ rows }));
        else {
          if (!rows.length) console.log('(no credentials)');
          for (const r of rows) {
            console.log(`${r.status.padEnd(8)} ${(r.expired ? 'EXPIRED' : '       ')} ${r.id}  ${r.org_id}`
              + `  ${r.agent_id ?? '(tenant)'}  ${r.adapter}/${r.kind}  fp=${r.fingerprint ?? '-'}`
              + `  expires=${new Date(r.expires_at).toISOString().slice(0, 10)}`
              + `  last_used=${r.last_used_at ? new Date(r.last_used_at).toISOString().slice(0, 16) : 'never'}`);
          }
        }
        return;
      }
      if (sub_cmd === 'revoke') {
        const id = positional[1] ?? need(flags, 'id');
        const n = await cred.revokeCredential(sql, { id }, {
          actor: await callerId(sql, flags), ...(opt(flags, 'reason') ? { reason: opt(flags, 'reason')! } : {}),
        });
        if (wantJson) console.log(JSON.stringify({ revoked: n }));
        else console.log(n > 0 ? `✓ revoked ${id}` : `(not found or already revoked: ${id})`);
        return;
      }
      console.error(`error: unknown credential subcommand '${sub_cmd}' (put|list|revoke)`);
      process.exit(2);
    }

    if (cmd === 'token') {
      const sub_cmd = positional[0];
      if (!sub_cmd) {
        console.error('error: token subcommand required (issue|verify|revoke)');
        process.exit(2);
      }
      if (sub_cmd === 'issue') {
        const sub = need(flags, 'sub');
        const capsStr = need(flags, 'caps');
        const caps = capsStr.split(',').map(s => s.trim()).filter(Boolean);
        const ttlStr = opt(flags, 'ttl');
        const issStr = opt(flags, 'iss');
        // Omitting --aud means both rest and mcp — kept wide so as not to break the guided flow 'launch MCP with token issue'.
        const audStr = opt(flags, 'aud') ?? 'rest,mcp';
        const aud = audStr.split(',').map(s => s.trim()).filter(Boolean);
        if (aud.length === 0 || aud.some(a => a !== 'rest' && a !== 'mcp')) {
          console.error(`error: --aud must be rest, mcp or rest,mcp (got '${audStr}')`);
          process.exit(2);
        }
        let orgStr = opt(flags, 'org');
        if (orgStr) {
          // The same check as POST /api/tokens — the server trusts the organization claim as issued.
          const { isOrgMember } = await import('./perms.ts');
          if (!(await isOrgMember(sql, sub, orgStr))) {
            console.error(`error: '${sub}' is not a member of org '${orgStr}' — no token is issued for an organization its subject is not in. Add it first: ${cliCommand(`org member add ${orgStr} ${sub}`)}`);
            process.exit(2);
          }
        } else {
          const { homeOrgOf } = await import('./perms.ts');
          orgStr = (await homeOrgOf(sql, sub)) ?? undefined;
          const { orgClaimRequired } = await import('./token-policy.ts');
          if (!orgStr && orgClaimRequired()) {
            console.error(`error: '${sub}' belongs to no single organization, and a token must name one — the server and the MCP server refuse tokens that name none. Pass --org <id> (the organization it works in), or set SEDEON_REQUIRE_ORG_CLAIM=off for operator diagnostics.`);
            process.exit(2);
          }
        }
        const { privateKey, publicKey } = await loadKeysFromEnv();
        // The operator's identity is only the fact of holding the signing key — so the actor is system:operator, and which key is left as a fingerprint.
        const result = await issueToken(sql, {
          sub, caps,
          ...(ttlStr ? { ttl_sec: Number(ttlStr) } : {}),
          ...(issStr ? { iss: issStr } : {}),
          ...(orgStr ? { org: orgStr } : {}),
          privateKey,
          actor: 'system:operator', issuer_kind: 'operator', key_fp: await keyFingerprint(publicKey),
          aud: aud as Array<'rest' | 'mcp'>,
        });
        if (result.clamped_from) console.error(`warning: --ttl ${result.clamped_from}s exceeds the maximum token lifetime — issued with exp=${result.exp} instead`);
        if (wantJson) {
          console.log(JSON.stringify(result));
        } else {
          console.log(result.token);     // stdout — can be passed to the next command via pipe
          console.error(`# jti=${result.jti}  exp=${result.exp}`);
        }
        return;
      }
      if (sub_cmd === 'verify') {
        const token = positional[1];
        if (!token) { console.error('error: token required (positional)'); process.exit(2); }
        const { publicKey } = await loadKeysFromEnv();
        const result = await verifyToken(sql, token, { publicKey, keyResolver: orgKeyResolver(sql) });
        if (wantJson) {
          console.log(JSON.stringify(result));
        } else if (result.ok) {
          console.log(`token OK  sub=${result.claims.sub}  caps=${result.claims.caps.join(',')}  jti=${result.claims.jti}`);
        } else {
          console.log(`token FAIL  reason=${result.reason}${result.detail ? ` (${result.detail})` : ''}`);
          process.exit(1);
        }
        return;
      }
      if (sub_cmd === 'revoke') {
        const actor = await callerId(sql, flags);
        // Revocation must be left in the persistent table so it applies to other processes too — --sub raises the principal's cutoff so it also covers tokens that were never recorded.
        const subject = typeof flags['sub'] === 'string' ? flags['sub'] : '';
        if (subject) {
          const reason = typeof flags['reason'] === 'string' ? flags['reason'] : undefined;
          const notBefore = await cutOffSubjectTokens(sql, { sub: subject, actor, ...(reason ? { reason } : {}) });
          if (wantJson) console.log(JSON.stringify({ cut_off: subject, not_before: notBefore }));
          else console.log(`tokens of ${subject} issued before ${new Date(notBefore).toISOString()} are revoked`);
          return;
        }
        const jti = need(flags, 'jti');
        const r = await revokeWithAudit(sql, jti, actor);
        if (!r.found) console.error(`warning: no issuance record for ${jti} — recorded as revoked anyway`);
        if (wantJson) console.log(JSON.stringify({ revoked: jti }));
        else console.log(`token revoked: ${jti}`);
        return;
      }
      console.error(`error: unknown token subcommand '${sub_cmd}' (issue|verify|revoke)`);
      process.exit(2);
    }

    if (cmd === 'isolation') {
      const sub_cmd = positional[0];
      if (sub_cmd === 'emergency') {
        const agentId = positional[1];
        if (!agentId) { console.error('error: agent id required (positional)'); process.exit(2); }
        const decision = need(flags, 'decision');
        if (decision !== 'keep' && decision !== 'release' && decision !== 'transfer') {
          console.error(`error: --decision must be keep, release or transfer (got '${decision}')`);
          process.exit(2);
        }
        const reason = need(flags, 'reason');
        const to = opt(flags, 'to');
        const orgStr = opt(flags, 'org');
        // Root credential — only whoever holds the signing key opens this door (a member token or admin capability cannot). Without a key, loadKeysFromEnv stops.
        const { publicKey } = await loadKeysFromEnv();
        const { emergencyDecision } = await import('./member-isolation.ts');
        const r = await emergencyDecision(sql, {
          agent_id: agentId, decision, reason, key_fp: await keyFingerprint(publicKey),
          ...(to ? { to } : {}), ...(orgStr ? { org_id: orgStr } : {}),
        });
        console.error('★ owner emergency decision recorded — not an independent decision; announced to the whole organization and marked for post-incident review');
        if (wantJson) console.log(JSON.stringify(r));
        else console.log(`isolation ${r.isolation.id}: ${decision} (state=${r.isolation.state}; emergency decisions in this organization so far: ${r.org_emergency_count})`);
        return;
      }
      if (sub_cmd === 'list') {
        const orgStr = need(flags, 'org');
        const st = opt(flags, 'state');
        if (st !== undefined && st !== 'active' && st !== 'released') { console.error('error: --state must be active or released'); process.exit(2); }
        const { listIsolationsWindow, isolationListNote, ISOLATION_LIST_MAX_LIMIT } = await import('./member-isolation.ts');
        const limit = intFlag(flags, 'limit');
        const cursor = opt(flags, 'cursor');
        let page: Awaited<ReturnType<typeof listIsolationsWindow>>;
        try {
          page = await listIsolationsWindow(sql, { org_id: orgStr, ...(st ? { state: st } : {}), ...(limit !== undefined ? { limit } : {}), ...(cursor ? { cursor } : {}) });
        } catch (e) { rethrowUnlessUsage(e, /cursor is not a cursor/); }
        const note = isolationListNote(page.window, st, page.next_cursor);
        if (wantJson) { console.log(JSON.stringify({ note, rows: page.rows, window: page.window, next_cursor: page.next_cursor })); return; }
        console.log(note);
        const applied = limitAppliedNote(limit, page.window, ISOLATION_LIST_MAX_LIMIT);
        if (applied) console.log(applied);
        const rows = page.rows;
        for (const r of rows) {
          console.log(`${r.id}  ${r.agent_id}  [${r.state}]  masked=${r.mask.join(',')}  since=${new Date(r.created_at).toISOString()}  last_review=${new Date(r.last_reviewed_at).toISOString()}`
            + `${r.escalated_at ? '  ESCALATED' : ''}${r.pending_release ? `  release waiting for confirmation (by ${r.pending_release.requested_by})` : ''}`);
        }
        if (rows.length === 0) console.log('(no member isolations)');
        if (page.next_cursor) console.log(`  next page: --cursor ${page.next_cursor}`);
        return;
      }
      if (sub_cmd === 'check') {
        const orgStr = need(flags, 'org');
        const { containmentCheck } = await import('./containment-check.ts');
        const { orgReadiness } = await import('./org-readiness.ts');
        const r = await containmentCheck(sql, { org_id: orgStr });
        const rd = await orgReadiness(sql, orgStr);
        if (wantJson) { console.log(JSON.stringify({ ...r, readiness: rd })); return; }
        const holders = (xs: typeof r.holders.suspend): string => xs.length
          ? xs.map(h => `${h.agent_id}${h.human_owner ? '(owner)' : ''}${h.status === 'suspended' ? '[suspended]' : ''}${h.kind !== 'human' && h.live_tokens === 0 ? '[no token]' : ''}`).join(', ')
          : '(none)';
        console.log(`containment check · ${orgStr} · ${new Date(r.at).toISOString()}`);
        console.log(`  human owners : ${r.human_owners.length ? r.human_owners.join(', ') : '(none)'}`);
        console.log(`  agent:suspend: ${holders(r.holders.suspend)}`);
        console.log(`  agent:resume : ${holders(r.holders.resume)}`);
        console.log(`  owner emergency decisions: ${r.emergency.decisions}${r.emergency.pending_review.length ? ` (waiting for post-incident review: ${r.emergency.pending_review.length})` : ''}`);
        if (r.findings.length === 0) console.log('  findings: none');
        for (const f of r.findings) console.log(`  [${f.level}] ${f.code} — ${f.message}${f.agents ? ` (${f.agents.join(', ')})` : ''}`);
        console.log(`  readiness (urgent recipients · convening · human channels): ${rd.findings.length ? '' : 'no findings'}`);
        for (const f of rd.findings) console.log(`  [${f.level}] ${f.code} — ${f.message}${f.refs ? ` (${f.refs.join(', ')})` : ''}`);
        return;
      }
      console.error('error: isolation subcommand required (emergency|list|check)');
      process.exit(2);
    }

    if (cmd === 'send') {
      const caller = await resolveCaller(sql, flags);
      const from = caller.sub;
      const to = need(flags, 'to');
      const act = need(flags, 'act') as SpeechAct;
      const scope = need(flags, 'scope');
      const subject = opt(flags, 'subject');
      const body = opt(flags, 'body');
      const replyTo = opt(flags, 'reply-to');
      const defaultAtStr = opt(flags, 'default-action-at');
      const payload = body ? { body } : undefined;
      const tokenFromCli = opt(flags, 'token');
      const token = tokenFromCli ?? loadTokenFromEnv();
      const tokenOpts: { capability_token?: string; verify_public_key?: import('jose').CryptoKey | Uint8Array } = {};
      if (token) {
        const { publicKey } = await loadKeysFromEnv();
        tokenOpts.capability_token = token;
        tokenOpts.verify_public_key = publicKey;
      }
      const id = await sendMessage(sql, {
        from_agent: from, to_agent: to, speech_act: act,
        // The token's organization, as POST /api/messages takes it — every recipient must be a member of it.
        ...(caller.org ? { org_id: caller.org } : {}),
        ...(subject ? { subject } : {}),
        ...(payload ? { payload } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(defaultAtStr ? { default_action_at: Number(defaultAtStr) } : {}),
        ...tokenOpts,
        scope,
      });
      if (wantJson) console.log(JSON.stringify({ id }));
      else console.log(`send → ${id}`);
      return;
    }

    if (cmd === 'inbox') {
      const agent_id = need(flags, 'agent');
      const requested = intFlag(flags, 'limit');
      const since = msFlag(flags, 'since');
      const orderFlag = opt(flags, 'order');
      if (orderFlag !== undefined && orderFlag !== 'oldest' && orderFlag !== 'newest') {
        console.error(`error: --order must be oldest or newest (got '${orderFlag}')`); process.exit(2);
      }
      const order = orderFlag as InboxOrder | undefined;
      const limit = Math.min(requested ?? INBOX_DEFAULT_LIMIT, INBOX_MAX_LIMIT);
      const auditActor = opt(flags, 'audit-actor');
      const r = await inboxWindow(sql, {
        agent_id, limit,
        ...(since !== undefined ? { since } : {}),
        ...(order ? { order } : {}),
        ...(auditActor ? { audit_actor: auditActor } : {}),
      });
      const note = inboxNote(r.window, r.newest_omitted_ts, 'cli');
      // --json is the row array as is (compatible) · to get the window too, use --json-envelope.
      if (flags['json-envelope'] === true) {
        console.log(JSON.stringify({ note, rows: r.rows, window: r.window, newest_omitted_ts: r.newest_omitted_ts }, null, 2));
        return;
      }
      if (wantJson) { console.log(JSON.stringify(r.rows, null, 2)); return; }
      console.log(`inbox(${agent_id}) — ${note}`);
      const applied = limitAppliedNote(requested, r.window, INBOX_MAX_LIMIT);
      if (applied) console.log(applied);
      for (const m of r.rows) {
        const tsStr = new Date(Number(m.ts)).toISOString();
        console.log(`  ${m.id}  [${tsStr}]  ${m.from_agent} → ${m.to_agent}  ${m.speech_act}` +
                    (m.subject ? `  "${m.subject}"` : '') + (inboxRole(m, agent_id) === 'cc' ? '  (cc)' : ''));
      }
      return;
    }

    if (cmd === 'ack') {
      const message_id = positional[0];
      if (!message_id) { console.error('error: message_id required (positional)'); process.exit(2); }
      const actor = await callerId(sql, flags);
      await ackMessage(sql, { message_id, actor });
      if (wantJson) console.log(JSON.stringify({ acked: message_id }));
      else console.log(`ack → ${message_id}`);
      return;
    }

    if (cmd === 'audit') {
      const requested = intFlag(flags, 'limit');
      const since = msFlag(flags, 'since');
      const until = msFlag(flags, 'until');
      let w: Awaited<ReturnType<typeof queryAuditWindow>>;
      try {
        w = await queryAuditWindow(sql, {
          ...(opt(flags, 'actor') ? { actor: opt(flags, 'actor')! } : {}),
          ...(opt(flags, 'target') ? { target_id: opt(flags, 'target')! } : {}),
          ...(opt(flags, 'target-kind') ? { target_kind: opt(flags, 'target-kind') as AuditTargetKind } : {}),
          ...(opt(flags, 'op') ? { op: opt(flags, 'op') as AuditOp } : {}),
          ...(since !== undefined ? { since } : {}),
          ...(until !== undefined ? { until } : {}),
          order: flags['asc'] !== undefined ? 'asc' : 'desc',
          ...(opt(flags, 'cursor') ? { cursor: opt(flags, 'cursor')! } : {}),
          limit: requested ?? 100,
          ...(opt(flags, 'org') ? { org_id: opt(flags, 'org')! } : {}),
        });
      } catch (e) { rethrowUnlessUsage(e, /^audit: cursor/); }
      const rows = w.rows;
      if (wantJson) {
        console.log(JSON.stringify(auditResponse(w), null, 2));
      } else {
        console.log(auditNote(w));
        const applied = limitAppliedNote(requested, w.window, AUDIT_MAX_LIMIT);
        if (applied) console.log(applied);
        for (const r of rows) {
          const tsStr = new Date(Number(r.ts)).toISOString();
          console.log(`  ${tsStr}  ${r.actor.padEnd(20)}  ${r.op.padEnd(10)}  ${r.target_kind}:${r.target_id}` +
                      (r.reason ? `  reason=${r.reason}` : ''));
        }
        if (w.next_cursor) console.log(`  next page: --cursor ${w.next_cursor}`);
      }
      return;
    }

    if (cmd === 'brief') {
      registerDefaultHandlers();
      const payload: { user_id: string; agent_id: string; since?: number } = {
        user_id: need(flags, 'user'),
        agent_id: need(flags, 'agent'),
      };
      const since = msFlag(flags, 'since');
      if (since !== undefined) payload.since = since;
      const r = await enqueueJob(sql, 'generate_briefing', payload, 'manual');
      if (flags['enqueue-only'] === true) {
        console.log(wantJson ? JSON.stringify({ enqueued: r.created, id: r.id, run: null })
          : r.created ? `brief → enqueued ${r.id} (worker not run)` : `brief → already pending/running for (user, agent, since) (${r.id})`);
        return;
      }
      const run = await runJobById(sql, r.id);
      console.log(wantJson ? JSON.stringify({ enqueued: r.created, id: r.id, run }) : `brief → ${jobRunLine(r.id, run)}`);
      return;
    }

    if (cmd === 'forget') {
      const id = positional[0];
      if (!id) { console.error('error: memory_id required'); process.exit(2); }
      const ok = await forget(sql, id);
      console.log(wantJson ? JSON.stringify({ ok }) : (ok ? `forgot ${id}` : `not found or already forgotten`));
      return;
    }

    if (cmd === 'migrate') {
      const root = (flags['root'] as string | undefined) ?? join(DEFAULT_DIR, 'files');
      const strategyRaw = (flags['session-strategy'] as string | undefined) ?? 'day';
      if (strategyRaw !== 'day' && strategyRaw !== 'gap' && strategyRaw !== 'single') {
        console.error(`error: --session-strategy must be one of: day, gap, single`);
        process.exit(2);
      }
      const res = await migrateFilesToSqlite(sql, {
        root,
        user_filter: opt(flags, 'user'),
        agent_filter: opt(flags, 'agent'),
        session_strategy: strategyRaw as SessionStrategy,
        gap_minutes: opt(flags, 'gap-minutes') ? Number(opt(flags, 'gap-minutes')) : undefined,
        dry_run: flags['dry-run'] === true,
      });
      if (wantJson) { console.log(JSON.stringify(res, null, 2)); return; }
      const dryTag = flags['dry-run'] ? ' (DRY RUN — no writes)' : '';
      console.log(`migrate from ${root}${dryTag}`);
      console.log(`  files scanned:     ${res.files_scanned}`);
      console.log(`  lines parsed:      ${res.lines_parsed}`);
      console.log(`  parse errors:      ${res.parse_errors}`);
      console.log(`  events inserted:   ${res.events_inserted}`);
      console.log(`  events skipped (dup): ${res.events_skipped_dup}`);
      console.log(`  sessions synthesized: ${res.sessions_created} (strategy: ${strategyRaw})`);
      if (res.per_file.length > 0 && res.per_file.length <= 20) {
        console.log(`  per file:`);
        for (const f of res.per_file) {
          console.log(`    ${f.user_id}/${f.agent_id}.md: ${f.inserted} ins, ${f.skipped} skip, ${f.errors} err`);
        }
      } else if (res.per_file.length > 20) {
        console.log(`  per file: ${res.per_file.length} files — not listed here (more than 20); --json prints every file`);
      }
      return;
    }

    if (cmd === 'embed-backfill') {
      const embedder = makeEmbedder();
      const res = await embedBackfill(sql, {
        embedder,
        user_id: opt(flags, 'user'),
        batch_size: opt(flags, 'batch-size') ? Number(opt(flags, 'batch-size')) : undefined,
      });
      console.log(wantJson ? JSON.stringify(res) :
        `embed-backfill (${embedder.kind}, dim=${embedder.dim}): scanned ${res.scanned}, embedded ${res.embedded}, errors ${res.errors}`);
      return;
    }

    if (cmd === 'plan-embed') {
      const embedder = makeEmbedder();
      const { embedPlanningCases } = await import('./planning-cases.ts');
      const res = await embedPlanningCases(sql, embedder, {
        ...(opt(flags, 'org') ? { org_id: opt(flags, 'org') } : {}),
        ...(opt(flags, 'batch-size') ? { batch_size: Number(opt(flags, 'batch-size')) } : {}),
      });
      console.log(wantJson ? JSON.stringify(res) :
        `plan-embed (${embedder.kind}, dim=${embedder.dim}): scanned ${res.scanned}, embedded ${res.embedded}, errors ${res.errors}`);
      return;
    }

    if (cmd === 'stats') {
      const user_id = opt(flags, 'user');
      const evRow = await sql<Array<{ n: string | number }>>`
        SELECT COUNT(*)::bigint AS n FROM events
        WHERE ${user_id ? sql`user_id = ${user_id}` : sql`TRUE`}
      `;
      const mAllRow = await sql<Array<{ n: string | number }>>`
        SELECT COUNT(*)::bigint AS n FROM memories
        WHERE ${user_id ? sql`user_id = ${user_id}` : sql`TRUE`}
      `;
      const mValidRow = await sql<Array<{ n: string | number }>>`
        SELECT COUNT(*)::bigint AS n FROM memories
        WHERE invalid_at IS NULL AND ${user_id ? sql`user_id = ${user_id}` : sql`TRUE`}
      `;
      const jobsRow = await sql<Array<{ state: string; n: string | number }>>`
        SELECT state, COUNT(*)::bigint AS n FROM jobs GROUP BY state
      `;
      const evN = Number(evRow[0]!.n);
      const mAllN = Number(mAllRow[0]!.n);
      const mValidN = Number(mValidRow[0]!.n);
      const jobs = jobsRow.map((j) => ({ state: j.state, n: Number(j.n) }));
      if (wantJson) {
        console.log(JSON.stringify({ events: evN, memories_total: mAllN, memories_valid: mValidN, jobs }));
      } else {
        console.log(`events:        ${evN}`);
        console.log(`memories:      ${mValidN} valid / ${mAllN} total`);
        console.log(`jobs:          ${jobs.map((j) => `${j.state}=${j.n}`).join(', ') || '(none)'}`);
      }
      return;
    }

    console.error(`error: unknown command '${cmd}'`);
    console.error(HELP);
    process.exit(2);
  } finally {
    await sql.end({ timeout: 2 });
  }
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
