import { join, resolve, sep } from 'node:path';

export interface WebMount {
  prefix: string;
  dir: string;
  title: string;
  /** The line the landing page shows for this mount. */
  description: string;
  source: string;
}

const REPO = join(import.meta.dir, '..');
export function defaultWebMounts(dirs: { console?: string; app?: string } = {}): WebMount[] {
  return [
    { prefix: '/console', dir: resolve(dirs.console ?? join(REPO, 'web', 'dist')), title: 'admin console', description: 'admin console for operators', source: 'web' },
    { prefix: '/app', dir: resolve(dirs.app ?? join(REPO, 'agent-web', 'dist')), title: 'app', description: 'app for people (inbox, tasks, reports)', source: 'agent-web' },
  ];
}

const COMMON_HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' };

/** Static files are served without authentication — the build output holds no secrets, and authentication is by token when the screen calls the API.
 *  assets/ is cached long as immutable because the build puts a hash in the file names. */
export async function serveWebMount(m: WebMount, url: URL): Promise<Response> {
  const path = url.pathname;
  if (path === m.prefix) return new Response(null, { status: 308, headers: { location: `${m.prefix}/${url.search}` } });
  if (!path.startsWith(`${m.prefix}/`)) return notFound();   // If URL resolution already collapsed the dot segment (%2e%2e), it is outside the prefix
  let rel: string;
  try { rel = decodeURIComponent(path.slice(m.prefix.length + 1)); } catch { return notFound(); }
  if (rel.includes('\0') || rel.includes('\\') || rel.split('/').some((s) => s === '..')) return notFound();
  const index = join(m.dir, 'index.html');
  if (!(await Bun.file(index).exists())) return notBuilt(m);
  if (rel !== '' && !rel.endsWith('/')) {
    const target = resolve(m.dir, rel);
    if (target !== m.dir && !target.startsWith(m.dir + sep)) return notFound();
    const f = Bun.file(target);
    if (await f.exists()) {
      const cache = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : rel === 'index.html' ? 'no-cache' : 'public, max-age=3600';
      return new Response(f, { headers: { ...COMMON_HEADERS, 'cache-control': cache } });
    }
    if (rel.startsWith('assets/')) return notFound();   // an asset not in the build output — returning the screen would put HTML where the script should be
  }
  return new Response(Bun.file(index), { headers: { ...COMMON_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
}

function notFound(): Response {
  return new Response('not found\n', { status: 404, headers: { ...COMMON_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
}

function notBuilt(m: WebMount): Response {
  return new Response(
    `The ${m.title} is not built on this server.\n\n`
    + `Build it from the repository:  cd ${m.source} && bun install && bun run build\n`
    + `(the container image already includes it), then reload ${m.prefix}/.\n`,
    { status: 404, headers: { ...COMMON_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
}

export function landingPage(mounts: readonly WebMount[]): Response {
  const links = mounts.map((m) => `<li><a href="${m.prefix}/">${m.prefix}/</a> — ${m.description}</li>`).join('\n');
  const html = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>sedeon</title>`
    + `<meta name="viewport" content="width=device-width, initial-scale=1"></head>\n`
    + `<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; line-height: 1.5">\n`
    + `<h1>sedeon</h1>\n<p>This server hosts:</p>\n<ul>\n${links}\n<li><a href="/health">/health</a> — server status</li>\n</ul>\n</body></html>\n`;
  return new Response(html, { headers: { ...COMMON_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
}
