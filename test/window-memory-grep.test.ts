import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { grepMemories, GREP_BODY_SQL } from '../src/context.ts';
import { writeBriefingEpisode, believe } from '../src/memory.ts';
import { setOrgMemory } from '../src/org.ts';

afterAll(async () => { await closeTestDb(); });

async function row(sql: DB, org: string, text: string, o: { unit?: 'passage' | 'fact'; context?: string | null; meta?: Record<string, unknown>; at?: number } = {}): Promise<string> {
  const id = ulid();
  const t = o.at ?? now();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash,
                          source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind, meta_json)
    VALUES (${id}, ${org}, ${org}, 'agent:w', 'episodic', 'session', ${o.unit === 'fact' ? text : 'note'}, ${o.unit === 'fact' ? null : text},
            ${o.context === undefined ? ulid() : o.context}, ${contentHash(id + text)}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t},
            ${o.unit ?? 'passage'}, 'fact', ${o.meta ? sql.json(o.meta as never) : null})`;
  return id;
}

describe('scan the body of summary-only rows', () => {
  test('minutes body — found without a scope and by memory_ids, and the label is still found', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-min-${Date.now()}`;
    const minutes = await writeBriefingEpisode(sql, { user_id: ORG, agent_id: 'system:meeting', topic_summary: 'Minutes: Q4 budget',
      markdown: '## Decision\nWe agreed to adopt plan B for the launch.' });
    const all = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'adopt plan B' });
    expect(all.hits).toBe(1);
    expect(all.text).toContain(`memory=${minutes}`);
    expect(all.text).not.toMatch(/No match/);
    const scoped = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'adopt plan B', memory_ids: [minutes] });
    expect(scoped.hits).toBe(1);
    // The label must also be scanned as body — looking only at raw text would drop 'Minutes: …' from the search
    const label = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'Q4 budget' });
    expect(label.hits).toBe(1);
  });

  test('mission/OKR body (setOrgMemory — only compiled_truth exists)', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-okr-${Date.now()}`;
    const okr = await setOrgMemory(sql, { user_id: ORG, kind: 'okr', quarter: '2026Q4', content: 'KR1: cut onboarding time to 3 days (owner: ops).' });
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'onboarding time' });
    expect(g.hits).toBe(1);
    expect(g.text).toContain(`memory=${okr}`);
    const s = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'onboarding time', memory_ids: [okr] });
    expect(s.hits).toBe(1);
  });

  test('even for a pattern where bigram filtering applies, summary-only rows are not dropped before the regex — they appear together with raw text rows', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-bg-${Date.now()}`;
    const minutes = await writeBriefingEpisode(sql, { user_id: ORG, agent_id: 'system:meeting', topic_summary: 'Minutes: 분기 예산',
      markdown: '결정: 예산 재배정은 다음 분기로 미룬다.' });
    const passage = await row(sql, ORG, '복도에서 예산 재배정 얘기가 또 나왔다.');
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: '예산 재배정' });
    expect(g.hits).toBe(2);
    expect(g.text).toContain(`memory=${minutes}`);
    expect(g.text).toContain(`memory=${passage}`);
  });

  test('schema contract — the generated expression of search_bigrams holds the summary body and the raw text (schema.sql migrations) · the trigram index uses GREP_BODY_SQL', async () => {
    const sql = await openTestDb();
    const [c] = await sql<Array<{ expr: string | null }>>`
      SELECT generation_expression AS expr FROM information_schema.columns WHERE table_name = 'memories' AND column_name = 'search_bigrams'`;
    // If this fails, a migration block in schema.sql did not run — pieces narrower than the grep body make grep drop rows that match.
    expect(c?.expr ?? '', 'schema migration for GREP_BODY_SQL not applied').toContain('compiled_truth');
    expect(c?.expr ?? '', 'search_bigrams not widened to the label and the summary').toContain('|| raw_dialogue');
    const [ix] = await sql<Array<{ def: string }>>`SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'idx_mem_body_trgm'`;
    expect(ix?.def ?? '').toContain('compiled_truth');
    expect(GREP_BODY_SQL).toContain('compiled_truth');
    expect(GREP_BODY_SQL).not.toContain('concat_ws');   // STABLE — a generated column / index expression cannot use it
  });

  test('confidential summary row — not matched by body for a viewer without a clearance · matched with a clearance', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-conf-${Date.now()}`;
    await setOrgMemory(sql, { user_id: ORG, kind: 'mission', content: 'NWMISSION never pay more than 30 billion won.', confidential: true });
    const hidden = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'billion won', viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(hidden.hits).toBe(0);
    expect(hidden.text).not.toContain('NWMISSION');
    const seen = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'billion won', viewer_agent_id: 'agent:x', sees_confidential: true });
    expect(seen.hits).toBe(1);
  });
});

describe('memory_ids scope', () => {
  test('without unit, fact ids are scanned too (passing the [sources] of brief {unit:"fact"} straight in)', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-s1-${Date.now()}`;
    const fact = await row(sql, ORG, 'The launch date is March 3.', { unit: 'fact' });
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'March', memory_ids: [fact] });
    expect(g.hits).toBe(1);
    expect(g.requested).toEqual({ requested: 1, scanned: 1, not_scanned: { unit: 0, kind: 0, not_current: 0, not_visible: 0 } });
    expect(g.text).toMatch(/searched all 1 requested memory/);
  });

  test('without kind, belief ids are scanned too', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-s2-${Date.now()}`;
    const p = await row(sql, ORG, 'pricing discussion');
    const b = await believe(sql, { user_id: ORG, org_id: ORG, holder: 'agent:h', parent_id: p, content: 'the price will rise in March', confidence: 0.6 });
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'March', memory_ids: [b], viewer_agent_id: 'agent:h' });
    expect(g.hits).toBe(1);
    expect(g.text).toContain(`memory=${b}`);
  });

  test('when it differs from an explicit unit, it says that is the reason — not "0 in this organization"', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-s3-${Date.now()}`;
    const fact = await row(sql, ORG, 'The launch date is March 3.', { unit: 'fact' });
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'March', memory_ids: [fact], unit: 'passage' });
    expect(g.scanned).toBe(0);
    expect(g.hits).toBe(0);
    expect(g.exhaustive).toBe(false);
    expect(g.requested?.not_scanned.unit).toBe(1);
    expect(g.text).toMatch(/none of the 1 requested memory ids could be scanned/);
    expect(g.text).toMatch(/another storage unit/);
    expect(g.text).toMatch(/NOT evidence of absence/);
    expect(g.text).not.toMatch(/this organization has 0/);
  });

  test('a mixed list — ids not scanned are reported with count and reason, and only the scanned ones are used as grounds for absence', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-s4-${Date.now()}`;
    const fact = await row(sql, ORG, 'The launch date is March 3.', { unit: 'fact' });
    const passage = await row(sql, ORG, 'launch planning notes');
    const old = await row(sql, ORG, 'old launch note about March');
    await sql`UPDATE memories SET invalid_at = ${now()} WHERE id = ${old}`;
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'March', memory_ids: [fact, old, 'NO_SUCH_ID', passage] });
    expect(g.requested).toEqual({ requested: 4, scanned: 2, not_scanned: { unit: 0, kind: 0, not_current: 1, not_visible: 1 } });
    expect(g.hits).toBe(1);
    expect(g.text).toMatch(/2 of the 4 requested memory ids were not scanned: 1 not current .*1 not found or not visible to you/);
    const none = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'zzznomatch', memory_ids: [fact, passage] });
    expect(none.exhaustive).toBe(true);
    expect(none.text).toMatch(/searched all 2 requested memories/);
    expect(none.text).toMatch(/within those memories only/);
    expect(none.text).not.toMatch(/searched \*\*every\*\* stored memory/);
  });

  test('an id that cannot be seen is the same field as a missing id — the confidential reason is not leaked', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-s5-${Date.now()}`;
    const conf = await row(sql, ORG, 'secret March plan', { meta: { confidential: true } });
    const hidden = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'March', memory_ids: [conf], viewer_agent_id: 'agent:x', sees_confidential: false });
    const absent = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'March', memory_ids: ['NO_SUCH_ID'], viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(hidden.requested?.not_scanned.not_visible).toBe(1);
    expect(hidden.text).not.toContain('secret');
    expect(hidden.text).toBe(absent.text);
  });

  test('passing a session label as an id gives a destination', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmg-s6-${Date.now()}`;
    const ctx = ulid();
    await row(sql, ORG, 'a session passage about the digest', { context: ctx });
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'digest', memory_ids: [ctx] });
    expect(g.scanned).toBe(0);
    expect(g.text).toMatch(/session= is a session label, not a memory id/);
    expect(g.text).toMatch(/Omit memory_ids to search every current memory/);
  });
});
