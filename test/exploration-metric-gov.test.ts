import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { seedCandidateDimension } from '../src/cluster.ts';
import { suppressDimension } from '../src/scout.ts';
import {
  registerMetric, bindMetricSource, refreshOrgMetrics, listMetrics,
  deprecateMetric, getMetricDefHistory,
} from '../src/okr.ts';
import { getConnector, listConnectorKinds, makeConnectorRuntime } from '../src/connectors.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:expl-metric';

describe('exploration metrics → metric governance', () => {
  beforeEach(async () => { await openTestDb(); });

  test('the allocator_telemetry connector is registered on the whitelist', () => {
    expect(listConnectorKinds()).toContain('allocator_telemetry');
    expect(getConnector('allocator_telemetry')).toBeDefined();
  });

  test('the connector aggregates explore_exploit_ratio (default field)', async () => {
    const sql = await openTestDb();
    await seedCandidateDimension(sql, { org_id: ORG, label: 'unexplored' });
    const conn = getConnector('allocator_telemetry')!;
    const v = await conn.evaluate(makeConnectorRuntime(sql, { org_id: ORG, config: {}, nowTs: Date.now() }));
    expect(typeof v).toBe('number');
    expect(v!).toBeGreaterThan(0);
    expect(v!).toBeLessThanOrEqual(1);
  });

  test('suppressed_count field aggregation (the frontier capture indicator as a metric)', async () => {
    const sql = await openTestDb();
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'd' }))!;
    await suppressDimension(sql, id, 'agent:ceo');
    const conn = getConnector('allocator_telemetry')!;
    const v = await conn.evaluate(makeConnectorRuntime(sql, { org_id: ORG, config: { field: 'suppressed_count' }, nowTs: Date.now() }));
    expect(v).toBe(1);
  });

  test('bind to a metric → refresh → the exploration indicator becomes a tracked metric', async () => {
    const sql = await openTestDb();
    await seedCandidateDimension(sql, { org_id: ORG, label: 'unexplored' });
    await registerMetric(sql, { org_id: ORG, name: 'exploration_ratio', unit: '' });
    await bindMetricSource(sql, { org_id: ORG, name: 'exploration_ratio', source_kind: 'allocator_telemetry', source_config: { field: 'explore_exploit_ratio' } });
    const res = await refreshOrgMetrics(sql, ORG);
    const r = res.find(x => x.name === 'exploration_ratio')!;
    expect(r.value).not.toBeNull();
    expect(r.value!).toBeGreaterThan(0);
    const m = (await listMetrics(sql, ORG)).find(x => x.name === 'exploration_ratio')!;
    expect(m.current_value).toBe(r.value);
  });

  test('an exploration-indicator metric is also under governance — deprecate (tombstone) + definition history', async () => {
    const sql = await openTestDb();
    const id = await registerMetric(sql, { org_id: ORG, name: 'exploration_ratio' });
    await bindMetricSource(sql, { org_id: ORG, name: 'exploration_ratio', source_kind: 'allocator_telemetry', source_config: {}, changed_by: 'agent:pat' });
    expect(await deprecateMetric(sql, id, 'agent:ceo')).toBe(true);
    expect((await listMetrics(sql, ORG)).find(x => x.id === id)!.status).toBe('deprecated');
    const hist = await getMetricDefHistory(sql, id);
    expect(hist.some(h => h.source_kind === 'allocator_telemetry')).toBe(true);
    expect(hist.at(-1)!.change_kind).toBe('deprecate');
  });
});
