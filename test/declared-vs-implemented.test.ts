import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readdirSync, statSync } from 'node:fs';

const root = new URL('../', import.meta.url).pathname;
const read = (p: string): string => readFileSync(root + p, 'utf8');

// By convention the admin:* family is an operations override and is not listed in descriptions. Governance verbs use hasGovCap (strict), which admin:* does not pass, so both helpers are read.

const MCP = read('src/mcp-server.ts');
const MCP_LINES = MCP.split('\n');
const ADMIN_OPS = new Set(['admin:read', 'admin:write', 'admin:*']);

function capHelpers(lines: string[]): Map<string, { always: string[]; whenArg: string[] }> {
  const out = new Map<string, { always: string[]; whenArg: string[] }>();
  for (let i = 0; i < lines.length; i++) {
    const m = /const\s+([a-zA-Z][a-zA-Z0-9_]*)\s*=\s*\([^)]*\)\s*=>/.exec(lines[i]!);
    if (!m) continue;
    let stmt = lines[i]!, j = i;
    while (!stmt.trimEnd().endsWith(';') && j + 1 < lines.length && j - i < 4) stmt += ` ${lines[++j]!}`;
    if (!/has(Gov)?Cap\(/.test(stmt)) continue;
    const body = stmt.slice(stmt.indexOf('=>') + 2);
    const k = body.indexOf('&& (');                     // `|| (read && (…))` = a branch that opens only through an argument
    const caps = (t: string): string[] => [...new Set([...t.matchAll(/'([a-z_]+:[a-z*_]+)'/g)].map(x => x[1]!))];
    out.set(m[1]!, { always: caps(k < 0 ? body : body.slice(0, k)), whenArg: k < 0 ? [] : caps(body.slice(k)) });
  }
  return out;
}

interface Tool { name: string; line: number; declared: string[]; enforced: string[]; desc: string; body: string }

function parseTools(lines: string[]): Tool[] {
  const helpers = capHelpers(lines);
  const out: Tool[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = /server\.registerTool\('([^']+)'/.exec(lines[i]!);
    if (!t) continue;
    // The end marker is a `});` at the same indentation as the registration line — a fixed 2 spaces would let a tool inside a conditional block swallow the next tool's body and mix up the gates.
    const indent = /^(\s*)/.exec(lines[i]!)![1]!;
    const close = new RegExp(`^${indent}\\}\\);\\s*$`);
    let end = lines.length - 1;
    for (let j = i + 1; j < lines.length; j++) if (close.test(lines[j]!)) { end = j; break; }
    const seg = lines.slice(i, end + 1);
    let h = seg.findIndex(l => /\},\s*(?:async\s*)?\(/.test(l));
    if (h < 0) h = seg.length;
    const desc = seg.slice(0, h).join('\n');
    const body = seg.slice(h).join('\n');
    const declared = new Set<string>();
    for (const m of desc.matchAll(/[Rr]equires\s+([^.]*)/g))
      for (const c of m[1]!.matchAll(/[a-z_]+:[a-z*_]+/g)) declared.add(c[0]!);
    const enforced = new Set<string>();
    const bl = body.split('\n');
    for (let x = 0; x < bl.length; x++) {
      if (!/has(Gov)?Cap\(/.test(bl[x]!)) continue;
      for (const m of bl.slice(x, x + 3).join(' ').matchAll(/'([a-z_]+:[a-z*_]+)'/g)) enforced.add(m[1]!);
    }
    for (const [hn, { always, whenArg }] of helpers) {
      for (const m of body.matchAll(new RegExp(`\\b${hn}\\(([^)]*)\\)`, 'g'))) {
        always.forEach(c => enforced.add(c));
        if (m[1]!.trim()) whenArg.forEach(c => enforced.add(c));
      }
    }
    out.push({ name: t[1]!, line: i + 1, declared: [...declared], enforced: [...enforced], desc, body });
  }
  return out;
}

const CAP_DECL_EXCEPTIONS: Record<string, string> = {
};

const TOOLS = parseTools(MCP_LINES);

describe('MCP tool description capability declarations match the actual gates', () => {
  test('parser self-test — a tool inside a conditional block does not swallow the next tool\'s gate', () => {
    const synthetic = [
      "  if (flag) {",
      "    server.registerTool('a.cond', {",
      "      description: 'x. Requires memory:read.',",
      "    }, async () => {",
      "      if (!hasCap(auth.caps, 'memory:read')) return deny;",
      "    });",
      "  }",
      "  server.registerTool('b.next', {",
      "    description: 'y. Requires okr:write.',",
      "  }, async () => {",
      "    if (!hasCap(auth.caps, 'okr:write')) return deny;",
      "  });",
    ];
    const parsed = parseTools(synthetic);
    expect(parsed.map(p => [p.name, p.declared, p.enforced])).toEqual([['a.cond', ['memory:read'], ['memory:read']], ['b.next', ['okr:write'], ['okr:write']]]);
    expect(TOOLS.find(t => t.name === 'org.needs')?.enforced.sort()).toEqual(['admin:read', 'memory:read', 'okr:write', 'planning:propose', 'planning:review']);
  });

  test('the parser finds tools and gates', () => {
    expect(TOOLS.length).toBeGreaterThan(45);
    expect(TOOLS.filter(t => t.declared.length > 0).length).toBeGreaterThan(15);
    expect(TOOLS.filter(t => t.enforced.length > 0).length).toBeGreaterThan(40);
  });

  test('a declared capability really opens the gate (no invented requirements)', () => {
    const wrong = TOOLS
      .filter(t => t.declared.length > 0 && !(t.name in CAP_DECL_EXCEPTIONS))
      .map(t => ({ t, bad: t.declared.filter(c => !t.enforced.includes(c)) }))
      .filter(x => x.bad.length > 0)
      .map(x => `${x.t.name}:${x.t.line} description requires [${x.bad.join(',')}] but the gate does not have it`);
    expect(wrong).toEqual([]);
  });

  test('a capability that opens the gate is stated in the description (no hidden doors — admin operations override excluded)', () => {
    const hidden = TOOLS
      .filter(t => t.declared.length > 0 && !(t.name in CAP_DECL_EXCEPTIONS))
      .map(t => ({ t, bad: t.enforced.filter(c => !ADMIN_OPS.has(c) && !t.declared.includes(c)) }))
      .filter(x => x.bad.length > 0)
      .map(x => `${x.t.name}:${x.t.line} gate also opens for [${x.bad.join(',')}] but the description does not say so`);
    expect(hidden).toEqual([]);
  });

  test('CAP_DECL_EXCEPTIONS does not grow without a reason and does not go stale', () => {
    for (const [name, why] of Object.entries(CAP_DECL_EXCEPTIONS)) {
      expect(TOOLS.map(t => t.name), `no tool named ${name}`).toContain(name);
      expect(why.trim().length, `${name} has no reason`).toBeGreaterThan(20);
    }
  });

  test('the task cap set is spelled out where the gate parsers read it, and every spelling equals CLAIM_CAPS', async () => {
    const { CLAIM_CAPS } = await import('../src/execqueue.ts');
    const want = [...CLAIM_CAPS].sort();
    const rest = /const TASK_CAPS = \[([^\]]*)\] as const;/.exec(read('src/server.ts'));
    expect(rest, 'server.ts TASK_CAPS').not.toBeNull();
    expect([...rest![1]!.matchAll(/'([a-z_:]+)'/g)].map(m => m[1]).sort()).toEqual(want);
    const i = MCP.indexOf('const taskCapOk = ');
    expect(i).toBeGreaterThan(-1);
    const first = MCP.slice(i, MCP.indexOf('\n', i));
    expect([...first.matchAll(/hasCap\(auth\.caps, '([a-z_:]+)'\)/g)].map(m => m[1]).sort()).toEqual(want);
  });
});

