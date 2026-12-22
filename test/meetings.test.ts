import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid } from '../src/db.ts';
import { enqueueJob, runJobs, clearHandlersForTest } from '../src/jobs.ts';
import { registerDefaultHandlers } from '../src/handlers.ts';
import { inbox } from '../src/messages.ts';
import {
  createMeeting, getMeeting, listParticipants, postTurn, getTurns,
  adjournMeeting, reconveneMeeting, closeMeeting,
  missingRequired, parkForQuorum, resumeIfReady, escalateStaleAwaiting,
  spawnDecisionMeeting, scanForMeetingSuggestions, MEETING_SUGGEST_SCOPE,
  revealMeeting, getVisibleTurns, sweepDueMeetings, hasOpenMeetingFor,
} from '../src/meetings.ts';
import { sendMessage } from '../src/messages.ts';
import { queryAudit } from '../src/perms.ts';
import { putAttachment } from '../src/attachments.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function seedOrg(sql: DB, org: string, agents: string[]): Promise<void> {
  await sql`INSERT INTO orgs (id, name, created_at) VALUES (${org}, ${org}, ${now()}) ON CONFLICT DO NOTHING`;
  for (const a of agents) {
    await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${org}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
  }
}

describe('Phase T — meetings core (T-B)', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, 'org:acme', ['agent:alice', 'agent:pat', 'agent:erin']); });

  test('TB-1: createMeeting → row + participants + MEETING_OPENED', async () => {
    const id = await createMeeting(sql, {
      org_id: 'org:acme', topic: 'Q4 launch date', kind: 'decision',
      convener: 'agent:alice',
      participants: [{ agent_id: 'agent:pat', criticality: 'required' }, { agent_id: 'agent:erin' }],
    });
    const m = await getMeeting(sql, id);
    expect(m?.state).toBe('in_session');
    expect(m?.kind).toBe('decision');
    expect(m?.chair).toBe('agent:alice');

    const parts = await listParticipants(sql, id);
    const byId = Object.fromEntries(parts.map(p => [p.agent_id, p]));
    expect(byId['agent:alice']!.role).toBe('chair');
    expect(byId['agent:pat']!.criticality).toBe('required');
    expect(byId['agent:erin']!.criticality).toBe('optional');

    const a = await queryAudit(sql, { op: 'MEETING_OPENED', target_id: id });
    expect(a.length).toBe(1);
  });

  test('TB-2: postTurn by participant → turn recorded, count increments', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'discussion', convener: 'agent:alice', participants: [{ agent_id: 'agent:pat' }] });
    const r1 = await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'kick off' });
    const r2 = await postTurn(sql, { meeting_id: id, from_agent: 'agent:pat', text: 'my view' });
    expect(r1.turn_count).toBe(1);
    expect(r2.turn_count).toBe(2);
    const turns = await getTurns(sql, id);
    expect(turns.map(t => t.body)).toEqual(['kick off', 'my view']);
    expect((await getMeeting(sql, id))?.turn_count).toBe(2);
  });

  test('TB-2b: turn carries attachments (payload.attachments)', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'discussion', convener: 'agent:alice' });
    const att = await putAttachment(sql, { filename: 'spec.pdf', content_type: 'application/pdf', data: new Uint8Array(2048).fill(1), uploaded_by: 'agent:alice' });
    // The name and size the turn names are replaced by the stored file's.
    await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'see spec', attachments: [{ id: att.id, filename: 'other.pdf', size_bytes: 1 }] });
    const turns = await getTurns(sql, id);
    expect(turns[0]!.attachments).toEqual([{ id: att.id, filename: 'spec.pdf', size_bytes: 2048 }]);
  });

  test('TB-3: postTurn by non-participant → throws', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'sync', convener: 'agent:alice' });
    expect(postTurn(sql, { meeting_id: id, from_agent: 'agent:erin', text: 'hi' })).rejects.toThrow(/not a participant/);
  });

  test('TB-4: turn budget — exhausted blocks further turns', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'sync', convener: 'agent:alice', max_turns: 2 });
    const r1 = await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: '1' });
    expect(r1.budget_exhausted).toBe(false);
    const r2 = await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: '2' });
    expect(r2.budget_exhausted).toBe(true);
    expect(postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: '3' })).rejects.toThrow(/budget exhausted/);
  });

  test('TB-5: adjourn → reconvene (turns blocked while adjourned)', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'investigation', convener: 'agent:alice' });
    expect(await adjournMeeting(sql, id)).toBe(true);
    expect((await getMeeting(sql, id))?.state).toBe('adjourned');
    expect(postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'x' })).rejects.toThrow(/not in_session/);
    expect(await reconveneMeeting(sql, id)).toBe(true);
    expect((await getMeeting(sql, id))?.state).toBe('in_session');
    const r = await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'resumed' });
    expect(r.turn_count).toBe(1);
  });

  test('TB-6: close with outcome → closed + MEETING_CLOSED, turns blocked', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'decision', convener: 'agent:alice' });
    expect(await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: 'agent:alice' })).toBe(true);
    const m = await getMeeting(sql, id);
    expect(m?.state).toBe('closed');
    expect(m?.outcome).toBe('decided');
    const a = await queryAudit(sql, { op: 'MEETING_CLOSED', target_id: id });
    expect(a.length).toBe(1);
    expect(postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'late' })).rejects.toThrow(/not in_session/);
    expect(await closeMeeting(sql, { meeting_id: id, outcome: 'dropped', actor: 'agent:alice' })).toBe(false);
  });

  test('TB-7: org isolation — non-member participant rejected', async () => {
    expect(createMeeting(sql, {
      org_id: 'org:acme', topic: 't', kind: 'sync', convener: 'agent:alice',
      participants: [{ agent_id: 'agent:outsider' }],
    })).rejects.toThrow(/cross_org/);
  });

  test('TG1: spawnDecisionMeeting → new decision meeting linked via spawned_from, participants copied', async () => {
    const disc = await createMeeting(sql, {
      org_id: 'org:acme', topic: 'Should we ship?', kind: 'discussion', convener: 'agent:alice',
      participants: [{ agent_id: 'agent:pat', criticality: 'required' }],
    });
    const decId = await spawnDecisionMeeting(sql, { source_meeting_id: disc, actor: 'agent:alice' });
    const dec = await getMeeting(sql, decId);
    expect(dec?.kind).toBe('decision');
    expect(dec?.state).toBe('in_session');
    expect(dec?.spawned_from).toBe(disc);
    expect(dec?.topic).toBe('Decision: Should we ship?');
    const parts = (await listParticipants(sql, decId)).map(p => p.agent_id).sort();
    expect(parts).toEqual(['agent:alice', 'agent:pat']);
  });

  test('TB-8: unknown kind / outcome → throws', async () => {
    expect(createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'party' as never, convener: 'agent:alice' })).rejects.toThrow(/unknown kind/);
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 't', kind: 'sync', convener: 'agent:alice' });
    expect(closeMeeting(sql, { meeting_id: id, outcome: 'whatever' as never, actor: 'agent:alice' })).rejects.toThrow(/unknown outcome/);
  });
});

