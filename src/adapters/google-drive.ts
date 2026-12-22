import { assertUnsealed } from '../seal.ts';
import type { AccessProvider, ResourceRef, AclSnapshot, AccessObserveCtx } from '../access.ts';
import type { AdapterHost, AdapterTool, ToolProvider } from '../adapter-tools.ts';
import type { DB } from '../db.ts';
import { createSign, createHash } from 'node:crypto';
import { z } from 'zod';
import { windowNote, type ListWindow } from '../list-window.ts';
import { cliCommand } from '../cli-hint.ts';

type HttpInit = { method?: string; headers: Record<string, string>; body?: string };
type HttpFetch = (url: string, init: HttpInit) => Promise<{ status: number; json(): Promise<unknown>; text?(): Promise<string> }>;
let _http: HttpFetch | null = null;

/** The commands that store the credential a refusal below is missing, printed the way the reader runs the CLI. */
function oauthBundlePut(org_id: string | undefined): string {
  return cliCommand(`credential put --org ${org_id || '<id>'} --adapter google_drive --kind oauth_refresh --expires-days 90`,
    { token: true, stdin: 'bundle.json' });
}
function saKeyPut(org_id: string | undefined, agent_id: string | null | undefined): string {
  return cliCommand(`credential put --org ${org_id || '<id>'} --agent ${agent_id ?? '<resident>'} --adapter google_drive --kind sa_key --expires-days 90`,
    { token: true, stdin: 'key.json' });
}
export function setGoogleDriveHttp(fn: HttpFetch | null): void { assertUnsealed('setGoogleDriveHttp'); _http = fn; }
function http(): HttpFetch {
  return _http ?? ((url, init) => fetch(url, init) as unknown as ReturnType<HttpFetch>);
}

export interface CredentialProvider { getToken(org_id: string, adapter: string): Promise<string | null> }

export interface GoogleOAuthBundle { client_id: string; client_secret: string; refresh_token: string }

// The cache key follows the credential, not the caller — a single shared key would let org B use org A's observer token.
const _tokCache = new Map<string, { token: string; exp: number }>();
export function resetGoogleDriveTokenCache(): void { _tokCache.clear(); }

