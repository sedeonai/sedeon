import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { grepMemories, unitLayerPopulated, emptyFactLayerNotice } from '../src/context.ts';
import { ensureOrg } from '../src/perms.ts';
import { createHash } from 'node:crypto';

let sql: DB;
const ORG = 'org:efl';

beforeEach(async () => { sql = await openTestDb(); await ensureOrg(sql, ORG, ORG); });
afterAll(async () => { await closeTestDb(); });

async function insertRow(unit: 'passage' | 'fact', text: string, agent = 'agent:a'): Promise<string> {
  const id = ulid(now()), t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, unit, topic_summary, raw_dialogue,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES (${id}, ${ORG}, ${ORG}, ${agent}, 'semantic', 'session', ${unit}, ${text},
            ${unit === 'passage' ? text : null},
            ${createHash('sha256').update(text + id).digest('hex')}, ${t}, ${t}, ${t},
            ${sql.json([])}, 'db_only')`;
  return id;
}

describe('empty layer — grep', () => {
  test('when zero rows were scanned it does not claim "evidence of absence"', async () => {
    await insertRow('passage', '조직 운영 루프에 대한 기록');
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: '루프', unit: 'fact' });
    expect(g.scanned).toBe(0);
    expect(g.hits).toBe(0);
    // A substring check would match 'NOT evidence of absence' in the new wording — only the affirmative assertion is caught.
    expect(g.text).not.toMatch(/This is evidence of absence/);
    expect(g.text).not.toMatch(/searched \*\*every\*\*/);
    expect(g.exhaustive).toBe(false);
  });

  test('it says the layer is empty instead, and gives a **destination**', async () => {
    await insertRow('passage', '기록');
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'ZZZ', unit: 'fact' });
    expect(g.text).toMatch(/0 /);
    expect(g.text).toMatch(/NOT evidence of absence/);
    expect(g.text).toMatch(/unit='passage'/);
    expect(g.text).toMatch(/Do not record/);
  });

  test('when the layer has rows and nothing really matches, **the existing answer is kept** (zero regression)', async () => {
    await insertRow('fact', '사실 층에 실재하는 문장');
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'ZZZNOMATCH', unit: 'fact' });
    expect(g.scanned).toBeGreaterThan(0);
    expect(g.hits).toBe(0);
    // Here confirming absence is **correct** — every row was actually scanned
    expect(g.text).toMatch(/evidence of absence/);
    expect(g.exhaustive).toBe(true);
  });

  test('when the layer has rows and one matches, it is found (zero regression)', async () => {
    await insertRow('fact', '사실 층에 실재하는 문장');
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: '실재하는', unit: 'fact' });
    expect(g.hits).toBe(1);
    expect(g.text).toMatch(/실재하는/);
  });

  test('an empty tenant is not given the same falsehood either (regardless of unit)', async () => {
    const g = await grepMemories(sql, { user_id: ORG, org_id: ORG, pattern: 'x', unit: 'passage' });
    expect(g.text).not.toMatch(/This is evidence of absence/);
    expect(g.text).toMatch(/NOT evidence of absence/);
    expect(g.text).toMatch(/unit='fact'/);
  });
});

describe('empty layer — core helper', () => {
  test('unitLayerPopulated tells whether the layer is populated', async () => {
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'fact' })).toBe(false);
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'passage' })).toBe(false);
    await insertRow('passage', 'p');
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'passage' })).toBe(true);
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'fact' })).toBe(false);
    await insertRow('fact', 'f');
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'fact' })).toBe(true);
  });

  test('a row with invalid_at set does not count as populating the layer', async () => {
    const id = await insertRow('fact', '무효화될 사실');
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'fact' })).toBe(true);
    await sql`UPDATE memories SET invalid_at = ${now()} WHERE id = ${id}`;
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'fact' })).toBe(false);
  });

  test('the refusal text says **all three** (if any is missing the resident is misled)', () => {
    const n = emptyFactLayerNotice('memory.brief');
    expect(n).toMatch(/memory\.brief/);
    expect(n).toMatch(/0 rows/);
    expect(n).toMatch(/NOT evidence that the information is absent/);
    expect(n).toMatch(/unit='passage'/);
    expect(n).toMatch(/Do not record/);
    expect(n).toMatch(/outside the organization/);
  });

  test('org scopes are not mixed', async () => {
    await ensureOrg(sql, 'org:other', 'org:other');
    await sql`
      INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, unit, topic_summary,
        content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
      VALUES (${ulid(now())}, ${'org:other'}, ${'org:other'}, 'agent:x', 'semantic', 'session', 'fact',
              '남의 org 사실', ${createHash('sha256').update('other').digest('hex')},
              ${now()}, ${now()}, ${now()}, ${sql.json([])}, 'db_only')`;
    expect(await unitLayerPopulated(sql, { user_id: ORG, org_id: ORG, unit: 'fact' })).toBe(false);
  });
});

// Raising the SEDEON_FACT_EXTRACT default to on would make compress throw on an install without a key, failing consolidate_session entirely — so explicit and default are separated and the default is skipped.
describe('default switched to on — without a key', () => {
  const U = 'user:eflc', A = 'agent:eflc', S = 'sess:eflc';
  const clearKeys = (): Record<string, string | undefined> => {
    const saved = { OPENROUTER_API_KEY: process.env['OPENROUTER_API_KEY'],
      OPENAI_API_KEY: process.env['OPENAI_API_KEY'],
      SEDEON_FACT_EXTRACT: process.env['SEDEON_FACT_EXTRACT'],
      SEDEON_FACT_KEY_REF: process.env['SEDEON_FACT_KEY_REF'],
      SEDEON_FACT_API_KEY_ENV: process.env['SEDEON_FACT_API_KEY_ENV'] };
    delete process.env['OPENROUTER_API_KEY']; delete process.env['OPENAI_API_KEY'];
    delete process.env['SEDEON_FACT_KEY_REF']; delete process.env['SEDEON_FACT_API_KEY_ENV'];
    return saved;
  };
  const restore = (saved: Record<string, string | undefined>): void => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };

  test('default_on + no key → compress **does not break**; the session summary is still made', async () => {
    const { remember, compress } = await import('../src/memory.ts');
    const saved = clearKeys();
    delete process.env['SEDEON_FACT_EXTRACT'];
    try {
      await remember(sql, '기본값 on인데 키가 없는 상황', { user_id: U, agent_id: A, session_id: S });
      const r = await compress(sql, { user_id: U });
      expect(r.memories_created).toBeGreaterThan(0);
      const facts = await sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM memories WHERE user_id = ${U} AND unit = 'fact'`;
      expect(facts[0]!.n).toBe(0);
    } finally { restore(saved); }
  });

  test('explicit_on + no key → **throws** (someone asked for it, so silence is the worst outcome)', async () => {
    const { remember, compress } = await import('../src/memory.ts');
    const saved = clearKeys();
    process.env['SEDEON_FACT_EXTRACT'] = 'on';
    try {
      await remember(sql, '명시로 켰는데 키가 없는 상황', { user_id: U + '2', agent_id: A, session_id: S + '2' });
      await expect(compress(sql, { user_id: U + '2' })).rejects.toThrow(/there are no credentials/);
    } finally { restore(saved); }
  });

  test('explicit off + no key → quietly fine (no fact layer is made)', async () => {
    const { remember, compress } = await import('../src/memory.ts');
    const saved = clearKeys();
    process.env['SEDEON_FACT_EXTRACT'] = 'off';
    try {
      await remember(sql, '끈 상황', { user_id: U + '3', agent_id: A, session_id: S + '3' });
      const r = await compress(sql, { user_id: U + '3' });
      expect(r.memories_created).toBeGreaterThan(0);
    } finally { restore(saved); }
  });
});

describe('the suite does not depend on a live provider', () => {
  test('fact extraction is off in the suite — otherwise compress calls a real LLM', () => {
    // Without this assertion, a missing preload makes several tests fail with 5000ms timeouts whose cause is unreadable — if this goes red, look at the [test] preload in bunfig.toml first.
    expect(process.env['SEDEON_FACT_EXTRACT'],
      'the test/_env.ts preload did not run — check the [test] preload in bunfig.toml. '
      + 'Running the suite with it on makes every test that calls compress call a real LLM (slow, costly, intermittent failures).')
      .toBe('off');
  });
});