describe('Phase T — quorum / awaiting (T-C)', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, 'org:acme', ['agent:alice', 'agent:pat', 'agent:erin']); });

  async function mkMeeting(maxWait?: number) {
    return createMeeting(sql, {
      org_id: 'org:acme', topic: 'launch', kind: 'decision', convener: 'agent:alice',
      participants: [{ agent_id: 'agent:pat', criticality: 'required' }, { agent_id: 'agent:erin', criticality: 'required' }],
      ...(maxWait != null ? { max_wait: maxWait } : {}),
    });
  }
  const onlineAll: Parameters<typeof missingRequired>[2] = () => true;
  const erinOffline: Parameters<typeof missingRequired>[2] = (a) => a !== 'agent:erin';

  test('TC-1: missingRequired lists offline required only', async () => {
    const id = await mkMeeting();
    expect((await missingRequired(sql, id, erinOffline)).sort()).toEqual(['agent:erin']);
    expect(await missingRequired(sql, id, onlineAll)).toEqual([]);
  });

  test('required absence parks the meeting (awaiting), turns blocked', async () => {
    const id = await mkMeeting();
    expect(await parkForQuorum(sql, id)).toBe(true);
    expect((await getMeeting(sql, id))?.state).toBe('awaiting');
    expect(postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'x' })).rejects.toThrow(/not in_session/);
  });

  test('resumeIfReady does not resume while someone is absent, and resumes automatically once everyone is online', async () => {
    const id = await mkMeeting();
    await parkForQuorum(sql, id);
    expect(await resumeIfReady(sql, id, erinOffline)).toBe(false);
    expect((await getMeeting(sql, id))?.state).toBe('awaiting');
    expect(await resumeIfReady(sql, id, onlineAll)).toBe(true);
    const m = await getMeeting(sql, id);
    expect(m?.state).toBe('in_session');
    expect(m?.awaiting_since).toBeNull();
  });

  test('exceeding max_wait escalates to the convener only once', async () => {
    const t0 = now();
    const id = await mkMeeting(1000);
    await parkForQuorum(sql, id, t0);
    const sent: string[] = [];
    const send = async (m: { meeting_id: string; convener: string }) => { sent.push(`${m.convener}:${m.meeting_id}`); };

    expect(await escalateStaleAwaiting(sql, send, t0 + 500)).toBe(0);
    expect(await escalateStaleAwaiting(sql, send, t0 + 1500)).toBe(1);
    expect(sent).toEqual([`agent:alice:${id}`]);
    expect((await getMeeting(sql, id))?.escalated_at).not.toBeNull();
    expect(await escalateStaleAwaiting(sql, send, t0 + 9999)).toBe(0);
    expect(sent.length).toBe(1);
  });
});

