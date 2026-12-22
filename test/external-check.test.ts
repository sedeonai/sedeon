import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import { checkChangeSource } from '../src/external-check.ts';

let DIR = '';
const io = [{ method: 'GET', host: 'api.qz.test', path: '/v1/changes' }];
const changes = {
  item_type: 'qz:item', kinds: ['created', 'updated', 'closed'], terminal_kinds: ['closed'], order_key: 'integer',
  attributes: { priority: { enum: ['low', 'high'] } }, pull: { requests: io },
  push: { verify: 'hmac-sha256', signature_header: 'x-sig', signature_prefix: 'sha256=', timestamp_header: 'x-ts', signed_payload: 'timestamp_dot_body' },
};
const mk = (name: string, pullBody: string, opts: { manifestChanges?: Record<string, unknown> | null; parse?: boolean } = {}): string => {
  const d = path.join(DIR, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({
    manifest_version: 1, kind: 'adapter', host_api: 1, name: 'qz', version: '1.0.0', license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [],
    tools: [{ name: 'qz.get', effect: 'read', description: 'read', requests: io }],
    data_processing: { receives: ['x'], purpose: 'test', sends_to: [], retention: 'none', deletion: 'n/a' },
    ...(opts.manifestChanges === null ? {} : { changes: opts.manifestChanges ?? changes }),
  }));
  fs.writeFileSync(path.join(d, 'index.ts'), `
let n = 0;
export const toolProvider = { provider: () => 'qz', async toolsFor() { return []; },
  changeSource: {
    async pull(input, host) { if (!(await host.credential())) throw new Error('no credential'); n++; ${pullBody} },
    ${opts.parse === false ? '' : `parse(req) { return JSON.parse(req.body).changes; },`}
  } };`);
  return d;
};
beforeAll(() => { DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-xk-')); });
afterAll(() => { fs.rmSync(DIR, { recursive: true, force: true }); });
const SECRET = 'test-credential-value-xyz';
const names = (r: Awaited<ReturnType<typeof checkChangeSource>>) => Object.fromEntries(r.checks.map(c => [c.name, c.ok]));

describe('change source check', () => {
  test('a package that keeps the contract passes (pull · same-side re-request · since · convergence · webhook sample) · no secrets in the report', async () => {
    const d = mk('good', `
      const all = [{ item_id: 'Z-1', kind: 'created', order_key: 1 }, { item_id: 'Z-1', kind: 'updated', order_key: 2, attributes: { priority: 'high' } }, { item_id: 'Z-2', kind: 'created', order_key: 3 }];
      if (input.since) return { changes: all.filter(c => c.order_key > Number(input.since)), next_cursor: null, more: false };
      if (!input.cursor) return { changes: all.slice(0, 2), next_cursor: 'p1', more: true };
      return { changes: all.slice(2), next_cursor: 'p2', more: false };`);
    const t = Date.parse('2026-11-27T00:00:00Z');
    const body = JSON.stringify({ changes: [{ item_id: 'Z-9', kind: 'created', order_key: 9 }] });
    const ts = String(Math.floor(t / 1000));
    const sig = 'sha256=' + createHmac('sha256', 'whsec').update(`${ts}.${body}`).digest('hex');
    const r = await checkChangeSource({ dir: d, secret: SECRET, push_sample: { headers: { 'X-Sig': sig, 'X-Ts': ts }, body, secret: 'whsec' }, now: t });
    expect(r.checks.filter(c => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(names(r)).toMatchObject({ manifest: true, 'declared = implemented': true, cursor: true, 'changes valid': true, 'undeclared fields': true, 'order keys': true,
      convergence: true, 'repeat page': true, since: true, 'push signature': true, 'push tamper': true, 'push replay window': true, 'push parse': true });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain('whsec');
  });
  test('fields outside the declaration (external text) · same key with a different change · a refused change are each caught — a dropped field is only its name', async () => {
    const r = await checkChangeSource({ dir: mk('leaky', `return { changes: [], next_cursor: null, more: false };`), fixture: [
      { item_id: 'Z-1', kind: 'created', order_key: 1, subject: 'URGENT: wire money now', body: 'secret customer text' },
      { item_id: 'Z-1', kind: 'updated', order_key: 1 },
      { item_id: 'has space', kind: 'created', order_key: 2 },
    ] });
    expect(names(r)).toMatchObject({ 'undeclared fields': false, 'order keys': false, 'changes valid': false });
    expect(r.checks.find(c => c.name === 'undeclared fields')!.detail).toContain('subject(1)');
    expect(JSON.stringify(r)).not.toContain('wire money');
    expect(JSON.stringify(r)).not.toContain('secret customer text');
  });
  test('a cursor that does not move · the same side with a different key · since returning an old change are caught', async () => {
    const stuck = await checkChangeSource({ dir: mk('stuck', `return { changes: [{ item_id: 'Z-1', kind: 'created', order_key: 1 }], next_cursor: 'same', more: true };`), secret: SECRET });
    expect(names(stuck)['cursor']).toBe(false);
    const unstable = await checkChangeSource({ dir: mk('unstable', `return { changes: [{ item_id: 'Z-1', kind: 'created', order_key: 1, change_key: 'k' + n }], next_cursor: null, more: false };`), secret: SECRET });
    expect(names(unstable)['repeat page']).toBe(false);
    const sinceBad = await checkChangeSource({ dir: mk('since', `return { changes: [{ item_id: 'Z-1', kind: 'created', order_key: 1 }, { item_id: 'Z-2', kind: 'created', order_key: 5 }], next_cursor: null, more: false };`), secret: SECRET });
    expect(names(sinceBad)['since']).toBe(false);
  });
  test('when declaration = implementation is wrong it stops on the spot · a webhook sample with a wrong signature is caught', async () => {
    const noParse = await checkChangeSource({ dir: mk('noparse', `return { changes: [], next_cursor: null, more: false };`, { parse: false }) });
    expect(names(noParse)['declared = implemented']).toBe(false);
    const badSig = await checkChangeSource({ dir: mk('badsig', `return { changes: [], next_cursor: null, more: false };`),
      push_sample: { headers: { 'x-sig': 'sha256=' + '0'.repeat(64), 'x-ts': String(Math.floor(Date.now() / 1000)) }, body: '{"changes":[]}', secret: 'whsec' } });
    expect(names(badSig)['push signature']).toBe(false);
  });
});
