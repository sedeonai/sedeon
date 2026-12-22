import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, initSchema } from '../src/db.ts';
import { sendMessage, inbox, ackMessage, getMessage } from '../src/messages.ts';
import type { SpeechActClassifier } from '../src/messages.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { scanPendingProposals } from '../src/triggers.ts';
import { makeProcessProposalHandler } from '../src/handlers.ts';
import { registerHandler, clearHandlersForTest, enqueueJob, claimNextJob, finishJob } from '../src/jobs.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

// The tests share the messages table, so a scenario prefix is added to scope to isolate them.
async function countAudit(sql: DB, target_id: string): Promise<Array<{ actor: string; op: string }>> {
  return sql<Array<{ actor: string; op: string }>>`
    SELECT actor, op FROM audit_log
    WHERE target_kind = 'message' AND target_id = ${target_id}
    ORDER BY ts ASC
  `;
}

describe('Phase I-1 — Mailbox core', () => {
  test('send → one inbox item → ack → inbox empty', async () => {
    const sql = await openTestDb();
    const scope = `m1:org:${Math.random().toString(36).slice(2, 10)}`;
    const id = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'erin',
      speech_act: 'ASK',
      subject: 'feasibility?',
      payload: { topic: 'dashboard-export' },
      scope,
    });
    expect(id).toMatch(/^[0-9A-Z]+$/);

    const open1 = await inbox(sql, { agent_id: 'erin', scope });
    const mine = open1.filter(m => m.scope === scope);
    expect(mine.length).toBe(1);
    expect(mine[0]!.id).toBe(id);
    expect(mine[0]!.speech_act).toBe('ASK');
    expect(mine[0]!.subject).toBe('feasibility?');
    expect(mine[0]!.payload).toEqual({ topic: 'dashboard-export' });

    await ackMessage(sql, { message_id: id, actor: 'erin' });

    const open2 = await inbox(sql, { agent_id: 'erin', scope });
    const mine2 = open2.filter(m => m.scope === scope);
    expect(mine2.length).toBe(0);
  });

  test('M2: reply_to chain (Erin INFORM with reply_to=ASK)', async () => {
    const sql = await openTestDb();
    const scope = `m2:org:${Math.random().toString(36).slice(2, 10)}`;
    const askId = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'erin',
      speech_act: 'ASK', subject: 'X feasibility?', scope,
    });
    const informId = await sendMessage(sql, {
      from_agent: 'erin', to_agent: 'pat',
      speech_act: 'INFORM',
      subject: '8 weeks',
      reply_to: askId,
      scope,
    });

    const row = await getMessage(sql, { id: informId });
    expect(row).not.toBeNull();
    expect(row!.reply_to).toBe(askId);

    const original = await getMessage(sql, { id: row!.reply_to! });
    expect(original).not.toBeNull();
    expect(original!.speech_act).toBe('ASK');
  });

  test('M3: send + ack → audit_log 2 row (WRITE + READ)', async () => {
    const sql = await openTestDb();
    const scope = `m3:org:${Math.random().toString(36).slice(2, 10)}`;
    const id = await sendMessage(sql, {
      from_agent: 'sam', to_agent: 'pat',
      speech_act: 'REPORT', subject: 'customer demand', scope,
    });
    await ackMessage(sql, { message_id: id, actor: 'pat' });

    const audits = await countAudit(sql, id);
    expect(audits.length).toBe(2);
    expect(audits[0]!.actor).toBe('sam');
    expect(audits[0]!.op).toBe('WRITE');
    expect(audits[1]!.actor).toBe('pat');
    expect(audits[1]!.op).toBe('READ');
  });

  test('speech_act CHECK violation → throw (function level)', async () => {
    const sql = await openTestDb();
    await expect(sendMessage(sql, {
      from_agent: 'pat', to_agent: 'erin',
      // @ts-expect-error: deliberately wrong value
      speech_act: 'WRONG_ACT',
      scope: `m4:org:${Math.random().toString(36).slice(2, 10)}`,
    })).rejects.toThrow(/unknown speech_act/);
    // The DB CHECK is not tested with a direct INSERT — the function-level validation catches it first, and failing it directly makes postgres.js abort.
  });

  test('partial index — an item disappears from the inbox after ack (the since filter works too)', async () => {
    const sql = await openTestDb();
    const scope = `m5:org:${Math.random().toString(36).slice(2, 10)}`;
    const t0 = now();

    const id1 = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'mike',
      speech_act: 'INFORM', scope, ts: t0 + 1,
    });
    const id2 = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'mike',
      speech_act: 'INFORM', scope, ts: t0 + 2,
    });
    const id3 = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'mike',
      speech_act: 'INFORM', scope, ts: t0 + 3,
    });

    let open = await inbox(sql, { agent_id: 'mike', scope });
    let mine = open.filter(m => m.scope === scope);
    expect(mine.length).toBe(3);

    await ackMessage(sql, { message_id: id2, actor: 'mike' });
    open = await inbox(sql, { agent_id: 'mike', scope });
    mine = open.filter(m => m.scope === scope);
    expect(mine.length).toBe(2);
    expect(mine.map(m => m.id).sort()).toEqual([id1, id3].sort());

    open = await inbox(sql, { agent_id: 'mike', since: t0 + 2, scope });
    mine = open.filter(m => m.scope === scope);
    expect(mine.length).toBe(1);
    expect(mine[0]!.id).toBe(id3);

    await inbox(sql, { agent_id: 'mike', audit_actor: 'mike', scope });
    const a1 = await countAudit(sql, id1);
    const a3 = await countAudit(sql, id3);
    expect(a1.length).toBe(2);
    expect(a3.length).toBe(2);
    expect(a1.some(r => r.op === 'READ' && r.actor === 'mike')).toBe(true);
    expect(a3.some(r => r.op === 'READ' && r.actor === 'mike')).toBe(true);
  });

  test('calling ack twice — the second is a no-op (idempotent)', async () => {
    const sql = await openTestDb();
    const scope = `m6:org:${Math.random().toString(36).slice(2, 10)}`;
    const id = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'erin',
      speech_act: 'ASK', scope,
    });
    await ackMessage(sql, { message_id: id, actor: 'erin' });
    await ackMessage(sql, { message_id: id, actor: 'erin' });

    const audits = await countAudit(sql, id);
    expect(audits.length).toBe(2);
  });

  test('default_action_at is allowed only on PROPOSE', async () => {
    const sql = await openTestDb();
    await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      speech_act: 'PROPOSE',
      default_action_at: now() + 24 * 3600_000,
      scope: `m7:org:${Math.random().toString(36).slice(2, 10)}`,
    });
    await expect(sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      speech_act: 'INFORM',
      default_action_at: now() + 1000,
      scope: `m7:org:${Math.random().toString(36).slice(2, 10)}`,
    })).rejects.toThrow(/default_action_at only allowed for PROPOSE/);
  });
});

