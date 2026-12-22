import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, openDb, initSchema, ulid, now, contentHash } from '../src/db.ts';
import { recall } from '../src/memory.ts';
import { sendMessage, inbox } from '../src/messages.ts';
import { addOrgMember, removeOrgMember, belongsToOrg, homeOrgOf, isOrgMember, queryAudit, grantBeliefRead, revokeBeliefRead, getSharedBeliefs } from '../src/perms.ts';
import { registerMetric } from '../src/okr.ts';
import { reviseRealityBelief } from '../src/reality-belief.ts';
import { registerAgent } from '../src/principals.ts';
import { setOrgMemory, getOrgPreamble } from '../src/org.ts';
import { generateTestKeyPair, issueToken, verifyToken } from '../src/auth.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

const ORG_A = 'org:acme';
const ORG_B = 'org:beta';
const WS_A = 'ws:acme';

async function insertMemory(
  sql: DB, opts: { user_id: string; org_id: string; agent_id: string; summary: string },
): Promise<string> {
  const ts = now();
  const id = ulid(ts);
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, content_hash,
       source_event_ids, created_at, valid_at, last_accessed)
    VALUES
      (${id}, ${opts.user_id}, ${opts.org_id}, ${opts.agent_id}, 'semantic', 'persona',
       ${opts.summary}, ${contentHash(opts.summary)}, ${sql.json([])}, ${ts}, ${ts}, ${ts})
  `;
  return id;
}

describe('multi-tenant org isolation', () => {
  beforeEach(async () => { await openTestDb(); });

  test('cross-org recall isolation — an org A scope sees only org A', async () => {
    const sql = await openTestDb();
    // Same workspace user_id, only the org differs → verifies org_id is the real boundary
    await insertMemory(sql, { user_id: WS_A, org_id: ORG_A, agent_id: 'agent:pat', summary: 'acme secret roadmap' });
    await insertMemory(sql, { user_id: WS_A, org_id: ORG_B, agent_id: 'agent:zed', summary: 'beta secret roadmap' });

    const aRows = await recall(sql, { user_id: WS_A, org_id: ORG_A, query: 'roadmap' });
    const bRows = await recall(sql, { user_id: WS_A, org_id: ORG_B, query: 'roadmap' });

    expect(aRows.map(r => r.topic_summary)).toEqual(['acme secret roadmap']);
    expect(bRows.map(r => r.topic_summary)).toEqual(['beta secret roadmap']);
    expect(aRows.some(r => r.topic_summary.includes('beta'))).toBe(false);
  });

  test('recall without an org has no filter (zero legacy regression)', async () => {
    const sql = await openTestDb();
    await insertMemory(sql, { user_id: WS_A, org_id: ORG_A, agent_id: 'agent:pat', summary: 'legacy note one' });
    await insertMemory(sql, { user_id: WS_A, org_id: ORG_B, agent_id: 'agent:pat', summary: 'legacy note two' });
    const rows = await recall(sql, { user_id: WS_A, query: 'legacy note' });
    expect(rows.length).toBe(2);
  });

  // The org a token is issued for comes from homeOrgOf (no --org given) or is checked with belongsToOrg — both count a resident
  // registered with an org (agents.org_id) as well as org_members rows.
  test('S3: issue-time org resolution — homeOrgOf · belongsToOrg', async () => {
    const sql = await openTestDb();
    await addOrgMember(sql, ORG_A, 'agent:pat');
    await addOrgMember(sql, ORG_B, 'agent:zed');
    await addOrgMember(sql, ORG_A, 'agent:multi');
    await addOrgMember(sql, ORG_B, 'agent:multi');
    await registerAgent(sql, { agent_id: 'agent:registered', org_id: ORG_B });

    expect(await belongsToOrg(sql, 'agent:pat', ORG_A)).toBe(true);
    expect(await belongsToOrg(sql, 'agent:pat', ORG_B)).toBe(false);
    expect(await homeOrgOf(sql, 'agent:pat')).toBe(ORG_A);
    expect(await homeOrgOf(sql, 'agent:multi')).toBeNull();
    expect(await homeOrgOf(sql, 'agent:ghost')).toBeNull();
    expect(await homeOrgOf(sql, 'agent:registered')).toBe(ORG_B);
    expect(await belongsToOrg(sql, 'agent:registered', ORG_B)).toBe(true);
  });

  test('cross-org message send → throw + DENY audit + recipient inbox empty', async () => {
    const sql = await openTestDb();
    const FROM = 'agent:s4-pat';      // ID unique to this file — openTestDb does not empty the messages table.
    const TO = 'agent:s4-zed';
    await addOrgMember(sql, ORG_A, FROM);
    await addOrgMember(sql, ORG_B, TO);

    let threw = '';
    try {
      await sendMessage(sql, {
        from_agent: FROM, to_agent: TO, org_id: ORG_A,
        speech_act: 'INFORM', scope: 's4', subject: 'cross-org attempt',
      });
    } catch (e) { threw = (e as Error).message; }
    expect(threw).toContain('cross_org');

    const denies = await queryAudit(sql, { op: 'DENY', target_kind: 'message', actor: FROM });
    expect(denies.length).toBe(1);
    expect(denies[0]!.reason).toBe('cross_org');

    const toInbox = await inbox(sql, { agent_id: TO });
    expect(toInbox.length).toBe(0);
  });

  test('same-org send works', async () => {
    const sql = await openTestDb();
    const FROM = 'agent:s5-pat';
    const TO = 'agent:s5-erin';
    await addOrgMember(sql, ORG_A, FROM);
    await addOrgMember(sql, ORG_A, TO);

    const id = await sendMessage(sql, {
      from_agent: FROM, to_agent: TO, org_id: ORG_A,
      speech_act: 'INFORM', scope: 's5', subject: 'hello teammate',
    });
    expect(id).toBeTruthy();
    const toInbox = await inbox(sql, { agent_id: TO });
    expect(toInbox.length).toBe(1);
    expect(toInbox[0]!.subject).toBe('hello teammate');
  });

  test('org is embedded in token claims.org and enforced (issue→verify→claims.org→recall)', async () => {
    const sql = await openTestDb();
    const k = await generateTestKeyPair();
    const { token } = await issueToken(sql, { sub: 'agent:pat', caps: ['memory:read'], org: ORG_A, privateKey: k.privateKey });
    const v = await verifyToken(sql, token, { publicKey: k.publicKey });
    expect(v.ok && v.claims.org).toBe(ORG_A);

    await insertMemory(sql, { user_id: WS_A, org_id: ORG_A, agent_id: 'agent:pat', summary: 'acme only data' });
    await insertMemory(sql, { user_id: WS_A, org_id: ORG_B, agent_id: 'agent:zed', summary: 'beta only data' });
    if (!v.ok) throw new Error('token verify failed');
    const rows = await recall(sql, { user_id: WS_A, org_id: v.claims.org, query: 'data' });
    expect(rows.map(r => r.topic_summary)).toEqual(['acme only data']);
  });

  test('backfill — legacy rows with NULL org_id are filled from user_id when initSchema reruns; the writer does not become a member', async () => {
    const sql = openDb();
    await initSchema(sql);
    const ts = now();
    const id = ulid(ts);
    await sql`
      INSERT INTO memories (id, user_id, agent_id, type, tmt_level, topic_summary, content_hash,
                            source_event_ids, created_at, valid_at, last_accessed, org_id)
      VALUES (${id}, 'ws:legacy', 'agent:old', 'core', 'persona', 'legacy', 'h',
              ${sql.json([])}, ${ts}, ${ts}, ${ts}, NULL)
    `;
    await initSchema(sql);
    const [m] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM memories WHERE id = ${id}`;
    expect(m!.org_id).toBe('ws:legacy');
    const orgRow = await sql`SELECT id FROM orgs WHERE id = 'ws:legacy'`;
    expect(orgRow.length).toBe(1);
    expect(await isOrgMember(sql, 'agent:old', 'ws:legacy')).toBe(false);   // membership comes from addOrgMember only
    await sql`DELETE FROM memories WHERE id = ${id}`;
    await sql`DELETE FROM org_members WHERE org_id = 'ws:legacy'`;
    await sql`DELETE FROM orgs WHERE id = 'ws:legacy'`;
    await sql.end();
  });

  test('initSchema reruns at every start and makes no member of a writer — system authors, and a member who was removed', async () => {
    const sql = openDb();
    await initSchema(sql);
    const ORG = 'org:no-phantom';
    try {
      await addOrgMember(sql, ORG, 'user:founder');
      await addOrgMember(sql, ORG, 'agent:leaver');
      await registerMetric(sql, { org_id: ORG, name: 'signups' });
      await reviseRealityBelief(sql, ORG, { entity_ref: 'ticket:1', field: 'status', value: 'open', source: 'test', confidence: 1, observed_at: now() });
      await insertMemory(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:leaver', summary: 'written while a member' });
      expect(await removeOrgMember(sql, ORG, 'agent:leaver')).toBe(true);
      const writers = await sql<Array<{ agent_id: string }>>`SELECT DISTINCT agent_id FROM memories WHERE org_id = ${ORG} ORDER BY agent_id`;
      expect(writers.map(w => w.agent_id)).toEqual(['agent:leaver', 'agent:okr', 'agent:reality']);   // each of them wrote in ORG

      await initSchema(sql);   // what every server start does
      const members = await sql<Array<{ agent_id: string }>>`SELECT agent_id FROM org_members WHERE org_id = ${ORG} ORDER BY agent_id`;
      expect(members.map(m => m.agent_id)).toEqual(['user:founder']);
    } finally {
      await sql.end();   // the rows go with the next openTestDb(), which truncates these tables
    }
  });

  test('S8: governance is org-scoped — two workspaces in one org share the mission', async () => {
    const sql = await openTestDb();
    await setOrgMemory(sql, { user_id: WS_A, org_id: ORG_A, kind: 'mission', content: 'Win the SMB market.' });
    const preambleSameOrg = await getOrgPreamble(sql, ORG_A);
    expect(preambleSameOrg).toContain('Win the SMB market.');
    const preambleOtherOrg = await getOrgPreamble(sql, ORG_B);
    expect(preambleOtherOrg).toBe('');

    await setOrgMemory(sql, { user_id: 'ws:acme-2', org_id: ORG_A, kind: 'mission', content: 'Win the enterprise market.' });
    const updated = await getOrgPreamble(sql, ORG_A);
    expect(updated).toContain('Win the enterprise market.');
    expect(updated).not.toContain('Win the SMB market.');
  });
});