describe('Phase T — ideation blind round (T-G3)', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, 'org:acme', ['agent:alice', 'agent:pat', 'agent:erin']); });

  test('TG3-1: ideation hides others\' submissions until reveal', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 'ideas', kind: 'ideation', convener: 'agent:alice', participants: [{ agent_id: 'agent:pat' }] });
    await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'idea A' });
    await postTurn(sql, { meeting_id: id, from_agent: 'agent:pat', text: 'idea B' });

    const patView = await getVisibleTurns(sql, id, 'agent:pat');
    const aliceTurn = patView.find(t => t.from_agent === 'agent:alice')!;
    const patTurn = patView.find(t => t.from_agent === 'agent:pat')!;
    expect(aliceTurn.hidden).toBe(true);
    expect(aliceTurn.body).toBeNull();
    expect(patTurn.hidden).toBeUndefined();
    expect(patTurn.body).toBe('idea B');

    expect(await revealMeeting(sql, id)).toBe(true);
    const after = await getVisibleTurns(sql, id, 'agent:pat');
    expect(after.find(t => t.from_agent === 'agent:alice')!.body).toBe('idea A');
    expect(after.every(t => !t.hidden)).toBe(true);
  });

  test('TG3-2: non-ideation meetings are never blinded', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 'd', kind: 'discussion', convener: 'agent:alice', participants: [{ agent_id: 'agent:pat' }] });
    await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'visible' });
    const view = await getVisibleTurns(sql, id, 'agent:pat');
    expect(view[0]!.body).toBe('visible');
    expect(view[0]!.hidden).toBeUndefined();
    expect(await revealMeeting(sql, id)).toBe(false);
  });
});

describe('Phase T — auto-convene suggestion (T-G2)', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, 'org:acme', ['agent:alice', 'agent:pat', 'agent:erin']); });

  async function escalateTo(to: string, from: string) {
    await sendMessage(sql, { from_agent: from, to_agent: to, speech_act: 'ESCALATE', scope: 'work', subject: 'help' });
  }

  test('TG2-1: ≥threshold open escalations → one suggestion, idempotent', async () => {
    await escalateTo('agent:alice', 'agent:pat');
    await escalateTo('agent:alice', 'agent:erin');
    expect(await scanForMeetingSuggestions(sql, { threshold: 2 })).toBe(1);
    const sug = await inbox(sql, { agent_id: 'agent:alice', scope: MEETING_SUGGEST_SCOPE });
    expect(sug.length).toBe(1);
    expect(sug[0]!.speech_act).toBe('ESCALATE');
    expect(await scanForMeetingSuggestions(sql, { threshold: 2 })).toBe(0);
  });

  test('TG2-2: below threshold → no suggestion', async () => {
    await escalateTo('agent:pat', 'agent:alice');
    expect(await scanForMeetingSuggestions(sql, { threshold: 2 })).toBe(0);
  });

  test('TG2-3: escalations are counted per organization — one in each of two gives none; two in one give a suggestion filed under it', async () => {
    await seedOrg(sql, 'org:beta', ['agent:alice', 'agent:pat']);
    const esc = (org: string, to: string, from: string) =>
      sendMessage(sql, { from_agent: from, to_agent: to, org_id: org, speech_act: 'ESCALATE', scope: 'work', subject: 'help' });
    await esc('org:acme', 'agent:pat', 'agent:alice');
    await esc('org:beta', 'agent:pat', 'agent:alice');
    expect(await scanForMeetingSuggestions(sql, { threshold: 2 })).toBe(0);
    await esc('org:acme', 'agent:alice', 'agent:pat');
    await esc('org:acme', 'agent:alice', 'agent:erin');
    expect(await scanForMeetingSuggestions(sql, { threshold: 2 })).toBe(1);
    const sug = await sql<Array<{ to_agent: string; org_id: string | null }>>`
      SELECT to_agent, org_id FROM messages WHERE scope = ${MEETING_SUGGEST_SCOPE}`;
    expect([...sug]).toEqual([{ to_agent: 'agent:alice', org_id: 'org:acme' }]);
    expect(await scanForMeetingSuggestions(sql, { threshold: 2 })).toBe(0);
  });
});

