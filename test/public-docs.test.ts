import { test, expect, describe } from 'bun:test';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { domainHits } from './_domain-words.ts';

const ROOT = join(import.meta.dir, '..');
export const PUBLIC_DOCS = [
  'README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'doc/install.md', 'doc/configuration.md', 'doc/runbook.md',
  'doc/security-model.md', 'doc/data-flows.md', 'doc/known-limitations.md', 'doc/https.md', 'doc/mcp-clients.md',
  'examples/work-items/README.md', 'examples/work-items/work_items/README.md', 'examples/work-items/work_queue/README.md',
  'doc/adapter-authoring.md', 'doc/pack-authoring.md',
  '.github/ISSUE_TEMPLATE/config.yml', '.github/ISSUE_TEMPLATE/bug.yml', '.github/ISSUE_TEMPLATE/install.yml',
  '.github/ISSUE_TEMPLATE/docs.yml', '.github/ISSUE_TEMPLATE/proposal.yml',
] as const;

const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

function proseLines(md: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of md.split('\n')) {
    const m = /^\s*(```|~~~)/.exec(line);
    if (m) { fence = fence === null ? m[1]! : (fence === m[1] ? null : fence); continue; }
    if (fence === null) out.push(line);
  }
  return out;
}

export function headingAnchors(md: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const line of proseLines(md)) {
    const h = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!h) continue;
    const text = h[1]!.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*]/g, '');
    const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

export function linkTargets(md: string): string[] {
  const out: string[] = [];
  for (const line of proseLines(md)) {
    const noCode = line.replace(/`[^`]*`/g, '');
    for (const m of noCode.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) out.push(m[1]!);
  }
  return out;
}

export function linkProblems(from: string, md: string, readDoc: (p: string) => string | null, allowedDocs: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const target of linkTargets(md)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const [pathPart, anchor] = target.split('#', 2) as [string, string | undefined];
    const file = pathPart === '' ? from : relative(ROOT, resolve(ROOT, dirname(from), pathPart));
    const body = readDoc(file);
    if (body === null) { problems.push(`${from}: '${target}' — no such file`); continue; }
    if (/^doc\/.*\.md$/.test(file) && !allowedDocs.has(file)) problems.push(`${from}: '${target}' — not a public document`);
    if (anchor && file.endsWith('.md') && !headingAnchors(body).has(anchor)) problems.push(`${from}: '${target}' — no heading for #${anchor}`);
  }
  return problems;
}

