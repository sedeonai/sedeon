import { describe, test, expect, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { recordResourceWrites, resourcesWrittenBy, producedByOrg, writeLogEnabled } from '../src/resource-writes.ts';
import { registerToolProvider, clearToolProviders, collectAdapterTools, invokeAdapterTool } from '../src/adapter-tools.ts';
import type { AdapterHost, AdapterTool, ToolProvider } from '../src/adapter-tools.ts';

let sql: DB;
const ORG = 'org:rw';
const A = 'agent:alice';
const B = 'agent:bob';
const DOC = 'google:document:docA';

beforeEach(async () => { sql = await openTestDb(); clearToolProviders(); });
afterAll(async () => { await closeTestDb(); clearToolProviders(); });

describe('Resource Write Log', () => {
  test('on by default — SEDEON_WRITE_LOG=off is the only way to turn it off', () => {
    const prev = process.env['SEDEON_WRITE_LOG'];
    delete process.env['SEDEON_WRITE_LOG'];
    expect(writeLogEnabled()).toBe(true);
    process.env['SEDEON_WRITE_LOG'] = 'on';
    expect(writeLogEnabled()).toBe(true);
    process.env['SEDEON_WRITE_LOG'] = 'off';
    expect(writeLogEnabled()).toBe(false);
    if (prev === undefined) delete process.env['SEDEON_WRITE_LOG']; else process.env['SEDEON_WRITE_LOG'] = prev;
  });

  test('a write is recorded with its principal and kind', async () => {
    const n = await recordResourceWrites(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: DOC, kind: 'create' }], site: 'drive.create_doc' });
    expect(n).toBe(1);
    const rows = await resourcesWrittenBy(sql, { agent_id: A, org_id: ORG });
    expect(rows.length).toBe(1);
    expect(rows[0]!.resource_id).toBe(DOC);
    expect(rows[0]!.kind).toBe('create');
    expect(rows[0]!.site).toBe('drive.create_doc');
  });

  test('producedByOrg — when known, gives even who made it', async () => {
    await recordResourceWrites(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: DOC, kind: 'create' }] });
    await recordResourceWrites(sql, { agent_id: B, org_id: ORG, entries: [{ resource_id: DOC, kind: 'append' }] });
    const r = await producedByOrg(sql, DOC, { org_id: ORG });
    expect(r.produced).toBe(true);
    expect(r.by.sort()).toEqual([A, B].sort());
  });

  test('absence means "unknown", not "made by an external party"', async () => {
    const r = await producedByOrg(sql, 'google:document:never-seen', { org_id: ORG });
    expect(r.produced).toBe(false);
    expect(r.by).toEqual([]);
    // the contract is in the name: producedByOrg, not isExternal — absence must not be used to infer external.
  });

  test('org scope — writes of another tenant are not visible', async () => {
    await recordResourceWrites(sql, { agent_id: A, org_id: 'org:other', entries: [{ resource_id: DOC, kind: 'create' }] });
    expect((await producedByOrg(sql, DOC, { org_id: ORG })).produced).toBe(false);
    expect((await producedByOrg(sql, DOC, { org_id: 'org:other' })).produced).toBe(true);
  });

  test('off does not record', async () => {
    const prev = process.env['SEDEON_WRITE_LOG'];
    process.env['SEDEON_WRITE_LOG'] = 'off';
    const n = await recordResourceWrites(sql, { agent_id: A, org_id: ORG, entries: [{ resource_id: DOC, kind: 'create' }] });
    expect(n).toBe(0);
    if (prev === undefined) delete process.env['SEDEON_WRITE_LOG']; else process.env['SEDEON_WRITE_LOG'] = prev;
    expect((await producedByOrg(sql, DOC, { org_id: ORG })).produced).toBe(false);
  });
});

function fakeProvider(result: (input: Record<string, unknown>) => Awaited<ReturnType<AdapterTool['handler']>>): ToolProvider {
  return {
    provider: () => 'fake',
    async toolsFor(_host: AdapterHost): Promise<AdapterTool[]> {
      return [{
        name: 'fake.do', description: 'test', inputSchema: {},
        async handler(input) { return result(input); },
      }];
    },
  };
}

describe('the core records produced reports', () => {
  test('produced of a successful call is left in the write log', async () => {
    registerToolProvider(fakeProvider(() => ({ content: 'ok', produced: [{ resource_id: DOC, kind: 'create' }] })));
    const { tools } = await collectAdapterTools({ org_id: ORG, agent_id: A }, sql);
    expect(tools.length).toBe(1);
    await invokeAdapterTool(sql, tools[0]!, {}, { org_id: ORG, agent_id: A }, now());
    expect((await producedByOrg(sql, DOC, { org_id: ORG })).by).toEqual([A]);
  });

  test('a failed call is not counted as production (attempt ≠ production)', async () => {
    registerToolProvider(fakeProvider(() => ({ content: 'nope', produced: [{ resource_id: DOC, kind: 'create' }], isError: true })));
    const { tools } = await collectAdapterTools({ org_id: ORG, agent_id: A }, sql);
    await invokeAdapterTool(sql, tools[0]!, {}, { org_id: ORG, agent_id: A }, now());
    expect((await producedByOrg(sql, DOC, { org_id: ORG })).produced).toBe(false);
  });

  test('with no report nothing is left (the core does not invent)', async () => {
    registerToolProvider(fakeProvider(() => ({ content: 'read only' })));
    const { tools } = await collectAdapterTools({ org_id: ORG, agent_id: A }, sql);
    await invokeAdapterTool(sql, tools[0]!, {}, { org_id: ORG, agent_id: A }, now());
    expect(await resourcesWrittenBy(sql, { agent_id: A, org_id: ORG })).toEqual([]);
  });
});
