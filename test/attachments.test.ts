import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { putAttachment, getAttachment, canDownload } from '../src/attachments.ts';

afterAll(async () => { await closeTestDb(); });
function randomPort(): number { return 19400 + Math.floor(Math.random() * 190); }

describe('Phase R+ — attachments', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('AT-1: put → get round-trips bytes + meta', async () => {
    const sql = await openTestDb();
    const meta = await putAttachment(sql, { filename: 'a.txt', content_type: 'text/plain', data: new TextEncoder().encode('hello'), uploaded_by: 'agent:pat' });
    expect(meta.size_bytes).toBe(5);
    const got = await getAttachment(sql, meta.id);
    expect(new TextDecoder().decode(got!.data)).toBe('hello');
    expect(got!.uploaded_by).toBe('agent:pat');
  });

  test('AT-2: canDownload — uploader yes; participant of referencing msg yes; stranger no', async () => {
    const sql = await openTestDb();
    const { sendMessage } = await import('../src/messages.ts');
    const meta = await putAttachment(sql, { filename: 'a.txt', content_type: 'text/plain', data: new TextEncoder().encode('x'), uploaded_by: 'agent:pat' });
    await sendMessage(sql, { from_agent: 'agent:pat', to_agent: 'agent:erin', cc_agents: ['agent:sam'], speech_act: 'INFORM', scope: 'work', payload: { attachments: [{ id: meta.id, filename: 'a.txt', size_bytes: 1 }] } });
    expect(await canDownload(sql, meta.id, 'agent:pat')).toBe(true);
    expect(await canDownload(sql, meta.id, 'agent:erin')).toBe(true);
    expect(await canDownload(sql, meta.id, 'agent:sam')).toBe(true);
    expect(await canDownload(sql, meta.id, 'agent:mike')).toBe(false);
  });

  test('AT-3: REST upload → message → participant download 200, stranger 403', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const pat = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:send'], privateKey });
      const fd = new FormData();
      fd.append('file', new File([new TextEncoder().encode('payload-bytes')], 'doc.txt', { type: 'text/plain' }));
      const up = await fetch(`http://localhost:${port}/api/files`, { method: 'POST', headers: { Authorization: `Bearer ${pat.token}` }, body: fd });
      expect(up.status).toBe(200);
      const att = await up.json() as { id: string; size_bytes: number };

      await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${pat.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:erin', speech_act: 'INFORM', scope: 'work', attachments: [{ id: att.id, filename: 'doc.txt', size_bytes: att.size_bytes }] }),
      });

      const erin = await issueToken(sql, { sub: 'agent:erin', caps: ['messages:read'], privateKey });
      const dl = await fetch(`http://localhost:${port}/api/files/${att.id}`, { headers: { Authorization: `Bearer ${erin.token}` } });
      expect(dl.status).toBe(200);
      expect(await dl.text()).toBe('payload-bytes');

      const mike = await issueToken(sql, { sub: 'agent:mike', caps: ['messages:read'], privateKey });
      const dl2 = await fetch(`http://localhost:${port}/api/files/${att.id}`, { headers: { Authorization: `Bearer ${mike.token}` } });
      expect(dl2.status).toBe(403);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});