const INTERNAL_PATTERNS: Array<[string, RegExp]> = [
  ['run name', /\brun\d{1,2}[a-z]?\b/i],
  ['decision id', /\b[D]-\d{1,2}\b/],
  ['verdict row id', /\bX\d{1,2}\b/],
  ['release candidate id', /\bRC\d\b/],
  ['internal document', /release-scope|run\d+-results|run\d+-design|open-source-launch-research|next-session/],
  ['personal path', /\/Users\/|~\/Works\//],
  // The project's own contact address (CODE_OF_CONDUCT.md) is the one Gmail address allowed.
  ['personal address', /(?<![\w.+-])(?!sedeon\.project@gmail\.com)[\w.+-]*@gmail\.com/i],
  ['owner name', /Ghiwook|기욱/],
  ['review channel', /ChatGPT|Claude-Session/],
];
export function internalHits(md: string): string[] {
  const out: string[] = [];
  md.split('\n').forEach((line, i) => {
    for (const [what, re] of INTERNAL_PATTERNS) if (re.test(line)) out.push(`${i + 1}: ${what}`);
    const w = domainHits(line);
    if (w.length) out.push(`${i + 1}: domain word ${w.join(',')}`);
  });
  return out;
}

const joinContinuations = (md: string): string => md.replace(/\\\n\s*/g, ' ');

export function cliCommands(md: string): string[] {
  const t = joinContinuations(md);
  const out = new Set<string>();
  for (const m of t.matchAll(/\bdocker compose run\b[^\n]*?\sserver\s+([a-z][a-z-]*)/g)) out.add(m[1]!);
  for (const m of t.matchAll(/\bsrc\/cli\.ts\s+([a-z][a-z-]*)/g)) out.add(m[1]!);
  for (const m of t.matchAll(/`sedeon ([a-z][a-z-]*)/g)) out.add(m[1]!);
  return [...out].sort();
}

/** REST paths written in docs (query and trailing punctuation removed). Only our server's paths — when what precedes is empty, $API · localhost · server, or an elided host ('...' or '…'). '/api/…' on other hosts (e.g. a verdict API address) is not examined. */
export function restPaths(md: string): string[] {
  const out = new Set<string>();
  for (const m of md.matchAll(/\/api\/[A-Za-z0-9_\-/:<>.{}$]+/g)) {
    const before = md.slice(0, m.index).split(/[\s"'`(=]/).pop() ?? '';
    const ours = before === '' || /^(\.\.\.|…)$/.test(before) || /^\$\{?API\}?$/.test(before) || /^(https?:\/\/)?(localhost|127\.0\.0\.1|server)(:\d+)?$/.test(before);
    if (ours) out.add(m[0]!.replace(/[.,:]+$/, ''));
  }
  return [...out].filter((p) => p.split('/').filter(Boolean).length >= 2).sort();   // a grouped notation like '/api/*' is not a path
}

const isPlaceholder = (seg: string): boolean => /^:|^<.*>$|^\$|^\{.*\}$|:|…|\.\.\./.test(seg);
export function routeMatches(docPath: string, routes: readonly string[]): boolean {
  const d = docPath.split('/').filter(Boolean);
  return routes.some((r) => {
    const s = r.split('/').filter(Boolean);
    if (s.length !== d.length) return false;
    return s.every((seg, i) => seg === d[i] || isPlaceholder(seg) || isPlaceholder(d[i]!));
  });
}

/** Routes registered in server source. A ':action' route takes only the words its handler compares the action with
 *  (any other word gets a 400), so it becomes one route per word and a misspelt word in a doc fails.
 *  A handler whose words cannot be read throws, so the check does not quietly accept any word. */
export function serverRoutes(src: string): string[] {
  const calls = [...src.matchAll(/app\.(?:get|post|put|patch|delete)\('([^']+)'/g)];
  return calls.flatMap((m, k) => {
    const route = m[1]!;
    if (!route.split('/').includes(':action')) return [route];
    const body = src.slice(m.index, calls[k + 1]?.index ?? src.length);
    const v = /(?:const|let)\s+(\w+)\s*=\s*c\.req\.param\('action'\)/.exec(body)?.[1];
    const words = v ? [...new Set([...body.matchAll(new RegExp(`(?<![\\w.$])${v}\\s*[!=]==\\s*'([a-z][a-z-]*)'`, 'g'))].map((w) => w[1]!))] : [];
    if (words.length === 0) throw new Error(`${route}: cannot read the words its handler compares the action with`);
    return words.map((w) => route.split('/').map((s) => (s === ':action' ? w : s)).join('/'));
  });
}

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (/\.(ts|sql)$/.test(name)) out.push(p);
  }
  return out;
}

