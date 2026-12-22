import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { recall, believe } from '../src/memory.ts';
import { sendMessage, inbox, ackMessage, getMessage } from '../src/messages.ts';
import { scanPendingProposals } from '../src/triggers.ts';
import { makeProcessProposalHandler, makeBriefingHandler } from '../src/handlers.ts';
import { clearHandlersForTest, claimNextJob, finishJob } from '../src/jobs.ts';
import { queryAudit } from '../src/perms.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(
  sql: DB,
  opts: { id?: string; user_id: string; agent_id: string; topic: string },
): Promise<string> {
  const id = opts.id ?? ulid();
  const ts = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, holder, confidence,
       topic_summary, content_hash, created_at, valid_at, last_accessed,
       source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.user_id}, ${opts.agent_id}, 'semantic', 'session',
       'fact', NULL, NULL,
       ${opts.topic}, ${contentHash(opts.topic)}, ${ts}, ${ts}, ${ts},
       ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('mailbox, belief, canon and audit integration scenario (FIPA 8/8)', () => {
  beforeEach(() => { clearHandlersForTest(); });

  test('full flow: 5 personas + belief + 8 mailbox speech acts + DECIDE canon + briefing + audit', async () => {
    const sql = await openTestDb();
    const orgId = Math.random().toString(36).slice(2, 10);
    const user_id = `s3s5-${orgId}`;
    const scope = `s3s5:org:${orgId}`;
    const alice = 'agent:alice';
    const pat = 'agent:pat';
    const erin = 'agent:erin';
    const sam = 'agent:sam';

    const factTopic = 'Customer requested dashboard-export feature';
    const factId = await insertFact(sql, { user_id, agent_id: pat, topic: factTopic });

    const patBelief = await believe(sql, {
      user_id, holder: pat, parent_id: factId,
      content: 'demand=high (3 customers asked)', confidence: 0.75,
    });
    const erinBelief = await believe(sql, {
      user_id, holder: erin, parent_id: factId,
      content: 'feasibility=8w (depends on auth refactor)', confidence: 0.85,
    });

    const beliefs = await sql<Array<{ id: string; holder: string; confidence: number | string }>>`
      SELECT id, holder, confidence FROM memories
      WHERE parent_id = ${factId} AND kind = 'belief' AND invalid_at IS NULL
      ORDER BY confidence DESC
    `;
    expect(beliefs.length).toBe(2);
    expect(new Set(beliefs.map(b => b.holder))).toEqual(new Set([pat, erin]));

    const reportId = await sendMessage(sql, {
      from_agent: sam, to_agent: pat,
      speech_act: 'REPORT',
      subject: '3 customers requested dashboard-export',
      payload: { fact_id: factId, count: 3 },
      scope,
    });

    const askId = await sendMessage(sql, {
      from_agent: pat, to_agent: erin,
      speech_act: 'ASK',
      subject: 'dashboard-export feasibility?',
      scope,
    });

    const informId = await sendMessage(sql, {
      from_agent: erin, to_agent: pat,
      speech_act: 'INFORM',
      subject: '8 weeks (auth refactor blocker)',
      reply_to: askId,
      payload: { belief_ids: [erinBelief] },
      scope,
    });

    const past = now() - 1000;
    const proposeId = await sendMessage(sql, {
      from_agent: pat, to_agent: alice,
      speech_act: 'PROPOSE',
      subject: 'Add dashboard-export to Q3 roadmap',
      payload: {
        belief_ids: [patBelief, erinBelief],
        reversible: false,
      },
      default_action_at: past,
      scope,
    });

    const requestId = await sendMessage(sql, {
      from_agent: alice, to_agent: pat,
      speech_act: 'REQUEST',
      subject: 'show top 3 demand items',
      scope,
    });

    const commitId = await sendMessage(sql, {
      from_agent: pat, to_agent: alice,
      speech_act: 'COMMIT',
      subject: 'draft tomorrow',
      reply_to: requestId,
      scope,
    });

    const scanCount = await scanPendingProposals(sql, { now: past + 100, scope });
    expect(scanCount).toBe(1);
    const handler = makeProcessProposalHandler({ escalate_target: alice });
    const job = await claimNextJob(sql);
    expect(job).not.toBeNull();
    expect(job!.kind).toBe('process_proposal');
    await handler(sql, job!.payload);
    await finishJob(sql, job!.id);

    const aliceInbox1 = await inbox(sql, { agent_id: alice, scope });
    const escalates = aliceInbox1.filter(m => m.scope === scope && m.speech_act === 'ESCALATE');
    expect(escalates.length).toBe(1);
    expect(escalates[0]!.reply_to).toBe(proposeId);
    const proposeRow = await getMessage(sql, { id: proposeId });
    expect(proposeRow!.acked_at).toBeNull();

    const decideId = await sendMessage(sql, {
      from_agent: alice, to_agent: pat,
      speech_act: 'DECIDE',
      subject: 'Q3 canon: dashboard-export approved',
      payload: { canon_fact_id: factId, decision: 'approved' },
      scope,
    });

    const canonId = await insertFact(sql, {
      user_id, agent_id: alice,
      topic: 'Q3 canon: dashboard-export = approved (Alice 2026-05-23)',
    });
    const stillAlive = await sql<Array<{ id: string }>>`
      SELECT id FROM memories
      WHERE parent_id = ${factId} AND kind = 'belief' AND invalid_at IS NULL
    `;
    expect(stillAlive.length).toBe(2);
    void canonId;

    const briefingHandler = makeBriefingHandler();
    await briefingHandler(sql, {
      user_id, agent_id: alice,
      since: now() - 3600_000,
    });

    const briefRows = await sql<Array<{ id: string; compiled_truth: string }>>`
      SELECT id, compiled_truth FROM memories
      WHERE user_id = ${user_id} AND agent_id = ${alice}
        AND type = 'episodic' AND tmt_level = 'daily'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(briefRows.length).toBe(1);
    const md = briefRows[0]!.compiled_truth;
    expect(md).toContain('# Daily Briefing for agent:alice');
    expect(md).toContain('## PROPOSE');
    expect(md).toContain('Add dashboard-export to Q3 roadmap');
    expect(md).toContain('## ESCALATE');
    expect(md).toContain('## COMMIT');
    expect(md).toContain('demand=high');
    expect(md).toContain('feasibility=8w');
    expect(md).toContain(`holder=${pat}`);
    expect(md).toContain(`holder=${erin}`);

    const allMsgs = await sql<Array<{ speech_act: string }>>`
      SELECT speech_act FROM messages WHERE scope = ${scope}
    `;
    expect(allMsgs.length).toBe(8);
    const actSet = new Set(allMsgs.map(m => m.speech_act));
    expect(actSet).toEqual(new Set([
      'REPORT','ASK','INFORM','PROPOSE','REQUEST','COMMIT','ESCALATE','DECIDE',
    ]));

    const msgAudits = await queryAudit(sql, { target_kind: 'message', limit: 200 });
    const myMsgIds = new Set([reportId, askId, informId, proposeId, requestId, commitId, decideId, ...escalates.map(e => e.id)]);
    const myMsgAudits = msgAudits.filter(a => myMsgIds.has(a.target_id));
    expect(myMsgAudits.length).toBeGreaterThanOrEqual(8);
    for (const a of myMsgAudits) {
      expect(a.op).toBe('WRITE');
    }

    const beliefAudits = await queryAudit(sql, { target_id: patBelief });
    expect(beliefAudits.length).toBeGreaterThanOrEqual(1);
    expect(beliefAudits[0]!.op).toBe('WRITE');
    expect(beliefAudits[0]!.actor).toBe(pat);

    const recalled = await recall(sql, {
      user_id, query: 'dashboard-export demand', limit: 5, hybrid: false,
    });
    expect(recalled.length).toBeGreaterThan(0);
  });

  test('inbox ordering + acked_at filter (regression)', async () => {
    const sql = await openTestDb();
    const scope = `s3s5-order:org:${Math.random().toString(36).slice(2, 10)}`;
    const t0 = now();
    await sendMessage(sql, {
      from_agent: 'agent:a', to_agent: 'agent:b',
      speech_act: 'INFORM', subject: 'first', scope, ts: t0 + 1,
    });
    const mid = await sendMessage(sql, {
      from_agent: 'agent:a', to_agent: 'agent:b',
      speech_act: 'INFORM', subject: 'second', scope, ts: t0 + 2,
    });
    await sendMessage(sql, {
      from_agent: 'agent:a', to_agent: 'agent:b',
      speech_act: 'INFORM', subject: 'third', scope, ts: t0 + 3,
    });
    await ackMessage(sql, { message_id: mid, actor: 'agent:b' });

    const open = await inbox(sql, { agent_id: 'agent:b', scope });
    const mine = open.filter(m => m.scope === scope);
    expect(mine.length).toBe(2);
    expect(Number(mine[0]!.ts)).toBeLessThan(Number(mine[1]!.ts));
    expect(mine.map(m => m.subject)).toEqual(['first', 'third']);
  });
});