describe('Phase I-2 — PROPOSE timer', () => {
  beforeEach(() => {
    clearHandlersForTest();
  });

  test('a reversible PROPOSE timer expires → the handler auto-acks', async () => {
    const sql = await openTestDb();
    const scope = `p1:org:${Math.random().toString(36).slice(2, 10)}`;
    const past = now() - 1000;
    const proposalId = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      speech_act: 'PROPOSE',
      subject: 'small thing',
      payload: { reversible: true },           // the scan reads payload.reversible
      default_action_at: past,
      scope,
    });

    const enq = await scanPendingProposals(sql, { now: past + 100, scope });
    expect(enq).toBe(1);

    registerHandler('process_proposal', makeProcessProposalHandler({ escalate_target: 'alice' }));
    const job = await claimNextJob(sql);
    expect(job).not.toBeNull();
    expect(job!.kind).toBe('process_proposal');

    const h = makeProcessProposalHandler({ escalate_target: 'alice' });
    await h(sql, job!.payload);
    await finishJob(sql, job!.id);

    const row = await getMessage(sql, { id: proposalId });
    expect(row).not.toBeNull();
    expect(row!.acked_at).not.toBeNull();
  });

  test('an irreversible PROPOSE expires → ESCALATE is sent automatically, the original stays NULL', async () => {
    const sql = await openTestDb();
    const scope = `p2:org:${Math.random().toString(36).slice(2, 10)}`;
    const past = now() - 1000;
    // Make the recipient unique too — so another test's alice inbox does not fill the limit (50).
    const escalateTarget = `alice-p2-${Math.random().toString(36).slice(2, 10)}`;
    // Delete pending jobs left by earlier tests — claimNextJob is FIFO, so leftovers would be claimed first.
    await sql`DELETE FROM jobs WHERE kind = 'process_proposal' AND state = 'pending'`;
    const proposalId = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'erin',
      speech_act: 'PROPOSE',
      subject: 'launch nuke',
      payload: { reversible: false },
      default_action_at: past,
      scope,
    });

    const enq = await scanPendingProposals(sql, { now: past + 100, scope });
    expect(enq).toBe(1);

    const h = makeProcessProposalHandler({ escalate_target: escalateTarget });
    const job = await claimNextJob(sql);
    expect(job).not.toBeNull();
    await h(sql, job!.payload);
    await finishJob(sql, job!.id);

    const orig = await getMessage(sql, { id: proposalId });
    expect(orig!.acked_at).toBeNull();

    const escInbox = await inbox(sql, { agent_id: escalateTarget, scope });
    const escalation = escInbox.find(m => m.scope === scope && m.speech_act === 'ESCALATE');
    expect(escalation).toBeDefined();
    expect(escalation!.reply_to).toBe(proposalId);
    expect(escalation!.from_agent).toBe('system');
  });

  test('an expired irreversible PROPOSE is escalated under its organization when the target is a member of it — a target outside it still gets the escalation', async () => {
    const sql = await openTestDb();
    const ORG = `org:esc-${Math.random().toString(36).slice(2, 10)}`;
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
    for (const a of ['pat', 'erin', 'lead']) await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
    const propose = () => sendMessage(sql, {
      from_agent: 'pat', to_agent: 'erin', org_id: ORG, speech_act: 'PROPOSE', subject: 'irreversible',
      payload: { reversible: false }, default_action_at: now() - 1000, scope: `p3:${ORG}`,
    });
    const inside = await propose();
    const outside = await propose();
    await makeProcessProposalHandler({ escalate_target: 'lead' })(sql, { message_id: inside });
    await makeProcessProposalHandler({ escalate_target: 'ops-outside' })(sql, { message_id: outside });
    const esc = await sql<Array<{ to_agent: string; org_id: string | null }>>`
      SELECT to_agent, org_id FROM messages WHERE speech_act = 'ESCALATE' AND reply_to = ANY(${[inside, outside]}) ORDER BY to_agent`;
    expect([...esc]).toEqual([{ to_agent: 'lead', org_id: ORG }, { to_agent: 'ops-outside', org_id: null }]);
  });

  test('enqueueing twice with the same message_id → only 1 job because of the partial UNIQUE', async () => {
    const sql = await openTestDb();
    const scope = `p3:org:${Math.random().toString(36).slice(2, 10)}`;
    const past = now() - 1000;
    const proposalId = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'erin',
      speech_act: 'PROPOSE',
      payload: { reversible: true },
      default_action_at: past,
      scope,
    });

    const e1 = await scanPendingProposals(sql, { now: past + 100, scope });
    expect(e1).toBe(1);
    const e2 = await scanPendingProposals(sql, { now: past + 200, scope });
    expect(e2).toBe(0);

    const r = await enqueueJob(sql, 'process_proposal', {
      message_id: proposalId, reversible: true,
    }, 'cron');
    expect(r.created).toBe(false);
  });
});

