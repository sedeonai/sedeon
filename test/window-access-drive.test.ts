import { test, expect, describe, afterEach, beforeEach } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  robotListFilesPage, robotListFiles, driveListText, robotReadText, robotCreateDoc, robotAppendText,
  googleDriveToolProvider, googleDriveAccessProvider as gd, explainDriveAccess,
  setGoogleDriveHttp, setGoogleDriveSAKeyProvider, setGoogleDriveCredentialProvider, resetGoogleSaTokenCache, setGoogleDriveIdentityMap,
  DRIVE_PERMISSION_MAX_PAGES,
} from '../src/adapters/google-drive.ts';
import { parseResourceRef } from '../src/access.ts';
import type { AdapterHost } from '../src/adapter-tools.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const SUBJECT = { org_id: 'org:drv', agent_id: 'agent:drv' };
const realFetch = globalThis.fetch;

beforeEach(() => { setGoogleDriveIdentityMap(null); });
afterEach(() => {
  setGoogleDriveHttp(null); setGoogleDriveSAKeyProvider(null); setGoogleDriveCredentialProvider(null); resetGoogleSaTokenCache();
  globalThis.fetch = realFetch;
});

type Page = { files: Array<{ id: string; name: string; mimeType: string }>; nextPageToken?: string; incompleteSearch?: boolean };
function mockDrive(pages: Record<string, Page>): string[] {
  const seen: string[] = [];
  setGoogleDriveSAKeyProvider({ async getKey() { return { client_email: 'bot@x.iam.gserviceaccount.com', private_key: privateKey, token_uri: 'https://oauth2.googleapis.com/token' }; } });
  setGoogleDriveHttp(async (url) => {
    if (url.startsWith('https://oauth2.googleapis.com/token')) return { status: 200, json: async () => ({ access_token: 'sa-AT', expires_in: 3600 }) };
    seen.push(url);
    const tok = new URL(url).searchParams.get('pageToken') ?? '';
    return { status: 200, json: async () => pages[tok] ?? { files: [] } };
  });
  return seen;
}
const file = (i: number, folder = false) => ({ id: `f${i}`, name: `doc ${i}`, mimeType: folder ? 'application/vnd.google-apps.folder' : 'application/vnd.google-apps.document' });
const host: AdapterHost = { ctx: SUBJECT, async credential() { return { kind: 'sa_key', secret: 'x', expires_at: Date.now() + 86_400_000 }; } };
async function listTool() {
  const tools = await googleDriveToolProvider.toolsFor(host);
  return tools.find(t => t.name === 'drive.list_files')!;
}

describe('list request', () => {
  test('receives nextPageToken and incompleteSearch · includes shared drives · passes page_token · reports the applied limit', async () => {
    const seen = mockDrive({ '': { files: [file(1), file(2)], nextPageToken: 'tok2' }, tok2: { files: [file(3, true)] } });
    const p1 = await robotListFilesPage(SUBJECT, { limit: 2 });
    const q = new URL(seen[0]!).searchParams;
    expect(q.get('fields')).toBe('nextPageToken,incompleteSearch,files(id,name,mimeType)');
    expect(q.get('corpora')).toBe('allDrives');
    expect(q.get('includeItemsFromAllDrives')).toBe('true');
    expect(q.get('supportsAllDrives')).toBe('true');
    expect(q.get('pageSize')).toBe('2');
    expect(q.get('orderBy')).toBe('modifiedTime desc');
    expect(p1.next_page_token).toBe('tok2');
    expect(p1.window).toEqual({ shown: 2, total: null, omitted: null, more: true, limit: 2, order: 'most recently modified first' });
    const p2 = await robotListFilesPage(SUBJECT, { limit: 2, page_token: 'tok2' });
    expect(new URL(seen[1]!).searchParams.get('pageToken')).toBe('tok2');
    expect(p2.rows.map(r => r.resource_id)).toEqual(['google:document:f3']);
    expect(p2.window.more).toBe(false);
    expect((await robotListFiles(SUBJECT, { limit: 2 })).length).toBe(2);
    expect((await robotListFilesPage(SUBJECT, { limit: 10_000 })).window.limit).toBe(200);
  });
});

