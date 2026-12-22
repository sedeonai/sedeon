// Closing a meeting does not make a belief canon — adoption is a separate act that requires a falsification condition, and a proposer cannot adopt their own proposal.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { promoteToCanon, proposeCanon, adoptCanon, supersedeCanon, revokeCanon, getCanonBeliefs, getOrgPreamble } from '../src/org.ts';

let sql: DB;
const ORG = 'org:ca';
const ACTOR = 'agent:chair';

beforeEach(async () => { sql = await openTestDb(); });
afterAll(async () => { await closeTestDb(); });

async function belief(text: string): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, compiled_truth,
                                  content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${ORG}, ${ORG}, ${ACTOR}, 'semantic', 'persona', 'belief', ${ACTOR}, ${text}, ${text},
                    ${contentHash(text + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}
const isCanon = async (id: string): Promise<boolean> => {
  const [r] = await sql<Array<{ c: string | null }>>`SELECT meta_json->>'canon' AS c FROM memories WHERE id = ${id}`;
  return r?.c === 'true';
};

describe('canon adoption', () => {
  async function decideInMeeting(bid: string, topic: string): Promise<string> {
    const { createMeeting, closeMeeting } = await import('../src/meetings.ts');
    const { makeGenerateMinutesHandler } = await import('../src/handlers.ts');
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
    for (const a of [ACTOR, 'agent:p']) {
      await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at)
                VALUES (${a}, 'service', 'active', ${ORG}, ${now()}, ${now()}) ON CONFLICT (agent_id) DO NOTHING`;
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
    }
    const mid = await createMeeting(sql, { org_id: ORG, topic, kind: 'decision', convener: ACTOR, participants: [{ agent_id: 'agent:p' }] });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: ACTOR, ts: now() });
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid, decided_belief_ids: [bid] });
    return mid;
  }

  test('closing a meeting as decided does not make it canon (the wiring was cut)', async () => {
    const bid = await belief('조직은 X를 믿는다');
    await decideInMeeting(bid, 't1');
    expect(await isCanon(bid)).toBe(false);
  });

  test('the decision record is kept (the learning unit is "the meeting that made the decision")', async () => {
    const bid = await belief('조직은 Y를 믿는다');
    const mid = await decideInMeeting(bid, 't2');
    const [row] = await sql<Array<{ decision_refs: string[] }>>`
      SELECT decision_refs FROM meeting_decisions WHERE meeting_id = ${mid}`;
    expect(row?.decision_refs).toEqual([bid]);
  });

  test('adoption is a separate act — with a falsification condition', async () => {
    const bid = await belief('조직은 Z를 믿는다');
    expect(await promoteToCanon(sql, bid, ACTOR, { falsification_condition: '외부 규제가 바뀌면' })).toBe(true);
    expect(await isCanon(bid)).toBe(true);
    const [r] = await sql<Array<{ f: string | null }>>`SELECT meta_json->>'falsification_condition' AS f FROM memories WHERE id = ${bid}`;
    expect(r!.f).toBe('외부 규제가 바뀌면');
  });

  test('the code enforces only the existence of a falsification condition and does not judge its content', async () => {
    // "If one capability is granted" smells like a restated state, but that judgement belongs to a human or the model.
    // If the code refused here it would break "judgement is the model's, rules are the code's".
    const bid = await belief('builder-1은 task:complete을 보유하지 않는다');
    expect(await promoteToCanon(sql, bid, ACTOR, { falsification_condition: 'cap 하나 주면' })).toBe(true);
    const [r] = await sql<Array<{ f: string | null }>>`SELECT meta_json->>'falsification_condition' AS f FROM memories WHERE id = ${bid}`;
    expect(r!.f).toBe('cap 하나 주면');
  });
});

describe('canon proposal ⊥ adoption', () => {
  const OTHER = 'agent:builder-2';
  const authorityOf = async (id: string): Promise<string | null> => {
    const [r] = await sql<Array<{ a: string | null }>>`SELECT meta_json->>'authority_level' AS a FROM memories WHERE id = ${id}`;
    return r?.a ?? null;
  };

  test('a proposer cannot adopt their own proposal — another resident can', async () => {
    const bid = await belief('조직은 반증 가능성을 근거로 삼는다');
    await proposeCanon(sql, bid, ACTOR, { falsification_condition: '더 나은 근거 기준이 확립되면' });
    expect(await authorityOf(bid)).toBe('candidate');

    const self = await adoptCanon(sql, bid, ACTOR);
    expect(self.ok).toBe(false);
    expect(self.reason).toBe('self_adoption');
    expect(self.proposer).toBe(ACTOR);
    expect(await authorityOf(bid)).toBe('candidate');

    const other = await adoptCanon(sql, bid, OTHER);
    expect(other.ok).toBe(true);
    expect(other.proposer).toBe(ACTOR);
    expect(await authorityOf(bid)).toBe('operational');
  });

  test('it is not adopted twice', async () => {
    const bid = await belief('조직은 측정 없이 개선을 주장하지 않는다');
    await proposeCanon(sql, bid, ACTOR, { falsification_condition: '측정이 불가능한 영역이 확인되면' });
    expect((await adoptCanon(sql, bid, OTHER)).ok).toBe(true);
    const again = await adoptCanon(sql, bid, 'agent:third');
    expect(again.ok).toBe(false);
    expect(again.reason).toBe('already_operational');
  });

  test('a belief that was not proposed cannot be adopted', async () => {
    const bid = await belief('아직 아무도 제안하지 않은 명제');
    const r = await adoptCanon(sql, bid, OTHER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_canon');
  });

  test('negative control — a candidate speaks with the proposer, not the organization, as its subject', async () => {
    const bid = await belief('환불은 30일 이내 무조건 가능하다');
    await proposeCanon(sql, bid, ACTOR, { falsification_condition: '규제가 바뀌면' });

    const before = await getOrgPreamble(sql, ORG);
    expect(before).toContain(`${ACTOR} proposes:`);
    expect(before).toContain(`id=${bid}`);
    expect(before).not.toContain('the organization has adopted');
    expect(before).not.toContain('Candidate Canon');

    await adoptCanon(sql, bid, OTHER);
    const after = await getOrgPreamble(sql, ORG);
    expect(after).toContain('the organization has adopted');
    expect(after).not.toContain(`${ACTOR} proposes:`);
    expect(after).toContain('no longer true if: 규제가 바뀌면');
  });
});

describe('canon revocation ⊥ replacement', () => {
  const OTHER = 'agent:builder-2';
  const metaOf = async (id: string): Promise<Record<string, unknown>> => {
    const [r] = await sql<Array<{ m: Record<string, unknown> | null }>>`SELECT meta_json AS m FROM memories WHERE id = ${id}`;
    return r?.m ?? {};
  };

  test('replacement keeps the lineage — the old proposition\'s row is not deleted', async () => {
    const oldId = await belief('execution resident 둘 다 task:complete을 보유하지 않는다');
    await proposeCanon(sql, oldId, ACTOR, { falsification_condition: 'cap 배치가 바뀌면' });
    await adoptCanon(sql, oldId, OTHER);

    const newId = await belief('chair가 수용을 맡고 builder가 생산을 맡는다');
    await proposeCanon(sql, newId, ACTOR, { falsification_condition: '역할 배치가 다시 바뀌면' });

    const r = await supersedeCanon(sql, { old_id: oldId, new_id: newId, actor: ACTOR });
    expect(r.ok).toBe(true);

    const m = await metaOf(oldId);
    expect(m['canon']).toBe(false);
    expect(m['uncanon_reason']).toBe('superseded');
    expect(m['superseded_by']).toBe(newId);

    const [row] = await sql<Array<{ t: string; inv: number | null }>>`
      SELECT topic_summary AS t, invalid_at AS inv FROM memories WHERE id = ${oldId}`;
    expect(row!.t).toContain('task:complete');
    expect(row!.inv).toBeNull();

    const live = await getCanonBeliefs(sql, ORG);
    expect(live.map(c => c.id)).not.toContain(oldId);
    expect(live.map(c => c.id)).toContain(newId);
  });

  test('revocation and replacement are different events (the reason differs)', async () => {
    const bid = await belief('이 전제는 그냥 사라진다');
    await proposeCanon(sql, bid, ACTOR, { falsification_condition: '관련 제도가 없어지면' });
    expect(await revokeCanon(sql, bid, undefined, { reason: 'revoked', actor: OTHER })).toBe(true);
    const m = await metaOf(bid);
    expect(m['uncanon_reason']).toBe('revoked');
    expect(m['superseded_by']).toBeUndefined();
    expect(m['uncanon_by']).toBe(OTHER);
  });

  test('replacing something that is not canon is refused (the order is enforced)', async () => {
    const oldId = await belief('현재 전제');
    await proposeCanon(sql, oldId, ACTOR, { falsification_condition: '조건 A' });
    const notCanon = await belief('아직 제안도 안 된 명제');
    const r = await supersedeCanon(sql, { old_id: oldId, new_id: notCanon, actor: ACTOR });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('new_not_canon');
    expect((await metaOf(oldId))['canon']).toBe(true);
  });
});

describe('canon_type — proposal ⊥ confirmation', () => {
  const OTHER = 'agent:builder-2';

  test('the verdict regime does not change when the proposer picks normative (negative control)', async () => {
    const bid = await belief('우리 조직은 속도보다 정확성을 택한다');
    await proposeCanon(sql, bid, ACTOR, {
      falsification_condition: '조직의 우선순위가 공식적으로 뒤집히면',
      proposed_canon_type: 'normative',
    });
    const [r] = await sql<Array<{ p: string | null; c: string | null }>>`
      SELECT meta_json->>'proposed_canon_type' AS p, meta_json->>'canon_type' AS c FROM memories WHERE id = ${bid}`;
    expect(r!.p).toBe('normative');
    expect(r!.c).toBeNull();

    const before = (await getCanonBeliefs(sql, ORG)).find(c => c.id === bid);
    expect(before!.canon_type).toBe('empirical');
  });

  test('the verdict regime is confirmed by the adopter', async () => {
    const bid = await belief('우리 조직은 반례를 낸 사람을 벌하지 않는다');
    await proposeCanon(sql, bid, ACTOR, { falsification_condition: '규범이 공식 폐기되면', proposed_canon_type: 'normative' });
    expect((await adoptCanon(sql, bid, OTHER, { canon_type: 'normative' })).ok).toBe(true);
    const after = (await getCanonBeliefs(sql, ORG)).find(c => c.id === bid);
    expect(after!.canon_type).toBe('normative');
  });

  test('when the adopter says nothing it is empirical — silence must not close the evidence path', async () => {
    const bid = await belief('우리 조직은 주 4일 근무를 한다');
    await proposeCanon(sql, bid, ACTOR, { falsification_condition: '근무 제도가 바뀌면', proposed_canon_type: 'normative' });
    await adoptCanon(sql, bid, OTHER);
    const after = (await getCanonBeliefs(sql, ORG)).find(c => c.id === bid);
    expect(after!.canon_type).toBe('empirical');
  });
});
