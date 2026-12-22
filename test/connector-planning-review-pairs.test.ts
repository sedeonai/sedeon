// A connector cannot take raw SQL, so a join plus correlated condition cannot be defined as a plugin — it is built in as a code-defined signal (osSignal).
// The ceiling is weak (the population is at the organization's discretion), so it cannot be used for a committed KR; it is for aspirational ones.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid } from '../src/db.ts';
import { getConnector, makeConnectorRuntime, connectorCapability, evidenceCeiling, connectorEvidenceCandidate } from '../src/connectors.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:prp';
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function seedCase(sql: SQL, opts: {
  org?: string; ref: string; proposer: string; reviewer: string; replyBy?: string | null; ts?: number;
}): Promise<void> {
  const org = opts.org ?? ORG;
  const ts = opts.ts ?? now();
  const oid = ulid(ts);
  await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, proposed_by, created_at, updated_at)
            VALUES (${oid}, ${org}, ${opts.ref}, ${opts.ref}, 'proposed', ${opts.proposer}, ${ts}, ${ts})`;
  const rid = ulid(ts + 1);
  await sql`INSERT INTO planning_reviews (id, org_id, target_kind, target_id, author, severity, sections, created_at)
            VALUES (${rid}, ${org}, 'objective', ${oid}, ${opts.reviewer}, 'warn', ${sql.json([{ kind: 'scope', note: 'x' }] as never)}, ${ts + 1})`;
  if (opts.replyBy) {
    await sql`INSERT INTO planning_reviews (id, org_id, target_kind, target_id, author, severity, sections, reply_to, created_at)
              VALUES (${ulid(ts + 2)}, ${org}, 'objective', ${oid}, ${opts.replyBy}, 'info', ${sql.json([{ kind: 'answer', note: 'y' }] as never)}, ${rid}, ${ts + 2})`;
  }
}

const value = async (sql: SQL, org = ORG, config: Record<string, unknown> = {}): Promise<number | null> => {
  const c = getConnector('planning_review_pairs');
  expect(c).toBeDefined();
  return c!.evaluate(makeConnectorRuntime(sql, { org_id: org, config, nowTs: now() }));
};

describe('planning_review_pairs', () => {
  test('counts only cases that someone else flagged and the proposer answered', async () => {
    const sql = await openTestDb();
    await seedCase(sql, { ref: 'O1', proposer: 'agent:a', reviewer: 'agent:b', replyBy: 'agent:a' });
    await seedCase(sql, { ref: 'O2', proposer: 'agent:a', reviewer: 'agent:b', replyBy: null });        // ✕ no reply
    await seedCase(sql, { ref: 'O3', proposer: 'agent:a', reviewer: 'agent:a', replyBy: 'agent:a' });   // ✕ flagged by itself
    await seedCase(sql, { ref: 'O4', proposer: 'agent:a', reviewer: 'agent:b', replyBy: 'agent:c' });   // ✕ the replier is not the proposer
    expect(await value(sql)).toBe(1);
  });

  test('does not cross the org boundary', async () => {
    const sql = await openTestDb();
    await seedCase(sql, { ref: 'O1', proposer: 'agent:a', reviewer: 'agent:b', replyBy: 'agent:a' });
    await seedCase(sql, { org: 'org:other', ref: 'O1', proposer: 'agent:a', reviewer: 'agent:b', replyBy: 'agent:a' });
    expect(await value(sql)).toBe(1);
    expect(await value(sql, 'org:other')).toBe(1);
  });

  test('window_days narrows the window', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedCase(sql, { ref: 'O1', proposer: 'agent:a', reviewer: 'agent:b', replyBy: 'agent:a', ts: t });
    await seedCase(sql, { ref: 'O2', proposer: 'agent:a', reviewer: 'agent:b', replyBy: 'agent:a', ts: t - 10 * 86_400_000 });
    expect(await value(sql)).toBe(2);
    expect(await value(sql, ORG, { window_days: 3 })).toBe(1);
  });

  test('the ceiling is weak — cannot be used for a committed KR (the population is at the organization\'s discretion)', () => {
    const cap = connectorCapability('planning_review_pairs', {});
    expect(cap).not.toBeNull();
    expect(cap!.population_selectable_by_producer).toBe(true);
    expect(cap!.outcome_selectable_by_producer).toBe(false);
    expect(evidenceCeiling(cap)).toBe('weak');
    // Without INTERNAL_EVIDENCE, KR review cannot classify it and silently treats it as ineligible.
    expect(connectorEvidenceCandidate('planning_review_pairs', null)).not.toBeNull();
  });
});
