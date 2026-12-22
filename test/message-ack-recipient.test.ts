import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { sendMessage, ackMessage, inbox, sentMessages } from '../src/messages.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('ack — per recipient, recipients only', () => {
  test('a cc\'s ack does not clear the main recipient\'s unacked item; non-participants are refused; each inbox is cleared by its own ack', async () => {
    const sql = await openTestDb();
    const ORG = `org:ack-${Date.now()}`;
    const FROM = 'agent:b1', BOSS = 'user:boss', CC = 'agent:chair', OUT = 'agent:outsider';
    await seedOrg(sql, ORG, [FROM, BOSS, CC, OUT]);
    const id = await sendMessage(sql, { from_agent: FROM, to_agent: BOSS, cc_agents: [CC], speech_act: 'REQUEST', subject: 'ratify 요청', scope: 'work', org_id: ORG });

    await expect(ackMessage(sql, { message_id: id, actor: OUT })).rejects.toThrow(/not_a_recipient/);
    await expect(ackMessage(sql, { message_id: id, actor: FROM })).rejects.toThrow(/not_a_recipient/);

    await ackMessage(sql, { message_id: id, actor: CC });
    expect((await inbox(sql, { agent_id: CC })).map(m => m.id)).not.toContain(id);
    expect((await inbox(sql, { agent_id: BOSS })).map(m => m.id)).toContain(id);
    expect((await inbox(sql, { agent_id: BOSS, scope: 'work' })).map(m => m.id)).toContain(id);
    expect((await inbox(sql, { agent_id: CC, scope: 'work' })).map(m => m.id)).not.toContain(id);
    const [row] = await sql<Array<{ acked_at: number | null }>>`SELECT acked_at FROM messages WHERE id = ${id}`;
    expect(row!.acked_at).toBeNull();

    let sent = (await sentMessages(sql, { agent_id: FROM })).find(m => m.id === id)!;
    expect(sent.acked_at).toBeNull();
    expect(sent.cc_acked.map(a => a.agent_id)).toEqual([CC]);

    await ackMessage(sql, { message_id: id, actor: BOSS });
    expect((await inbox(sql, { agent_id: BOSS })).map(m => m.id)).not.toContain(id);
    sent = (await sentMessages(sql, { agent_id: FROM })).find(m => m.id === id)!;
    expect(sent.acked_at).not.toBeNull();

    // Even if the main recipient acks first, the item stays in the cc's inbox until the cc acks (each has its own state).
    const id2 = await sendMessage(sql, { from_agent: FROM, to_agent: BOSS, cc_agents: [CC], speech_act: 'INFORM', subject: '공유', scope: 'work', org_id: ORG });
    await ackMessage(sql, { message_id: id2, actor: BOSS });
    expect((await inbox(sql, { agent_id: CC })).map(m => m.id)).toContain(id2);

    // System automatic handling (reversible PROPOSE verdict) acks in the main recipient's place.
    const id3 = await sendMessage(sql, { from_agent: FROM, to_agent: BOSS, speech_act: 'PROPOSE', subject: 'p', scope: 'work', org_id: ORG });
    await ackMessage(sql, { message_id: id3, actor: 'system' });
    expect((await inbox(sql, { agent_id: BOSS })).map(m => m.id)).not.toContain(id3);

    const [a] = await sql<Array<{ meta_json: { as?: string } }>>`SELECT meta_json FROM audit_log WHERE target_id = ${id} AND actor = ${CC} AND meta_json->>'ack' = 'true'`;
    expect(a!.meta_json.as).toBe('cc');
  });
});
