import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { audit } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import {
  createWakeIntent, claimWakeIntents, listWakeIntents, expireWakeIntents, wakeStats, DEFAULT_WAKE_LEASE_MS,
} from '../src/wake-intents.ts';
import { claimDueOutbox, drainOutbox, OUTBOX_MAX_ATTEMPTS, type OutboxRow } from '../src/message-outbox.ts';
import { sendMessage } from '../src/messages.ts';
import { setAgentEmail } from '../src/email.ts';
import { startServer } from '../src/server.ts';
import { waitFor } from './_wait.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

async function fresh(org = 'org:ew'): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, org, org);
  // The message recipient must be a member of that organization (the cross_org check of sendMessage).
  for (const id of ['agent:a', 'agent:resident', 'user:h', 'user:c', 'user:0', 'user:1', 'user:2', 'user:3', 'user:4']) {
    await addOrgMember(sql, org, id);
  }
  return sql;
}
const W = (sql: DB, agent: string, source_id: string, t: number, reason: 'urgent_report' | 'escalation' = 'urgent_report', org = 'org:ew') =>
  createWakeIntent(sql, { org_id: org, agent_id: agent, reason, source_kind: 'urgent_report', source_id, t });

describe('wake intent table', () => {
  test('the same source and the same target give one intent — the second call returns the first row', async () => {
    const sql = await fresh();
    const t = now();
    const a = await W(sql, 'agent:x', 'R1', t);
    const b = await W(sql, 'agent:x', 'R1', t + 5);
    const c = await W(sql, 'agent:y', 'R1', t + 5);
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    expect(c.created).toBe(true);
    expect((await listWakeIntents(sql, { org_id: 'org:ew' })).length).toBe(2);
  });

  test('created inside a transaction it stays and disappears together with that event', async () => {
    const sql = await fresh();
    await expect(sql.begin(async (tx) => {
      await createWakeIntent(tx, { org_id: 'org:ew', agent_id: 'agent:x', reason: 'urgent_report', source_kind: 'urgent_report', source_id: 'R9' });
      throw new Error('보고 생성 실패');
    })).rejects.toThrow('보고 생성 실패');
    expect((await listWakeIntents(sql, { org_id: 'org:ew' })).length).toBe(0);
  });
});