const CLI = read('src/cli.ts');

/** The body contains escaped backticks, so a scanner finds the end. */
function helpText(src: string): string {
  const start = src.indexOf('const HELP = `') + 'const HELP = `'.length;
  let i = start;
  for (;;) {
    i = src.indexOf('`', i);
    if (i < 0) return '';
    if (src[i - 1] === '\\') { i++; continue; }
    return src.slice(start, i);
  }
}

const HELP_OMISSIONS: Record<string, string> = {
};

const HELP = helpText(CLI);
const IMPLEMENTED = [...new Set([...CLI.matchAll(/(?<![_A-Za-z])cmd === '([a-z][a-z0-9-]*)'/g)].map(m => m[1]!))]
  .filter(c => !['help', '-h', '--help'].includes(c));
const LISTED = [...new Set([...HELP.matchAll(/^ {2}([a-z][a-z0-9-]*)\b/gm)].map(m => m[1]!))];

describe('sedeon --help matches the implemented commands', () => {
  test('the parser finds the help text and the commands', () => {
    expect(HELP.length).toBeGreaterThan(2000);
    expect(IMPLEMENTED.length).toBeGreaterThan(35);
    expect(LISTED.length).toBeGreaterThan(35);
  });

  test('every implemented top-level command is in the help', () => {
    const missing = IMPLEMENTED.filter(c => !LISTED.includes(c) && !(c in HELP_OMISSIONS));
    expect(missing).toEqual([]);
  });

  test('the help lists no command that no longer exists', () => {
    expect(LISTED.filter(c => !IMPLEMENTED.includes(c))).toEqual([]);
  });

  test('HELP_OMISSIONS does not grow without a reason and does not go stale', () => {
    for (const [c, why] of Object.entries(HELP_OMISSIONS)) {
      expect(IMPLEMENTED, `${c} is not implemented`).toContain(c);
      expect(why.trim().length, `${c} has no reason`).toBeGreaterThan(20);
    }
  });
});

// Records are not checked — they correctly state the numbers of their time. Only files that claim the present are checked.

