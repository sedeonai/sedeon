import { mkdirSync, appendFileSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { countedWindow, type ListWindow } from './list-window.ts';

export interface FilesRememberOpts {
  user_id: string;
  agent_id: string;
  ts?: number;
  kind?: string;
  meta?: Record<string, unknown>;
}

export interface FilesRecallOpts {
  user_id?: string;
  agent_id?: string;
  query: string;
  limit?: number;
}

export interface FilesRecalledLine {
  user_id: string;
  agent_id: string;
  line: string;
  line_no: number;
  file: string;
}

export class FilesBackend {
  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true });
  }

  private agentFile(user_id: string, agent_id: string): string {
    const userDir = join(this.root, sanitize(user_id));
    mkdirSync(userDir, { recursive: true });
    return join(userDir, `${sanitize(agent_id)}.md`);
  }

  remember(content: string, opts: FilesRememberOpts): string {
    const ts = opts.ts ?? Date.now();
    const iso = new Date(ts).toISOString();
    const kind = opts.kind ?? 'utterance';
    const metaStr = opts.meta ? ` ${JSON.stringify(opts.meta)}` : '';
    // recallWindow reads the time from the '- [ISO]' at the start of the line — if the format changes, change that too.
    const line = `- [${iso}] [${kind}]${metaStr} ${content.replace(/\n/g, ' ⏎ ')}\n`;
    const file = this.agentFile(opts.user_id, opts.agent_id);
    appendFileSync(file, line);
    return iso;
  }

  recall(opts: FilesRecallOpts): FilesRecalledLine[] {
    return this.recallWindow(opts).rows;
  }

  /** Newest first — lines without a time go last, and for equal times within the same file the lower line is newer (files are append-only). */
  recallWindow(opts: FilesRecallOpts): { rows: FilesRecalledLine[]; window: ListWindow } {
    const limit = opts.limit ?? 5;
    const needle = opts.query.toLowerCase();
    const out: Array<FilesRecalledLine & { at: number }> = [];
    const userDirs = listDirs(this.root, opts.user_id);
    for (const userDir of userDirs) {
      const user_id = userDir.name;
      const agentFiles = listFiles(userDir.path, opts.agent_id, '.md');
      for (const f of agentFiles) {
        const agent_id = f.name.replace(/\.md$/, '');
        const lines = readFileSync(f.path, 'utf8').split('\n');
        lines.forEach((line, i) => {
          if (line.toLowerCase().includes(needle)) {
            const m = /^- \[(\d{4}-\d\d-\d\dT[^\]]+)\]/.exec(line);
            const t = m ? Date.parse(m[1]!) : NaN;
            out.push({ user_id, agent_id, line, line_no: i + 1, file: f.path, at: Number.isFinite(t) ? t : -Infinity });
          }
        });
      }
    }
    out.sort((a, b) => (a.at === b.at ? 0 : b.at > a.at ? 1 : -1)
      || (a.file === b.file ? b.line_no - a.line_no : a.file < b.file ? -1 : 1));
    const rows = out.slice(0, limit).map(({ at: _at, ...r }) => r);
    return { rows, window: countedWindow(rows.length, out.length, limit, 'newest first') };
  }
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function listDirs(root: string, filter?: string): Array<{ name: string; path: string }> {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => statSync(join(root, n)).isDirectory())
    .filter((n) => !filter || n === sanitize(filter))
    .map((n) => ({ name: n, path: join(root, n) }));
}

function listFiles(dir: string, filter: string | undefined, ext: string): Array<{ name: string; path: string }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(ext))
    .filter((n) => !filter || n === `${sanitize(filter)}${ext}`)
    .map((n) => ({ name: n, path: join(dir, n) }));
}
