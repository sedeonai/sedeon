import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { believe, recall } from '../src/memory.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(
  sql: DB,
  opts: { id?: string; user_id: string; topic: string; valid_at?: number },
): Promise<string> {
  const id = opts.id ?? ulid();
  const t = opts.valid_at ?? now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids,
       storage_tier)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session', 'fact',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('belief: other holders are preserved orthogonally', () => {
  test('Pat and Erin beliefs on the same fact are both alive', async () => {
    const sql = await openTestDb();
    const user = 'eval-s3-coexist';
    const factId = await insertFact(sql, { user_id: user, topic: 'features dashboard-export' });

    const patId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'demand high', confidence: 0.75,
    });
    const erinId = await believe(sql, {
      user_id: user, holder: 'agent:erin', parent_id: factId,
      content: 'feasibility 8w', confidence: 0.85,
    });

    const alive = await sql<Array<{ id: string; holder: string }>>`
      SELECT id, holder FROM memories
      WHERE parent_id = ${factId} AND kind = 'belief' AND invalid_at IS NULL
      ORDER BY created_at
    `;
    expect(alive.length).toBe(2);
    expect(alive.map(r => r.holder).sort()).toEqual(['agent:erin', 'agent:pat']);
    expect(alive.find(r => r.holder === 'agent:pat')?.id).toBe(patId);
    expect(alive.find(r => r.holder === 'agent:erin')?.id).toBe(erinId);
  });

  test('holder filter returns only the Erin belief', async () => {
    const sql = await openTestDb();
    const user = 'eval-s7-holder';
    const factId = await insertFact(sql, { user_id: user, topic: 'features dashboard' });
    await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'demand high', confidence: 0.7,
    });
    const erinId = await believe(sql, {
      user_id: user, holder: 'agent:erin', parent_id: factId,
      content: 'feasibility 8w', confidence: 0.85,
    });

    const hits = await recall(sql, {
      user_id: user, query: 'feasibility', holder: 'agent:erin',
    });
    expect(hits.length).toBe(1);
    expect(hits[0]!.id).toBe(erinId);
    expect(hits[0]!.kind).toBe('belief');
    expect(hits[0]!.holder).toBe('agent:erin');
    expect(hits[0]!.confidence).toBe(0.85);
  });
});

describe('belief: invalidation rule', () => {
  test('updating the same (parent_id, holder) invalidates the previous row and sets superseded_by', async () => {
    const sql = await openTestDb();
    const user = 'eval-d4-supersede';
    const factId = await insertFact(sql, { user_id: user, topic: 'dashboard topic' });
    const t1 = now();
    const idA = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'demand high', confidence: 0.75, ts: t1,
    });

    const t2 = t1 + 2000;
    const idB = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'demand medium', confidence: 0.6, ts: t2,
    });

    const aRow = await sql<Array<{ invalid_at: number | null; superseded_by: string | null }>>`
      SELECT invalid_at, superseded_by FROM memories WHERE id = ${idA}
    `;
    expect(aRow[0]!.invalid_at).toBeTruthy();
    expect(Number(aRow[0]!.invalid_at)).toBe(t2);
    expect(aRow[0]!.superseded_by).toBe(idB);

    const bRow = await sql<Array<{ invalid_at: number | null }>>`
      SELECT invalid_at FROM memories WHERE id = ${idB}
    `;
    expect(bRow[0]!.invalid_at).toBeNull();

    const hits = await recall(sql, {
      user_id: user, query: 'demand', holder: 'agent:pat',
    });
    expect(hits.length).toBe(1);
    expect(hits[0]!.id).toBe(idB);
    expect(hits[0]!.confidence).toBe(0.6);
  });

  test('other holders are preserved orthogonally (they do not invalidate each other)', async () => {
    const sql = await openTestDb();
    const user = 'eval-d4-orthogonal';
    const factId = await insertFact(sql, { user_id: user, topic: 'feature x' });
    const patId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'opinion a', confidence: 0.7,
    });
    const erinId = await believe(sql, {
      user_id: user, holder: 'agent:erin', parent_id: factId,
      content: 'opinion b', confidence: 0.9,
    });

    const patRow = await sql<Array<{ invalid_at: number | null; superseded_by: string | null }>>`
      SELECT invalid_at, superseded_by FROM memories WHERE id = ${patId}
    `;
    expect(patRow[0]!.invalid_at).toBeNull();
    expect(patRow[0]!.superseded_by).toBeNull();

    const erinRow = await sql<Array<{ invalid_at: number | null }>>`
      SELECT invalid_at FROM memories WHERE id = ${erinId}
    `;
    expect(erinRow[0]!.invalid_at).toBeNull();
  });

  test('bi-temporal: as_of restores the earlier belief point in time', async () => {
    const sql = await openTestDb();
    const user = 'eval-d4-bitemp';
    const factId = await insertFact(sql, { user_id: user, topic: 'x topic' });
    const t1 = now();
    const idA = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'a old view', confidence: 0.5, ts: t1,
    });
    const t2 = t1 + 1000;
    await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'a new view', confidence: 0.8, ts: t2,
    });

    const past = await recall(sql, {
      user_id: user, query: 'view', holder: 'agent:pat', as_of: t1 + 500,
    });
    expect(past.length).toBe(1);
    expect(past[0]!.id).toBe(idA);
  });
});