const TOOL_COUNT_ALL = [...MCP.matchAll(/server\.registerTool\('/g)].length;
const TOOL_COUNT_ALWAYS = [...MCP.matchAll(/^ {2}server\.registerTool\('/gm)].length;

function walk(dir: string, pick: (p: string) => boolean, acc: string[] = []): string[] {
  for (const e of readdirSync(root + dir)) {
    const rel = `${dir}/${e}`;
    if (e === 'node_modules' || e === 'dist' || e.startsWith('.')) continue;
    if (statSync(root + rel).isDirectory()) walk(rel, pick, acc);
    else if (pick(rel)) acc.push(rel);
  }
  return acc;
}

const CLAIM_FILES = [
  ...walk('src', p => p.endsWith('.ts')),
  'README.md',
  ...walk('doc', p => p.endsWith('-lock.md')),
];

const TABLE_COUNT = new Set(
  read('src/schema.sql').split('\n').filter(l => !/^\s*--/.test(l))
    .map(l => /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?([a-z_][a-z0-9_]*)/i.exec(l)?.[1])
    .filter((x): x is string => !!x),
).size;

describe('stated counts match the measured counts', () => {
  test('the measurement itself is plausible', () => {
    expect(TOOL_COUNT_ALL).toBeGreaterThan(45);
    expect(TOOL_COUNT_ALL - TOOL_COUNT_ALWAYS).toBeLessThan(5);
  });

  test('the tool count stated in prose matches the actual count', () => {
    const ok = new Set([TOOL_COUNT_ALL, TOOL_COUNT_ALWAYS]);
    const wrong: string[] = [];
    for (const f of CLAIM_FILES) {
      const lines = read(f).split('\n');
      for (const [i, line] of lines.entries()) {
        for (const m of line.matchAll(/도구[가를는]?\s*(\d+)\s*[개종]|(\d+)\s*[개종]의?\s*도구|expose\s+(\d+)\s+\w*\s*tools?/g)) {
          const n = Number(m[1] ?? m[2] ?? m[3]);
          if (!ok.has(n)) wrong.push(`${f}:${i + 1}  "${line.trim().slice(0, 90)}" → actual ${TOOL_COUNT_ALWAYS}(including conditional ${TOOL_COUNT_ALL})`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  test('the DB table count stated in prose matches the actual count', () => {
    const wrong: string[] = [];
    for (const f of CLAIM_FILES) {
      for (const [i, line] of read(f).split('\n').entries()) {
        for (const m of line.matchAll(/(?:활성\s*)?(?:테이블|표)\s*(\d+)\s*개|(\d+)\s*개의?\s*(?:테이블|표)/g)) {
          const n = Number(m[1] ?? m[2]);
          if (n !== TABLE_COUNT) wrong.push(`${f}:${i + 1}  "${line.trim().slice(0, 90)}" → actual ${TABLE_COUNT}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

// A file.ts:123 citation silently points at other code once lines shift — cite the symbol name instead (symbols can be found with grep).

const LINE_CITATION_EXCEPTIONS: Record<string, string> = {
};

const CODE_FILES = walk('src', p => p.endsWith('.ts'));
/** Keeps only the comment part so that `opts.ts` in code is not misread as a file citation. */
const commentOf = (line: string): string => {
  const i = line.indexOf('//');
  if (i >= 0) return line.slice(i);
  return /^\s*[*#]/.test(line) ? line : '';
};

describe('comments do not cite line numbers', () => {
  test('no file.ts:NNN citation in code comments', () => {
    const hits: string[] = [];
    for (const f of CODE_FILES) {
      for (const [i, line] of read(f).split('\n').entries()) {
        const c = commentOf(line);
        for (const m of c.matchAll(/[\w.-]+\.(?:ts|tsx|sql|sh):\d+/g)) {
          const key = `${f}:${i + 1}`;
          if (!(key in LINE_CITATION_EXCEPTIONS)) hits.push(`${key}  ${m[0]} — cite a symbol name, not a line number`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  test('LINE_CITATION_EXCEPTIONS does not grow without a reason', () => {
    for (const [k, why] of Object.entries(LINE_CITATION_EXCEPTIONS))
      expect(why.trim().length, `${k} has no reason`).toBeGreaterThan(20);
  });
});

const REPO_FILES = new Set([
  ...walk('src', () => true), ...walk('test', () => true), ...walk('doc', () => true), ...walk('examples', () => true),
  ...readdirSync(root).filter(e => e.includes('.')),
].map(p => p.split('/').pop()!));

const NOT_A_FILE: Record<string, string> = {
  'events.ts': 'the `ts` column of the `events` table (not a file). It comes up when explained next to memories.valid_at',
};

describe('what comments point at exists', () => {
  test('files mentioned in comments exist in the repository', () => {
    const missing: string[] = [];
    for (const f of CODE_FILES) {
      for (const [i, line] of read(f).split('\n').entries()) {
        for (const m of commentOf(line).matchAll(/(?<![\w./-])([A-Za-z0-9_][\w./-]*\.(?:ts|tsx|sql|sh|md))\b/g)) {
          const base = m[1]!.split('/').pop()!;
          if (REPO_FILES.has(base) || base in NOT_A_FILE) continue;
          missing.push(`${f}:${i + 1}  ${m[1]}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test('MCP tools mentioned in tool descriptions and comments exist', () => {
    const names = new Set(TOOLS.map(t => t.name));
    const families = new Set([...names].map(n => n.split('.')[0]!));
    const bad: string[] = [];
    for (const [i, line] of MCP_LINES.entries()) {
      for (const m of line.matchAll(/(?<![\w.])([a-z]+)\.([a-z][a-z_]+)(?![\w.(])/g)) {
        const [full, fam] = [`${m[1]}.${m[2]}`, m[1]!];
        if (!families.has(fam) || names.has(full)) continue;
        if (/\.(ts|tsx|sql|sh|md|json)$/.test(full)) continue;
        bad.push(`src/mcp-server.ts:${i + 1}  ${full} — no such tool`);
      }
    }
    expect(bad).toEqual([]);
  });

  test('NOT_A_FILE does not grow without a reason', () => {
    for (const [k, why] of Object.entries(NOT_A_FILE))
      expect(why.trim().length, `${k} has no explanation`).toBeGreaterThan(20);
  });
});

// A file that calls canAccess must also call recordResourceReads — if one path is missing, the upper bound of the read log is lower than the real one, and a later declared ⊆ observed check would reject honest declarations.
describe('ACL gate pass points write the read log', () => {
  // Files that *define* the gate, and same-named methods inside a provider that are not the gate, are out of scope.
  const EXEMPT = new Set([
    'src/perms.ts',
    'src/access.ts',
    'src/adapters/google-drive.ts',  // implements the interface above; robotReadText records content reads separately
  ]);

  test('production files that call canAccess also call recordResourceReads', () => {
    // walk takes and returns relative paths — passing an absolute path silently yields 0 files.
    const files = walk('src', (p) => p.endsWith('.ts'));
    const missing: string[] = [];
    for (const rel of files) {
      if (EXEMPT.has(rel)) continue;
      const src = read(rel);
      const calls = src.split('\n').filter((l) => !l.trimStart().startsWith('//') && /\bcanAccess\(sql/.test(l));
      if (calls.length === 0) continue;
      if (!src.includes('recordResourceReads')) missing.push(`${rel} (canAccess ${calls.length} calls)`);
    }
    expect(missing).toEqual([]);
  });

  test('robotReadText records only after the body was received (an attempt is not an acquisition)', () => {
    const src = read('src/adapters/google-drive.ts');
    // Moving the call out of the 200 branch would still pass the regex if another 200 branch remains — the contract is 'nowhere outside 200', so every call line is checked.
    const callLines = src.split('\n')
      .filter((l) => /await logRead\(\)/.test(l) && !l.trimStart().startsWith('//'));
    expect(callLines.length).toBeGreaterThan(0);
    for (const l of callLines) expect(l).toContain('status === 200');
  });

  test('the read log table holds no policy values (the window is set after measurement)', () => {
    const schema = read('src/schema.sql');
    const tbl = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS resource_reads'));
    const body = tbl.slice(0, tbl.indexOf(');'));
    for (const forbidden of ['window', 'ttl', 'policy', 'content_hash', 'version']) {
      expect(body.toLowerCase()).not.toContain(forbidden);
    }
  });
});

// The Requires <cap> check reads only that form — whether the holder exception a description mentions exists in the real gate is checked separately here.
describe('CLI command branches are not duplicated', () => {
  test('the same top-level command is not branched twice in one dispatcher (the later one is dead code)', () => {
    // There are two dispatchers (--storage files and pg) — the same name once per backend is legitimate, so duplicates are checked only within a region.
    const lines = read('src/cli.ts').split('\n');
    const bounds = lines.map((l, i) => [l, i] as const)
      .filter(([l]) => l.includes("unknown command")).map(([, i]) => i);
    expect(bounds.length, 'dispatcher boundaries not found (the parser is stale)').toBeGreaterThanOrEqual(2);
    const dup: string[] = [];
    let start = 0;
    for (const end of [...bounds, lines.length - 1]) {
      const seen = new Map<string, number>();
      for (let i = start; i <= end; i++) {
        const line = lines[i]!;
        if (/^\s*(\/\/|\*)/.test(line.trim())) continue;
        const m = /^\s*(?:\} else )?if \((?:cmd === '[a-z][a-z0-9-]*'(?: \|\| )?)+\)/.exec(line);
        if (!m) continue;
        for (const c of line.matchAll(/cmd === '([a-z][a-z0-9-]*)'/g)) {
          const name = c[1]!;
          const first = seen.get(name);
          if (first !== undefined) dup.push(`src/cli.ts:${i + 1}  cmd === '${name}' — already in the same dispatcher at line ${first}`);
          else seen.set(name, i + 1);
        }
      }
      start = end + 1;
    }
    expect(dup).toEqual([]);
  });
});

describe('holder exceptions in descriptions match the actual gates', () => {
  // Forms in which a description speaks of the holder **as a gate**, as opposed to body prose ("your beliefs").
  const CLAIMS_HOLDER = /(open to the (belief )?holder|or be the (belief )?holder|be the holder)/i;

  test('if a description says the holder also qualifies, the gate really checks the holder', () => {
    // Searching all of server.ts for isBeliefHolder is always true because share uses it — narrow to the route the tool calls.
    const server = read('src/server.ts');
    const wrong: string[] = [];
    for (const t of TOOLS) {
      if (!CLAIMS_HOLDER.test(t.desc)) continue;
      if (t.body.includes('isBeliefHolder')) continue;
      const paths = [...t.body.matchAll(/['"`](\/api\/[A-Za-z0-9\-_/]*)/g)].map(m => m[1]!);
      const gated = paths.some((path) => {
        const i = server.search(new RegExp(`app\\.(post|get|delete|put|patch)\\('${path.replace(/[/]/g, '\\/')}`));
        return i >= 0 && server.slice(i, i + 1200).includes('isBeliefHolder');
      });
      if (!gated) wrong.push(`${t.name} — description mentions holder but the gate does not have it (path: ${paths.join(',') || '없음'})`);
    }
    expect(wrong).toEqual([]);
  });

  test('belief.declassify does not mention a holder exception', () => {
    const d = TOOLS.find(t => t.name === 'belief.declassify');
    expect(d).toBeDefined();
    expect(CLAIMS_HOLDER.test(d!.desc)).toBe(false);
    // A refusal alone would leave the resident stuck, so it must also say where to go.
    expect(d!.desc).toContain('belief.declassify_request');
  });

  test('belief.share keeps the holder exception (share ≠ declassify)', () => {
    // share names a specific recipient and re-checks that recipient's clearance — unlike declassify it does not remove the restriction itself.
    const sh = TOOLS.find(t => t.name === 'belief.share');
    expect(sh).toBeDefined();
    expect(CLAIMS_HOLDER.test(sh!.desc)).toBe(true);
  });
});

describe('ℛ(m) declaration and the adapter tool boundary', () => {
  const sliceTool = (src: string, name: string): string => {
    const i = src.indexOf(`server.registerTool('${name}'`);
    if (i < 0) return '';
    const j = src.indexOf("server.registerTool('", i + 24);
    return j < 0 ? src.slice(i) : src.slice(i, j);
  };
  const sliceFn = (src: string, decl: string): string => {
    const i = src.indexOf(decl);
    if (i < 0) return '';
    const j = src.indexOf('\nexport ', i + decl.length);
    return j < 0 ? src.slice(i) : src.slice(i, j);
  };
  const codeLines = (block: string, needle: string): string[] =>
    block.split('\n').filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*') && l.includes(needle));
  /** Extracts only the handler body — counting the description too would let a correct implementation match guidance inside the tool description ('pass that id to memory.believe'). */
  const handlerBodies = (src: string): string[] => {
    const out: string[] = [];
    for (let i = src.indexOf('async handler('); i >= 0; i = src.indexOf('async handler(', i + 14)) {
      // The body starts at the last `{` of the declaration line — the first `{` after `)` belongs to the return type Promise<{ … }>, which would show no code at all.
      const start = src.lastIndexOf('{', src.indexOf('\n', i));
      let depth = 0, j = start;
      for (; j < src.length; j++) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}') { depth--; if (depth === 0) break; }
      }
      out.push(src.slice(start, j + 1));
      i = j;
    }
    return out;
  };

  test('memory.believe accepts the declaration and **really passes** it on to believe()', () => {
    const block = sliceTool(read('src/mcp-server.ts'), 'memory.believe');
    expect(block).not.toBe('');
    expect(/source_resources:\s*z\.array/.test(block)).toBe(true);
    // It must reach both execution paths — if only one has it, it silently disappears in the other mode.
    const passes = block.split('\n').filter((l) =>
      !l.trimStart().startsWith('//') && /source_resources:\s*(input\.source_resources|\.\.\.)/.test(l));
    expect(passes.length).toBeGreaterThanOrEqual(2);
  });

  test('REST believe opens the same slot (if a human resident cannot declare, it is only half done)', () => {
    const src = read('src/server.ts');
    const i = src.indexOf("app.post('/api/memories/believe'");
    expect(i).toBeGreaterThan(-1);
    const block = src.slice(i, src.indexOf("app.post('", i + 20));
    expect(/source_resources\?:\s*string\[\]/.test(block)).toBe(true);
  });

  test('the MCP tool surface **knows no adapter** (a new vendor does not change the core)', () => {
    // Registration is the adapter's own job; the core knows only the registry.
    expect(codeLines(read('src/mcp-server.ts'), 'adapters/')).toEqual([]);
    expect(codeLines(read('src/adapter-tools.ts'), 'adapters/')).toEqual([]);
  });

  test('the core does not know an adapter\'s **operation names** (readText? is not promoted to the interface)', () => {
    // access.ts only observes — if a read operation appeared in this layer, other vendors such as Slack or Jira would not fit.
    const core = read('src/access.ts');
    for (const forbidden of ['readText', 'listResources', 'readResourceText', 'listReachableResources']) {
      expect(codeLines(core, forbidden)).toEqual([]);
    }
  });

  test('adapter tools live in their own namespace (they cannot collide with core tools)', () => {
    const at = read('src/adapter-tools.ts');
    // A toContain on the whole file would also match the same string in invokeAdapterTool's owner lookup and pass even if the enforcement check were deleted — only the collector function body is checked.
    const collect = at.slice(at.indexOf('export async function collectAdapterTools('));
    const body = collect.slice(0, collect.indexOf('\nexport '));
    expect(body).toContain('startsWith(`${p.provider()}.`)');
    const gd = read('src/adapters/google-drive.ts');
    const names = [...gd.matchAll(/name: '([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => !n.startsWith('drive.'))).toEqual([]);
  });

  test('core tool descriptions **do not know adapter tool names** (each resident gets different tools)', () => {
    // If the core pointed at a specific adapter tool, it would be false for a resident without that adapter, and every adapter change would require editing the core description.
    const core = read('src/mcp-server.ts');
    const coreTools = new Set([...core.matchAll(/server\.registerTool\('([^']+)'/g)].map((m) => m[1]!));
    expect(coreTools.size).toBeGreaterThan(40);

    const adapterTools: string[] = [];
    for (const rel of walk('src/adapters', (p) => p.endsWith('.ts'))) {
      adapterTools.push(...[...read(rel).matchAll(/name: '([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1]!));
    }
    expect(adapterTools.length).toBeGreaterThan(0);
    expect(adapterTools.filter((n) => core.includes(n))).toEqual([]);

    // Only mentions that start with a core tool namespace are checked — to avoid false positives on file names and module paths.
    const nsOfCore = new Set([...coreTools].map((n) => n.split('.')[0]!));
    const FILE_SUFFIX = new Set(['ts', 'js', 'md', 'json', 'sql', 'test', 'sh', 'html']);
    const mentioned = [...new Set([...core.matchAll(/\b([a-z_]+)\.([a-z_]+)\b/g)]
      .filter((m) => nsOfCore.has(m[1]!) && !FILE_SUFFIX.has(m[2]!)).map((m) => `${m[1]}.${m[2]}`))];
    expect(mentioned.filter((n) => !coreTools.has(n))).toEqual([]);
  });

  test('the interface an adapter implements has **no DB handle** (trust boundary for third-party adapters)', () => {
    // Handing sql to an adapter would expose other adapters' credentials and all of the organization's memory — the interface must express the trust boundary. Core functions may take sql.
    const at = read('src/adapter-tools.ts');
    for (const decl of ['export interface ToolProvider', 'export interface AdapterTool ', 'export interface AdapterHost']) {
      const i = at.indexOf(decl);
      expect(i).toBeGreaterThan(-1);
      const block = at.slice(i, at.indexOf('\n}', i));
      expect(codeLines(block, 'DB')).toEqual([]);
      expect(codeLines(block, 'sql')).toEqual([]);
    }
    // Nor does an adapter scrape credentials outside the host (it could then ask about things outside its own scope).
    for (const rel of walk('src/adapters', (p) => p.endsWith('.ts'))) {
      const src = read(rel);
      const i = src.indexOf('ToolProvider = {');
      if (i < 0) continue;
      expect(codeLines(src.slice(i), 'resolveCredential')).toEqual([]);
    }
  });

  test('read log loading happens in **one place in the core** (adapters do not each write it)', () => {
    const core = sliceFn(read('src/adapter-tools.ts'), 'export async function invokeAdapterTool(');
    expect(core).not.toBe('');
    // toContain('recordResourceReads') alone passes even if the import is swapped for an empty redefinition — check the source and the call shape.
    expect(/(?:from|import\()\s*'\.\/resource-reads\.ts'/.test(core)).toBe(true);
    expect(/await\s+recordResourceReads\(/.test(core)).toBe(true);
    const gd = read('src/adapters/google-drive.ts');
    const i = gd.indexOf('export const googleDriveToolProvider');
    expect(i).toBeGreaterThan(-1);
    expect(codeLines(gd.slice(i), 'recordResourceReads')).toEqual([]);
  });

  test('write log loading is also **in one place in the core**, and adapters only report', () => {
    const core = sliceFn(read('src/adapter-tools.ts'), 'export async function invokeAdapterTool(');
    expect(core).not.toBe('');
    expect(/(?:from|import\()\s*'\.\/resource-writes\.ts'/.test(core)).toBe(true);
    expect(/await\s+recordResourceWrites\(/.test(core)).toBe(true);
    const gd = read('src/adapters/google-drive.ts');
    expect(codeLines(gd.slice(gd.indexOf('export const googleDriveToolProvider')), 'recordResourceWrites')).toEqual([]);
  });

  test('a failed write is not counted as production (attempt ≠ production)', () => {
    const core = sliceFn(read('src/adapter-tools.ts'), 'export async function invokeAdapterTool(');
    // Loading comes **after** the handler and inside the isError guard
    expect(core.indexOf('recordResourceWrites')).toBeGreaterThan(core.indexOf('tool.handler('));
    const guard = core.indexOf('!r.isError');
    expect(guard).toBeGreaterThan(-1);
    expect(core.indexOf('recordResourceWrites')).toBeGreaterThan(guard);
  });

  test('no destructive write tool is exposed (delete and replace are human gates)', () => {
    // Choosing what an adapter exposes is the benefit of the dynamic tool layer — expensive and irreversible operations stay human gates; append deletes nothing of others' and create does not touch existing content.
    for (const rel of walk('src/adapters', (p) => p.endsWith('.ts'))) {
      const names = [...read(rel).matchAll(/name: '([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1]!);
      const destructive = names.filter((n) => /\.(delete|remove|destroy|replace|overwrite|trash)/.test(n));
      expect(destructive).toEqual([]);
    }
  });

  test('append does **not count what it read as an acquisition** (the resident did not receive the body)', () => {
    const src = read('src/adapters/google-drive.ts');
    const i = src.indexOf('export async function robotAppendText(');
    expect(i).toBeGreaterThan(-1);
    const body = src.slice(i, src.indexOf('\nexport ', i + 10) < 0 ? undefined : src.indexOf('\nexport ', i + 10));
    // It reads the existing content but does not pass the log argument — passing it would count it as a read.
    const call = body.split('\n').find((l) => l.includes('await robotReadText('));
    expect(call).toBeDefined();
    expect(/robotReadText\(fileId, nowMs, subject\)/.test(call!)).toBe(true);
  });

  test('if no body was received, nothing is recorded (attempt ≠ acquisition)', () => {
    const core = sliceFn(read('src/adapter-tools.ts'), 'export async function invokeAdapterTool(');
    // The loading condition is the filtered list after discarding reports outside the installed package's namespace — check that it is guarded by the length of the acquisition list, not by a variable name.
    expect(core.indexOf('recordResourceReads')).toBeGreaterThan(core.indexOf('tool.handler('));
    expect(/!r\.isError/.test(core)).toBe(true);
    expect(/\bacquired\?\.length/.test(core)).toBe(true);
    expect(/acquired = r\.acquired\b/.test(core) || /r\.acquired\?\.length/.test(core)).toBe(true);
  });

  test('adapter tool handlers **do not write to memory** (a declaration is the resident\'s act)', () => {
    const gd = read('src/adapters/google-drive.ts');
    const bodies = handlerBodies(gd.slice(gd.indexOf('export const googleDriveToolProvider')));
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      // First confirm the slice is the real body — if it caught a type literal, the checks below would all be vacuous.
      expect(body).toContain('return');
      for (const forbidden of ['setMemoryPerm', 'source_resources', 'believe(', 'remember(']) {
        expect(codeLines(body, forbidden)).toEqual([]);
      }
    }
  });

  test('robotListFiles does not write the read log (a listing is not a body)', () => {
    const src = read('src/adapters/google-drive.ts');
    const i = src.indexOf('export async function robotListFiles(');
    expect(i).toBeGreaterThan(-1);
    expect(codeLines(src.slice(i, src.indexOf('\nexport ', i + 10)), 'recordResourceReads')).toEqual([]);
  });

  test('adapter tools appear **in api mode too** (not reverted to direct-connection only)', () => {
    // api mode is the normal deployment in which the user's agent does not connect to the DB directly — adapter tools must not be missing there.
    const mcp = read('src/mcp-server.ts');
    const i = mcp.indexOf('collectAdapterTools');
    expect(i).toBeGreaterThan(-1);
    expect(/\}\s*else if \(api\)\s*\{/.test(mcp.slice(i))).toBe(true);
    expect(mcp).toContain("'/api/adapter-tools'");
    const srv = read('src/server.ts');
    expect(srv).toContain("app.get('/api/adapter-tools'");
    expect(srv).toContain("app.post('/api/adapter-tools/:name'");
  });

  test('the Drive document id exists in **one place only** (scattered copies break silently)', () => {
    // Product code does not hard-code a Drive document id — uploading the document anew would silently break every place that hard-coded it.
    const ID = /['"`]1[A-Za-z0-9_-]{25,}['"`]/;
    const offenders: string[] = [];
    for (const rel of walk('src', (p) => p.endsWith('.ts'))) {
      for (const [i, line] of read(rel).split('\n').entries()) {
        if (line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) continue;
        if (ID.test(line)) offenders.push(`${rel}:${i + 1}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('closing a meeting does not create canon (the wiring must not come back)', () => {
    // A meeting being decided is not canon adoption — if every conclusion of a meeting became canon, the organization would read it as a binding rule and stop. Turning the ratify gate off would bring it back, so the wiring itself must not exist.
    const h = read('src/handlers.ts');
    const i = h.indexOf("m.outcome === 'decided'");
    expect(i).toBeGreaterThan(-1);
    const block = h.slice(i, h.indexOf('\n    }', i));
    expect(codeLines(block, 'promoteToCanon')).toEqual([]);
    expect(block).toContain('meeting_decisions');

    expect(read('src/mcp-server.ts')).toContain("registerTool('canon.adopt'");
    expect(read('src/server.ts')).toContain("app.post('/api/canon/adopt'");
    const org = read('src/org.ts');
    expect(org).toContain('falsification_condition');
  });

  test('a DECIDE message does not create canon either — there were two doors', () => {
    // Even if a DECIDE message references a belief, it must not become canon directly (maybePromoteOnDecide) — same reason as the meeting path.
    const sv = read('src/server.ts');
    const i = sv.indexOf('const maybePromoteOnDecide');
    expect(i).toBeGreaterThan(-1);
    const block = sv.slice(i, sv.indexOf('\n  };', i));
    expect(codeLines(block, 'promoteToCanon')).toEqual([]);
    expect(codeLines(block, 'proposeCanon')).toEqual([]);
    expect(codeLines(block, 'adoptCanon')).toEqual([]);
    // The exposure record must remain — it accumulates grounds for promotion and is not promotion.
    expect(block).toContain('recordCanonExposure');
  });

  test('canon verbs are split into four — if canon can be made but not taken down, stale premises remain', () => {
    // With a single canon verb, the organization could find a stale canon and still have no hand to take it down.
    const mcp = read('src/mcp-server.ts');
    for (const verb of ['canon.propose', 'canon.adopt', 'canon.revoke', 'canon.supersede', 'canon.list']) {
      expect(mcp.includes(`registerTool('${verb}'`) ? '' : `MCP lacks ${verb}`).toBe('');
    }
    const sv = read('src/server.ts');
    for (const route of ['/api/canon/propose', '/api/canon/adopt', '/api/canon/revoke', '/api/canon/supersede']) {
      expect(sv.includes(`app.post('${route}'`) ? '' : `REST lacks ${route}`).toBe('');
    }
    // Revocation is a different authority object from adoption — bundling them would let the adopter take down existing premises at will.
    const revokeIdx = sv.indexOf("app.post('/api/canon/revoke'");
    const revokeBlock = sv.slice(revokeIdx, revokeIdx + 400);
    expect(revokeBlock).toContain("'canon:revoke'");
    expect(revokeBlock.includes("hasGovCap(c, 'canon:promote')") ? 'revoke accepts the promote capability' : '').toBe('');
    // And that capability must be in the issued list — otherwise "the route is open but nobody can use it".
    const cli = read('src/cli.ts');
    expect(cli).toContain('canon:revoke');
    expect(cli).toContain('canon:propose');
  });

  test('a proposer cannot adopt their own proposal, and there is no bypass option', () => {
    const org = read('src/org.ts');
    const i = org.indexOf('export async function adoptCanon');
    expect(i).toBeGreaterThan(-1);
    const block = org.slice(i, org.indexOf('\n}', i));
    expect(block).toContain("reason: 'self_adoption'");
    // A bypass would itself be a defect — check whether one leaks through an option name.
    for (const escape of ['allowSelf', 'skipSelfCheck', 'force']) {
      expect(block.includes(escape) ? `bypass option appeared: ${escape}` : '').toBe('');
    }
  });

  test('the preamble has an **external source discovery slot** (without it discoverability is 0)', () => {
    // Adapter tools are not called even when listed in MCP, so the intro section carries a fact plus a pointer and keeps instructions minimal.
    const org = read('src/org.ts');
    const i = org.indexOf('## External Sources');
    expect(i).toBeGreaterThan(-1);
    expect(org).toContain('collectAdapterTools');
    expect(org).toContain('source_resources');
    // It does not instruct 'when to use' — instructing would only yield the obvious result that 'guided means used'.
    const block = org.slice(i, org.indexOf('`);', i));
    for (const imperative of ['must read', 'check first', 'every tick']) {
      expect(block.toLowerCase().includes(imperative) ? `instruction wording was added: ${imperative}` : '').toBe('');
    }
  });

  test('what the adapter manual points at **exists**', () => {
    // A stale manual makes people use a nonexistent API — worse than no document.
    const md = read('doc/adapter-authoring.md');
    for (const m of md.matchAll(/`(src\/[A-Za-z0-9_\-/]+\.ts)`/g)) {
      let ok = true;
      try { read(m[1]!); } catch { ok = false; }
      expect(ok ? '' : `missing file: ${m[1]}`).toBe('');
    }
    const at = read('src/adapter-tools.ts');
    for (const sym of ['AdapterHost', 'AdapterTool', 'ToolProvider', 'credentialAdapter', 'acquired', 'credential()']) {
      expect(at.includes(sym) ? '' : `symbol missing from adapter-tools.ts: ${sym}`).toBe('');
    }
    const gd = read('src/adapters/google-drive.ts');
    for (const sym of ['googleDriveToolProvider', 'googleDriveAccessProvider', 'credentialAdapter()']) {
      expect(gd.includes(sym) ? '' : `symbol missing from the reference implementation: ${sym}`).toBe('');
    }
  });

  test('the adapter manual\'s manifest example **parses with the current schema**, and its commands **exist in the current CLI**', async () => {
    // The test above (files and symbols exist) does not look at commands and examples — a stale example makes people use fields and flags that do not exist.
    const md = read('doc/adapter-authoring.md');
    const { parseManifest } = await import('../src/extension-manifest.ts');
    const blocks = [...md.matchAll(/```json\n([\s\S]*?)```/g)].map(m => m[1]!);
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      const r = parseManifest(b);
      expect(r.ok ? (r.manifest.kind === 'adapter' ? '' : `not an adapter example: ${r.manifest.kind}`) : `example does not match the schema: ${(r as { issues: string[] }).issues.join('; ')}`).toBe('');
    }
    // Flag names are found through the opt/need/flags[...] literals in cli.ts.
    const cli = read('src/cli.ts');
    // A command continued with a trailing `\` is joined into one line — flags on the continued second line must be seen too.
    const lines = [...md.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap(m => m[1]!.replace(/\\\n/g, ' ').split('\n')).map(l => l.split('#')[0]!.trim()).filter(l => l.startsWith('sedeon '));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      const [, cmd, sub] = l.split(/\s+/);
      // A subcommand is looked up inside that command's branch — the variable name differs per branch.
      const at = cli.indexOf(`if (cmd === '${cmd}')`);
      expect(at >= 0 ? '' : `no such command: sedeon ${cmd}`).toBe('');
      const next = cli.indexOf(`if (cmd === '`, at + 1);
      expect(cli.slice(at, next < 0 ? undefined : next).includes(`=== '${sub}'`) ? '' : `no such subcommand: sedeon ${cmd} ${sub}`).toBe('');
      for (const f of l.matchAll(/--([a-z][a-z0-9-]*)/g)) expect(cli.includes(`'${f[1]}'`) ? '' : `flag the CLI does not read: ${l} → --${f[1]}`).toBe('');
    }
    expect(md.includes('--module') ? 'the old install form (--module) is left in the manual' : '').toBe('');
  });

  test('the resource ID is built in one place (ACL, read log and ℛ(m) must use the same string)', () => {
    const src = read('src/adapters/google-drive.ts');
    const raw = src.split('\n').filter((l) =>
      !l.trimStart().startsWith('//')
      && /`google:document:\$\{/.test(l)
      && !l.includes('export function driveResourceId'));
    expect(raw).toEqual([]);
  });
});

// Function bodies are really sliced out (a top-level function ends at a `}` in column 0) — if the sliced length is short, the guard has become vacuous.
describe('extension install and load boundary', () => {
  const fnBody = (src: string, name: string): string => {
    const m = new RegExp(`(?:^|\\n)(?:export )?(?:async )?function ${name}\\(`).exec(src);
    if (!m) return '';
    const j = src.indexOf('\n}', m.index + 1);
    return src.slice(m.index, j < 0 ? undefined : j + 2);
  };
  const codeOnly = (text: string): string => text.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

  test('every install and load function runs in the order judgement → refusal check → import', () => {
    const CASES: Array<[string, string, string]> = [
      ['src/adapter-loader.ts', 'installAdapterPackage', 'judgeAdapter('],
      ['src/adapter-loader.ts', 'loadInstalledAdapter', 'judgeAdapter('],
      ['src/connector-loader.ts', 'installWith', 'judgeConnector('],
      ['src/connector-loader.ts', 'loadInstalledConnector', 'judgeConnector('],
    ];
    for (const [f, fn, judge] of CASES) {
      const body = codeOnly(fnBody(read(f), fn));
      expect(body.length, `${f}:${fn} body could not be sliced`).toBeGreaterThan(300);
      const a = body.indexOf(judge), b = body.indexOf('!admission.admitted'), c = body.indexOf('importChecked(');
      expect([a > 0, b > a, c > b], `${f}:${fn} — judgement ${a} · refusal check ${b} · import ${c}`).toEqual([true, true, true]);
    }
    for (const [f, judge] of [['src/adapter-loader.ts', 'judgeAdapter'], ['src/connector-loader.ts', 'judgeConnector']] as const) {
      const body = codeOnly(fnBody(read(f), judge));
      const r = body.indexOf('readPackage('), adm = body.indexOf('admitExtension(');
      expect([r > 0, adm > r, /\bimport\(/.test(body)], `${f}:${judge}`).toEqual([true, true, false]);
      expect(codeOnly(fnBody(read(f), 'importChecked')).includes('importAdmittedEntry('), `${f}:importChecked`).toBe(true);
    }
  });

  test('the import that loads code is only in extension-code-load.ts — loader, ledger and judgement have no variable-path import', () => {
    for (const f of ['src/adapter-loader.ts', 'src/connector-loader.ts', 'src/pack-loader.ts', 'src/pack-apply.ts', 'src/extension-installs.ts', 'src/extension-package.ts', 'src/extension-bootstrap.ts', 'src/access-bootstrap.ts']) {
      const bad = [...codeOnly(read(f)).matchAll(/\bimport\(\s*([^)]*)\)/g)].map(m => m[1]!.trim()).filter(arg => !/^'\.\/[a-z0-9/-]+\.ts'$/.test(arg));
      expect(bad, f).toEqual([]);
    }
    const cl = codeOnly(read('src/extension-code-load.ts'));
    expect([...cl.matchAll(/\bimport\(/g)].length).toBe(1);
    expect(cl).toContain('?sha=${read.content_sha256}');
  });

  test('there is no bypass option — no force or skipAdmission-like name in the policy table, ledger, loader or install routes', () => {
    const BYPASS = /\b(force|allowCommunity|allow_community|skipAdmission|skip_admission|trustLocal|trust_local|unsafe|noVerify|no_verify)\b/;
    for (const f of ['src/extension-package.ts', 'src/extension-installs.ts', 'src/extension-code-load.ts', 'src/adapter-loader.ts', 'src/connector-loader.ts', 'src/pack-loader.ts']) {
      expect(codeOnly(read(f)).split('\n').filter(l => BYPASS.test(l)), f).toEqual([]);
    }
    const server = read('src/server.ts');
    for (const route of ["app.post('/api/adapters', ", "app.post('/api/connectors', ", "app.post('/api/packs', ", "app.post('/api/adapters/preview'", "app.post('/api/connectors/preview'", "app.post('/api/packs/preview'"]) {
      const i = server.indexOf(route);
      expect(i, route).toBeGreaterThan(0);
      const body = server.slice(i, server.indexOf('\n  app.', i + 10));
      expect(BYPASS.test(codeOnly(body)) ? `${route} has a bypass name` : '').toBe('');
    }
  });

  test('the trust root is a code constant — no organization key or env lookup in the judgement file, and the official list is a nameless hash literal', () => {
    const code = codeOnly(read('src/extension-package.ts'));
    for (const n of ['org_keys', 'getVerifyKey', 'SEDEON_OFFICIAL', 'readFileSync(process']) expect(code.includes(n) ? n : '').toBe('');
    for (const k of ['OFFICIAL_PUBLISHER_KEY_THUMBPRINTS', 'OFFICIAL_PACK_HASHES']) {
      const m = code.match(new RegExp(`export const ${k}: readonly string\\[\\] = Object\\.freeze\\((\\[[^\\]]*\\])\\);`));
      expect(m ? 'ok' : `${k} 가 동결된 리터럴 배열이 아니다`).toBe('ok');
      // A nameless hash set — entries are only 64-character hex literals (pack names and editions are not written in src).
      expect([...m![1]!.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)].map(x => x[1] ?? x[2] ?? x[3]).filter(h => !/^[0-9a-f]{64}$/.test(h!)), k).toEqual([]);
    }
  });

  test('test-injection functions are absent from product call sites — injecting the official hash or decision order is possible only in tests', () => {
    const TEST_ONLY = ['installPackForTest', 'applyPackForTest', 'setDecideHookForTest', 'decidePackNeedForFixture'];
    const walk = (dir: string, acc: string[] = []): string[] => {
      for (const e of readdirSync(root + dir)) {
        const rel = `${dir}/${e}`;
        if (statSync(root + rel).isDirectory()) walk(rel, acc); else if (rel.endsWith('.ts')) acc.push(rel);
      }
      return acc;
    };
    const calls: string[] = [];
    for (const f of walk('src')) {
      const code = codeOnly(read(f));
      for (const fn of TEST_ONLY) {
        for (const m of code.matchAll(new RegExp(`\\b${fn}\\(`, 'g'))) {
          const before = code.slice(Math.max(0, m.index! - 40), m.index!);
          if (/function\s*$/.test(before)) continue;
          calls.push(`${f}: ${fn}`);
        }
      }
    }
    expect(calls).toEqual([]);
    // The definition must really exist — so that a rename does not make the guard vacuous.
    const defs = TEST_ONLY.filter(fn => walk('src').some(f => new RegExp(`function ${fn}\\(`).test(read(f))));
    expect(defs).toEqual(TEST_ONLY);
  });

  test('reserved kinds ⊇ built-in kinds — an installed package cannot have a built-in kind', async () => {
    const c = await import('../src/connectors.ts');
    const reserved = c.reservedConnectorKinds(), builtins = [...c.builtinConnectorKinds()];
    expect(builtins.length).toBeGreaterThan(5);
    expect(builtins.filter(k => !reserved.has(k))).toEqual([]);
  });
});