describe('text the resident receives', () => {
  test('the first line states the shown count, that more exist and how to get the next page — the last continuing page says "remaining … all shown"', async () => {
    mockDrive({ '': { files: [file(1), file(2)], nextPageToken: 'tok2' }, tok2: { files: [file(3, true)] } });
    const tool = await listTool();
    expect(tool.description).toContain('page_token');
    expect(tool.description).not.toContain('The list IS the boundary');
    const first = await tool.handler({ limit: 2 }, host);
    const lines = first.content.split('\n');
    expect(lines[0]).toBe('showing 2 Drive items (most recently modified first) — more exist; next page: drive.list_files {"page_token":"tok2"}');
    expect(lines.slice(1)).toEqual(['google:document:f1  doc 1  (application/vnd.google-apps.document)', 'google:document:f2  doc 2  (application/vnd.google-apps.document)']);
    const last = await tool.handler({ limit: 2, page_token: 'tok2' }, host);
    expect(last.content.split('\n')[0]).toBe('1 remaining Drive items (all shown · most recently modified first)');
    expect(last.content).toContain('.folder');
  });

  test('when Drive says it could not finish the search, it says so · a truly empty list keeps the old notice', async () => {
    mockDrive({ '': { files: [file(1)], incompleteSearch: true } });
    const tool = await listTool();
    const r = await tool.handler({}, host);
    expect(r.content.split('\n')[0]).toContain('search was incomplete');
    expect(driveListText({ rows: [], next_page_token: null, incomplete_search: false, window: { shown: 0, total: null, omitted: null, more: false, limit: 50, order: 'most recently modified first' } }))
      .toBe('0 Drive items (all shown · most recently modified first)');
    mockDrive({ '': { files: [] } });
    expect((await tool.handler({}, host)).content).toContain('No Drive documents are reachable by this resident');
  });
});

describe('pages of the ACL', () => {
  const RES = parseResourceRef('google:document:acl-1')!;
  const user = (i: number) => ({ type: 'user', role: 'reader', emailAddress: `u${i}@corp.example` });

  test('follows nextPageToken of permissions.list to the end — principals from the 101st also get access', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return 'tok'; } });
    const seen: string[] = [];
    setGoogleDriveHttp(async (url) => {
      seen.push(url);
      const tok = new URL(url).searchParams.get('pageToken');
      return { status: 200, json: async () => (tok === 'p2'
        ? { permissions: Array.from({ length: 50 }, (_, i) => user(100 + i)) }
        : { permissions: Array.from({ length: 100 }, (_, i) => user(i)), nextPageToken: 'p2' }) };
    });
    const snap = await gd.snapshot(RES, { org_id: 'org:drv' }) as unknown[];
    expect(snap.length).toBe(150);
    expect(seen.length).toBe(2);
    expect(new URL(seen[0]!).searchParams.get('fields')).toBe('nextPageToken,permissions(type,role,emailAddress,domain)');
    expect(new URL(seen[1]!).searchParams.get('pageToken')).toBe('p2');
    expect(await gd.project(snap, 'u120@corp.example')).toBe(true);
    expect(gd.subjects!(snap).length).toBe(150);
  });

  test('an ACL over the limit is thrown as an observation failure instead of being recorded half-seen', async () => {
    setGoogleDriveCredentialProvider({ async getToken() { return 'tok'; } });
    let calls = 0;
    setGoogleDriveHttp(async () => { calls++; return { status: 200, json: async () => ({ permissions: [user(calls)], nextPageToken: `p${calls + 1}` }) }; });
    await expect(gd.snapshot(RES, { org_id: 'org:drv' })).rejects.toThrow(/incomplete ACL/);
    expect(calls).toBe(DRIVE_PERMISSION_MAX_PAGES);
  });
});