describe('belief: confidence ranking policy', () => {
  test('with order_by_confidence=true, confidence DESC within a holder', async () => {
    const sql = await openTestDb();
    const user = 'eval-d5-orderconf';
    const f1 = await insertFact(sql, { user_id: user, topic: 'topic alpha' });
    const f2 = await insertFact(sql, { user_id: user, topic: 'topic beta' });

    const lowConfId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: f1,
      content: 'alpha thought', confidence: 0.3, ts: now(),
    });
    const highConfId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: f2,
      content: 'beta thought', confidence: 0.95, ts: now() + 100,
    });

    const ordered = await recall(sql, {
      user_id: user, query: 'thought', holder: 'agent:pat',
      order_by_confidence: true,
    });
    expect(ordered.length).toBe(2);
    expect(ordered[0]!.id).toBe(highConfId);
    expect(ordered[1]!.id).toBe(lowConfId);
  });

  test('order_by_confidence + hybrid is an incompatible error', async () => {
    const sql = await openTestDb();
    expect(recall(sql, {
      user_id: 'x', query: 'q',
      hybrid: true, order_by_confidence: true,
    })).rejects.toThrow(/incompatible/);
  });
});

describe('belief: default kind=fact is not polluted', () => {
  test('default recall does not return beliefs', async () => {
    const sql = await openTestDb();
    const user = 'eval-pollute';
    const factId = await insertFact(sql, { user_id: user, topic: 'shared common' });
    await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'shared common opinion belief', confidence: 0.5,
    });

    const hits = await recall(sql, { user_id: user, query: 'shared common' });
    expect(hits.length).toBe(1);
    expect(hits[0]!.id).toBe(factId);
    expect(hits[0]!.kind).toBe('fact');
  });

  test('with include_beliefs=true, both fact and belief', async () => {
    const sql = await openTestDb();
    const user = 'eval-include';
    const factId = await insertFact(sql, { user_id: user, topic: 'shared common' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'shared common belief view', confidence: 0.7,
    });

    const hits = await recall(sql, {
      user_id: user, query: 'shared common', include_beliefs: true,
    });
    expect(hits.length).toBe(2);
    const ids = hits.map(h => h.id).sort();
    expect(ids).toEqual([factId, beliefId].sort());
  });

  test('with kind=belief explicit, only belief', async () => {
    const sql = await openTestDb();
    const user = 'eval-onlybelief';
    const factId = await insertFact(sql, { user_id: user, topic: 'topic shared common' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'shared common view', confidence: 0.5,
    });
    const hits = await recall(sql, {
      user_id: user, query: 'shared common', kind: 'belief',
    });
    expect(hits.length).toBe(1);
    expect(hits[0]!.id).toBe(beliefId);
  });
});