describe('Phase S3 — cross-org belief sharing', () => {
  beforeEach(async () => { await openTestDb(); });

  async function insertBelief(sql: DB, org_id: string, holder: string, text: string): Promise<string> {
    const ts = now();
    const id = ulid(ts);
    await sql`
      INSERT INTO memories
        (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary,
         content_hash, source_event_ids, created_at, valid_at, last_accessed)
      VALUES
        (${id}, ${org_id}, ${org_id}, ${holder}, 'semantic', 'persona', 'belief', ${holder}, ${text},
         ${contentHash(text)}, ${sql.json([])}, ${ts}, ${ts}, ${ts})
    `;
    return id;
  }

  test('S3-1: granted belief is visible to a cross-org viewer; recall is not', async () => {
    const sql = await openTestDb();
    await addOrgMember(sql, ORG_A, 'agent:pat');
    await addOrgMember(sql, ORG_B, 'ext:auditor');
    const bid = await insertBelief(sql, ORG_A, 'agent:pat', 'Q4 revenue was $4.2M.');

    expect((await getSharedBeliefs(sql, 'ext:auditor')).length).toBe(0);

    await grantBeliefRead(sql, { belief_memory_id: bid, viewer_agent_id: 'ext:auditor', actor: 'agent:pat', scope: 'auditor' });

    const shared = await getSharedBeliefs(sql, 'ext:auditor');
    expect(shared.length).toBe(1);
    expect(shared[0]!.text).toBe('Q4 revenue was $4.2M.');
    expect(shared[0]!.source_org_id).toBe(ORG_A);
    expect(shared[0]!.scope).toBe('auditor');

    const inOwnOrg = await recall(sql, { user_id: ORG_A, org_id: ORG_B, query: 'revenue', include_beliefs: true });
    expect(inOwnOrg.length).toBe(0);
  });

  test('S3-2: revoke removes it from the shared door (Eq.3)', async () => {
    const sql = await openTestDb();
    await addOrgMember(sql, ORG_A, 'agent:pat');
    const bid = await insertBelief(sql, ORG_A, 'agent:pat', 'Shared then revoked.');
    await grantBeliefRead(sql, { belief_memory_id: bid, viewer_agent_id: 'ext:auditor', actor: 'agent:pat' });
    expect((await getSharedBeliefs(sql, 'ext:auditor')).length).toBe(1);
    await revokeBeliefRead(sql, { belief_memory_id: bid, viewer_agent_id: 'ext:auditor', actor: 'agent:pat' });
    expect((await getSharedBeliefs(sql, 'ext:auditor')).length).toBe(0);
  });

  test('S3-3: default-deny — a viewer with no grants sees nothing', async () => {
    const sql = await openTestDb();
    await insertBelief(sql, ORG_A, 'agent:pat', 'Private belief.');
    expect((await getSharedBeliefs(sql, 'ext:stranger')).length).toBe(0);
  });
});