describe('automatic speech_act classification', () => {
  let originalEnv: string | undefined;
  beforeEach(() => { originalEnv = process.env['SEDEON_AUTO_SPEECH_ACT']; });
  const restoreEnv = () => {
    if (originalEnv === undefined) delete process.env['SEDEON_AUTO_SPEECH_ACT'];
    else process.env['SEDEON_AUTO_SPEECH_ACT'] = originalEnv;
  };

  test('stub classify "PROPOSE" → PROPOSE is stored in the DB', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_SPEECH_ACT'] = 'on';
    const scope = `c1:org:${Math.random().toString(36).slice(2, 10)}`;
    const stub: SpeechActClassifier = async () => 'PROPOSE';
    const id = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      subject: 'Q3 roadmap proposal',
      classify: stub,
      scope,
    });
    const row = await getMessage(sql, { id });
    expect(row).not.toBeNull();
    expect(row!.speech_act).toBe('PROPOSE');
    restoreEnv();
  });

  test('stub returns a wrong label "PROPOSAL" → throw', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_SPEECH_ACT'] = 'on';
    const scope = `c2:org:${Math.random().toString(36).slice(2, 10)}`;
    // @ts-expect-error: deliberately returns a wrong value
    const stub: SpeechActClassifier = async () => 'PROPOSAL';
    await expect(sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      subject: 'something',
      classify: stub,
      scope,
    })).rejects.toThrow(/unknown speech_act/);
    restoreEnv();
  });

  test('env off and no speech_act given → a friendly error', async () => {
    const sql = await openTestDb();
    delete process.env['SEDEON_AUTO_SPEECH_ACT'];
    const scope = `c3:org:${Math.random().toString(36).slice(2, 10)}`;
    await expect(sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      subject: 'something',
      scope,
    })).rejects.toThrow(/speech_act required.*SEDEON_AUTO_SPEECH_ACT/);
    restoreEnv();
  });

  test('env on and no classify injected → a friendly error', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_SPEECH_ACT'] = 'on';
    const scope = `c4:org:${Math.random().toString(36).slice(2, 10)}`;
    await expect(sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      subject: 'something',
      scope,
    })).rejects.toThrow(/no classify function was injected/);
    restoreEnv();
  });

  test('classify is ignored when speech_act is given (the explicit value wins even with env on)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_SPEECH_ACT'] = 'on';
    const scope = `c5:org:${Math.random().toString(36).slice(2, 10)}`;
    let classified = 0;
    const stub: SpeechActClassifier = async () => { classified++; return 'PROPOSE'; };
    const id = await sendMessage(sql, {
      from_agent: 'pat', to_agent: 'alice',
      speech_act: 'INFORM',
      subject: 'something',
      classify: stub,
      scope,
    });
    const row = await getMessage(sql, { id });
    expect(row!.speech_act).toBe('INFORM');
    expect(classified).toBe(0);
    restoreEnv();
  });
});

