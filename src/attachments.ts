import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';

export interface AttachmentMeta { id: string; filename: string; content_type: string; size_bytes: number; uploaded_by: string }

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** An uploaded file that no message or meeting turn carries is removed after this. */
export const UNSENT_ATTACHMENT_TTL_MS = 24 * 60 * 60_000;

/** One subject holds at most this many uploaded files that no message carries yet, and this many bytes of them (MAX_UNSENT_ATTACHMENT_*). */
export class UnsentAttachmentLimitError extends Error {
  constructor(files: number, bytes: number) {
    super(`too many uploaded files not sent yet (${files} files, ${bytes} bytes; at most ${MAX_UNSENT_ATTACHMENTS} files and ${MAX_UNSENT_ATTACHMENT_BYTES} bytes) — `
      + 'send them with a message first; an uploaded file that no message carries is removed after 24 hours');
    this.name = 'UnsentAttachmentLimitError';
  }
}

export async function putAttachment(
  sql: DB,
  opts: { filename: string; content_type: string; data: Uint8Array; uploaded_by: string; ts?: number },
): Promise<AttachmentMeta> {
  if (!opts.filename) throw new Error('putAttachment: filename required');
  if (opts.data.byteLength === 0) throw new Error('putAttachment: empty file');
  if (opts.data.byteLength > MAX_ATTACHMENT_BYTES) throw new Error(`putAttachment: file exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
  const t = opts.ts ?? now();
  const id = ulid(t);
  const size = opts.data.byteLength;
  // The uploader's own expired uploads go first — so the limit holds even where nothing sweeps them (removeUnsentAttachments).
  await sql`DELETE FROM attachments WHERE uploaded_by = ${opts.uploaded_by} AND attached_at IS NULL AND created_at < ${t - UNSENT_ATTACHMENT_TTL_MS}`;
  const [held] = await sql<Array<{ n: number; bytes: string | number }>>`
    SELECT count(*)::int AS n, COALESCE(sum(size_bytes), 0) AS bytes FROM attachments
     WHERE uploaded_by = ${opts.uploaded_by} AND attached_at IS NULL`;
  const files = held?.n ?? 0, bytes = Number(held?.bytes ?? 0);
  if (files + 1 > MAX_UNSENT_ATTACHMENTS || bytes + size > MAX_UNSENT_ATTACHMENT_BYTES) throw new UnsentAttachmentLimitError(files, bytes);
  await sql`
    INSERT INTO attachments (id, filename, content_type, size_bytes, data, uploaded_by, created_at)
    VALUES (${id}, ${opts.filename}, ${opts.content_type || 'application/octet-stream'}, ${size},
            ${opts.data}, ${opts.uploaded_by}, ${t})
  `;
  return { id, filename: opts.filename, content_type: opts.content_type || 'application/octet-stream', size_bytes: size, uploaded_by: opts.uploaded_by };
}

export interface Attachment extends AttachmentMeta { data: Uint8Array }

export async function getAttachment(sql: DB, id: string): Promise<Attachment | null> {
  const rows = await sql<Array<{ id: string; filename: string; content_type: string; size_bytes: string; data: Uint8Array; uploaded_by: string }>>`
    SELECT id, filename, content_type, size_bytes, data, uploaded_by FROM attachments WHERE id = ${id}
  `;
  const r = rows[0];
  if (!r) return null;
  return { id: r.id, filename: r.filename, content_type: r.content_type, size_bytes: Number(r.size_bytes), uploaded_by: r.uploaded_by, data: r.data };
}

/** The attachments table has no organization column — an attachment counts as that organization's if its message points to it or a member of that organization uploaded it (used to confine a bypass of an operations capability to one's own organization). */
export async function attachmentInOrg(sql: DB, id: string, org_id: string): Promise<boolean> {
  const rows = await sql<Array<{ x: number }>>`
    SELECT 1 AS x FROM messages WHERE org_id = ${org_id} AND payload -> 'attachments' @> ${sql.json([{ id }] as never)}
    UNION ALL
    SELECT 1 AS x FROM attachments a JOIN org_members m ON m.agent_id = a.uploaded_by AND m.org_id = ${org_id} WHERE a.id = ${id}
    LIMIT 1`;
  return rows.length > 0;
}

export async function canDownload(sql: DB, id: string, actor: string): Promise<boolean> {
  const own = await sql<Array<{ x: number }>>`SELECT 1 AS x FROM attachments WHERE id = ${id} AND uploaded_by = ${actor}`;
  if (own.length) return true;
  const ref = await sql<Array<{ x: number }>>`
    SELECT 1 AS x FROM messages
     WHERE payload -> 'attachments' @> ${sql.json([{ id }] as never)}
       AND (from_agent = ${actor} OR to_agent = ${actor} OR ${actor} = ANY(cc_agents))
     LIMIT 1
  `;
  if (ref.length) return true;
  // Attachment on a meeting utterance — to_agent is the meeting_id. An attendee of that meeting can receive it.
  const inMeeting = await sql<Array<{ x: number }>>`
    SELECT 1 AS x FROM messages m
      JOIN meeting_participants p ON p.meeting_id = m.to_agent AND p.agent_id = ${actor}
     WHERE m.payload -> 'attachments' @> ${sql.json([{ id }] as never)}
     LIMIT 1
  `;
  return inMeeting.length > 0;
}

/** What a message or a meeting turn stores for each file attached to it. */
export interface AttachmentRef { id: string; filename: string; size_bytes: number }

export const MAX_ATTACHMENTS_PER_MESSAGE = 20;
/** Enough to make up one message with the most and the largest files, and twice the files. */
export const MAX_UNSENT_ATTACHMENTS = MAX_ATTACHMENTS_PER_MESSAGE * 2;
export const MAX_UNSENT_ATTACHMENT_BYTES = MAX_ATTACHMENTS_PER_MESSAGE * MAX_ATTACHMENT_BYTES;

/** The ids of the files a stored message or meeting turn carries. */
export function attachmentIdsOf(payload: unknown): string[] {
  const list = payload !== null && typeof payload === 'object' ? (payload as { attachments?: unknown }).attachments : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((a) => (a !== null && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string' ? [(a as { id: string }).id] : []));
}

/** Called where a message or a meeting turn is stored, with the files it carries — from then on they are kept. */
export async function markAttachmentsSent(sql: postgres.ISql<{}>, ids: readonly string[], ts: number = now()): Promise<void> {
  if (ids.length === 0) return;
  await sql`UPDATE attachments SET attached_at = ${ts} WHERE id = ANY(${[...ids]}) AND attached_at IS NULL`;
}

/** Remove uploaded files that no message or meeting turn carries, once UNSENT_ATTACHMENT_TTL_MS has passed since the upload. */
export async function removeUnsentAttachments(sql: DB, opts: { ts?: number } = {}): Promise<number> {
  const t = opts.ts ?? now();
  const rows = await sql<Array<{ id: string }>>`
    DELETE FROM attachments WHERE attached_at IS NULL AND created_at < ${t - UNSENT_ATTACHMENT_TTL_MS} RETURNING id`;
  return rows.length;
}

/**
 * The files a sender attaches, rebuilt from the stored files. Being listed on a message is what lets its sender and recipients download a file,
 * so a sender may attach only a file it can already receive — and, in an organization, only a file of that organization. A file that does not
 * exist and one the sender may not attach get the same answer, so the answer does not tell whether an id exists.
 */
export async function attachmentsForSend(
  sql: DB, o: { sender: string; org?: string | null; given: unknown },
): Promise<{ ok: true; list: AttachmentRef[] } | { ok: false; error: string }> {
  if (!Array.isArray(o.given)) return { ok: false, error: 'attachments must be an array of objects naming uploaded files ({ "id": "..." })' };
  if (o.given.length > MAX_ATTACHMENTS_PER_MESSAGE) return { ok: false, error: `at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message` };
  const list: AttachmentRef[] = [];
  for (const a of o.given) {
    const id = a !== null && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string' ? (a as { id: string }).id : '';
    if (!id) return { ok: false, error: 'each attachment must be an object with the id of an uploaded file ({ "id": "..." })' };
    if (list.some((x) => x.id === id)) continue;
    const allowed = (await canDownload(sql, id, o.sender)) && (!o.org || (await attachmentInOrg(sql, id, o.org)));
    const [row] = allowed
      ? await sql<Array<{ filename: string; size_bytes: string | number }>>`SELECT filename, size_bytes FROM attachments WHERE id = ${id}`
      : [];
    if (!row) return { ok: false, error: `cannot attach file ${id} — upload it first (POST /api/files), or attach a file you received` };
    list.push({ id, filename: row.filename, size_bytes: Number(row.size_bytes) });
  }
  return { ok: true, list };
}

export const ATTACHMENT_TEXT_DEFAULT_CHARS = 20_000;
export const ATTACHMENT_TEXT_MAX_CHARS = 100_000;

export type AttachmentReadResult =
  | { ok: true; meta: AttachmentMeta; kind: 'binary' }
  | { ok: true; meta: AttachmentMeta; kind: 'text'; text: string; offset: number; total_chars: number; next_offset: number | null }
  | { ok: false; status: 403 | 404; error: string };

const TEXT_TYPES = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/x-javascript', 'application/ecmascript',
  'application/yaml', 'application/x-yaml', 'application/toml', 'application/sql', 'application/csv', 'application/x-sh',
  'application/x-ndjson', 'application/ld+json', 'image/svg+xml',
]);

/** If there is no type or it is octet-stream, judge by the bytes — browsers often attach no type to files such as .md. */
export function isTextual(content_type: string, data: Uint8Array): boolean {
  const ct = (content_type || '').split(';')[0]!.trim().toLowerCase();
  if (ct.startsWith('text/') || TEXT_TYPES.has(ct) || ct.endsWith('+json') || ct.endsWith('+xml')) return true;
  if (ct && ct !== 'application/octet-stream' && ct !== 'binary/octet-stream') return false;
  const head = data.subarray(0, 8192);
  if (head.includes(0)) return false;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { return false; }
  const sample = text.slice(0, 8192);
  let ctrl = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c < 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13) ctrl++;
  }
  return ctrl <= sample.length / 100;
}

/** Permission is checked before existence — a resident who cannot receive it is not even told whether the file exists (same order as the REST download). */
export async function readAttachmentText(
  sql: DB, opts: { id: string; viewer: string; admin?: boolean; offset?: number; max_chars?: number },
): Promise<AttachmentReadResult> {
  if (!opts.admin && !(await canDownload(sql, opts.id, opts.viewer))) {
    return { ok: false, status: 403, error: 'not a participant of any message or meeting this file is attached to' };
  }
  const att = await getAttachment(sql, opts.id);
  if (!att) return { ok: false, status: 404, error: 'file not found' };
  const meta: AttachmentMeta = { id: att.id, filename: att.filename, content_type: att.content_type, size_bytes: att.size_bytes, uploaded_by: att.uploaded_by };
  const data = att.data instanceof Uint8Array ? att.data : new Uint8Array(att.data as ArrayLike<number>);
  if (!isTextual(att.content_type, data)) return { ok: true, meta, kind: 'binary' };
  const full = new TextDecoder('utf-8').decode(data);
  const total = full.length;
  const max = Math.min(Math.max(Math.floor(opts.max_chars ?? ATTACHMENT_TEXT_DEFAULT_CHARS), 1), ATTACHMENT_TEXT_MAX_CHARS);
  const offset = Math.min(Math.max(Math.floor(opts.offset ?? 0), 0), total);
  let end = Math.min(total, offset + max);
  // do not cut in the middle of a surrogate pair
  if (end < total && end > offset) { const c = full.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end -= 1; }
  return { ok: true, meta, kind: 'text', text: full.slice(offset, end), offset, total_chars: total, next_offset: end < total ? end : null };
}

/** If truncated, the first line says how much was given and how to read the rest — both MCP modes produce the same text through this one function. */
export function renderAttachmentRead(r: AttachmentReadResult): string {
  if (!r.ok) return `files.read: ${r.error}`;
  const m = r.meta;
  const head = `file ${m.id} "${m.filename}" (${m.content_type}, ${m.size_bytes.toLocaleString('en-US')} bytes, uploaded by ${m.uploaded_by})`;
  if (r.kind === 'binary') {
    return `${head} — binary content, not shown as text: only text files (text/*, JSON, XML, YAML, CSV and similar) are decoded here.`;
  }
  if (r.total_chars === 0) return `${head} — the text is empty.`;
  const end = r.offset + r.text.length;
  const rest = r.next_offset !== null ? `files.read {"id":"${m.id}","offset":${r.next_offset}}` : null;
  const range = r.offset === 0 && rest === null
    ? `${r.total_chars.toLocaleString('en-US')} chars (all shown)`
    : `chars ${(r.offset + 1).toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${r.total_chars.toLocaleString('en-US')}`
      + (rest ? ` — ${(r.total_chars - end).toLocaleString('en-US')} more not shown; the rest: ${rest}` : ' (to the end)');
  return `${head} — ${range}\n---\n${r.text}${rest ? `… [+${(r.total_chars - end).toLocaleString('en-US')} chars — ${rest}]` : ''}`;
}