describe('Phase T — jobs: deadline / minutes (T-D)', () => {
  let sql: DB;
  beforeEach(async () => {
    sql = await openTestDb();
    await seedOrg(sql, 'org:acme', ['agent:alice', 'agent:pat', 'agent:erin']);
    clearHandlersForTest();
    registerDefaultHandlers();
  });

  test('meeting_deadline → ESCALATE to chair (does not close)', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 'ship?', kind: 'decision', convener: 'agent:alice', participants: [{ agent_id: 'agent:pat' }] });
    await enqueueJob(sql, 'meeting_deadline', { meeting_id: id }, 'manual');
    await runJobs(sql);
    const ib = await inbox(sql, { agent_id: 'agent:alice' });
    expect(ib.some(m => m.speech_act === 'ESCALATE' && m.subject?.includes('deadline'))).toBe(true);
    expect((await getMeeting(sql, id))?.state).toBe('in_session');
  });

  test('generate_minutes → episode memory + decision record + action REQUEST (does not become canon)', async () => {
    const id = await createMeeting(sql, { org_id: 'org:acme', topic: 'Q4 plan', kind: 'decision', convener: 'agent:alice', participants: [{ agent_id: 'agent:pat' }] });
    await postTurn(sql, { meeting_id: id, from_agent: 'agent:alice', text: 'launch in Nov' });
    await postTurn(sql, { meeting_id: id, from_agent: 'agent:pat', text: 'agreed' });

    const bid = ulid(now());
    await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, content_hash, source_event_ids, created_at, valid_at, last_accessed)
              VALUES (${bid}, 'org:acme', 'org:acme', 'agent:pat', 'semantic', 'persona', 'belief', 'agent:pat', 'Launch Nov 15.', 'h1', ${sql.json([])}, ${now()}, ${now()}, ${now()})`;

    await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: 'agent:alice' });
    await enqueueJob(sql, 'generate_minutes', { meeting_id: id, decided_belief_ids: [bid], action_items: [{ to_agent: 'agent:pat', text: 'book the venue' }] }, 'manual');
    await runJobs(sql);

    const minutes = await sql<Array<{ topic_summary: string; meta_json: { meeting_id?: string } | null }>>`
      SELECT topic_summary, meta_json FROM memories WHERE org_id = 'org:acme' AND meta_json->>'kind' = 'meeting_minutes'`;
    expect(minutes.length).toBe(1);
    expect(minutes[0]!.topic_summary).toBe('Minutes: Q4 plan');
    expect(minutes[0]!.meta_json?.meeting_id).toBe(id);

    const canon = await sql<Array<{ canon: string | null }>>`SELECT meta_json->>'canon' AS canon FROM memories WHERE id = ${bid}`;
    expect(canon[0]!.canon).not.toBe('true');

    const ib = await inbox(sql, { agent_id: 'agent:pat' });
    expect(ib.some(m => m.speech_act === 'REQUEST' && m.subject?.includes('Action item'))).toBe(true);
  });
});

describe('sweepDueMeetings (unattended timeout close)', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); });

  test('closes an in_session meeting past its deadline as escalated and enqueues generate_minutes', async () => {
    await seedOrg(sql, 'org:sw', ['agent:c']);
    const t0 = now();
    const mid = await createMeeting(sql, { org_id: 'org:sw', kind: 'decision', convener: 'agent:c', topic: 't', deadline: t0 + 1000, ts: t0 });
    expect(await sweepDueMeetings(sql, { nowTs: t0 })).toBe(0);
    expect(await sweepDueMeetings(sql, { nowTs: t0 + 2000 })).toBe(1);
    const m = await getMeeting(sql, mid);
    expect(m!.state).toBe('closed');
    expect(m!.outcome).toBe('escalated');
    expect((await sql`SELECT 1 FROM jobs WHERE kind='generate_minutes'`).length).toBe(1);
  });

  test('leaves a meeting without a deadline alone (protects human-led meetings)', async () => {
    await seedOrg(sql, 'org:sw2', ['agent:c']);
    await createMeeting(sql, { org_id: 'org:sw2', kind: 'decision', convener: 'agent:c', topic: 't', ts: now() });
    expect(await sweepDueMeetings(sql, { nowTs: now() + 10_000_000 })).toBe(0);
  });

  test('hasOpenMeetingFor decides by spawned_from whether an unclosed meeting exists (for dedup)', async () => {
    await seedOrg(sql, 'org:sw3', ['agent:c']);
    const t0 = now();
    const mid = await createMeeting(sql, { org_id: 'org:sw3', kind: 'decision', convener: 'agent:c', topic: 't', spawned_from: 'kr-1', deadline: t0 + 1000, ts: t0 });
    expect(await hasOpenMeetingFor(sql, 'org:sw3', 'kr-1')).toBe(true);
    expect(await hasOpenMeetingFor(sql, 'org:sw3', 'kr-2')).toBe(false);
    await closeMeeting(sql, { meeting_id: mid, outcome: 'escalated', actor: 'x' });
    expect(await hasOpenMeetingFor(sql, 'org:sw3', 'kr-1')).toBe(false);
  });
});
