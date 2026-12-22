import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, initSchema, now, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import {
  putAttachment, removeUnsentAttachments, UnsentAttachmentLimitError,
  MAX_UNSENT_ATTACHMENTS, MAX_UNSENT_ATTACHMENT_BYTES, UNSENT_ATTACHMENT_TTL_MS,
} from '../src/attachments.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting, postTurn } from '../src/meetings.ts';
import { runTick } from '../src/triggers.ts';

// An uploaded file that no message or meeting turn carries is held for a day, and one subject holds at most MAX_UNSENT_ATTACHMENTS of them
// (MAX_UNSENT_ATTACHMENT_BYTES in all). A file a message or a meeting turn carries is kept.

const ORG = 'org:unsent';
const PAT = 'agent:unsent-pat';
const ERIN = 'agent:unsent-erin';
const bytes = (n: number) => new Uint8Array(n).fill(7);

let sql: DB;
beforeEach(async () => { clearRevokedForTest(); sql = await openTestDb(); });
afterAll(async () => { await closeTestDb(); });

const up = (uploaded_by: string, n = 1, ts?: number) =>
  putAttachment(sql, { filename: 'f.bin', content_type: 'application/octet-stream', data: bytes(n), uploaded_by, ...(ts !== undefined ? { ts } : {}) });
const attachedAt = async (id: string) => (await sql<Array<{ a: string | null }>>`SELECT attached_at AS a FROM attachments WHERE id = ${id}`)[0]?.a;
const exists = async (id: string) => (await sql`SELECT 1 FROM attachments WHERE id = ${id}`).length === 1;

describe('uploads that no message carries', () => {
  test('count against their uploader; a message carrying one frees its place; another uploader is not affected', async () => {
    const files = [];
    for (let i = 0; i < MAX_UNSENT_ATTACHMENTS; i++) files.push(await up(PAT));
    await expect(up(PAT)).rejects.toBeInstanceOf(UnsentAttachmentLimitError);
    await expect(up(PAT)).rejects.toThrow(/too many uploaded files not sent yet \(40 files, 40 bytes/);
    expect((await up(ERIN)).size_bytes).toBe(1);

    await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, speech_act: 'INFORM', scope: 'work',
      payload: { attachments: [{ id: files[0]!.id, filename: 'f.bin', size_bytes: 1 }] } });
    expect(await attachedAt(files[0]!.id)).not.toBeNull();
    expect(await attachedAt(files[1]!.id)).toBeNull();
    expect((await up(PAT)).size_bytes).toBe(1);
    await expect(up(PAT)).rejects.toBeInstanceOf(UnsentAttachmentLimitError);
  });

  test('count by bytes too', async () => {
    const t = now();
    await sql`INSERT INTO attachments (id, filename, content_type, size_bytes, data, uploaded_by, created_at)
              VALUES ('unsent-big', 'big.bin', 'application/octet-stream', ${MAX_UNSENT_ATTACHMENT_BYTES - 10}, ${bytes(1)}, ${PAT}, ${t})`;
    await expect(up(PAT, 11)).rejects.toBeInstanceOf(UnsentAttachmentLimitError);
    expect((await up(PAT, 10)).size_bytes).toBe(10);
  });

  test('a meeting turn carrying a file marks it sent', async () => {
    await ensureOrg(sql, ORG, ORG);
    for (const a of [PAT, ERIN]) { await registerAgent(sql, { agent_id: a, org_id: ORG }); await addOrgMember(sql, ORG, a); }
    const f = await up(PAT, 3);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'files', kind: 'discussion', convener: PAT, participants: [{ agent_id: ERIN }] });
    await postTurn(sql, { meeting_id: mid, from_agent: PAT, text: 'see', attachments: [{ id: f.id, filename: 'f.bin', size_bytes: 3 }] });
    expect(await attachedAt(f.id)).not.toBeNull();
  });

  test('a day after the upload the tick removes a file no message carries; a sent file and a recent upload stay', async () => {
    const t = now();
    const old = await up(PAT, 1, t - UNSENT_ATTACHMENT_TTL_MS - 60_000);
    const oldSent = await up(PAT, 1, t - UNSENT_ATTACHMENT_TTL_MS - 60_000);
    const recent = await up(PAT, 1, t - 60_000);
    await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, speech_act: 'INFORM', scope: 'work',
      payload: { attachments: [{ id: oldSent.id, filename: 'f.bin', size_bytes: 1 }] } });
    const r = await runTick(sql, {});
    expect(r.removed_unsent_files).toBe(1);
    expect(await exists(old.id)).toBe(false);
    expect(await exists(oldSent.id)).toBe(true);
    expect(await exists(recent.id)).toBe(true);
    expect(await removeUnsentAttachments(sql)).toBe(0);
  });

  test('the uploader\'s own expired uploads leave the count at the next upload, even where nothing sweeps', async () => {
    const t = now();
    for (let i = 0; i < MAX_UNSENT_ATTACHMENTS; i++) await up(PAT, 1, t - UNSENT_ATTACHMENT_TTL_MS - 60_000);
    expect((await up(PAT)).size_bytes).toBe(1);
    const n = (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM attachments WHERE uploaded_by = ${PAT}`)[0]!.n;
    expect(n).toBe(1);
  });

  test('REST: an upload over the limit is 413 with the reason', async () => {
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });
    try {
      for (let i = 0; i < MAX_UNSENT_ATTACHMENTS; i++) await up(PAT);
      const pat = await issueToken(sql, { sub: PAT, caps: ['messages:send'], privateKey });
      const fd = new FormData();
      fd.append('file', new File([bytes(5)], 'doc.txt', { type: 'text/plain' }));
      const r = await fetch(`http://localhost:${handle.server.port}/api/files`, { method: 'POST', headers: { Authorization: `Bearer ${pat.token}` }, body: fd });
      expect(r.status).toBe(413);
      expect(((await r.json()) as { error: string }).error).toContain('send them with a message first');
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  });

  test('an old database: when the column first appears, the files its messages already carry count as sent', async () => {
    const carried = await up(PAT);
    const loose = await up(PAT);
    await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, speech_act: 'INFORM', scope: 'work',
      payload: { attachments: [{ id: carried.id, filename: 'f.bin', size_bytes: 1 }] } });
    await sql`ALTER TABLE attachments DROP COLUMN attached_at`;
    await initSchema(sql);
    expect(await attachedAt(carried.id)).not.toBeNull();
    expect(await attachedAt(loose.id)).toBeNull();
    // Only once: a later start does not mark again.
    await sql`UPDATE attachments SET attached_at = NULL WHERE id = ${carried.id}`;
    await initSchema(sql);
    expect(await attachedAt(carried.id)).toBeNull();
  });
});
