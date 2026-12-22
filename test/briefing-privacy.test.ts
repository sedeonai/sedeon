// The operator's daily briefing is written for one member: it lists that member's own messages, so only that member reads it. It takes only
// the organization's messages, and quotes a cited belief only when that member may read it and it is not confidential.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { believe, recall, listMemories } from '../src/memory.ts';
import { sendMessage } from '../src/messages.ts';
import { makeBriefingHandler } from '../src/handlers.ts';
import { getMemoryForViewer } from '../src/memory-get.ts';
import { seedOrg, insertFact } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('daily briefing stays with the member it was written for', () => {
  test('another member reads it by no path · subjects of another organization and beliefs the member may not read are left out', async () => {
    const sql = await openTestDb();
    const ORG = `org:bp-${Date.now()}`, ORG2 = `org:bp2-${Date.now()}`;
    const ME = 'agent:bp-me', PEER = 'agent:bp-peer', HOLDER = 'agent:bp-holder', OUT = 'agent:bp-out';
    await seedOrg(sql, ORG, [ME, PEER, HOLDER]);
    await seedOrg(sql, ORG2, [ME, OUT]);
    const P = await insertFact(sql, { org_id: ORG, topic: 'bp premise' });
    const open = await believe(sql, { user_id: ORG, org_id: ORG, holder: HOLDER, parent_id: P, content: 'BPOPEN a belief every member may read', confidence: 0.8 });
    const priv = await believe(sql, { user_id: ORG, org_id: ORG, holder: HOLDER, parent_id: await insertFact(sql, { org_id: ORG, topic: 'bp premise two' }), content: 'BPPRIVATE the holder keeps this', confidence: 0.8, is_private_default: true });
    const conf = await believe(sql, { user_id: ORG, org_id: ORG, holder: HOLDER, parent_id: await insertFact(sql, { org_id: ORG, topic: 'bp premise three' }), content: 'BPCONF a confidential belief', confidence: 0.8, meta: { confidential: true } });
    const t = now();
    await sendMessage(sql, { from_agent: HOLDER, to_agent: ME, speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t - 2000, subject: 'BPSUBJECT a private subject between two members', payload: { belief_ids: [open, priv, conf] } });
    await sendMessage(sql, { from_agent: OUT, to_agent: ME, speech_act: 'INFORM', scope: 'chat', org_id: ORG2, ts: t - 1000, subject: 'BPOTHERORG a subject from the other organization', payload: {} });

    await makeBriefingHandler()(sql, { user_id: ORG, agent_id: ME, since: t - 3_600_000 });
    const [b] = await sql<Array<{ id: string; compiled_truth: string }>>`
      SELECT id, compiled_truth FROM memories WHERE user_id = ${ORG} AND agent_id = ${ME} AND type = 'episodic' AND tmt_level = 'daily'`;
    expect(b).toBeDefined();
    expect(b!.compiled_truth).toContain('BPSUBJECT');
    expect(b!.compiled_truth).toContain('BPOPEN');
    for (const mark of ['BPOTHERORG', 'BPPRIVATE', 'BPCONF']) expect(b!.compiled_truth.includes(mark), mark).toBe(false);

    const get = (viewer: string) => getMemoryForViewer(sql, { id: b!.id, user_id: ORG, org_id: ORG, viewer_agent_id: viewer, sees_confidential: false });
    expect((await get(ME)).status).toBe('ok');
    expect((await get(PEER)).status).toBe('not_visible');
    const peerRecall = await recall(sql, { user_id: ORG, org_id: ORG, query: 'private subject between two members', limit: 20, viewer_agent_id: PEER, sees_confidential: false });
    expect(peerRecall.some(r => r.id === b!.id)).toBe(false);
    const peerList = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 200, viewer_agent_id: PEER, sees_confidential: false });
    expect(peerList.rows.some(r => r.id === b!.id)).toBe(false);
    const meList = await listMemories(sql, { user_id: ORG, org_id: ORG, limit: 200, viewer_agent_id: ME, sees_confidential: false });
    expect(meList.rows.some(r => r.id === b!.id)).toBe(true);
  });
});
