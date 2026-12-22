import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now, type DB } from '../src/db.ts';
import { addOrgMember, listOrgDirectoryWindow } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import {
  getOrgPreamble, getCanonBeliefs, sortCanonNewestFirst, countPendingCanon,
  proposeCanon, adoptCanon, promoteToCanon, promoteToOperational,
} from '../src/org.ts';
import { createOrgNode, endorseBelief, unendorseBelief, addNodeMember, getOrCreateAuthorityRoot } from '../src/org-node.ts';
import { seedOrg, insertFact, insertBelief } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
const B1 = 'agent:b1', B2 = 'agent:b2';

async function beliefAt(sql: DB, ORG: string, text: string, validAt: number): Promise<string> {
  const id = ulid(validAt);
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, compiled_truth,
                                  content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${ORG}, ${ORG}, ${B1}, 'semantic', 'persona', 'belief', ${B1}, ${text}, ${text},
                    ${contentHash(text + id)}, ${validAt}, ${validAt}, ${validAt}, ${sql.json([])}, 'db_only')`;
  return id;
}
const longText = (i: number | string) => `premise ${i}: ${'a long statement about how the organization works. '.repeat(12)} end ${i}`;
const longFalsification = (i: number | string) => `false if ${i}: ${'this condition changes in a way that matters. '.repeat(8)}`;

async function seedAdopted(sql: DB, ORG: string, n: number, t0: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = await beliefAt(sql, ORG, longText(i), t0 + i * 1000);
    expect(await proposeCanon(sql, id, B1, { falsification_condition: longFalsification(i), ts: t0 + i * 1000 + 10 })).toBe(true);
    expect((await adoptCanon(sql, id, B2, { ts: t0 + i * 1000 + 20 })).ok).toBe(true);
    ids.push(id);
  }
  return ids;
}

describe('preamble canon order and budget', () => {
  test('a canon recorded long ago but adopted just now comes first — it is not dropped even when the budget overflows · the footer speaks in dates', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wop1';
    await seedOrg(sql, ORG, [B1, B2]);
    const t0 = now() - 50_000_000;
    const ids = await seedAdopted(sql, ORG, 80, t0);
    const late = await beliefAt(sql, ORG, 'recorded long ago, adopted just now', t0 - 40_000_000);
    expect(await proposeCanon(sql, late, B1, { falsification_condition: 'x', ts: t0 + 900_000 })).toBe(true);
    expect((await adoptCanon(sql, late, B2, { ts: t0 + 900_010 })).ok).toBe(true);

    const all = await getCanonBeliefs(sql, ORG);
    const lateRow = all.find(c => c.id === late)!;
    expect(lateRow.adopted_at).toBe(t0 + 900_010);
    expect(lateRow.governance_at).toBe(t0 + 900_010);
    expect(lateRow.proposed_at).toBe(t0 + 900_000);
    expect(all[0]!.id).toBe(late);                                     // getCanonBeliefs itself is in belief record order (unchanged)
    expect(sortCanonNewestFirst(all)[0]!.id).toBe(late);

    const pre = await getOrgPreamble(sql, ORG, { agent_id: B1 });
    const opSection = pre.split('## Canon — the organization has adopted these')[1]!.split('\n## ')[0]!;
    expect(/id=(\S+)/.exec(opSection)?.[1]).toBe(late);                // its belief record time is the oldest, but it was adopted just now, so it must not be dropped first when the budget overflows
    expect(opSection).toContain(`id=${ids.at(-1)}`);
    expect(opSection).not.toContain(`id=${ids[0]}`);
    expect(opSection).toMatch(/\(\+\d+ older adopted canon not shown here — they still bind; each was adopted on or before \d{4}-\d{2}-\d{2}\. canon\.list lists them\)/);
  });

  test('even if adopted canon uses up the whole budget, the newest proposal is included (the proposal share is set aside first)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wop2';
    await seedOrg(sql, ORG, [B1, B2]);
    const t0 = now() - 50_000_000;
    await seedAdopted(sql, ORG, 80, t0);
    const props: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await beliefAt(sql, ORG, `proposal ${i}: ${'a member view on what to do next. '.repeat(6)}`, t0 + 900_000 + i * 100);
      expect(await proposeCanon(sql, id, B1, { falsification_condition: 'y', ts: t0 + 900_000 + i * 100 + 1 })).toBe(true);
      props.push(id);
    }
    const pre = await getOrgPreamble(sql, ORG, { agent_id: B1 });
    const candSection = pre.split('## Proposals on the table')[1]!;
    const i3 = candSection.indexOf(`(id=${props[3]})`), i2 = candSection.indexOf(`(id=${props[2]})`);
    expect(i3).toBeGreaterThanOrEqual(0);
    if (i2 >= 0) expect(i3).toBeLessThan(i2);
    // the adopted section still overflows and has a footer — the proposal share was taken from the budget of the adopted section
    expect(pre).toMatch(/older adopted canon not shown here — they still bind/);
  });

  test('proposals awaiting ratification (gate path) are not in the list, but the count and where to read are stated · confidential ones are not counted for a person who cannot see them', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wop3';
    await seedOrg(sql, ORG, [B1, B2]);
    const f = await insertFact(sql, { org_id: ORG, topic: 'f' });
    const p1 = await insertBelief(sql, { org_id: ORG, parent_id: f, holder: B1, topic: 'gated one' });
    const p2 = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: 'g' }), holder: B1, topic: 'gated secret' });
    expect(await promoteToCanon(sql, p1, B1, { pending: true })).toBe(true);
    expect(await promoteToCanon(sql, p2, B1, { pending: true, confidential: true })).toBe(true);
    expect(await countPendingCanon(sql, ORG)).toBe(2);
    expect(await countPendingCanon(sql, ORG, { confidential: false })).toBe(1);
    const pre = await getOrgPreamble(sql, ORG, { agent_id: B1 });
    expect(pre).toContain('## Proposals awaiting ratification · 2');
    expect(pre).toContain('(+2 proposals awaiting ratification, not listed here — canon.list_pending)');
    expect(pre).not.toContain('gated one');
    const uncleared = await getOrgPreamble(sql, ORG, { agent_id: B1, confidential: false });
    expect(uncleared).toContain('(+1 proposal awaiting ratification, not listed here — canon.list_pending)');
    const c = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: 'h' }), holder: B1, topic: 'on the table' });
    expect(await proposeCanon(sql, c, B1, { falsification_condition: 'z' })).toBe(true);
    const withCand = await getOrgPreamble(sql, ORG, { agent_id: B1 });
    expect(withCand.split('## Proposals on the table')[1]).toContain('awaiting ratification, not listed here — canon.list_pending');
    expect(withCand).not.toContain('## Proposals awaiting ratification');
  });
});

describe('roster · node scope', () => {
  async function resident(sql: DB, org: string, id: string, status: 'active' | 'suspended' = 'active'): Promise<void> {
    await registerAgent(sql, { agent_id: id, display_name: id, kind: 'service', org_id: org, created_by: 'user:founder' });
    if (status === 'suspended') await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = ${id}`;
    await addOrgMember(sql, org, id, 'user:founder', now());
  }

  test('suspended · isolated members drop from the roster (DIR-1) but the number dropped remains — org.directory window · preamble header', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wop4';
    await resident(sql, ORG, 'agent:a');
    await resident(sql, ORG, 'agent:b');
    await resident(sql, ORG, 'agent:gone', 'suspended');
    await resident(sql, 'org:wop4-other', 'agent:elsewhere', 'suspended');   // a suspension in another organization is not counted
    const w = await listOrgDirectoryWindow(sql, { org_id: ORG, viewer: 'agent:a' });
    expect(w.members.map(m => m.agent_id)).toEqual(['agent:a', 'agent:b']);
    expect(w.not_shown).toEqual({ suspended: 1 });
    expect(w.note).toBe('2 active members shown — 1 suspended or isolated member is not listed (they still belong to this organization)');
    const pre = await getOrgPreamble(sql, ORG, { agent_id: 'agent:a' });
    expect(pre).toContain('## Organization Members (2) · +1 suspended or isolated, not listed (they still belong — org.directory)');
    expect(pre).not.toContain('agent:gone');
    const ORG2 = 'org:wop4-clean';
    await resident(sql, ORG2, 'agent:c');
    expect((await listOrgDirectoryWindow(sql, { org_id: ORG2, viewer: 'agent:c' })).note).toBe('1 member (all shown)');
    expect(await getOrgPreamble(sql, ORG2, { agent_id: 'agent:c' })).toContain('## Organization Members (1)\n');
  });

  test('node scope — a member of a node with no parent also sees the canon adopted by root · canon only for other nodes states only the number left out', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wop5';
    await seedOrg(sql, ORG, ['agent:alice', 'agent:bob']);
    const root = await getOrCreateAuthorityRoot(sql, ORG);
    const lone = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Lone team', kind: 'team', parent_node_id: null });
    const fin = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Finance', kind: 'team', parent_node_id: root });
    await addNodeMember(sql, lone, 'agent:alice');
    await addNodeMember(sql, fin, 'agent:bob');
    const mk = async (topic: string) => {
      const b = await insertBelief(sql, { org_id: ORG, parent_id: await insertFact(sql, { org_id: ORG, topic: `${topic}-anchor` }), holder: ORG, topic });
      expect(await promoteToCanon(sql, b, 'founder')).toBe(true);
      expect(await promoteToOperational(sql, b, 'agent:other')).toBe(true);
      return b;
    };
    await mk('company wide premise');
    const cFin = await mk('finance only premise');
    await unendorseBelief(sql, root, cFin); await endorseBelief(sql, fin, cFin);

    const alice = await getOrgPreamble(sql, ORG, { agent_id: 'agent:alice', nodeScopedCanon: true });
    expect(alice).toContain('company wide premise');
    expect(alice).not.toContain('finance only premise');
    expect(alice).toContain('(+1 canon endorsed only by other org nodes are not shown here');
    const bob = await getOrgPreamble(sql, ORG, { agent_id: 'agent:bob', nodeScopedCanon: true });
    expect(bob).toContain('company wide premise');
    expect(bob).toContain('finance only premise');
    expect(bob).not.toContain('endorsed only by other org nodes');
  });
});
