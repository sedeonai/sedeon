import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import {
  setOrgMemory, getActiveOrgMemories, getOrgPreamble,
  promoteToCanon, revokeCanon, getCanonBeliefs, setCanonConfidential,
} from '../src/org.ts';

// Inserted directly to avoid the parent-fact FK of believe() — org_id is stamped as ws so the org-scoped getCanonBeliefs finds it.
async function seedBelief(sql: Awaited<ReturnType<typeof openTestDb>>, ws: string, text: string): Promise<string> {
  const id = ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary,
       content_hash, source_event_ids, created_at, valid_at, last_accessed)
    VALUES
      (${id}, ${ws}, ${ws}, 'agent:pat', 'semantic', 'persona', 'belief', 'agent:pat', ${text},
       ${contentHash(text)}, ${sql.json([] as never)}, ${t}, ${t}, ${t})
  `;
  return id;
}

afterAll(async () => { await closeTestDb(); });

const WS = 'org-test-ws';

describe('Phase R — org memory (mission/okr)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('ORG-1: set mission + okr → both active, preamble formats them', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: WS, kind: 'mission', content: 'Help solo founders run companies with agents.' });
    await setOrgMemory(sql, { user_id: WS, kind: 'okr', content: 'O1: $10M ARR\n  KR1: 1500 customers', quarter: '2026-q2' });

    const active = await getActiveOrgMemories(sql, WS);
    expect(active.length).toBe(2);
    const okr = active.find(m => m.kind === 'okr');
    expect(okr?.quarter).toBe('2026-q2');

    const preamble = await getOrgPreamble(sql, WS);
    expect(preamble).toContain('Company Mission');
    expect(preamble).toContain('Help solo founders');
    expect(preamble).toContain('Current OKRs (2026-q2)');
    expect(preamble).toContain('$10M ARR');
  });

  test('ORG-2: re-setting mission supersedes the old one (one active, bi-temporal)', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: WS, kind: 'mission', content: 'Old mission.' });
    await setOrgMemory(sql, { user_id: WS, kind: 'mission', content: 'New mission.' });

    const active = await getActiveOrgMemories(sql, WS);
    const missions = active.filter(m => m.kind === 'mission');
    expect(missions.length).toBe(1);
    expect(missions[0]!.content).toBe('New mission.');

    const all = await sql<Array<{ invalid_at: string | null }>>`SELECT invalid_at FROM memories WHERE user_id = ${WS} AND agent_id IS NULL AND type = 'core'`;
    expect(all.length).toBe(2);
    expect(all.filter(r => r.invalid_at !== null).length).toBe(1);
  });

  test('ORG-3: setting a new OKR quarter supersedes the previous OKR', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: WS, kind: 'okr', content: 'q1 goals', quarter: '2026-q1' });
    await setOrgMemory(sql, { user_id: WS, kind: 'okr', content: 'q2 goals', quarter: '2026-q2' });

    const active = await getActiveOrgMemories(sql, WS);
    const okrs = active.filter(m => m.kind === 'okr');
    expect(okrs.length).toBe(1);
    expect(okrs[0]!.quarter).toBe('2026-q2');
  });

  test('ORG-4: empty workspace → empty preamble', async () => {
    const sql = await openTestDb();
    expect(await getOrgPreamble(sql, WS)).toBe('');
  });

  test('ORG-5: org memory is workspace-scoped (no cross-workspace leak)', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: 'ws-a', kind: 'mission', content: 'A mission' });
    await setOrgMemory(sql, { user_id: 'ws-b', kind: 'mission', content: 'B mission' });
    expect(await getOrgPreamble(sql, 'ws-a')).toContain('A mission');
    expect(await getOrgPreamble(sql, 'ws-a')).not.toContain('B mission');
  });

  test('promote → candidate (non-binding) preamble; after operational promotion, binding Canon', async () => {
    const sql = await openTestDb();
    const { promoteToOperational } = await import('../src/org.ts');
    const bid = await seedBelief(sql, WS, 'Refunds within 30 days, no questions.');
    expect(await promoteToCanon(sql, bid, 'agent:alice')).toBe(true);

    const canon = await getCanonBeliefs(sql, WS);
    expect(canon.length).toBe(1);
    expect(canon[0]!.text).toContain('Refunds within 30 days');
    expect(canon[0]!.canon_by).toBe('agent:alice');
    expect(canon[0]!.authority_level).toBe('candidate');

    let preamble = await getOrgPreamble(sql, WS);
    expect(preamble).toContain('agent:alice proposes:');
    expect(preamble).toContain('Refunds within 30 days');
    expect(preamble).toContain(`id=${bid}`);
    expect(preamble).not.toContain('the organization has adopted');

    expect(await promoteToOperational(sql, bid, 'agent:alice')).toBe(false);
    expect((await getCanonBeliefs(sql, WS))[0]!.authority_level).toBe('candidate');

    expect(await promoteToOperational(sql, bid, 'agent:bob')).toBe(true);
    expect((await getCanonBeliefs(sql, WS))[0]!.authority_level).toBe('operational');
    preamble = await getOrgPreamble(sql, WS);
    expect(preamble).toContain('the organization has adopted');
    expect(preamble).toContain('Refunds within 30 days');
    expect(preamble).not.toContain('agent:alice proposes:');
  });

  test('CANON-2: revoke → removed from canon + preamble', async () => {
    const sql = await openTestDb();
    const bid = await seedBelief(sql, WS, 'Some belief.');
    await promoteToCanon(sql, bid, 'agent:alice');
    expect(await revokeCanon(sql, bid)).toBe(true);
    expect((await getCanonBeliefs(sql, WS)).length).toBe(0);
    expect(await getOrgPreamble(sql, WS)).not.toContain('Canon (team-agreed truths)');
  });

  test('CANON-3: promote non-existent / non-belief → false', async () => {
    const sql = await openTestDb();
    expect(await promoteToCanon(sql, 'NO_SUCH_ID', 'agent:alice')).toBe(false);
    const mid = await setOrgMemory(sql, { user_id: WS, kind: 'mission', content: 'm' });
    expect(await promoteToCanon(sql, mid, 'agent:alice')).toBe(false);
  });

  test('CANON-4: canon is org-scoped', async () => {
    const sql = await openTestDb();
    const a = await seedBelief(sql, 'ws-a', 'A canon');
    await promoteToCanon(sql, a, 'agent:alice');
    await seedBelief(sql, 'ws-b', 'B belief');
    expect((await getCanonBeliefs(sql, 'ws-a')).length).toBe(1);
    expect((await getCanonBeliefs(sql, 'ws-b')).length).toBe(0);
  });
});

describe('Phase S2 — confidential governance', () => {
  beforeEach(async () => { await openTestDb(); });
  const ORG = 'org:s2';

  test('CONF-1: confidential OKR hidden without clearance, shown with', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: ORG, org_id: ORG, kind: 'mission', content: 'Public mission.' });
    await setOrgMemory(sql, { user_id: ORG, org_id: ORG, kind: 'okr', content: 'Secret $10M ARR target.', quarter: '2026-q2', confidential: true });

    const cleared = await getOrgPreamble(sql, ORG, { confidential: true });
    expect(cleared).toContain('Public mission.');
    expect(cleared).toContain('Secret $10M ARR target.');

    const contractor = await getOrgPreamble(sql, ORG, { confidential: false });
    expect(contractor).toContain('Public mission.');
    expect(contractor).not.toContain('Secret $10M ARR target.');
  });

  test('CONF-2: confidential canon hidden without clearance', async () => {
    const sql = await openTestDb();
    const pub = await seedBelief(sql, ORG, 'Public truth.');
    await promoteToCanon(sql, pub, 'agent:alice');
    const sec = await seedBelief(sql, ORG, 'Confidential truth.');
    await promoteToCanon(sql, sec, 'agent:alice', { confidential: true });

    expect((await getCanonBeliefs(sql, ORG)).find(c => c.text === 'Confidential truth.')?.confidential).toBe(true);

    const contractor = await getOrgPreamble(sql, ORG, { confidential: false });
    expect(contractor).toContain('Public truth.');
    expect(contractor).not.toContain('Confidential truth.');
  });

  test('CONF-3: setCanonConfidential toggles flag', async () => {
    const sql = await openTestDb();
    const b = await seedBelief(sql, ORG, 'Toggle me.');
    await promoteToCanon(sql, b, 'agent:alice');
    expect((await getCanonBeliefs(sql, ORG))[0]!.confidential).toBe(false);
    expect(await setCanonConfidential(sql, b, true)).toBe(true);
    expect((await getCanonBeliefs(sql, ORG))[0]!.confidential).toBe(true);
  });
});