describe('sendMessage token verify', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('valid token and sub=from_agent → success', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const scope = `j2-1:org:${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['messages:send'], privateKey,
    });
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK', subject: 'feasibility?',
      capability_token: t.token, verify_public_key: publicKey,
      scope,
    });
    expect(id).toMatch(/^[0-9A-Z]+$/);
  });

  test('valid token and sub differs from from_agent → sender_mismatch', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const scope = `j2-2:org:${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['messages:send'], privateKey,
    });
    await expect(sendMessage(sql, {
      from_agent: 'agent:erin',
      to_agent: 'agent:alice',
      speech_act: 'INFORM',
      capability_token: t.token, verify_public_key: publicKey,
      scope,
    })).rejects.toThrow(/sender_mismatch/);
  });

  test('expired token → expired', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const scope = `j2-3:org:${Math.random().toString(36).slice(2, 10)}`;
    const t0 = now();
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['messages:send'], privateKey,
      ttl_sec: 1, ts: t0,
    });
    await expect(sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK',
      capability_token: t.token, verify_public_key: publicKey,
      ts: t0 + 2000,
      scope,
    })).rejects.toThrow(/expired/);
  });

  test('caps without messages:send → missing_capability', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const scope = `j2-4:org:${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'],
      privateKey,
    });
    await expect(sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'INFORM',
      capability_token: t.token, verify_public_key: publicKey,
      scope,
    })).rejects.toThrow(/missing_capability/);
  });

  test('no token given (the existing call pattern) → no regression, success', async () => {
    const sql = await openTestDb();
    const scope = `j2-5:org:${Math.random().toString(36).slice(2, 10)}`;
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK',
      scope,
    });
    expect(id).toMatch(/^[0-9A-Z]+$/);
  });
});

import { queryAudit } from '../src/perms.ts';

describe('Phase K-3 — sendMessage push hook', () => {
  let originalPushEnv: string | undefined;
  beforeEach(() => { originalPushEnv = process.env['SEDEON_PUSH_ENABLED']; });
  const restorePush = () => {
    if (originalPushEnv === undefined) delete process.env['SEDEON_PUSH_ENABLED'];
    else process.env['SEDEON_PUSH_ENABLED'] = originalPushEnv;
  };

  function makeMockPublisher() {
    const calls: Array<{ agent_id: string; payload: unknown }> = [];
    return {
      publisher: {
        async publish(agent_id: string, payload: unknown) {
          calls.push({ agent_id, payload });
        },
        async close() { },
      },
      calls,
    };
  }

  test('env on and a publisher injected → publish is called and audit PUSH_SENT is written', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_PUSH_ENABLED'] = 'on';
    const scope = `k3-1:org:${Math.random().toString(36).slice(2, 10)}`;
    const mock = makeMockPublisher();
    const before = now();
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'INFORM', scope,
      publisher: mock.publisher,
    });
    expect(mock.calls.length).toBe(1);
    expect(mock.calls[0]!.agent_id).toBe('agent:erin');
    const payload = mock.calls[0]!.payload as { message_id: string; speech_act: string };
    expect(payload.message_id).toBe(id);
    expect(payload.speech_act).toBe('INFORM');

    const audits = await queryAudit(sql, {
      op: 'PUSH_SENT', target_id: id, since: before,
    });
    expect(audits.length).toBe(1);
    restorePush();
  });

  test('env off → the publisher is not called (no regression)', async () => {
    const sql = await openTestDb();
    delete process.env['SEDEON_PUSH_ENABLED'];
    const scope = `k3-2:org:${Math.random().toString(36).slice(2, 10)}`;
    const mock = makeMockPublisher();
    await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK', scope,
      publisher: mock.publisher,
    });
    expect(mock.calls.length).toBe(0);
    restorePush();
  });

  test('no publisher injected (even with env on) → publish is skipped and no audit', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_PUSH_ENABLED'] = 'on';
    const scope = `k3-3:org:${Math.random().toString(36).slice(2, 10)}`;
    const before = now();
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'REPORT', scope,
    });
    const audits = await queryAudit(sql, {
      op: 'PUSH_SENT', target_id: id, since: before,
    });
    expect(audits.length).toBe(0);
    restorePush();
  });

  test('publisher throws → silently swallowed (the message INSERT succeeds)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_PUSH_ENABLED'] = 'on';
    const scope = `k3-4:org:${Math.random().toString(36).slice(2, 10)}`;
    const errPub = {
      async publish() { throw new Error('redis down'); },
      async close() { },
    };
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'INFORM', scope,
      publisher: errPub,
    });
    expect(id).toMatch(/^[0-9A-Z]+$/);
    restorePush();
  });
});

import type { ReversibilityClassifier } from '../src/messages.ts';

describe('automatic reversible verdict', () => {
  let originalEnv: string | undefined;
  beforeEach(() => { originalEnv = process.env['SEDEON_AUTO_REVERSIBLE']; });
  const restoreM = () => {
    if (originalEnv === undefined) delete process.env['SEDEON_AUTO_REVERSIBLE'];
    else process.env['SEDEON_AUTO_REVERSIBLE'] = originalEnv;
  };

  async function setupAndRun(sql: DB, opts: {
    scope: string;
    payload: Record<string, unknown>;
    classifier?: ReversibilityClassifier;
    explicit_reversible?: boolean;
  }): Promise<{ proposalId: string; acked: boolean }> {
    const past = now() - 1000;
    // Delete pending jobs left by earlier tests — claimNextJob is FIFO, so leftovers would be claimed first.
    await sql`DELETE FROM jobs WHERE kind = 'process_proposal' AND state = 'pending'`;
    const proposalId = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'PROPOSE',
      subject: 'auto-classify test',
      payload: opts.payload,
      default_action_at: past,
      scope: opts.scope,
    });
    const h = makeProcessProposalHandler({
      escalate_target: `alice-m1-${Math.random().toString(36).slice(2, 10)}`,
      ...(opts.classifier ? { classifier: opts.classifier } : {}),
    });
    const handlerPayload: { message_id: string; reversible?: boolean } = { message_id: proposalId };
    if (opts.explicit_reversible !== undefined) handlerPayload.reversible = opts.explicit_reversible;
    await h(sql, handlerPayload);
    const row = await getMessage(sql, { id: proposalId });
    return { proposalId, acked: row?.acked_at != null };
  }

  test('explicit reversible=true → auto-ack (no regression)', async () => {
    const sql = await openTestDb();
    const scope = `m1-1:org:${Math.random().toString(36).slice(2, 10)}`;
    const result = await setupAndRun(sql, {
      scope,
      payload: { reversible: true },
      explicit_reversible: true,
    });
    expect(result.acked).toBe(true);
  });

  test('not given, env on and classifier "REVERSIBLE" → auto-ack', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_REVERSIBLE'] = 'on';
    const scope = `m1-2:org:${Math.random().toString(36).slice(2, 10)}`;
    const classifier: ReversibilityClassifier = async () => true;
    const result = await setupAndRun(sql, {
      scope,
      payload: { subject: 'schedule a meeting next week' },
      classifier,
    });
    expect(result.acked).toBe(true);
    restoreM();
  });

  test('not given, env on and classifier "IRREVERSIBLE" → ESCALATE (stays NULL)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_REVERSIBLE'] = 'on';
    const scope = `m1-3:org:${Math.random().toString(36).slice(2, 10)}`;
    const classifier: ReversibilityClassifier = async () => false;
    const result = await setupAndRun(sql, {
      scope,
      payload: { subject: 'delete all user data' },
      classifier,
    });
    expect(result.acked).toBe(false);
    restoreM();
  });

  test('not given and env off → safe default false (ESCALATE)', async () => {
    const sql = await openTestDb();
    delete process.env['SEDEON_AUTO_REVERSIBLE'];
    const scope = `m1-4:org:${Math.random().toString(36).slice(2, 10)}`;
    const classifier: ReversibilityClassifier = async () => true;
    const result = await setupAndRun(sql, {
      scope,
      payload: { subject: 'anything' },
      classifier,
    });
    expect(result.acked).toBe(false);
    restoreM();
  });

  test('not given, env on and no classifier injected → safe default false', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_REVERSIBLE'] = 'on';
    const scope = `m1-5:org:${Math.random().toString(36).slice(2, 10)}`;
    const result = await setupAndRun(sql, {
      scope,
      payload: { subject: 'no classifier injected' },
    });
    expect(result.acked).toBe(false);
    restoreM();
  });

  test('classifier throws → safe default false', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_AUTO_REVERSIBLE'] = 'on';
    const scope = `m1-6:org:${Math.random().toString(36).slice(2, 10)}`;
    const classifier: ReversibilityClassifier = async () => {
      throw new Error('LLM down');
    };
    const result = await setupAndRun(sql, {
      scope,
      payload: { subject: 'throw test' },
      classifier,
    });
    expect(result.acked).toBe(false);
    restoreM();
  });
});

describe('send is one transaction', () => {
  test('B2: a failed audit leaves no message behind — resending cannot duplicate it', async () => {
    const sql = await openTestDb();
    const scope = `b2:${Math.random().toString(36).slice(2, 10)}`;
    await sql.unsafe(`CREATE OR REPLACE FUNCTION msg_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.target_kind = 'message' AND NEW.op = 'WRITE' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$`);
    await sql.unsafe('CREATE TRIGGER msg_fail_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION msg_fail_audit()');
    try {
      await expect(sendMessage(sql, { from_agent: 'pat', to_agent: 'erin', speech_act: 'INFORM', subject: 'once', scope }))
        .rejects.toThrow(/audit refused/);
    } finally {
      await sql.unsafe('DROP TRIGGER IF EXISTS msg_fail_audit ON audit_log');
      await sql.unsafe('DROP FUNCTION IF EXISTS msg_fail_audit()');
    }
    expect((await sql`SELECT id FROM messages WHERE scope = ${scope}`).length).toBe(0);
    const id = await sendMessage(sql, { from_agent: 'pat', to_agent: 'erin', speech_act: 'INFORM', subject: 'once', scope });
    expect((await sql`SELECT id FROM messages WHERE scope = ${scope}`).map(r => r.id)).toEqual([id]);
    expect((await countAudit(sql, id)).map(r => r.op)).toEqual(['WRITE']);
  });

  test('B11: a restart does not mark the cc recipients of an acked message as having acked it', async () => {
    const sql = await openTestDb();
    const scope = `b11:${Math.random().toString(36).slice(2, 10)}`;
    const id = await sendMessage(sql, { from_agent: 'pat', to_agent: 'erin', cc_agents: ['mike'], speech_act: 'INFORM', subject: 'cc', scope });
    await ackMessage(sql, { message_id: id, actor: 'erin' });
    expect((await sql`SELECT count(*)::int AS n FROM message_acks`)[0]!.n).toBe(0);
    await initSchema(sql);   // what every start runs
    expect((await sql`SELECT agent_id FROM message_acks WHERE message_id = ${id}`).length).toBe(0);
    const open = await inbox(sql, { agent_id: 'mike', scope });
    expect(open.map(m => m.id)).toEqual([id]);
  });
});
