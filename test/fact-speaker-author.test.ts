import { describe, test, expect, afterEach } from 'bun:test';
import { createHash } from 'node:crypto';
import { openTestDb } from '../src/db.ts';
import { remember, compress } from '../src/memory.ts';
import { FACT_EXTRACTOR_VERSION } from '../src/fact-extract.ts';
import { registerLLMProvider, unregisterLLMProvider, type LLMProvider } from '../src/llm-provider.ts';

/** sha256 of the previous conversation-contract system prompt — checks that the input of a session with roles is byte-identical. */
const DIALOGUE_SYSTEM_SHA256_V4 = '91629b320bf8d142d79e7069ca728244a69a334636dc343c47bb56851131de54';

function capturing(facts: Array<Record<string, unknown>>) {
  const seen: Array<{ system: string; user: string }> = [];
  const p: LLMProvider = {
    name: 'fake-sp', capabilities: ['chat', 'json'], defaultBaseUrl: 'https://example.invalid/v1',
    async chat(o) { seen.push({ system: o.system ?? '', user: o.user }); return { content: JSON.stringify({ facts }), citedUrls: [] }; },
  };
  registerLLMProvider(p);
  return { seen, cfg: { provider: 'fake-sp', model: 'm', config: { apiKey: 'k' } } };
}
afterEach(() => { unregisterLLMProvider('fake-sp'); });
const T = Date.parse('2026-10-28T09:00:00Z');
const facts = async (sql: Awaited<ReturnType<typeof openTestDb>>, u: string) => (await sql<Array<{ topic_summary: string; meta_json: Record<string, unknown> }>>`
  SELECT topic_summary, meta_json FROM memories WHERE user_id = ${u} AND unit = 'fact' ORDER BY topic_summary`).map(r => [r.topic_summary, r.meta_json['speaker'], r.meta_json['contract'], r.meta_json['extractor_version']]);

describe('member notes — speaker = author', () => {
  test('a line without a role is [note by author] · note contract · the speaker is the author even if the model says user · v5', async () => {
    const sql = await openTestDb();
    const u = 'org:sp-1';
    const { seen, cfg } = capturing([{ speaker: 'user', text: 'agent:resident-1 checked the queue.' }, { text: 'agent:resident-1 has no export rule yet.' }]);
    await remember(sql, '큐를 확인했다 — 3건 대기', { user_id: u, agent_id: 'agent:resident-1', session_id: 's-1', ts: T });
    await remember(sql, '내보내기 규칙을 아직 못 받았다', { user_id: u, agent_id: 'agent:resident-1', session_id: 's-1', ts: T + 1000 });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
    expect(seen.length).toBe(1);
    expect(seen[0]!.user).toBe('Session date: 2026-10-28\n\n[utterance] [note by agent:resident-1] 큐를 확인했다 — 3건 대기\n[utterance] [note by agent:resident-1] 내보내기 규칙을 아직 못 받았다');
    expect(seen[0]!.system).toContain('notes that a member of an organization recorded about their own work');
    expect(seen[0]!.system).toContain('NEVER write "The user');
    expect(await facts(sql, u)).toEqual([
      ['agent:resident-1 checked the queue.', 'agent:resident-1', 'member_notes', FACT_EXTRACTOR_VERSION],   // even if the model says user, the code sets the speaker to the author
      ['agent:resident-1 has no export rule yet.', 'agent:resident-1', 'member_notes', FACT_EXTRACTOR_VERSION],
    ]);
    expect(FACT_EXTRACTOR_VERSION).toBe('v5-2026-11-02');
  });

  test('mixed session — a role line is [role: …] and its facts take the user or assistant chosen by the model; facts of a note line take the author', async () => {
    const sql = await openTestDb();
    const u = 'org:sp-2';
    const { seen, cfg } = capturing([{ speaker: 'user', text: 'The user asked about the rule.' }, { speaker: 'author', text: 'agent:resident-2 forwarded it.' }]);
    await remember(sql, '규칙이 뭔가요?', { user_id: u, agent_id: 'agent:resident-2', session_id: 's-2', ts: T, meta: { role: 'user' } });
    await remember(sql, '질문을 담당에게 넘겼다', { user_id: u, agent_id: 'agent:resident-2', session_id: 's-2', ts: T + 1000 });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
    expect(seen[0]!.user).toBe('Session date: 2026-10-28\n\n[utterance] [role: user] 규칙이 뭔가요?\n[utterance] [note by agent:resident-2] 질문을 담당에게 넘겼다');
    expect(await facts(sql, u)).toEqual([
      ['agent:resident-2 forwarded it.', 'agent:resident-2', 'member_notes', FACT_EXTRACTOR_VERSION],
      ['The user asked about the rule.', 'user', 'member_notes', FACT_EXTRACTOR_VERSION],
    ]);
  });
});

describe('session with roles — byte-identical to before the change', () => {
  test('when every line records a role, the system prompt (v4 sha256) and user input are unchanged · the speaker is the one the model chose', async () => {
    const sql = await openTestDb();
    const u = 'u-sp-3';
    const { seen, cfg } = capturing([{ speaker: 'user', text: 'The user bought lights for $40.' }, { speaker: 'assistant', text: 'The assistant recommended a brighter light.' }]);
    await remember(sql, 'I bought lights for $40.', { user_id: u, agent_id: 'bench', session_id: 's-3', ts: T, meta: { role: 'user' } });
    await remember(sql, 'Try a brighter one.', { user_id: u, agent_id: 'bench', session_id: 's-3', ts: T + 1000, meta: { role: 'assistant' } });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
    expect(createHash('sha256').update(seen[0]!.system).digest('hex')).toBe(DIALOGUE_SYSTEM_SHA256_V4);
    expect(seen[0]!.user).toBe('Session date: 2026-10-28\n\n[utterance] I bought lights for $40.\n[utterance] Try a brighter one.');
    expect((await facts(sql, u)).map(f => [f[1], f[2]])).toEqual([['assistant', 'dialogue'], ['user', 'dialogue']]);
  });
});

describe('old rows are not extracted again', () => {
  test('v4 fact rows are left alone by a new compression', async () => {
    const sql = await openTestDb();
    const u = 'org:sp-4';
    const { cfg } = capturing([{ text: 'x' }]);
    await remember(sql, '첫 노트', { user_id: u, agent_id: 'agent:s', session_id: 's-4', ts: T });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
    await sql`UPDATE memories SET meta_json = ${sql.json({ speaker: 'user', extractor_version: 'v4-2026-08-17' })} WHERE user_id = ${u} AND unit = 'fact'`;
    await remember(sql, '다음 노트', { user_id: u, agent_id: 'agent:s', session_id: 's-4', ts: T + 5000 });
    await compress(sql, { user_id: u, extract_facts: true, fact_extractor: cfg });
    const rows = (await facts(sql, u)).map(f => [f[1], f[3]]);
    expect(rows).toEqual([['user', 'v4-2026-08-17'], ['agent:s', FACT_EXTRACTOR_VERSION]]);
  });
});
