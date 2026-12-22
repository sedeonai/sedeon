import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { putAttachment, readAttachmentText, renderAttachmentRead, isTextual, type AttachmentReadResult } from '../src/attachments.ts';

afterAll(async () => { await closeTestDb(); });
const enc = (s: string) => new TextEncoder().encode(s);

describe('what is read as text', () => {
  test('declared text formats · an unknown format is judged by its bytes · binary formats are not text', () => {
    expect(isTextual('text/plain; charset=utf-8', enc('hi'))).toBe(true);
    expect(isTextual('application/json', enc('{}'))).toBe(true);
    expect(isTextual('application/vnd.api+json', enc('{}'))).toBe(true);
    expect(isTextual('image/png', enc('looks like text'))).toBe(false);
    expect(isTextual('application/octet-stream', enc('# notes\n- a markdown file without a declared type\n'))).toBe(true);
    expect(isTextual('', enc('plain words'))).toBe(true);
    expect(isTextual('application/octet-stream', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBe(false);
    expect(isTextual('application/octet-stream', new Uint8Array([0xc3, 0x28]))).toBe(false);
  });
});

describe('who can read · say so when truncated', () => {
  test('the uploader and message participants can read / other residents get 403 — an unknown id is also 403 / admin gets 404 for an unknown id', async () => {
    const sql = await openTestDb();
    const { sendMessage } = await import('../src/messages.ts');
    const meta = await putAttachment(sql, { filename: 'notes.md', content_type: 'text/markdown', data: enc('hello notes'), uploaded_by: 'agent:fw-up' });
    await sendMessage(sql, { from_agent: 'agent:fw-up', to_agent: 'agent:fw-to', speech_act: 'INFORM', scope: 'work', payload: { attachments: [{ id: meta.id, filename: 'notes.md', size_bytes: meta.size_bytes }] } });
    const up = await readAttachmentText(sql, { id: meta.id, viewer: 'agent:fw-up' });
    expect(up).toEqual({ ok: true, meta, kind: 'text', text: 'hello notes', offset: 0, total_chars: 11, next_offset: null });
    expect((await readAttachmentText(sql, { id: meta.id, viewer: 'agent:fw-to' })).ok).toBe(true);
    const stranger = await readAttachmentText(sql, { id: meta.id, viewer: 'agent:fw-stranger' });
    expect(stranger).toEqual({ ok: false, status: 403, error: 'not a participant of any message or meeting this file is attached to' });
    expect((await readAttachmentText(sql, { id: 'NOPE', viewer: 'agent:fw-stranger' })).ok).toBe(false);
    expect(await readAttachmentText(sql, { id: 'NOPE', viewer: 'agent:fw-admin', admin: true })).toEqual({ ok: false, status: 404, error: 'file not found' });
    expect(renderAttachmentRead(up)).toBe(`file ${meta.id} "notes.md" (text/markdown, 11 bytes, uploaded by agent:fw-up) — 11 chars (all shown)\n---\nhello notes`);
    expect(renderAttachmentRead(stranger)).toBe('files.read: not a participant of any message or meeting this file is attached to');
  });

  test('long text — the first line states the range, the remaining count and how to continue, with a marker at the end · continuing by offset gives the original', async () => {
    const sql = await openTestDb();
    const body = Array.from({ length: 5_000 }, (_, i) => `line ${String(i).padStart(4, '0')}\n`).join('');
    const meta = await putAttachment(sql, { filename: 'big.txt', content_type: 'text/plain', data: enc(body), uploaded_by: 'agent:fw-up' });
    const parts: string[] = [];
    let offset = 0;
    let first: AttachmentReadResult | null = null;
    for (;;) {
      const r = await readAttachmentText(sql, { id: meta.id, viewer: 'agent:fw-up', offset, max_chars: 20_000 });
      if (!r.ok || r.kind !== 'text') throw new Error('expected text');
      first ??= r;
      parts.push(r.text);
      if (r.next_offset === null) break;
      offset = r.next_offset;
    }
    expect(parts.join('')).toBe(body);
    expect(parts.length).toBe(3);
    const text = renderAttachmentRead(first!);
    const head = text.split('\n')[0]!;
    expect(head).toContain('chars 1–20,000 of 50,000 — 30,000 more not shown');
    expect(head).toContain(`the rest: files.read {"id":"${meta.id}","offset":20000}`);
    expect(text.endsWith(`… [+30,000 chars — files.read {"id":"${meta.id}","offset":20000}]`)).toBe(true);
    const last = await readAttachmentText(sql, { id: meta.id, viewer: 'agent:fw-up', offset: 40_000, max_chars: 20_000 });
    expect(renderAttachmentRead(last).split('\n')[0]).toContain('chars 40,001–50,000 of 50,000 (to the end)');
  });

  test('a binary file gives metadata + not visible', async () => {
    const sql = await openTestDb();
    const meta = await putAttachment(sql, { filename: 'chart.png', content_type: 'image/png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]), uploaded_by: 'agent:fw-up' });
    const r = await readAttachmentText(sql, { id: meta.id, viewer: 'agent:fw-up' });
    expect(r).toEqual({ ok: true, meta, kind: 'binary' });
    expect(renderAttachmentRead(r)).toContain('binary content, not shown as text');
  });
});
