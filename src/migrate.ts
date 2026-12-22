import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from './db.ts';
import { ulid, contentHash, now } from './db.ts';
import type { EventKind } from './types.ts';

export type SessionStrategy = 'day' | 'gap' | 'single';

export interface MigrateOpts {
  root: string;
  user_filter?: string;
  agent_filter?: string;
  session_strategy?: SessionStrategy;
  gap_minutes?: number;
  dry_run?: boolean;
}

export interface MigrateResult {
  files_scanned: number;
  lines_parsed: number;
  parse_errors: number;
  events_inserted: number;
  events_skipped_dup: number;
  sessions_created: number;
  per_file: Array<{
    file: string; user_id: string; agent_id: string;
    parsed: number; inserted: number; skipped: number; errors: number;
  }>;
}

interface ParsedLine {
  iso: string;
  ts: number;
  kind: EventKind;
  meta: object | null;
  content: string;
}

const LINE_RE =
  /^- \[([^\]]+)\] \[([^\]]+)\](?:\s+(\{.*?\}))?\s+(.+)$/;

function parseLine(line: string): ParsedLine | null {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const [, iso, kind, metaRaw, contentRaw] = m;
  if (!iso || !kind || contentRaw === undefined) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  // reverse substitution of ⏎ → \n (inverse of the serialization in files.ts)
  const content = contentRaw.replace(/ ⏎ /g, '\n');
  let meta: object | null = null;
  if (metaRaw) {
    try { meta = JSON.parse(metaRaw) as object; } catch { /* keep null */ }
  }
  return { iso, ts, kind: kind as EventKind, meta, content };
}

function sessionIdFor(
  user_id: string,
  agent_id: string,
  ts: number,
  strategy: SessionStrategy,
  prevTs: number | null,
  prevSessionId: string | null,
  gapMinutes: number,
): string {
  if (strategy === 'single') {
    return `migrated-${user_id}-${agent_id}`;
  }
  if (strategy === 'day') {
    const day = new Date(ts).toISOString().slice(0, 10);
    return `migrated-${user_id}-${agent_id}-${day}`;
  }
  if (prevTs !== null && prevSessionId !== null && (ts - prevTs) < gapMinutes * 60_000) {
    return prevSessionId;
  }
  const stamp = new Date(ts).toISOString().replace(/[:.]/g, '-');
  return `migrated-${user_id}-${agent_id}-gap-${stamp}`;
}

function listUserDirs(root: string, filter?: string): Array<{ user: string; path: string }> {
  if (!existsSync(root)) return [];
  const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, '_');
  return readdirSync(root)
    .filter((n) => statSync(join(root, n)).isDirectory())
    .filter((n) => !filter || n === sanitize(filter))
    .map((n) => ({ user: n, path: join(root, n) }));
}

function listAgentFiles(dir: string, filter?: string): Array<{ agent: string; path: string }> {
  const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, '_');
  return readdirSync(dir)
    .filter((n) => n.endsWith('.md'))
    .filter((n) => !filter || n === `${sanitize(filter)}.md`)
    .map((n) => ({ agent: n.replace(/\.md$/, ''), path: join(dir, n) }));
}

export async function migrateFilesToSqlite(sql: DB, opts: MigrateOpts): Promise<MigrateResult> {
  const strategy: SessionStrategy = opts.session_strategy ?? 'day';
  const gapMinutes = opts.gap_minutes ?? 30;
  const dryRun = opts.dry_run ?? false;

  const result: MigrateResult = {
    files_scanned: 0,
    lines_parsed: 0,
    parse_errors: 0,
    events_inserted: 0,
    events_skipped_dup: 0,
    sessions_created: 0,
    per_file: [],
  };
  const sessionsSeen = new Set<string>();

  try {
    await sql.begin(async (txSql) => {
      for (const { user, path: userDir } of listUserDirs(opts.root, opts.user_filter)) {
        for (const { agent, path: filePath } of listAgentFiles(userDir, opts.agent_filter)) {
          result.files_scanned++;
          const lines = readFileSync(filePath, 'utf8').split('\n');

          const fileStat = {
            file: filePath, user_id: user, agent_id: agent,
            parsed: 0, inserted: 0, skipped: 0, errors: 0,
          };
          let prevTs: number | null = null;
          let prevSession: string | null = null;
          const recordedAt = now();

          for (const raw of lines) {
            const trimmed = raw.trim();
            if (!trimmed) continue;
            const p = parseLine(raw);
            if (!p) {
              fileStat.errors++;
              result.parse_errors++;
              continue;
            }
            fileStat.parsed++;
            result.lines_parsed++;

            const hash = contentHash(p.content);
            const dup = await txSql`
              SELECT 1 FROM events
              WHERE user_id = ${user} AND agent_id = ${agent} AND content_hash = ${hash}
              LIMIT 1
            `;
            if (dup.length > 0) {
              fileStat.skipped++;
              result.events_skipped_dup++;
              continue;
            }

            const sessionId = sessionIdFor(user, agent, p.ts, strategy, prevTs, prevSession, gapMinutes);
            if (!sessionsSeen.has(sessionId)) {
              sessionsSeen.add(sessionId);
              result.sessions_created++;
            }
            prevTs = p.ts;
            prevSession = sessionId;

            const meta = p.meta;
            await txSql`
              INSERT INTO events
                (id, ts, recorded_at, agent_id, user_id, session_id, kind,
                 content, content_hash, meta_json)
              VALUES
                (${ulid(p.ts)}, ${p.ts}, ${recordedAt}, ${agent}, ${user},
                 ${sessionId}, ${p.kind}, ${p.content}, ${hash},
                 ${meta === null ? null : txSql.json(meta as never)})
            `;
            fileStat.inserted++;
            result.events_inserted++;
          }

          result.per_file.push(fileStat);
        }
      }
      if (dryRun) throw new Error('__DRY_RUN__');
    });
  } catch (e) {
    if (dryRun && (e as Error).message === '__DRY_RUN__') {
      // dryRun: the statistics were gathered in result and the txn was rolled back — normal
    } else {
      throw e;
    }
  }

  return result;
}