describe('belief: input validation', () => {
  test('missing parent_id gives a helpful error', async () => {
    const sql = await openTestDb();
    expect(believe(sql, {
      user_id: 'u', holder: 'agent:x', parent_id: '',
      content: 'x', confidence: 0.5,
    })).rejects.toThrow(/--parent <fact_id> required/);
  });

  test('missing holder is an error', async () => {
    const sql = await openTestDb();
    expect(believe(sql, {
      user_id: 'u', holder: '', parent_id: 'somefactid',
      content: 'x', confidence: 0.5,
    })).rejects.toThrow(/holder required/);
  });

  test('confidence range check — negative', async () => {
    const sql = await openTestDb();
    const user = 'eval-conf-neg';
    const factId = await insertFact(sql, { user_id: user, topic: 't' });
    expect(believe(sql, {
      user_id: user, holder: 'agent:p', parent_id: factId,
      content: 'x', confidence: -0.1,
    })).rejects.toThrow(/confidence/);
  });

  test('confidence range check — above 1', async () => {
    const sql = await openTestDb();
    const user = 'eval-conf-over';
    const factId = await insertFact(sql, { user_id: user, topic: 't' });
    expect(believe(sql, {
      user_id: user, holder: 'agent:p', parent_id: factId,
      content: 'x', confidence: 1.5,
    })).rejects.toThrow(/confidence/);
  });

  test('empty content is an error', async () => {
    const sql = await openTestDb();
    const user = 'eval-empty';
    const factId = await insertFact(sql, { user_id: user, topic: 't' });
    expect(believe(sql, {
      user_id: user, holder: 'agent:p', parent_id: factId,
      content: '   ', confidence: 0.5,
    })).rejects.toThrow(/non-empty/);
  });
});

describe('belief: audit_log is written automatically', () => {
  test('a believe call writes a row with actor=holder, op=WRITE', async () => {
    const sql = await openTestDb();
    const user = 'eval-audit';
    const factId = await insertFact(sql, { user_id: user, topic: 'auditable' });
    const id = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'audit me', confidence: 0.6,
    });

    const log = await sql<Array<{ actor: string; op: string; target_kind: string; target_id: string; reason: string | null }>>`
      SELECT actor, op, target_kind, target_id, reason
      FROM audit_log
      WHERE target_id = ${id}
    `;
    expect(log.length).toBe(1);
    expect(log[0]!.actor).toBe('agent:pat');
    expect(log[0]!.op).toBe('WRITE');
    expect(log[0]!.target_kind).toBe('memory');
    expect(log[0]!.reason).toBe('belief');
  });
});

describe('believe token verify', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('valid token with sub=holder → success', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const user = `j3-b1-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic-j3-b1' });
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:write'], privateKey,
    });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'opinion', confidence: 0.8,
      capability_token: t.token, verify_public_key: publicKey,
    });
    expect(beliefId).toMatch(/^[0-9A-Z]+$/);
  });

  test('the verified token jti persists as meta.provenance.minted_by', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const user = `j3-b1b-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic-j3-b1b' });
    const t = await issueToken(sql, { sub: 'agent:pat', caps: ['memory:write'], privateKey });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'opinion', confidence: 0.8, meta: { warrant: 'direct_observation' },
      capability_token: t.token, verify_public_key: publicKey,
    });
    const [row] = await sql<Array<{ meta_json: { provenance?: { minted_by?: string }; warrant?: string } }>>`
      SELECT meta_json FROM memories WHERE id = ${beliefId}`;
    expect(row!.meta_json.provenance?.minted_by).toBe(t.jti);
    expect(row!.meta_json.warrant).toBe('direct_observation');
  });

  test('believe without a token → no provenance (regression)', async () => {
    const sql = await openTestDb();
    const user = `j3-b1c-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic-j3-b1c' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'opinion', confidence: 0.8,
    });
    const [row] = await sql<Array<{ meta_json: unknown }>>`
      SELECT meta_json FROM memories WHERE id = ${beliefId}`;
    expect(row!.meta_json).toBeNull();
  });

  test('expired token → throws expired', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const user = `j3-b2-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic-j3-b2' });
    const t0 = now();
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:write'], privateKey,
      ttl_sec: 1, ts: t0,
    });
    await expect(believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'opinion', confidence: 0.7,
      capability_token: t.token, verify_public_key: publicKey,
      ts: t0 + 2000,
    })).rejects.toThrow(/expired/);
  });

  test('insufficient caps → throws missing_capability', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const user = `j3-b3-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic-j3-b3' });
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'],
      privateKey,
    });
    await expect(believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'opinion', confidence: 0.7,
      capability_token: t.token, verify_public_key: publicKey,
    })).rejects.toThrow(/missing_capability/);
  });

  test('J3-believe-4: sub mismatch (token.sub ≠ holder) → throw', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const user = `j3-b4-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic-j3-b4' });
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:write'], privateKey,
    });
    await expect(believe(sql, {
      user_id: user, holder: 'agent:erin',
      parent_id: factId,
      content: 'wrong holder', confidence: 0.7,
      capability_token: t.token, verify_public_key: publicKey,
    })).rejects.toThrow(/sub_mismatch/);
  });
});
