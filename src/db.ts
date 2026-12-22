import { assertUnsealed } from './seal.ts';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(__dirname, 'schema.sql');

export type DB = postgres.Sql;

/** Public default for a local development DB — do not put real credentials here (production passes SEDEON_DATABASE_URL). */
export const DEFAULT_CONN = 'postgres://sedeon:sedeon@localhost:55432/sedeon';

/** Runs fn in the caller's transaction when there is one, otherwise in a new one. */
export async function inTx<T>(sql: DB, fn: (tx: DB) => Promise<T>): Promise<T> {
  if (typeof (sql as { savepoint?: unknown }).savepoint === 'function') return fn(sql);
  return await sql.begin((tx) => fn(tx as unknown as DB)) as T;
}

export function connString(env: NodeJS.ProcessEnv = process.env): string {
  return env['SEDEON_DATABASE_URL'] ?? DEFAULT_CONN;
}

export function openDb(conn: string = connString()): DB {
  return postgres(conn, {
    max: 16,
    onnotice: () => {},  // NOTICE messages silenced (noisy with CREATE … IF NOT EXISTS)
  });
}

export async function initSchema(sql: DB): Promise<void> {
  // Extensions are applied outside schema.sql (handled separately for when a superuser-capable user is not guaranteed)
  await sql.unsafe(`CREATE EXTENSION IF NOT EXISTS vector;
                    CREATE EXTENSION IF NOT EXISTS pg_trgm;`).simple();
  const schemaText = readFileSync(SCHEMA_PATH, 'utf8');
  await sql.unsafe(schemaText).simple();
}

/** For tests — empties every table on each call. Assumes tests run one after another and shares one connection. */
let TEST_SQL: DB | null = null;
export async function openTestDb(): Promise<DB> {
  if (!TEST_SQL) {
    TEST_SQL = openDb();
    await initSchema(TEST_SQL);
  }
  // Add a new table here (only tables covered by FK CASCADE can be left out) — if one is missing, a test sees rows left behind by another file (test/single-source-of-truth.test.ts checks this).
  // Keep comments above this — a backtick inside the SQL string below would break the template literal.
  await TEST_SQL.unsafe(
    `TRUNCATE events, memories, jobs,
              memory_perms, user_agent_grants, agent_resource_grants, audit_log,
              slack_hooks, oidc_identities, slack_users, slack_installs, slack_threads, messages,
              orgs, org_members, org_keys, organization_nodes, organization_contains, organization_endorses_objective,
              meetings, meeting_participants,
              kg_nodes, kg_edges, kg_memory_nodes,
              anomalies, candidate_dimensions, coverage_gaps, canon_exposure_events,
              key_results, objectives, metrics, metric_observations, attention_items, action_items, actions, resolution_decisions,
              planning_reviews, objective_reviews, objective_review_requests, objective_challenges, migration_plans, planning_cases, org_projections,
              verification_projection, access_observations, resource_reads, resource_writes, gate_decisions, task_incapable_reports, disclosure_observations, agents, identity_bindings, execution_tasks, task_acceptances, connector_packages, adapter_packages, extension_installs, pack_packages, pack_decisions,
              agent_emails, attachments, objective_revisions, objective_derivations, canon_annotations, kr_outcome_events, agent_credentials, declassify_requests, cap_sightings, agent_suspension_requests, platform_gaps, wake_intents, message_outbox, agent_events, agent_event_counters, agent_event_cursors, urgent_reports, stop_cords, token_revocations, subject_token_cutoffs, member_isolations, mcp_guard_events,
              external_sources, external_items, external_changes, external_owner_history, external_push_deliveries, external_org_settings, human_channel_state,
              oauth_clients, oauth_requests, oauth_grants, oauth_refresh_tokens
     RESTART IDENTITY CASCADE`,
  ).simple();
  return TEST_SQL;
}

export async function closeTestDb(): Promise<void> {
  if (TEST_SQL) {
    await TEST_SQL.end({ timeout: 2 });
    TEST_SQL = null;
  }
}

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// Within the same millisecond, increment the previous suffix by 1 — several places read insertion order with ORDER BY created_at, id (order across processes is not guaranteed).
// The default is the injected clock (now) — using the wall clock would make the id prefix disagree with created_at of the same row (now is declared below but evaluated at call time).
let _ulidLastTs = -1;
let _ulidLastRand: number[] = [];

// The standard ULID layout: 10 characters (48 bits) of milliseconds, then 16 of randomness. Eight characters held only the low 40 bits,
// which wrap in September 2039 — after that, new ids would sort before old ones.
const TIME_CHARS = 10, RAND_CHARS = 16;

function ulidTime(ts: number): string {
  let rest = ts, out = '';
  for (let i = TIME_CHARS - 1; i >= 0; i--) { out = B32[rest % 32]! + out; rest = Math.floor(rest / 32); }
  return out;
}

export function ulid(ts: number = now()): string {
  if (ts === _ulidLastTs) {
    let i = _ulidLastRand.length - 1;
    while (i >= 0) {
      if (_ulidLastRand[i]! < 31) { _ulidLastRand[i]!++; break; }
      _ulidLastRand[i] = 0; i--;
    }
    // If all 16 characters overflow (32^16 times in the same ms), draw a new one — practically unreachable.
    if (i < 0) _ulidLastRand = Array.from({ length: RAND_CHARS }, () => Math.floor(Math.random() * 32));
  } else {
    _ulidLastTs = ts;
    _ulidLastRand = Array.from({ length: RAND_CHARS }, () => Math.floor(Math.random() * 32));
  }
  return ulidTime(ts) + _ulidLastRand.map(v => B32[v]!).join('');
}

/** Non-cryptographic hash — used only to drop duplicates, never for integrity or security decisions. */
export function contentHash(s: string): string {
  return Bun.hash(s).toString(16).padStart(16, '0');
}

// The organization's logical time (record time · age · deadline · stale · query ranges) must use now() — it has to flow from the injected clock.
// Only outside-world time (token expiry · retry backoff · performance measurement) uses Date.now() — measuring it in logical time would keep tokens from expiring (test/clock-domain.test.ts guards this).
export interface Clock { now(): number }

let _ambientClock: Clock | null = null;

/** Global state — call it only from simulation · sandbox entry points. */
export function setClock(c: Clock | null): void { assertUnsealed('setClock'); _ambientClock = c; }
export function getClock(): Clock { return _ambientClock ?? { now: () => Date.now() }; }

export const now = (): number => (_ambientClock ? _ambientClock.now() : Date.now());
