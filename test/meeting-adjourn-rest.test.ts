import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer, clearConnectionsForTest } from '../src/server.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { injectBudget, getBalance, getObjectiveCost } from '../src/budget.ts';
import { createMeeting, getMeeting } from '../src/meetings.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

function randomPort(): number { return 19000 + Math.floor(Math.random() * 1000); }

async function ownedObj(sql: never, org: string, ref: string): Promise<{ obj: string; node: string }> {
  await seedOrg(sql, org, ['a']);
  const node = await createOrgNode(sql, { trust_domain_id: org, label: 'Team' });
  await injectBudget(sql, node, 'human_minutes', 10_000_000);
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return { obj, node };
}

describe('meeting adjourn REST surface', () => {
  test('POST /adjourn {resources} → coordination cost charged, excluded from ROI', async () => {
    clearRevokedForTest(); clearConnectionsForTest();
    const sql = await openTestDb();
    const ORG = 'org:adj-rest';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'sync', kind: 'decision', convener: 'a',
      primary_objective_id: obj, execution_purpose: 'OBJECTIVE',
    });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'agent:a', caps: ['meeting:convene'], org: ORG, privateKey });
      const res = await fetch(`http://localhost:${port}/api/meetings/${mid}/adjourn`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resources: [{ currency: 'human_minutes', amount: 45 }], contributor: 'a' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });

      expect(await getObjectiveCost(sql, obj)).toEqual({});
      expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(45);
      expect((await getMeeting(sql, mid))?.state).toBe('adjourned');
    } finally { await handle.stop(); }
  });

  test('alias currency (llm_tokens) → normalized and charged', async () => {
    clearRevokedForTest(); clearConnectionsForTest();
    const sql = await openTestDb();
    const ORG = 'org:adj-alias';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 10_000_000);
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'sync', kind: 'decision', convener: 'a',
      primary_objective_id: obj, execution_purpose: 'OBJECTIVE',
    });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'agent:a', caps: ['meeting:convene'], org: ORG, privateKey });
      const res = await fetch(`http://localhost:${port}/api/meetings/${mid}/adjourn`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resources: [{ currency: 'llm_tokens', amount: 200 }] }),
      });
      expect(res.status).toBe(200);
      expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(200);
    } finally { await handle.stop(); }
  });

  test('bad currency → 400 + guidance, meeting stays in_session (can be reported again)', async () => {
    clearRevokedForTest(); clearConnectionsForTest();
    const sql = await openTestDb();
    const ORG = 'org:adj-bad';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'sync', kind: 'decision', convener: 'a',
      primary_objective_id: obj, execution_purpose: 'OBJECTIVE',
    });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'agent:a', caps: ['meeting:convene'], org: ORG, privateKey });
      const bad = await fetch(`http://localhost:${port}/api/meetings/${mid}/adjourn`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resources: [{ currency: 'human_hours', amount: 1 }] }),
      });
      expect(bad.status).toBe(400);
      const err = (await bad.json()) as { error: string };
      expect(err.error).toMatch(/human_hours/);

      // The meeting is still in_session, so nothing is charged — the chair can correct and report again.
      expect((await getMeeting(sql, mid))?.state).toBe('in_session');
      expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(0);

      const good = await fetch(`http://localhost:${port}/api/meetings/${mid}/adjourn`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resources: [{ currency: 'human_minutes', amount: 60 }] }),
      });
      expect(good.status).toBe(200);
      expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(60);
      expect((await getMeeting(sql, mid))?.state).toBe('adjourned');
    } finally { await handle.stop(); }
  });

  test('adjourn without resources → nothing charged (backward compatible)', async () => {
    clearRevokedForTest(); clearConnectionsForTest();
    const sql = await openTestDb();
    const ORG = 'org:adj-none';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 't', kind: 'decision', convener: 'a', primary_objective_id: obj,
    });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'agent:a', caps: ['meeting:convene'], org: ORG, privateKey });
      const res = await fetch(`http://localhost:${port}/api/meetings/${mid}/adjourn`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${t.token}` },
      });
      expect(res.status).toBe(200);
      expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(0);
      expect((await getMeeting(sql, mid))?.state).toBe('adjourned');
    } finally { await handle.stop(); }
  });
});