describe('claiming and lease', () => {
  test('claims starting with the member whose first intent is oldest, together with that member\'s accumulated intents', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    await W(sql, 'agent:late', 'R0', t + 30);
    await W(sql, 'agent:early', 'R1', t + 10);
    await W(sql, 'agent:early', 'R2', t + 40, 'escalation');
    const c = await claimWakeIntents(sql, { executor: 'harness', t: t + 100 });
    expect(c!.agent_id).toBe('agent:early');
    expect(c!.intents.map(i => i.source_id)).toEqual(['R1', 'R2']);
    expect(c!.intents.every(i => i.state === 'claimed' && i.claimed_by === 'harness')).toBe(true);
    const next = await claimWakeIntents(sql, { executor: 'harness', t: t + 100 });
    expect(next!.agent_id).toBe('agent:late');
  });

  test('atomic — when two runners claim at once only one wakes the member', async () => {
    const sql = await fresh();
    const t = now();
    await W(sql, 'agent:x', 'R1', t);
    await W(sql, 'agent:x', 'R2', t + 1);
    const [a, b] = await Promise.all([
      claimWakeIntents(sql, { executor: 'e1', t: t + 10 }),
      claimWakeIntents(sql, { executor: 'e2', t: t + 10 }),
    ]);
    const won = [a, b].filter(Boolean);
    expect(won.length).toBe(1);
    expect(won[0]!.intents.length).toBe(2);
  });

  test('one session per member — while the lease is alive new intents wait too, and after it ends they are claimed together', async () => {
    const sql = await fresh();
    const t = now() - 3_600_000;
    await W(sql, 'agent:x', 'R1', t);
    const first = await claimWakeIntents(sql, { executor: 'e1', lease_ms: 1_000, t: t + 10 });
    expect(first!.intents.length).toBe(1);
    await W(sql, 'agent:x', 'R2', t + 20);
    expect(await claimWakeIntents(sql, { executor: 'e2', t: t + 500 })).toBeNull();
    const again = await claimWakeIntents(sql, { executor: 'e2', t: t + 2_000 });
    expect(again!.intents.map(i => i.source_id)).toEqual(['R1', 'R2']);
    expect(again!.intents.find(i => i.source_id === 'R1')!.claim_count).toBe(2);
    expect(DEFAULT_WAKE_LEASE_MS).toBeGreaterThan(0);
  });

  test('consumption is decided by the target\'s first action — a record by another actor is not consumption', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    await W(sql, 'agent:x', 'R1', t);
    await claimWakeIntents(sql, { executor: 'harness', t: t + 10 });
    await audit(sql, { actor: 'agent:other', op: 'WRITE', target_kind: 'message', target_id: 'm1', ts: t + 20 });
    expect((await listWakeIntents(sql, { org_id: 'org:ew' }))[0]!.state).toBe('claimed');
    await audit(sql, { actor: 'agent:x', op: 'WRITE', target_kind: 'message', target_id: 'm2', ts: t + 30 });
    await audit(sql, { actor: 'agent:x', op: 'WRITE', target_kind: 'message', target_id: 'm3', ts: t + 40 });
    const [i] = await listWakeIntents(sql, { org_id: 'org:ew' });
    expect(i!.state).toBe('consumed');
    expect(i!.consumed_at).toBe(t + 30);
  });

  test('when the source closes, an intent not yet consumed is expired — it wakes no more', async () => {
    const sql = await fresh();
    const t = now();
    await W(sql, 'agent:x', 'R1', t);
    expect(await expireWakeIntents(sql, { org_id: 'org:ew', source_kind: 'urgent_report', source_id: 'R1' })).toBe(1);
    expect(await claimWakeIntents(sql, { executor: 'harness', t: t + 10 })).toBeNull();
  });

  test('REST — wake:claim is required, and an org token claims only its own organization\'s intents', async () => {
    const sql = await fresh('org:ew-a');
    await ensureOrg(sql, 'org:ew-b', 'org:ew-b');
    const t = now();
    await W(sql, 'agent:b', 'RB', t - 100, 'urgent_report', 'org:ew-b');
    await W(sql, 'agent:a', 'RA', t, 'urgent_report', 'org:ew-a');
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 23000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, publicKey, port, kek: null });
    try {
      const tok = async (caps: string[]) => ({ Authorization: `Bearer ${(await issueToken(sql, { sub: 'agent:harness', caps, org: 'org:ew-a', privateKey })).token}`, 'Content-Type': 'application/json' });
      const base = `http://localhost:${port}`;
      expect((await fetch(`${base}/api/wake-intents/claim`, { method: 'POST', headers: await tok(['memory:read']), body: '{}' })).status).toBe(403);
      const r = await fetch(`${base}/api/wake-intents/claim`, { method: 'POST', headers: await tok(['wake:claim']), body: '{}' });
      expect(r.status).toBe(200);
      const { claim } = await r.json() as { claim: { agent_id: string; executor: string } };
      expect(claim.agent_id).toBe('agent:a');
      expect(claim.executor).toBe('agent:harness');
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  });

  test('CLI — the runner claims with a direct DB connection', async () => {
    const sql = await fresh();
    await W(sql, 'agent:x', 'R1', now());
    const proc = Bun.spawnSync({
      cmd: ['bun', 'run', 'src/cli.ts', 'wake', 'claim', '--executor', 'harness', '--org', 'org:ew', '--json'],
      cwd: new URL('../', import.meta.url).pathname,
      env: { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']! },
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const claim = JSON.parse(proc.stdout.toString()) as { agent_id: string; intents: unknown[] };
    expect(claim.agent_id).toBe('agent:x');
  });

  test('the resident MCP has no wake tool — the runner is the one that wakes', () => {
    const m = read('src/mcp-server.ts');
    expect(m).not.toMatch(/registerTool\('wake\./);
    expect(m).not.toContain('claimWakeIntents');
  });
});

describe('observation', () => {
  test('median of create to claim to first action, and the number reclaimed', async () => {
    const sql = await fresh();
    const t = now() - 3_600_000;
    await W(sql, 'agent:x', 'R1', t);
    await claimWakeIntents(sql, { executor: 'e', lease_ms: 100, t: t + 1_000 });
    await claimWakeIntents(sql, { executor: 'e', t: t + 2_000 });
    await audit(sql, { actor: 'agent:x', op: 'WRITE', target_kind: 'message', target_id: 'm', ts: t + 5_000 });
    const s = await wakeStats(sql, { org_id: 'org:ew' });
    expect(s.consumed).toBe(1);
    expect(s.reclaimed).toBe(1);
    expect(s.p50_create_to_claim_ms).toBe(2_000);
    expect(s.p50_claim_to_first_action_ms).toBe(3_000);
  });
});

describe('human channel outbox', () => {
  const rowsOf = (sql: DB, message_id: string) => sql<Array<{ recipient: string; channel: string; role: string; state: string; idem_key: string; attempts: number; last_error: string | null }>>`
    SELECT recipient, channel, role, state, idem_key, attempts, last_error FROM message_outbox WHERE message_id = ${message_id} ORDER BY recipient, channel`;

  test('one outbox row per message — the recipient by Slack and e-mail, a cc by e-mail', async () => {
    const sql = await fresh();
    const id = await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'user:h', cc_agents: ['user:c'], speech_act: 'INFORM', scope: 'org', org_id: 'org:ew', payload: { body: 'b' } });
    const rows = await rowsOf(sql, id);
    expect(rows.map(r => `${r.recipient}/${r.channel}/${r.role}`)).toEqual(['user:c/email/cc', 'user:h/email/to', 'user:h/slack/to']);
    expect(new Set(rows.map(r => r.idem_key)).size).toBe(3);
    expect(rows.every(r => r.state === 'pending')).toBe(true);
  });

  test('if the message row fails no outbox row remains either (same transaction)', async () => {
    const sql = await fresh();
    const invite = { meeting_invite: { meeting_id: 'mtg-1', generation: 1 } };
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'user:h', speech_act: 'REQUEST', scope: 'org', org_id: 'org:ew', payload: invite });
    await expect(sendMessage(sql, { from_agent: 'agent:a', to_agent: 'user:h', speech_act: 'REQUEST', scope: 'org', org_id: 'org:ew', payload: invite })).rejects.toThrow();
    const [n] = await sql<Array<{ n: string }>>`SELECT COUNT(*)::text AS n FROM message_outbox`;
    expect(Number(n!.n)).toBe(2);
  });

  test('a message created outside the server (direct MCP, sweep) is also sent by the server sender — skipped when there is no channel', async () => {
    const sql = await fresh();
    await setAgentEmail(sql, 'user:h', 'h@example.com', now());
    const sent: Array<{ to: string; idempotency_key?: string }> = [];
    const id = await sendMessage(sql, { from_agent: 'agent:resident', to_agent: 'user:h', speech_act: 'INFORM', scope: 'org', org_id: 'org:ew', payload: { body: '직결 모드에서 보냄' } });
    const { publicKey } = await generateTestKeyPair();
    const port = 25000 + Math.floor(Math.random() * 2000);
    const prevPoll = process.env['SEDEON_OUTBOX_POLL_MS'];
    process.env['SEDEON_OUTBOX_POLL_MS'] = '100';
    const handle = await startServer({ sql, publicKey, port, kek: null, emailTransport: async (m) => { sent.push(m); return true; } });
    try {
      await waitFor(async () => (await rowsOf(sql, id)).every(r => r.state === 'sent' || r.state === 'skipped'), { label: 'the outbox rows finish' });
      const rows = await rowsOf(sql, id);
      expect(rows.find(r => r.channel === 'email')!.state).toBe('sent');
      expect(rows.find(r => r.channel === 'slack')!.state).toBe('skipped');
      expect(sent.map(m => m.to)).toEqual(['h@example.com']);
      expect(sent[0]!.idempotency_key).toBe(`${id}:user:h:email`);
    } finally {
      await handle.stop();
      if (prevPoll === undefined) delete process.env['SEDEON_OUTBOX_POLL_MS']; else process.env['SEDEON_OUTBOX_POLL_MS'] = prevPoll;
    }
  });

  test('on failure it backs off and retries — when the limit is used up it stays failed, and the message is unchanged', async () => {
    const sql = await fresh();
    const id = await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'user:h', speech_act: 'INFORM', scope: 'org', org_id: 'org:ew' });
    let t = now();
    const failEmail = async (row: OutboxRow) => { if (row.channel === 'email') throw new Error('smtp down'); return 'skipped' as const; };
    for (let i = 0; i < OUTBOX_MAX_ATTEMPTS; i++) {
      await drainOutbox(sql, failEmail, { t });
      t += 60 * 60_000;
    }
    const email = (await rowsOf(sql, id)).find(r => r.channel === 'email')!;
    expect(email.state).toBe('failed');
    expect(email.attempts).toBe(OUTBOX_MAX_ATTEMPTS);
    expect(email.last_error).toContain('smtp down');
    expect((await sql`SELECT 1 FROM messages WHERE id = ${id}`).length).toBe(1);
  });

  test('even when two senders drain at once each row is sent only once', async () => {
    const sql = await fresh();
    for (let i = 0; i < 5; i++) await sendMessage(sql, { from_agent: 'agent:a', to_agent: `user:${i}`, speech_act: 'INFORM', scope: 'org', org_id: 'org:ew' });
    const seen: string[] = [];
    const deliver = async (row: OutboxRow) => { seen.push(row.idem_key); await Bun.sleep(5); return 'sent' as const; };
    await Promise.all([drainOutbox(sql, deliver, { limit: 50 }), drainOutbox(sql, deliver, { limit: 50 })]);
    expect(seen.length).toBe(10);
    expect(new Set(seen).size).toBe(10);
  });

  test('the outbox row is written in the same transaction as the message row (structure — a contract kept without failure injection)', () => {
    const m = read('src/messages.ts');
    const begin = m.indexOf('await sql.begin(async (tx) => {');
    const insertMsg = m.indexOf('INSERT INTO messages', begin);
    const outbox = m.indexOf('await insertOutboxRows(tx,', begin);
    const close = m.indexOf('\n  });', outbox);
    expect(begin).toBeGreaterThan(0);
    expect(insertMsg).toBeGreaterThan(begin);
    expect(outbox).toBeGreaterThan(insertMsg);
    expect(close).toBeGreaterThan(outbox);
    expect(m.split('INSERT INTO messages').length - 1).toBe(1);
  });

  test('if a sender claims and dies, another sender reclaims after the lease', async () => {
    const sql = await fresh();
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'user:h', speech_act: 'INFORM', scope: 'org', org_id: 'org:ew' });
    const t = now();
    expect((await claimDueOutbox(sql, { lease_ms: 1_000, t })).length).toBe(2);
    expect((await claimDueOutbox(sql, { t: t + 500 })).length).toBe(0);
    expect((await claimDueOutbox(sql, { t: t + 1_500 })).length).toBe(2);
  });
});
