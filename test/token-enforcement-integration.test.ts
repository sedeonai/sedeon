import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  generateTestKeyPair, issueToken, revokeWithAudit, clearRevokedForTest,
} from '../src/auth.ts';
import { sendMessage, inbox, ackMessage } from '../src/messages.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });

describe('integration scenarios + enforcement env', () => {
  let originalEnv: string | undefined;
  beforeEach(() => {
    clearRevokedForTest();
    originalEnv = process.env['SEDEON_REQUIRE_TOKEN'];
  });
  const restore = () => {
    if (originalEnv === undefined) delete process.env['SEDEON_REQUIRE_TOKEN'];
    else process.env['SEDEON_REQUIRE_TOKEN'] = originalEnv;
  };

  test('end-to-end issue → send (with token) → inbox → ack — audit order', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const scope = `j4-1:org:${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['messages:send'], privateKey,
    });
    const msgId = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'INFORM', subject: 'j4-1',
      capability_token: t.token, verify_public_key: publicKey,
      scope,
    });
    const open = await inbox(sql, { agent_id: 'agent:erin', scope });
    const mine = open.find(m => m.id === msgId);
    expect(mine).toBeDefined();
    await ackMessage(sql, { message_id: msgId, actor: 'agent:erin' });

    const tokenAudits = await queryAudit(sql, { target_id: t.jti });
    expect(tokenAudits.length).toBe(1);
    expect(tokenAudits[0]!.op).toBe('TOKEN_ISSUED');

    const msgAudits = await queryAudit(sql, { target_id: msgId });
    expect(msgAudits.length).toBe(2);
    expect(msgAudits[0]!.op).toBe('WRITE');
    expect(msgAudits[0]!.actor).toBe('agent:pat');
    expect(msgAudits[1]!.op).toBe('READ');
    expect(msgAudits[1]!.actor).toBe('agent:erin');
  });

  test('enforcement off → on: the same call starts throwing after the env change', async () => {
    const sql = await openTestDb();
    const scope = `j4-2:org:${Math.random().toString(36).slice(2, 10)}`;

    delete process.env['SEDEON_REQUIRE_TOKEN'];
    const ok = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK', scope,
    });
    expect(ok).toMatch(/^[0-9A-Z]+$/);

    process.env['SEDEON_REQUIRE_TOKEN'] = 'messages';
    await expect(sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK', scope,
    })).rejects.toThrow(/SEDEON_REQUIRE_TOKEN enforces token/);

    process.env['SEDEON_REQUIRE_TOKEN'] = 'all';
    await expect(sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK', scope,
    })).rejects.toThrow(/SEDEON_REQUIRE_TOKEN enforces token/);

    restore();
  });

  test('revoke flow — send succeeds → revoke → send with the same token → revoked', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const scope = `j4-3:org:${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['messages:send'], privateKey,
    });
    await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'INFORM',
      capability_token: t.token, verify_public_key: publicKey,
      scope,
    });
    await revokeWithAudit(sql, t.jti, 'agent:pat');
    await expect(sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'INFORM',
      capability_token: t.token, verify_public_key: publicKey,
      scope,
    })).rejects.toThrow(/revoked/);

    const all = await queryAudit(sql, { target_id: t.jti });
    const ops = all.map(r => r.op);
    expect(ops).toContain('TOKEN_ISSUED');
    expect(ops).toContain('TOKEN_REVOKED');
    expect(ops).toContain('TOKEN_VERIFY_FAILED');
  });

  test('caps narrowing — send with a memory:read token → missing_capability', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const scope = `j4-4:org:${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: 'agent:pat', caps: ['memory:read'],
      privateKey,
    });
    await expect(sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin',
      speech_act: 'ASK',
      capability_token: t.token, verify_public_key: publicKey,
      scope,
    })).rejects.toThrow(/missing_capability/);
  });
});