async function exchangeRefreshToken(b: GoogleOAuthBundle, nowMs: number, cacheKey: string): Promise<string | null> {
  const hit = _tokCache.get(cacheKey);
  if (hit && nowMs < hit.exp - 60_000) return hit.token;
  const body = new URLSearchParams({ client_id: b.client_id, client_secret: b.client_secret, refresh_token: b.refresh_token, grant_type: 'refresh_token' }).toString();
  const res = await http()('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  if (res.status !== 200) throw new Error(`google oauth token refresh ${res.status}`);
  const j = await res.json() as { access_token?: string; expires_in?: number };
  if (!j.access_token) return null;
  _tokCache.set(cacheKey, { token: j.access_token, exp: nowMs + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

function envOAuthBundle(): GoogleOAuthBundle | null {
  const client_id = process.env['GOOGLE_OAUTH_CLIENT_ID'], client_secret = process.env['GOOGLE_OAUTH_CLIENT_SECRET'];
  const refresh_token = process.env['GOOGLE_OAUTH_REFRESH_TOKEN'];
  return client_id && client_secret && refresh_token ? { client_id, client_secret, refresh_token } : null;
}
async function mintAccessTokenViaRefresh(nowMs: number): Promise<string | null> {
  const b = envOAuthBundle();
  return b ? exchangeRefreshToken(b, nowMs, 'env::oauth') : null;
}

const envCredentialProvider: CredentialProvider = {
  async getToken(_org_id, adapter) {
    if (adapter !== 'google_drive') return null;
    const raw = process.env['GOOGLE_DRIVE_TOKEN'];
    if (raw) return raw;
    return mintAccessTokenViaRefresh(Date.now());
  },
};
let _cred: CredentialProvider | null = null;
export function setGoogleDriveCredentialProvider(p: CredentialProvider | null): void { assertUnsealed('setGoogleDriveCredentialProvider'); _cred = p; }
function creds(): CredentialProvider { return _cred ?? envCredentialProvider; }
export async function resolveGoogleDriveToken(org_id: string): Promise<string | null> {
  return creds().getToken(org_id, 'google_drive');
}

const _denied = new Set<string>();
function denyNoCredential(what: string, org_id: string, why: string, fix: string): void {
  const k = `${what}::${org_id}::${why}`;
  if (_denied.has(k)) return;
  _denied.add(k);
  console.error(`[access] no ${what} credential in the DB (org='${org_id || '-'}', reason=${why}) — refusing. `
    + `Falling back to the process-wide env would erase which principal is acting. To fix: ${fix}`);
}
export function resetGoogleDriveCredentialWarnings(): void { _denied.clear(); }

/** If there is no row, refuse rather than fall back to env — it is a process-wide credential, so falling back would observe ACLs through another tenant's eyes. */
export function makeGoogleDriveDbCredentialProvider(sql: DB, kek?: Buffer | null): CredentialProvider {
  return {
    async getToken(org_id, adapter): Promise<string | null> {
      if (adapter !== 'google_drive') return null;
      const { resolveCredential } = await import('../agent-credentials.ts');
      const { cred, miss } = await resolveCredential(sql, { org_id, adapter }, kek);
      if (!cred) {
        denyNoCredential('observer', org_id, miss,
          oauthBundlePut(org_id));
        return null;
      }
      if (cred.kind === 'raw_token') return cred.secret;
      const b = JSON.parse(cred.secret) as GoogleOAuthBundle;
      // The row id is the key — rotation creates a new row, so the cache invalidates itself.
      return exchangeRefreshToken(b, Date.now(), `db::${cred.id}`);
    },
  };
}

type IdentityMap = (subject: string) => (string | null) | Promise<string | null>;
let _idmap: IdentityMap | null = null;
export function setGoogleDriveIdentityMap(fn: IdentityMap | null): void { assertUnsealed('setGoogleDriveIdentityMap'); _idmap = fn; }
async function resolveEmail(subject: string): Promise<string | null> {
  if (_idmap) return _idmap(subject);
  return subject.includes('@') ? subject : null;
}

interface DrivePermission { type?: string; role?: string; emailAddress?: string; domain?: string }

/** Name that stands for link sharing (type=anyone) in the principal list. No `@`, so it cannot mix with emails. */
export const ANYONE_SUBJECT = '*anyone';
export const groupSubject = (email: string): string => `group:${email}`;
export const domainSubject = (domain: string): string => `domain:${domain.toLowerCase()}`;

export const DRIVE_PERMISSION_MAX_PAGES = 50;

/** Follows to the last page, and past the cap it throws instead of keeping a partial list — a missing principal would silently become 'no access' and be caught by revocation detection as a reduction that never happened. */
async function listPermissions(fileId: string, token: string): Promise<DrivePermission[]> {
  const out: DrivePermission[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < DRIVE_PERMISSION_MAX_PAGES; page++) {
    const q = new URLSearchParams({
      fields: 'nextPageToken,permissions(type,role,emailAddress,domain)', supportsAllDrives: 'true', pageSize: '100',
      ...(pageToken ? { pageToken } : {}),
    });
    const res = await http()(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?${q}`,
      { headers: { Authorization: `Bearer ${token}` } });
    if (res.status !== 200) throw new Error(`google drive permissions.list ${res.status}`);
    const body = await res.json() as { permissions?: DrivePermission[]; nextPageToken?: string };
    out.push(...(body.permissions ?? []));
    if (!body.nextPageToken) return out;
    pageToken = body.nextPageToken;
  }
  throw new Error(`google drive permissions.list: more than ${DRIVE_PERMISSION_MAX_PAGES * 100} permissions — an incomplete ACL is not recorded`);
}

/** A group's members cannot be expanded, so it is refused but reported separately in unresolved_groups — to distinguish it from a silent 'not shared'. */
export function explainDriveAccess(snapshot: AclSnapshot, email: string | null):
  { allow: boolean; basis: 'anyone' | 'user' | 'domain' | null; unresolved_groups: string[] } {
  const perms = (snapshot as DrivePermission[] | null) ?? [];
  const unresolved_groups = perms.filter(p => p.type === 'group' && p.emailAddress).map(p => p.emailAddress!);
  if (perms.some(p => p.type === 'anyone')) return { allow: true, basis: 'anyone', unresolved_groups };
  if (!email) return { allow: false, basis: null, unresolved_groups };
  if (perms.some(p => p.type === 'user' && p.emailAddress === email)) return { allow: true, basis: 'user', unresolved_groups };
  const at = email.lastIndexOf('@');
  const dom = at >= 0 ? email.slice(at + 1).toLowerCase() : '';
  if (dom && perms.some(p => p.type === 'domain' && (p.domain ?? '').toLowerCase() === dom)) return { allow: true, basis: 'domain', unresolved_groups };
  return { allow: false, basis: null, unresolved_groups };
}

export const googleDriveAccessProvider: AccessProvider = {
  provider(): string { return 'google'; },
  // Not tuned through a vendor env — the operational cap is set by the vendor-neutral SEDEON_ACCESS_MAX_STALENESS_MS (0 means everything is immediate) or the per-call maxStalenessMs.
  freshnessMs(): number { return 3_600_000; },
  async snapshot(resource: ResourceRef, ctx?: AccessObserveCtx): Promise<AclSnapshot> {
    const token = await resolveGoogleDriveToken(ctx?.org_id ?? '');
    if (!token) throw new Error('google drive: no credential');
    return listPermissions(resource.id, token);
  },
  async project(snapshot: AclSnapshot, subject: string): Promise<boolean> {
    const email = await resolveEmail(subject);
    if (!email) return false;                     // Vendor Mapping failed → no access (conservative)
    return explainDriveAccess(snapshot, email).allow;
  },
  /** Every share that project recognizes is carried as a principal — if the rules diverged, a share could vanish without appearing in revocation detection's reduction list. */
  subjects(snapshot: AclSnapshot): string[] {
    const perms = (snapshot as DrivePermission[] | null) ?? [];
    const out: string[] = [];
    for (const p of perms) {
      if (p.type === 'anyone') out.push(ANYONE_SUBJECT);
      else if (p.type === 'user' && p.emailAddress) out.push(p.emailAddress);
      else if (p.type === 'group' && p.emailAddress) out.push(groupSubject(p.emailAddress));
      else if (p.type === 'domain' && p.domain) out.push(domainSubject(p.domain));
    }
    return [...new Set(out)];
  },
  async canAccess(subject: string, resource: ResourceRef, ctx?: AccessObserveCtx): Promise<boolean> {
    return this.project(await this.snapshot(resource, ctx), subject);
  },
};

/** Not registered by import alone — it is called at boot so the recall path does not load this adapter unconditionally. */
export async function registerGoogleDriveAccessProvider(): Promise<void> {
  const { registerAccessProvider } = await import('../access.ts');
  registerAccessProvider(googleDriveAccessProvider);
  // Tool supply is registered here too — there are several callers, and keeping it separate would let one of them miss it.
  const { registerToolProvider } = await import('../adapter-tools.ts');
  registerToolProvider(googleDriveToolProvider);
}

interface SAKey { client_email: string; private_key: string; token_uri: string }

export interface SAKeyProvider {
  getKey(org_id: string, agent_id: string | undefined, adapter: string): Promise<SAKey | null>;
}
const envSAKeyProvider: SAKeyProvider = {
  async getKey(_org_id, _agent_id, adapter) {
    if (adapter !== 'google_drive') return null;
    const b64 = process.env['GOOGLE_SA_KEY_B64'];
    if (!b64) return null;
    const j = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    return { client_email: j.client_email, private_key: j.private_key, token_uri: j.token_uri };
  },
};
let _saKeyProv: SAKeyProvider | null = null;
export function setGoogleDriveSAKeyProvider(p: SAKeyProvider | null): void { assertUnsealed('setGoogleDriveSAKeyProvider'); _saKeyProv = p; }

/** Refuse if the resident has no key — falling back to an env key would read under another robot's identity. */
export function makeGoogleDriveDbSAKeyProvider(sql: DB, kek?: Buffer | null): SAKeyProvider {
  return {
    async getKey(org_id, agent_id, adapter): Promise<SAKey | null> {
      if (adapter !== 'google_drive') return null;
      const { resolveCredential } = await import('../agent-credentials.ts');
      const { cred, miss } = await resolveCredential(sql, { org_id, agent_id: agent_id ?? null, adapter }, kek);
      if (!cred) {
        denyNoCredential(`robot (resident ${agent_id ?? '-'})`, org_id, miss,
          saKeyPut(org_id, agent_id));
        return null;
      }
      const j = JSON.parse(cred.secret) as SAKey;
      return { client_email: j.client_email, private_key: j.private_key, token_uri: j.token_uri };
    },
  };
}
function loadSAKey(org_id: string, agent_id?: string): Promise<SAKey | null> {
  return (_saKeyProv ?? envSAKeyProvider).getKey(org_id, agent_id, 'google_drive');
}
const b64url = (buf: Buffer | string): string =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Split per principal (org, resident) — a single shared entry would let one principal use the token another obtained first.
const _saTok = new Map<string, { token: string; exp: number }>();
// The credential fingerprint goes into the key — splitting by principal alone would keep using a token obtained with the old key until it expires (up to an hour) even after the key is replaced.
const saCacheKey = (org_id: string, agent_id: string | undefined, scope: string, key: SAKey): string =>
  `${org_id}::${agent_id ?? ''}::${scope}::${createHash('sha256').update(key.private_key).digest('hex').slice(0, 16)}`;
export function resetGoogleSaTokenCache(): void { _saTok.clear(); }

export async function mintServiceAccountToken(
  scope = 'https://www.googleapis.com/auth/drive.readonly', nowMs = Date.now(),
  subject: { org_id?: string; agent_id?: string } = {},
): Promise<string | null> {
  const org = subject.org_id ?? '';
  const key = await loadSAKey(org, subject.agent_id);
  if (!key) return null;
  const ck = saCacheKey(org, subject.agent_id, scope, key);
  const hit = _saTok.get(ck);
  if (hit && nowMs < hit.exp - 60_000) return hit.token;
  const iat = Math.floor(nowMs / 1000), exp = iat + 3600;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: key.client_email, scope, aud: key.token_uri, iat, exp }));
  const signingInput = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256'); signer.update(signingInput);
  const assertion = `${signingInput}.${b64url(signer.sign(key.private_key))}`;
  const res = await http()(key.token_uri, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
  });
  if (res.status !== 200) throw new Error(`SA token ${res.status}`);
  const j = await res.json() as { access_token?: string; expires_in?: number };
  if (!j.access_token) return null;
  _saTok.set(ck, { token: j.access_token, exp: nowMs + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

export async function robotReadText(
  fileId: string, nowMs = Date.now(), subject: { org_id?: string; agent_id?: string } = {},
  log?: DB,
): Promise<string> {
  const token = await mintServiceAccountToken(undefined, nowMs, subject);
  if (!token) {
    throw new Error(`robot: resident '${subject.agent_id ?? '-'}' has no google_drive credential`
      + ` (org='${subject.org_id ?? '-'}') — store one with: ${saKeyPut(subject.org_id, subject.agent_id)}`);
  }
  const H = { Authorization: `Bearer ${token}` };
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;
  // Recorded only after the body was actually received — an attempt (403, 404) is not an acquisition.
  const logRead = async (): Promise<void> => {
    if (!log || !subject.agent_id) return;
    const { recordResourceReads } = await import('../resource-reads.ts');
    await recordResourceReads(log, {
      agent_id: subject.agent_id, ...(subject.org_id ? { org_id: subject.org_id } : {}),
      entries: [{ resource_id: driveResourceId(fileId), via: 'content' }],
      site: 'robot', t: nowMs,          // t is ms — do not divide to seconds
    });
  };
  // files.export does not accept supportsAllDrives (its only parameter is mimeType) — attach it only to get, create and update.
  const ex = await fetch(`${base}/export?mimeType=text%2Fplain`, { headers: H });
  if (ex.status === 200) { const body = await ex.text(); await logRead(); return body; }
  // 403 fileNotExportable (= not a Google Doc) → fall back to media download
  const md = await fetch(`${base}?alt=media&supportsAllDrives=true`, { headers: H });
  if (md.status === 200) { const body = await md.text(); await logRead(); return body; }
  throw new Error(`robot read ${ex.status}/${md.status}: ${(await md.text()).slice(0, 80)}`);
}

// Resource IDs are built only here — capability, read record and memory provenance must be the same string for the subset check to be right.
export function driveResourceId(fileId: string): string { return `google:document:${fileId}`; }

export function parseDriveResourceId(resource_id: string): string | null {
  const m = /^google:document:(.+)$/.exec(resource_id);
  return m ? m[1]! : null;
}

/** Returns only one page — robotListFilesPage tells whether more exist. */
export async function robotListFiles(
  subject: { org_id?: string; agent_id?: string } = {},
  opts: { limit?: number; nowMs?: number; page_token?: string } = {},
): Promise<Array<{ resource_id: string; name: string; mime_type: string }>> {
  return (await robotListFilesPage(subject, opts)).rows;
}

export const DRIVE_LIST_DEFAULT_LIMIT = 50;
export const DRIVE_LIST_MAX_LIMIT = 200;
export const DRIVE_LIST_ORDER = 'most recently modified first';

export interface DriveListPage {
  rows: Array<{ resource_id: string; name: string; mime_type: string }>;
  next_page_token: string | null;
  incomplete_search: boolean;
  window: ListWindow;
}

/** Shared drives are scanned too (corpora=allDrives) — the folders where the service account can create documents are in shared drives. */
export async function robotListFilesPage(
  subject: { org_id?: string; agent_id?: string } = {},
  opts: { limit?: number; nowMs?: number; page_token?: string } = {},
): Promise<DriveListPage> {
  const nowMs = opts.nowMs ?? Date.now();
  const token = await mintServiceAccountToken(undefined, nowMs, subject);
  if (!token) {
    throw new Error(`robot: resident '${subject.agent_id ?? '-'}' has no google_drive credential`
      + ` (org='${subject.org_id ?? '-'}') — store one with: ${saKeyPut(subject.org_id, subject.agent_id)}`);
  }
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? DRIVE_LIST_DEFAULT_LIMIT), 1), DRIVE_LIST_MAX_LIMIT);
  const q = new URLSearchParams({
    pageSize: String(limit),
    fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType)',
    orderBy: 'modifiedTime desc',
    q: 'trashed = false',      // The trash is not in ℛ(a,t) — reading it gives 404 and the resident does not know why
    corpora: 'allDrives', includeItemsFromAllDrives: 'true', supportsAllDrives: 'true',
    ...(opts.page_token ? { pageToken: opts.page_token } : {}),
  });
  const r = await http()(`https://www.googleapis.com/drive/v3/files?${q}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (r.status !== 200) throw new Error(`robot list ${r.status}: ${(r.text ? await r.text() : '').slice(0, 80)}`);
  const j = (await r.json()) as { files?: Array<{ id: string; name: string; mimeType: string }>; nextPageToken?: string; incompleteSearch?: boolean };
  const rows = (j.files ?? []).map((f) => ({
    resource_id: driveResourceId(f.id), name: f.name, mime_type: f.mimeType,
  }));
  const next = typeof j.nextPageToken === 'string' && j.nextPageToken ? j.nextPageToken : null;
  return {
    rows, next_page_token: next, incomplete_search: j.incompleteSearch === true,
    window: { shown: rows.length, total: null, omitted: null, more: next !== null, limit, order: DRIVE_LIST_ORDER },
  };
}

export function driveListText(page: DriveListPage, continued = false): string {
  const hint = page.next_page_token ? `next page: drive.list_files {"page_token":"${page.next_page_token}"}` : undefined;
  let head = windowNote(page.window, continued ? 'remaining Drive items' : 'Drive items', hint);
  if (page.incomplete_search) head += ' · Drive reports this search was incomplete (some shared drives were not searched) — items may be missing';
  return [head, ...page.rows.map((r) => `${r.resource_id}  ${r.name}  (${r.mime_type})`)].join('\n');
}

export const googleDriveToolProvider: ToolProvider = {
  provider(): string { return 'drive'; },     // Tool namespace. A different axis from AccessProvider's 'google' (the ResourceRef prefix)
  credentialAdapter(): string { return 'google_drive'; },   // `agent_credentials.adapter` — differs from the namespace
  async toolsFor(host: AdapterHost): Promise<AdapterTool[]> {
    if (!(await host.credential())) return [];
    return [
      {
        name: 'drive.list_files',
        outbound: false,
        description: 'List the Drive documents and folders this resident can actually reach — each as a resource_id plus its name — '
          + `most recently modified first, up to limit per call (default ${DRIVE_LIST_DEFAULT_LIMIT}, max ${DRIVE_LIST_MAX_LIMIT}). Shared drives you belong to are included. `
          + 'The first line says how many are shown and whether more exist; when more exist it gives a page_token — call again with it for the next page. '
          + 'All pages together are the boundary: a document nobody shared with your service identity appears on no page, but a document missing from one page may be on the next. '
          + 'Folders appear too (type ends in .folder) and have no text to read. '
          + 'Listing is not reading: nothing is recorded as read until you fetch content.',
        inputSchema: {
          limit: z.number().int().min(1).max(DRIVE_LIST_MAX_LIMIT).optional().describe(`max items per page (default ${DRIVE_LIST_DEFAULT_LIMIT}, max ${DRIVE_LIST_MAX_LIMIT})`),
          page_token: z.string().min(1).optional().describe('the page_token the previous page\'s first line gave — returns the next page'),
        },
        async handler(input, host): Promise<{ content: string }> {
          const pageToken = typeof input['page_token'] === 'string' && input['page_token'] ? input['page_token'] : undefined;
          const page = await robotListFilesPage(
            { ...(host.ctx.org_id ? { org_id: host.ctx.org_id } : {}), ...(host.ctx.agent_id ? { agent_id: host.ctx.agent_id } : {}) },
            { ...(typeof input['limit'] === 'number' ? { limit: input['limit'] } : {}), ...(pageToken ? { page_token: pageToken } : {}) },
          );
          if (page.rows.length === 0 && !page.window.more && !page.incomplete_search && !pageToken) {
            return { content: 'No Drive documents are reachable by this resident — nothing is shared with your service identity. This is not an error: it means your ℛ(a,t) is empty here.' };
          }
          return { content: driveListText(page, !!pageToken) };
        },
      },
      {
        name: 'drive.read_text',
        outbound: false,
        description: 'Read the text of one Drive document this resident can reach (resource_id from drive.list_files). '
          + '★The system records THAT you read it, but it does NOT tag what you write afterwards. '
          + 'If you record a belief derived from this document, pass this resource_id in memory.believe(source_resources) — '
          + 'that declaration is what keeps the belief away from people who cannot see the source. '
          + 'Nobody can make it for you: the system knows what you could have read, not what you actually used.',
        inputSchema: { resource_id: z.string().min(1).describe('resource_id from drive.list_files (form: google:document:<id>)') },
        async handler(input, host): Promise<{ content: string; acquired?: Array<{ resource_id: string }>; isError?: boolean }> {
          const rid = String(input['resource_id'] ?? '');
          const fileId = parseDriveResourceId(rid);
          if (!fileId) return { content: `unrecognized resource_id '${rid}' — use the exact string drive.list_files gave you (form: google:document:<id>)`, isError: true };
          try {
            // log is deliberately not passed — invokeAdapterTool looks at acquired and records the read exactly once.
            const text = await robotReadText(fileId, Date.now(), {
              ...(host.ctx.org_id ? { org_id: host.ctx.org_id } : {}), ...(host.ctx.agent_id ? { agent_id: host.ctx.agent_id } : {}),
            });
            return { content: `${rid}\n---\n${text}`, acquired: [{ resource_id: driveResourceId(fileId) }] };
          } catch (e) {
            return { content: `cannot read ${rid}: ${(e as Error).message}`, isError: true };
          }
        },
      },
      {
        name: 'drive.create_doc',
        // It is a document in the organization's drive, not text going to an external party (a write tool, but it does not pass the send gate).
        outbound: false,
        description: 'Create a new Drive document as this resident, inside a folder you can reach. '
          + '★This may not be available: a service identity has no storage of its own, so on a personal Drive creation is refused and you must append to a document a person made instead. The tool will tell you if that is the case. '
          + 'Use it to put an actual work product where people can read and edit it — minutes, a report, a draft. '
          + 'The folder decides who will be able to see it, so pick the one whose audience you mean. '
          + '★The system records that YOUR RESIDENT created it. That record is what keeps the organization from later citing its own output as if it were outside evidence. '
          + 'Nothing is overwritten: this only creates. There is no tool here to delete or replace a document.',
        inputSchema: {
          name: z.string().min(1).describe('document title'),
          content: z.string().describe('initial text (plain text; becomes an editable Google Doc)'),
          folder: z.string().describe('resource_id of the folder to create it in — from drive.list_files (the rows whose type ends in .folder). Required: your service identity has no drive of its own, so the document must live in a folder shared with you.'),
        },
        async handler(input, host): Promise<{ content: string; produced?: Array<{ resource_id: string; kind: 'create' }>; isError?: boolean }> {
          const folderRid = input['folder'] ? String(input['folder']) : '';
          if (!folderRid) return { content: 'folder is required — pick one from drive.list_files (rows whose type ends in .folder). Your service identity has no drive of its own.', isError: true };
          const folderId = parseDriveResourceId(folderRid);
          if (!folderId) return { content: `unrecognized folder '${folderRid}' — use the exact resource_id drive.list_files gave you`, isError: true };
          try {
            const out = await robotCreateDoc(String(input['name'] ?? ''), String(input['content'] ?? ''), {
              ...(host.ctx.org_id ? { org_id: host.ctx.org_id } : {}), ...(host.ctx.agent_id ? { agent_id: host.ctx.agent_id } : {}),
            }, { folder_id: folderId });
            return { content: `created ${out.resource_id}`, produced: [{ resource_id: out.resource_id, kind: 'create' }] };
          } catch (e) {
            return { content: `cannot create: ${(e as Error).message}`, isError: true };
          }
        },
      },
      {
        name: 'drive.append_text',
        outbound: false,
        description: 'Append text to the end of a Google Doc or a text file you can reach (other kinds of file are refused). '
          + '★This appends — it never replaces, so you cannot erase what someone else wrote. '
          + 'On a text file the file is saved again with your text added, so an edit someone saves at the same moment can be lost. '
          + 'The system records that your resident wrote to it. '
          + 'If you need a fresh document instead, use drive.create_doc.',
        inputSchema: {
          resource_id: z.string().min(1).describe('resource_id from drive.list_files'),
          text: z.string().min(1).describe('text to append'),
        },
        async handler(input, host): Promise<{ content: string; produced?: Array<{ resource_id: string; kind: 'append' }>; isError?: boolean }> {
          const rid = String(input['resource_id'] ?? '');
          const fileId = parseDriveResourceId(rid);
          if (!fileId) return { content: `unrecognized resource_id '${rid}' — use the exact string drive.list_files gave you`, isError: true };
          try {
            await robotAppendText(fileId, String(input['text'] ?? ''), {
              ...(host.ctx.org_id ? { org_id: host.ctx.org_id } : {}), ...(host.ctx.agent_id ? { agent_id: host.ctx.agent_id } : {}),
            });
            return { content: `appended to ${rid}`, produced: [{ resource_id: driveResourceId(fileId), kind: 'append' }] };
          } catch (e) {
            return { content: `cannot append to ${rid}: ${(e as Error).message}`, isError: true };
          }
        },
      },
    ];
  },
};

// Only write functions use this scope — reads default to drive.readonly, so they cannot write even by mistake.
// drive.file cannot append to a shared document, so this is the full drive scope — the reachable range is still set by Drive's sharing settings.
const SA_WRITE_SCOPE = 'https://www.googleapis.com/auth/drive';
const GOOGLE_DOC = 'application/vnd.google-apps.document';

export async function robotCreateDoc(
  name: string, content: string,
  subject: { org_id?: string; agent_id?: string } = {},
  opts: { folder_id?: string; nowMs?: number } = {},
): Promise<{ file_id: string; resource_id: string }> {
  const nowMs = opts.nowMs ?? Date.now();
  const token = await mintServiceAccountToken(SA_WRITE_SCOPE, nowMs, subject);
  if (!token) {
    throw new Error(`robot: resident '${subject.agent_id ?? '-'}' has no google_drive credential`
      + ` (org='${subject.org_id ?? '-'}') — store one with: ${saKeyPut(subject.org_id, subject.agent_id)}`);
  }
  if (!opts.folder_id) {
    throw new Error('robot create: a folder is required — a service account has no drive of its own'
      + ' (pick a folder from drive.list_files and pass it as folder)');
  }
  const metadata = {
    name,
    mimeType: GOOGLE_DOC,
    parents: [opts.folder_id],
  };
  const boundary = `sedeon${Math.random().toString(36).slice(2)}${nowMs.toString(36)}`;
  const body = [
    `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(metadata), '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', '', content, '',
    `--${boundary}--`, '',
  ].join('\r\n');
  const r = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id&supportsAllDrives=true', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  if (r.status !== 200) {
    const body = await r.text();
    if (/storage quota/i.test(body)) {
      throw new Error('robot create: this service account cannot create documents'
        + ' — a service account has no storage, and a personal Drive does not allow creating through a shared folder either'
        + ' (a Shared Drive does). Append to an existing document, or ask a person to create the document.');
    }
    throw new Error(`robot create ${r.status}: ${body.slice(0, 120)}`);
  }
  const j = (await r.json()) as { id: string };
  return { file_id: j.id, resource_id: driveResourceId(j.id) };
}

export async function robotAppendText(
  fileId: string, text: string,
  subject: { org_id?: string; agent_id?: string } = {},
  opts: { nowMs?: number } = {},
): Promise<void> {
  const nowMs = opts.nowMs ?? Date.now();
  const token = await mintServiceAccountToken(SA_WRITE_SCOPE, nowMs, subject);
  if (!token) {
    throw new Error(`robot: resident '${subject.agent_id ?? '-'}' has no google_drive credential`
      + ` (org='${subject.org_id ?? '-'}') — store one with: ${saKeyPut(subject.org_id, subject.agent_id)}`);
  }
  const H = { Authorization: `Bearer ${token}` };
  const meta = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=mimeType&supportsAllDrives=true`, { headers: H });
  if (meta.status !== 200) throw new Error(`robot append ${meta.status}: ${(await meta.text()).slice(0, 120)}`);
  const { mimeType } = (await meta.json()) as { mimeType?: string };
  // A Google Doc gets the text inserted at its end (Google Docs API) — the rest of it, formatting included, is not touched, and an
  // edit someone saves meanwhile stays. Rewriting it from its text export, as before, flattened it and dropped such edits.
  if (mimeType === GOOGLE_DOC) {
    const r = await fetch(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}:batchUpdate`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [{ insertText: { endOfSegmentLocation: {}, text: `\n${text}` } }] }),
    });
    if (r.status !== 200) throw new Error(`robot append ${r.status}: ${(await r.text()).slice(0, 120)}`);
    return;
  }
  // A text file has no append call, so it is rewritten with the text added. Any other kind is refused — rewritten as text, it would be destroyed.
  if (!mimeType?.startsWith('text/')) {
    throw new Error(`robot append: cannot append to a file of type ${mimeType ?? 'unknown'} — only Google Docs and text files`
      + ' (use drive.create_doc for a new document)');
  }
  const prev = await robotReadText(fileId, nowMs, subject);       // log is not passed — the body is not returned to the resident, so this is not an acquisition
  const merged = prev.length === 0 ? text : (prev.endsWith('\n') ? prev + text : `${prev}\n${text}`);
  const r = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true`, {
    method: 'PATCH',
    headers: { ...H, 'Content-Type': 'text/plain; charset=UTF-8' },
    body: merged,
  });
  if (r.status !== 200) throw new Error(`robot append ${r.status}: ${(await r.text()).slice(0, 120)}`);
}
