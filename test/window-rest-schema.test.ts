import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, initSchema } from '../src/db.ts';
import { GREP_BODY_SQL } from '../src/context.ts';
import { OPEN_URGENT_STATES, URGENT_SENDER } from '../src/urgent-reports.ts';

afterAll(async () => { await closeTestDb(); });

const SCHEMA = readFileSync(new URL('../src/schema.sql', import.meta.url).pathname, 'utf8');

const LIST_WINDOW_INDEXES = [
  'idx_meeting_calls_callee_open', 'idx_meetings_org_closed_order', 'idx_msg_urgent_notice', 'idx_audit_org_ts',
  'idx_audit_token_issued', 'idx_resource_writes_org_at', 'idx_jobs_state_kind', 'idx_events_task_obs',
] as const;

describe('schema.sql — partial index predicates follow the code (batch E)', () => {
  test('the open urgent-report index lists exactly OPEN_URGENT_STATES · the urgent notice index names URGENT_SENDER', () => {
    const open = SCHEMA.match(/CREATE INDEX IF NOT EXISTS idx_urgent_reports_open_states[^;]*WHERE state IN \(([^)]*)\)/);
    expect(open).not.toBeNull();
    expect(open![1]!.split(',').map(s => s.trim().replace(/'/g, '')).sort()).toEqual([...OPEN_URGENT_STATES].sort());
    expect(SCHEMA).toMatch(new RegExp(`idx_msg_urgent_notice[^;]*WHERE from_agent = '${URGENT_SENDER}'`));
  });

  test('an old database gets the ledger CHECKs, the eight-state index, and loses the duplicate index', async () => {
    const sql = await openTestDb();
    // Make this database look old, then run what every start runs.
    await sql`ALTER TABLE budget_ledger_entries DROP CONSTRAINT budget_ledger_entries_cost_category_check`;
    await sql`ALTER TABLE budget_ledger_entries DROP CONSTRAINT budget_ledger_entries_reported_by_check`;
    await sql`CREATE INDEX IF NOT EXISTS idx_obj_aligns_child ON objective_aligns_to(child_objective_id)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_urgent_reports_open ON urgent_reports(org_id, created_at) WHERE state IN ('reported')`;
    await initSchema(sql);
    const idx = new Set((await sql<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_obj_aligns_child', 'idx_urgent_reports_open', 'idx_urgent_reports_open_states')`)
      .map(r => r.indexname));
    expect([...idx]).toEqual(['idx_urgent_reports_open_states']);
    const checks = (await sql<Array<{ conname: string }>>`
      SELECT conname FROM pg_constraint WHERE conrelid = 'budget_ledger_entries'::regclass AND contype = 'c'
         AND conname IN ('budget_ledger_entries_cost_category_check', 'budget_ledger_entries_reported_by_check')`).map(r => r.conname).sort();
    expect(checks).toEqual(['budget_ledger_entries_cost_category_check', 'budget_ledger_entries_reported_by_check']);
    // A postgres.js query runs only when its then() is called, and expect().rejects does not call it — the bare query never settled.
    await expect((async () => {
      await sql`INSERT INTO budget_ledger_entries (id, account_id, entry_type, amount, reported_by, created_at)
                VALUES ('le-e2', 'no-account', 'SPEND', 1, 'someone', 0)`;
    })()).rejects.toThrow('budget_ledger_entries_reported_by_check');
  });
});

// The text search_tsv covers — the label, the summary and the raw text (a label or summary written by the compressor often uses words the raw text does not).
const PIECE_TEXT_SQL = "topic_summary || COALESCE(E'\\n' || compiled_truth, '') || COALESCE(E'\\n' || raw_dialogue, '')";

describe('schema.sql — grep body · list window index', () => {
  test('search_bigrams holds the label, the summary and the raw text in all three places · search_script · the trigram index · the migration block use GREP_BODY_SQL · the old expressions are gone', () => {
    expect(GREP_BODY_SQL).toContain('compiled_truth');
    const bigrams = SCHEMA.match(/ADD COLUMN (?:IF NOT EXISTS )?search_bigrams text\[\]\s+GENERATED ALWAYS AS \(sedeon_bigrams\((.+)\)\) STORED;/g) ?? [];
    expect(bigrams.length).toBe(3);                                       // new install + the two migration blocks
    for (const b of bigrams) expect(b).toContain(`sedeon_bigrams(${PIECE_TEXT_SQL})`);
    expect(SCHEMA).toContain('DO $bigram_text$');
    expect(SCHEMA).toContain("position('|| raw_dialogue' in expr) = 0");
    expect(SCHEMA).not.toContain('sedeon_bigrams(COALESCE(');              // neither earlier expression is left
    const trgm = SCHEMA.match(/idx_mem_body_trgm[\s\S]{0,80}?USING GIN \(\((.+?)\) gin_trgm_ops\)/g) ?? [];
    expect(trgm.length).toBe(2);
    for (const t of trgm) expect(t).toContain(`((${GREP_BODY_SQL}) gin_trgm_ops)`);
    const scriptBlocks = SCHEMA.match(/ADD COLUMN (?:IF NOT EXISTS )?search_script TEXT[\s\S]*?\) STORED;/g) ?? [];
    expect(scriptBlocks.length).toBe(2);
    for (const blk of scriptBlocks) {
      expect(blk.split(GREP_BODY_SQL).length - 1).toBe(5);                // NULL · kana · hangul · han · latin
      expect(blk).not.toContain('WHEN COALESCE(raw_dialogue, topic_summary) ');
    }
    expect(SCHEMA).toContain("DO $grep_body$");
    expect(SCHEMA).toMatch(/position\('compiled_truth' in expr\) = 0/);
    expect(SCHEMA).not.toContain('sedeon_bigrams(COALESCE(raw_dialogue, topic_summary)))');
  });

  test('the list window index is declared with IF NOT EXISTS and really exists in the started DB · the grep body expression is reflected in the DB', async () => {
    for (const ix of LIST_WINDOW_INDEXES) expect(SCHEMA).toContain(`CREATE INDEX IF NOT EXISTS ${ix}`);
    const sql = await openTestDb();
    const have = new Set((await sql<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE indexname = ANY(${[...LIST_WINDOW_INDEXES]})`).map(r => r.indexname));
    expect([...have].sort()).toEqual([...LIST_WINDOW_INDEXES].sort());
    const [c] = await sql<Array<{ expr: string }>>`
      SELECT generation_expression AS expr FROM information_schema.columns WHERE table_name = 'memories' AND column_name = 'search_script'`;
    expect(c?.expr ?? '').toContain('compiled_truth');
  });
});
