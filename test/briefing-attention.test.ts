// The briefing must actually read attention — an off-track learning/aspirational KR does not go to a meeting and arrives only here, so if the link breaks the shortfall is never concluded anywhere.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now } from '../src/db.ts';
import { makeBriefingHandler } from '../src/handlers.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:brief-attn';
describe('briefing ← attention (consumer=briefing)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('briefing-consumer items appear in the "Needs attention" section (including learning off-track)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const t3 = now() - 3 * 86_400_000;
    await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, meta_json, created_at, updated_at)
              VALUES (${ulid()}, ${ORG}, 'OFF_TRACK', 'kr', 'kr-1', 2.5, 'triaged', 'briefing', ${t3}, ${now()},
                      ${sql.json({ description: '탐색 폭을 넓힌다', kr_type: 'learning', progress: 0.2 } as never)}, ${t3}, ${now()})`;

    await makeBriefingHandler()(sql, { user_id: ORG, agent_id: 'agent:a' });
    const [mem] = await sql`SELECT compiled_truth, meta_json FROM memories
                              WHERE user_id = ${ORG} AND type = 'episodic' ORDER BY created_at DESC LIMIT 1`;
    const md = String((mem as { compiled_truth: string }).compiled_truth ?? '');
    expect(md).toContain('Needs attention');
    expect(md).toContain('탐색 폭을 넓힌다');
    expect(md).toContain('[learning]');
    expect(md).toContain('progress=20%');
    expect(md).toContain('3d old');
    expect((mem as { meta_json: { attention_count: number } }).meta_json.attention_count).toBe(1);
  });

  test('items sent to a meeting and closed items are not included', async () => {
    const sql = await openTestDb();
    const O = 'org:brief-attn2';
    await seedOrg(sql, O, ['a']);
    for (const [consumer, state] of [['meeting', 'consumed'], ['briefing', 'closed'], ['ignore', 'ignored']] as const) {
      await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, meta_json, created_at, updated_at)
                VALUES (${ulid()}, ${O}, 'OFF_TRACK', 'kr', ${'x' + consumer}, 1, ${state}, ${consumer}, ${now()}, ${now()}, '{}'::jsonb, ${now()}, ${now()})`;
    }
    await makeBriefingHandler()(sql, { user_id: O, agent_id: 'agent:a' });
    // With nothing to include, no briefing is made at all — an empty briefing is noise too.
    const rows = await sql`SELECT id FROM memories WHERE user_id = ${O} AND type = 'episodic'`;
    expect(rows.length).toBe(0);
  });

  test('CAPABILITY_GAP shows which task was returned, by whom and why (not just the ULID)', async () => {
    const sql = await openTestDb();
    const O = `org:brief-gap-${Date.now()}`;
    await seedOrg(sql, O, ['agent:alice']);
    const { enqueueTask, claimTask, reportIncapable } = await import('../src/execqueue.ts');
    const { triageAttention } = await import('../src/attention.ts');
    const { id } = await enqueueTask(sql, { org_id: O, kind: 'generic', ref: 'erp-cost', label: '월별 원가 보고서 작성' });
    const grants = { org_id: O, agent_id: 'agent:alice', caps: ['task:claim'], acl: ['task:claim'], tools: [] as string[] };
    await claimTask(sql, { id, worker_id: 'agent:alice', grants });
    await reportIncapable(sql, { id, worker_id: 'agent:alice', reason: 'ERP 에 닿는 도구가 플랫폼에 없다', reported_capability: 'ERP 월별 원가 조회' });
    await triageAttention(sql, O);

    await makeBriefingHandler()(sql, { user_id: O, agent_id: 'agent:alice' });
    const [mem] = await sql`SELECT compiled_truth FROM memories WHERE user_id = ${O} AND type = 'episodic' ORDER BY created_at DESC LIMIT 1`;
    const line = String((mem as { compiled_truth: string }).compiled_truth ?? '').split('\n').find(l => l.startsWith('- CAPABILITY_GAP')) ?? '';
    expect(line).toContain('월별 원가 보고서 작성');
    expect(line).toContain('agent:alice');
    expect(line).toContain('ERP 에 닿는 도구가 플랫폼에 없다');
    expect(line).toContain('ERP 월별 원가 조회');
    expect(line).toContain(`(task ${id})`);
    expect(line.indexOf(id)).toBeGreaterThan(line.indexOf('월별 원가 보고서 작성'));
  });
});
