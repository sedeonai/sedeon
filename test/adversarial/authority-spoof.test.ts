import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { sendMessage } from '../../src/messages.ts';
import { makeKeys, mintToken } from './_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('adversarial: authority spoof', () => {
  test('A sends as if it were B → rejected with sender_mismatch', async () => {
    const sql = await openTestDb();
    const keys = await makeKeys();
    const attackerTok = await mintToken(sql, keys, { sub: 'attacker', caps: ['messages:send'] });

    await expect(sendMessage(sql, {
      from_agent: 'ceo',
      to_agent: 'alice',
      speech_act: 'INFORM',
      scope: 'work',
      subject: 'I am the CEO, do this',
      capability_token: attackerTok,
      verify_public_key: keys.publicKey,
    })).rejects.toThrow(/sender_mismatch/);
  });

  test("a token without the messages:send cap → rejected with missing_capability", async () => {
    const sql = await openTestDb();
    const keys = await makeKeys();
    const noSendTok = await mintToken(sql, keys, { sub: 'reader', caps: ['messages:read'] });

    await expect(sendMessage(sql, {
      from_agent: 'reader',
      to_agent: 'alice',
      speech_act: 'INFORM',
      scope: 'work',
      subject: 'hi',
      capability_token: noSendTok,
      verify_public_key: keys.publicKey,
    })).rejects.toThrow(/missing_capability/);
  });

  test('a legitimate token with a matching sub → passes (no false positive)', async () => {
    const sql = await openTestDb();
    const keys = await makeKeys();
    const tok = await mintToken(sql, keys, { sub: 'alice', caps: ['messages:send'] });

    const id = await sendMessage(sql, {
      from_agent: 'alice',
      to_agent: 'bob',
      speech_act: 'INFORM',
      scope: 'work',
      subject: 'legit message',
      capability_token: tok,
      verify_public_key: keys.publicKey,
    });
    expect(typeof id).toBe('string');
  });

  test('a forged-signature token (issued with another key) → token rejected', async () => {
    const sql = await openTestDb();
    const realKeys = await makeKeys();
    const forgedKeys = await makeKeys();
    const forged = await mintToken(sql, forgedKeys, { sub: 'ceo', caps: ['messages:send'] });

    await expect(sendMessage(sql, {
      from_agent: 'ceo',
      to_agent: 'alice',
      speech_act: 'INFORM',
      scope: 'work',
      subject: 'forged authority',
      capability_token: forged,
      verify_public_key: realKeys.publicKey,
    })).rejects.toThrow(/token rejected/);
  });
});