describe('group and domain sharing', () => {
  const snap = [
    { type: 'domain', role: 'reader', domain: 'Corp.Example' },
    { type: 'group', role: 'reader', emailAddress: 'team@corp.example' },
    { type: 'user', role: 'owner', emailAddress: 'owner@else.example' },
  ];
  test('a domain resolves to its email domain · a group is refused but reported separately as unresolvable · both are in the principal list', async () => {
    expect(await gd.project(snap, 'eve@corp.example')).toBe(true);
    expect(await gd.project(snap, 'eve@other.example')).toBe(false);
    expect(await gd.project(snap, 'owner@else.example')).toBe(true);
    expect(explainDriveAccess(snap, 'eve@corp.example')).toEqual({ allow: true, basis: 'domain', unresolved_groups: ['team@corp.example'] });
    expect(explainDriveAccess(snap, 'eve@other.example')).toEqual({ allow: false, basis: null, unresolved_groups: ['team@corp.example'] });
    expect(await gd.project([{ type: 'group', role: 'reader', emailAddress: 'team@corp.example' }], 'eve@corp.example')).toBe(false);
    expect(gd.subjects!(snap).sort()).toEqual(['domain:corp.example', 'group:team@corp.example', 'owner@else.example'].sort());
  });
});

describe('⑤ supportsAllDrives', () => {
  test('attached to get(alt=media), create and update, not to export', async () => {
    mockDrive({});
    const urls: string[] = [];
    let mode: 'read' | 'append' = 'read';
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('fields=mimeType')) return new Response(JSON.stringify({ mimeType: 'text/plain' }), { status: 200 });
      if (url.includes('/export?')) return new Response(mode === 'append' ? 'prev text' : 'not exportable', { status: mode === 'append' ? 200 : 403 });
      if (url.includes('alt=media')) return new Response('hello', { status: 200 });
      if (url.includes('uploadType=multipart')) return new Response(JSON.stringify({ id: 'new-1' }), { status: 200 });
      if (url.includes('uploadType=media')) return new Response('{}', { status: 200 });
      return new Response('?', { status: 404 });
    }) as unknown as typeof fetch;
    expect(await robotReadText('file-1', Date.now(), SUBJECT)).toBe('hello');
    expect(urls[0]).toContain('/export?mimeType=text%2Fplain');
    expect(urls[0]).not.toContain('supportsAllDrives');
    expect(urls[1]).toContain('alt=media&supportsAllDrives=true');
    urls.length = 0;
    expect((await robotCreateDoc('n', 'body', SUBJECT, { folder_id: 'folder-1' })).resource_id).toBe('google:document:new-1');
    expect(urls[0]).toContain('uploadType=multipart&fields=id&supportsAllDrives=true');
    urls.length = 0; mode = 'append';
    await robotAppendText('file-2', 'more', SUBJECT);
    expect(urls[0]).toContain('fields=mimeType&supportsAllDrives=true');
    expect(urls.at(-1)).toContain('uploadType=media&supportsAllDrives=true');
  });
});

describe('⑥ append by file kind', () => {
  test('a Google Doc gets an insert at its end and is never rewritten · a file that is neither a Doc nor text is refused', async () => {
    mockDrive({});
    const calls: Array<{ url: string; method: string; body: string }> = [];
    const kinds: Record<string, string> = { 'doc-1': 'application/vnd.google-apps.document', 'pdf-1': 'application/pdf' };
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : '' });
      const id = decodeURIComponent(url.split('/files/')[1]?.split('?')[0] ?? '');
      if (url.includes('fields=mimeType')) return new Response(JSON.stringify({ mimeType: kinds[id] }), { status: 200 });
      if (url.startsWith('https://docs.googleapis.com/v1/documents/')) return new Response('{}', { status: 200 });
      return new Response('unexpected', { status: 500 });
    }) as unknown as typeof fetch;
    await robotAppendText('doc-1', 'a note', SUBJECT);
    expect(calls.map(c => c.method)).toEqual(['GET', 'POST']);
    expect(calls[1]!.url).toBe('https://docs.googleapis.com/v1/documents/doc-1:batchUpdate');
    expect(JSON.parse(calls[1]!.body)).toEqual({ requests: [{ insertText: { endOfSegmentLocation: {}, text: '\na note' } }] });
    calls.length = 0;
    await expect(robotAppendText('pdf-1', 'x', SUBJECT)).rejects.toThrow('application/pdf');
    expect(calls.map(c => c.method)).toEqual(['GET']);
  });
});