describe('public docs guard', () => {
  const docs = PUBLIC_DOCS.map((p) => ({ path: p as string, text: read(p) }));
  const allowed = new Set<string>(PUBLIC_DOCS);
  const readDoc = (p: string): string | null => (existsSync(join(ROOT, p)) && statSync(join(ROOT, p)).isFile() ? read(p) : null);

  test('public docs are in English (no Hangul)', () => {
    const hits = docs.flatMap((d) => d.text.split('\n').flatMap((l, i) => (/[ᄀ-ᇿ㄰-㆏가-힣]/.test(l) ? [`${d.path}:${i + 1}`] : [])));
    expect(hits).toEqual([]);
  });

  test('relative links are alive and point only to public docs', () => {
    expect(docs.flatMap((d) => linkProblems(d.path, d.text, readDoc, allowed))).toEqual([]);
  });

  test('no internal records, personal information or domain words', () => {
    expect(docs.flatMap((d) => internalHits(d.text).map((h) => `${d.path}:${h}`))).toEqual([]);
  });

  test('SEDEON_* setting names written in docs exist in src or are read by compose.yaml', () => {
    const src = srcFiles(join(ROOT, 'src')).map((f) => readFileSync(f, 'utf8')).join('\n');
    // A setting of the deployment itself (the HTTPS proxy, the published port) is read by compose.yaml, not by src.
    const composeRead = new Set([...read('compose.yaml').matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!));
    const missing = docs.flatMap((d) => [...new Set(d.text.match(/\bSEDEON_[A-Z0-9_]*[A-Z0-9]\b/g) ?? [])]
      .filter((n) => !src.includes(n) && !composeRead.has(n)).map((n) => `${d.path}: ${n}`));
    expect(missing).toEqual([]);
  });

  test('CLI commands written in docs exist in cli.ts', () => {
    const cli = read('src/cli.ts');
    const known = new Set([...cli.matchAll(/cmd === '([a-z][a-z0-9-]*)'/g)].map((m) => m[1]!));
    const found = docs.flatMap((d) => cliCommands(d.text).map((c) => ({ d: d.path, c })));
    expect(found.length).toBeGreaterThan(5);   // the judge actually reads commands (0 means the regex missed)
    expect(found.filter((x) => !known.has(x.c)).map((x) => `${x.d}: ${x.c}`)).toEqual([]);
  });

  test('REST paths written in docs exist in server routes', () => {
    const routes = serverRoutes(read('src/server.ts'));
    const found = docs.flatMap((d) => restPaths(d.text).map((p) => ({ d: d.path, p })));
    expect(found.length).toBeGreaterThan(5);
    expect(found.filter((x) => !routeMatches(x.p, routes)).map((x) => `${x.d}: ${x.p}`)).toEqual([]);
  });

  test('what the judging function catches (synthetic text)', () => {
    const a = headingAnchors('# Install guide\n## Part 6 — Before you rely on it\n### 2.1 People and their tokens\n## `/health`\n```sh\n# not a heading\n```\n## Health\n');
    expect([...a]).toEqual(['install-guide', 'part-6--before-you-rely-on-it', '21-people-and-their-tokens', 'health', 'health-1']);
    const files: Record<string, string> = { 'doc/a.md': '# Title\n', 'doc/internal.md': '# X\n' };
    const rd = (p: string): string | null => files[p] ?? null;
    const ok = new Set(['doc/a.md']);
    expect(linkProblems('doc/b.md', '[x](a.md#title) `[y](gone.md)`', rd, ok)).toEqual([]);
    expect(linkProblems('doc/b.md', '[x](gone.md)', rd, ok)).toEqual(["doc/b.md: 'gone.md' — no such file"]);
    expect(linkProblems('doc/b.md', '[x](a.md#nope)', rd, ok)).toEqual(["doc/b.md: 'a.md#nope' — no heading for #nope"]);
    expect(linkProblems('doc/b.md', '[x](internal.md)', rd, ok)).toEqual(["doc/b.md: 'internal.md' — not a public document"]);
    expect(internalHits('run18\nD-11\nX11\nRC1\nrelease-scope\n/Users/x\na@gmail.com\nChatGPT\nthe deskwell queue')).toHaveLength(9);
    expect(internalHits('A runbook. Ed25519 keys. The X-Hub-Signature-256 header. 3D printing.')).toEqual([]);
    expect(internalHits('Email [sedeon.project@gmail.com](mailto:sedeon.project@gmail.com).')).toEqual([]);
    expect(internalHits('x.sedeon.project@gmail.com\nsedeon.project.x@gmail.com\nsedeonproject@gmail.com\nan @gmail.com address')).toHaveLength(4);
    expect(cliCommands('```sh\ndocker compose run --rm -e T -e SEDEON_API_URL=http://server:8787 server \\\n  resident add agent:x\nbun run src/cli.ts keys init\n```\nRun `sedeon mcp` here.'))
      .toEqual(['keys', 'mcp', 'resident']);
    const routes = ['/api/agents/:id/suspend', '/api/adapters/:provider/:action', '/api/outbox/deliveries'];
    expect(routeMatches('/api/agents/agent:helper/suspend', routes)).toBe(true);
    expect(routeMatches('/api/adapters/<provider>/disable', routes)).toBe(true);
    expect(routeMatches('/api/outbox/deliveries', routes)).toBe(true);
    expect(routeMatches('/api/agents/agent:helper/pause', routes)).toBe(false);
    expect(restPaths('POST "$API/api/agents/agent:helper/suspend" and `/api/outbox/deliveries`. `/api/*` is open.')).toEqual(['/api/agents/agent:helper/suspend', '/api/outbox/deliveries']);
    expect(restPaths('judge at https://openrouter.ai/api/alpha/decisions · curl http://localhost:8787/api/org-nodes')).toEqual(['/api/org-nodes']);
    expect(restPaths('`.../api/widgets/<id>/open` or …/api/widgets/w1, not https://example.com/.../api/x/y')).toEqual(['/api/widgets/<id>/open', '/api/widgets/w1']);
    const src = [
      "app.post('/api/widgets/:id/:action', async (c) => {",
      "  const action = c.req.param('action'), id = c.req.param('id');",
      "  if (typeof body.action !== 'string' || (action !== 'open' && action !== 'close')) return c.json({ error: 'bad action' }, 400);",
      '});',
      "app.get('/api/widgets/:id', (c) => c.json({}));",
    ].join('\n');
    const expanded = serverRoutes(src);
    expect(expanded).toEqual(['/api/widgets/:id/open', '/api/widgets/:id/close', '/api/widgets/:id']);
    expect(routeMatches('/api/widgets/w1/close', expanded)).toBe(true);
    expect(routeMatches('/api/widgets/<id>/<action>', expanded)).toBe(true);
    expect(routeMatches('/api/widgets/w1/closed', expanded)).toBe(false);
    expect(() => serverRoutes("app.post('/api/widgets/:id/:action', (c) => c.json({}));")).toThrow('cannot read the words');
  });
});
