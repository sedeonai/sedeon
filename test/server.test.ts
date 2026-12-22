import { wsProtocols } from './_ws.ts';
import { waitFor } from './_wait.ts';
import { test, expect, describe, afterAll, beforeAll, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, now, ulid, contentHash } from '../src/db.ts';
import {
  generateTestKeyPair, issueToken, clearRevokedForTest,
} from '../src/auth.ts';
import { queryAudit, grantBeliefRead } from '../src/perms.ts';
import { startServer, connections, clearConnectionsForTest, getConnectionCount } from '../src/server.ts';
import { randomBytes } from 'node:crypto';

afterAll(async () => { await closeTestDb(); });

function randomPort(): number {
  return 18000 + Math.floor(Math.random() * 1000);
}

async function waitWsOpen(ws: WebSocket, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('ws open timeout')), timeoutMs);
    ws.onopen = () => { clearTimeout(to); resolve(); };
    ws.onerror = (e) => { clearTimeout(to); reject(new Error(`ws error: ${String(e)}`)); };
  });
}

describe('Phase K-1 — WebSocket server', () => {
  beforeEach(() => { clearRevokedForTest(); clearConnectionsForTest(); });

  test('valid token → WS upgrade succeeds, connection registered', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, {
        sub: 'agent:pat', caps: ['messages:send'], privateKey,
      });
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t.token));
      await waitWsOpen(ws);
      await waitFor(() => getConnectionCount() === 1, { label: 'ws connection registered' });
      expect(getConnectionCount()).toBe(1);
      const conns = connections.get('agent:pat');
      expect(conns?.size).toBe(1);
      ws.close();
      await waitFor(() => getConnectionCount() === 0, { label: 'ws connection released' });
      expect(getConnectionCount()).toBe(0);
    } finally {
      await handle.stop();
    }
  });

  test('upgrade without a token → 401', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const res = await fetch(`http://localhost:${port}/ws`, {
        headers: { 'Upgrade': 'websocket', 'Connection': 'Upgrade' },
      });
      expect(res.status).toBe(401);
      const body = await res.text();
      expect(body).toMatch(/token required/);
    } finally {
      await handle.stop();
    }
  });

  test('K1-3: invalid token → 401 + audit TOKEN_VERIFY_FAILED', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const before = now();
      const res = await fetch(`http://localhost:${port}/ws`, {
        headers: { 'Upgrade': 'websocket', 'Connection': 'Upgrade', 'Authorization': 'Bearer not.a.jwt' },
      });
      expect(res.status).toBe(401);
      const audits = await queryAudit(sql, {
        op: 'TOKEN_VERIFY_FAILED',
        since: before, limit: 50,
      });
      expect(audits.length).toBeGreaterThanOrEqual(1);
    } finally {
      await handle.stop();
    }
  });

  async function wsRequest(ws: WebSocket, msg: object, timeoutMs = 2000): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    return new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('ws request timeout')), timeoutMs);
      const onMsg = (e: MessageEvent) => {
        try {
          const data = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
          if (data?.type === 'response') {
            clearTimeout(to);
            ws.removeEventListener('message', onMsg);
            resolve(data);
          }
        } catch { /* ignore non-JSON */ }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify(msg));
    });
  }

  test('send via WS → DB INSERT + ok response', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, {
        sub: 'agent:pat', caps: ['messages:send'], privateKey,
      });
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t.token));
      await waitWsOpen(ws);
      const scope = `k4-1:org:${Math.random().toString(36).slice(2, 10)}`;
      const resp = await wsRequest(ws, {
        type: 'send', req_id: 'r1',
        payload: { to_agent: 'agent:erin', speech_act: 'ASK', scope, subject: 'k4-1' },
      });
      expect(resp.ok).toBe(true);
      expect((resp.data as { id: string }).id).toMatch(/^[0-9A-Z]+$/);
      ws.close();
      await waitFor(() => getConnectionCount() === 0, { label: 'ws cleanup' });
    } finally {
      await handle.stop();
    }
  });

  test('inbox via WS → response carries a messages array', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const { sendMessage } = await import('../src/messages.ts');
      const scope = `k4-2:org:${Math.random().toString(36).slice(2, 10)}`;
      await sendMessage(sql, {
        from_agent: 'agent:pat', to_agent: 'agent:erin',
        speech_act: 'INFORM', scope,
      });
      const t = await issueToken(sql, {
        sub: 'agent:erin', caps: ['messages:read'], privateKey,
      });
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t.token));
      await waitWsOpen(ws);
      const resp = await wsRequest(ws, {
        type: 'inbox', req_id: 'i1', payload: { scope },
      });
      expect(resp.ok).toBe(true);
      const rows = resp.data as Array<{ scope: string }>;
      expect(rows.length).toBe(1);
      expect(rows[0]!.scope).toBe(scope);
      ws.close();
      await waitFor(() => getConnectionCount() === 0, { label: 'ws cleanup' });
    } finally {
      await handle.stop();
    }
  });

  test('impersonation attempt — payload.from_agent set to another agent → the connection\'s claims.sub is used', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, {
        sub: 'agent:pat', caps: ['messages:send'], privateKey,
      });
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t.token));
      await waitWsOpen(ws);
      const scope = `k4-3:org:${Math.random().toString(36).slice(2, 10)}`;
      // even with from_agent='agent:alice' in the payload → the server ignores it and uses ws.data.agent_id='agent:pat'
      const resp = await wsRequest(ws, {
        type: 'send', req_id: 'r2',
        payload: {
          to_agent: 'agent:erin', speech_act: 'INFORM', scope, subject: 'k4-3',
          from_agent: 'agent:alice',
        },
      });
      expect(resp.ok).toBe(true);
      const msgId = (resp.data as { id: string }).id;
      const row = await sql<Array<{ from_agent: string }>>`
        SELECT from_agent FROM messages WHERE id = ${msgId}
      `;
      expect(row[0]!.from_agent).toBe('agent:pat');
      ws.close();
      await waitFor(() => getConnectionCount() === 0, { label: 'ws cleanup' });
    } finally {
      await handle.stop();
    }
  });

  test('WS_CONNECT / WS_DISCONNECT are written to audit_log', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, {
        sub: 'agent:erin', caps: ['memory:read'], privateKey,
      });
      const before = now();
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t.token));
      await waitWsOpen(ws);
      await waitFor(async () => (await queryAudit(sql, { op: 'WS_CONNECT', actor: 'agent:erin', since: before })).length >= 1,
        { label: 'WS_CONNECT audit record' });
      ws.close();
      await waitFor(async () => (await queryAudit(sql, { op: 'WS_DISCONNECT', actor: 'agent:erin', since: before })).length >= 1,
        { label: 'WS_DISCONNECT audit record' });

      const connectAudits = await queryAudit(sql, {
        op: 'WS_CONNECT', actor: 'agent:erin', since: before,
      });
      expect(connectAudits.length).toBeGreaterThanOrEqual(1);
      const disconnectAudits = await queryAudit(sql, {
        op: 'WS_DISCONNECT', actor: 'agent:erin', since: before,
      });
      expect(disconnectAudits.length).toBeGreaterThanOrEqual(1);
    } finally {
      await handle.stop();
    }
  });
});

describe('GET /api/me — whoami', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('valid token → own sub + caps (claims as they are)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, {
        sub: 'agent:pat', caps: ['messages:read', 'messages:send'], privateKey,
      });
      const res = await fetch(`http://localhost:${port}/api/me`, {
        headers: { Authorization: `Bearer ${t.token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { sub: string; caps: string[] };
      expect(body.sub).toBe('agent:pat');
      expect(body.caps).toEqual(['messages:read', 'messages:send']);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('without a token → 401', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const res = await fetch(`http://localhost:${port}/api/me`);
      expect(res.status).toBe(401);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

describe('GET /api/org/context', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('ORGCTX-1: messaging holder reads workspace mission + OKR', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const { setOrgMemory } = await import('../src/org.ts');
      await setOrgMemory(sql, { user_id: 'ctx-ws', kind: 'mission', content: 'Our mission X.' });
      await setOrgMemory(sql, { user_id: 'ctx-ws', kind: 'okr', content: 'O1 ...', quarter: '2026-q2' });
      const t = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:read'], privateKey, org: 'ctx-ws' });
      const res = await fetch(`http://localhost:${port}/api/org/context`, {
        headers: { Authorization: `Bearer ${t.token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { mission: { content: string } | null; okr: { quarter: string | null } | null; preamble: string };
      expect(body.mission?.content).toBe('Our mission X.');
      expect(body.okr?.quarter).toBe('2026-q2');
      expect(body.preamble).toContain('Company Mission');
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

// PUT /api/org/{mission,okr} — governance caps, NOT admin:* (separation).
describe('PUT /api/org/* — governance authority', () => {
  beforeEach(() => { clearRevokedForTest(); });

  async function putMission(port: number, token: string, content = 'New mission.') {
    return fetch(`http://localhost:${port}/api/org/mission`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
  }

  test('GOV-1: mission:write holder can set mission', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'agent:ceo', caps: ['mission:write'], privateKey, org: 'gov-ws' });
      const res = await putMission(port, t.token);
      expect(res.status).toBe(200);
      const got = await getActiveOrgMemoriesViaSql(sql, 'gov-ws');
      expect(got).toBe('New mission.');
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('GOV-2: admin:* alone CANNOT set mission (admin ≠ governance)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'agent:devops', caps: ['admin:*'], privateKey });
      const res = await putMission(port, t.token);
      expect(res.status).toBe(403);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('GOV-3: okr:write required for OKR; mission:write holder is rejected', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'agent:ceo', caps: ['mission:write'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/org/okr`, {
        method: 'PUT', headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'O1', quarter: '2026-q2' }),
      });
      expect(res.status).toBe(403);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

async function getActiveOrgMemoriesViaSql(sql: Awaited<ReturnType<typeof openTestDb>>, ws: string): Promise<string | undefined> {
  const { getActiveOrgMemories } = await import('../src/org.ts');
  const mems = await getActiveOrgMemories(sql, ws);
  return mems.find(m => m.kind === 'mission')?.content;
}

describe('mailbox CC', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('CC-1: cc recipient sees the message in their inbox + can read it', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const sender = await issueToken(sql, { sub: 'agent:ceo', caps: ['messages:send'], privateKey });
      const send = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${sender.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:alice', cc_agents: ['agent:sam'], speech_act: 'INFORM', scope: 'work', subject: 'fyi' }),
      });
      const { id } = await send.json() as { id: string };

      const samTok = await issueToken(sql, { sub: 'agent:sam', caps: ['messages:read'], privateKey });
      const inbox = await fetch(`http://localhost:${port}/api/inbox/agent:sam`, { headers: { Authorization: `Bearer ${samTok.token}` } });
      const rows = (await inbox.json() as { rows: Array<{ id: string; cc_agents: string[] }> }).rows;
      const found = rows.find(r => r.id === id);
      expect(found).toBeTruthy();
      expect(found!.cc_agents).toContain('agent:sam');

      const detail = await fetch(`http://localhost:${port}/api/messages/${id}`, { headers: { Authorization: `Bearer ${samTok.token}` } });
      expect(detail.status).toBe(200);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('CC-2: non-recipient (not to/from/cc) is forbidden from the detail', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const sender = await issueToken(sql, { sub: 'agent:ceo', caps: ['messages:send'], privateKey });
      const send = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${sender.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:alice', cc_agents: ['agent:sam'], speech_act: 'INFORM', scope: 'work', subject: 'cc' }),   // an empty message is rejected — this test looks at CC read access
      });
      const { id } = await send.json() as { id: string };
      const erinTok = await issueToken(sql, { sub: 'agent:erin', caps: ['messages:read'], privateKey });
      const detail = await fetch(`http://localhost:${port}/api/messages/${id}`, { headers: { Authorization: `Bearer ${erinTok.token}` } });
      expect(detail.status).toBe(403);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

describe('DECIDE → canon auto-trigger', () => {
  beforeEach(() => { clearRevokedForTest(); });

  async function seedBelief(sql: Awaited<ReturnType<typeof openTestDb>>, text: string): Promise<string> {
    const id = ulid(); const t = now();
    await sql`
      INSERT INTO memories (id, user_id, agent_id, type, tmt_level, kind, holder, topic_summary,
        content_hash, source_event_ids, created_at, valid_at, last_accessed)
      VALUES (${id}, ${'dc-ws'}, 'agent:pat', 'semantic', 'persona', 'belief', 'agent:pat', ${text},
        ${contentHash(text)}, ${sql.json([] as never)}, ${t}, ${t}, ${t})`;
    return id;
  }

  async function isCanon(sql: Awaited<ReturnType<typeof openTestDb>>, id: string): Promise<boolean> {
    const r = await sql<Array<{ c: string | null }>>`SELECT meta_json->>'canon' AS c FROM memories WHERE id = ${id}`;
    return r[0]?.c === 'true';
  }

  // A DECIDE that references a belief does not make it canon — one resident having decided is not the same as the organization taking it as a premise.
  test('DECIDE + belief_ids does **not** make canon (only the exposure is recorded)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const bid = await seedBelief(sql, 'Refund policy: 30 days.');
      const t = await issueToken(sql, { sub: 'agent:ceo', caps: ['messages:send', 'canon:promote'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:erin', speech_act: 'DECIDE', scope: 'work', subject: 'adopt', belief_ids: [bid] }),
      });
      expect(res.status).toBe(200);
      expect(await isCanon(sql, bid)).toBe(false);
      // The exposure remains: this axis must stay alive so the promotion screen does not claim "canon nobody used".
      const [exp] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM canon_exposure_events WHERE canon_id = ${bid} AND event = 'USED_BY_DECISION'`;
      expect(Number(exp!.n)).toBeGreaterThan(0);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('DEC-2: DECIDE without canon:promote → message sent but belief NOT canon', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const bid = await seedBelief(sql, 'Some belief.');
      const t = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:send'], privateKey });  // no canon:promote
      const res = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:erin', speech_act: 'DECIDE', scope: 'work', belief_ids: [bid] }),
      });
      expect(res.status).toBe(200);
      expect(await isCanon(sql, bid)).toBe(false);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

describe('org context push (Phase R step 4)', () => {
  beforeEach(() => { clearRevokedForTest(); clearConnectionsForTest(); });

  test('PUSH-1: PUT /api/org/mission → connected agent receives org_context_updated', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const wsTok = await issueToken(sql, { sub: 'agent:worker', caps: ['messages:read'], privateKey });
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(wsTok.token));
      await waitWsOpen(ws);
      const got = new Promise<{ type: string; kind: string }>((resolve) => {
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data)) as { type: string; kind?: string };
          if (m.type === 'org_context_updated') resolve(m as { type: string; kind: string });
        };
      });
      await waitFor(() => getConnectionCount() >= 1, { label: 'ws connection registered (before subscribing)' });

      const ceo = await issueToken(sql, { sub: 'agent:ceo', caps: ['mission:write'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/org/mission`, {
        method: 'PUT', headers: { Authorization: `Bearer ${ceo.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'M' }),
      });
      expect(res.status).toBe(200);

      const evt = await Promise.race([
        got,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no push within 2s')), 2000)),
      ]);
      expect(evt.kind).toBe('mission');
      ws.close();
      await waitFor(() => getConnectionCount() === 0, { label: 'ws cleanup' });
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

describe('GET /api/agents/directory', () => {
  beforeEach(() => { clearRevokedForTest(); });

  // The directory comes from org_members membership, not message history — a colleague who has not spoken yet must show too.
  test('DIR-1: the directory gives declared members with their role — membership, not message history, is the basis', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const ORG = `org:dir-${port}`;
      const { addOrgMember } = await import('../src/perms.ts');
      const { registerAgent } = await import('../src/principals.ts');
      for (const [id, name, role] of [['agent:pat', 'Pat', 'Builder'], ['agent:erin', 'Erin', 'Authority']]) {
        await registerAgent(sql, { agent_id: id!, display_name: name!, kind: 'service', org_id: ORG, created_by: 'user:f' });
        await addOrgMember(sql, ORG, id!, 'user:f', Date.now(), { directory_role: role! });
      }
      // a colleague who has never spoken must show, and a system id that has membership but no registry entry must not.
      await addOrgMember(sql, ORG, 'agent:okr', 'system', Date.now());

      const t = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:send'], org: ORG, privateKey });
      const res = await fetch(`http://localhost:${port}/api/agents/directory`, {
        headers: { Authorization: `Bearer ${t.token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { members: Array<{ agent_id: string; display_name: string | null; directory_role: string | null }>; agents: string[] };
      expect(body.members.map(m => m.agent_id).sort()).toEqual(['agent:erin', 'agent:pat']);
      expect(body.members[0]!.agent_id).toBe('agent:pat');
      expect(body.members.find(m => m.agent_id === 'agent:erin')!.directory_role).toBe('Authority');
      expect(body.agents).toContain('agent:erin');
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('without the messaging capability → 403', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const t = await issueToken(sql, { sub: 'ext:partner', caps: ['memory:read'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/agents/directory`, {
        headers: { Authorization: `Bearer ${t.token}` },
      });
      expect(res.status).toBe(403);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

describe('GET /api/messages/:id — detail', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('a participant can read the full message (payload included)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const { sendMessage } = await import('../src/messages.ts');
      const id = await sendMessage(sql, {
        from_agent: 'agent:erin', to_agent: 'agent:pat', speech_act: 'ASK',
        subject: 'feasibility?', payload: { body: 'can we ship by Q3?' }, scope: `msg-test-${port}`,
      });
      const t = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:read'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/messages/${id}`, {
        headers: { Authorization: `Bearer ${t.token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { subject: string; payload: { body: string } };
      expect(body.subject).toBe('feasibility?');
      expect(body.payload.body).toBe('can we ship by Q3?');
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('a non-participant gets 403 (reading others\' messages is blocked)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const { sendMessage } = await import('../src/messages.ts');
      const id = await sendMessage(sql, {
        from_agent: 'agent:erin', to_agent: 'agent:alice', speech_act: 'INFORM', scope: `msg-test-${port}`,
      });
      const t = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:read'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/messages/${id}`, {
        headers: { Authorization: `Bearer ${t.token}` },
      });
      expect(res.status).toBe(403);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

// Turn open mode on explicitly — authentication defaults to on, so with nothing set the server is closed. This block tests org logic, not authentication.
describe('authentication default', () => {
  test('requiring a token is **on by default** — turning it off must be explicit', async () => {
    const src = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    const line = src.split('\n').find((l) => l.includes('const requireToken ='));
    expect(line).toBeDefined();
    // `=== 'on'` would mean it went back to off by default.
    expect(/!==\s*'off'/.test(line!)).toBe(true);
    expect(/===\s*'on'/.test(line!)).toBe(false);
  });

  test('a server with nothing configured **refuses** a request without a token', async () => {
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    const sql = await openTestDb();
    const port = randomPort();
    const handle = await startServer({ sql, port });
    try {
      const r = await fetch(`http://localhost:${port}/api/orgs`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'org:acme' }),
      });
      expect(r.status).toBe(401);
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  });
});

describe('Phase S — org endpoints', () => {
  beforeEach(async () => { clearRevokedForTest(); await openTestDb(); });
  beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off'; });
  afterAll(() => { delete process.env['SEDEON_API_REQUIRE_TOKEN']; });

  function payloadOrg(jwt: string): string | undefined {
    const p = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64').toString('utf8'));
    return typeof p.org === 'string' ? p.org : undefined;
  }

  test('ORG-1: create + list orgs with member counts', async () => {
    const sql = await openTestDb();
    const port = randomPort();
    const handle = await startServer({ sql, port });
    try {
      const base = `http://localhost:${port}`;
      const create = await fetch(`${base}/api/orgs`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'org:acme', name: 'Acme Inc' }),
      });
      expect(create.status).toBe(200);

      await fetch(`${base}/api/orgs/org:acme/members`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent_id: 'agent:pat' }),
      });

      const list = await fetch(`${base}/api/orgs`);
      const body = await list.json() as { rows: Array<{ id: string; name: string; member_count: number }> };
      const acme = body.rows.find(r => r.id === 'org:acme');
      expect(acme?.name).toBe('Acme Inc');
      expect(acme?.member_count).toBe(1);
    } finally { await handle.stop(); }
  });

  test('ORG-2: add + list + remove members', async () => {
    const sql = await openTestDb();
    const port = randomPort();
    const handle = await startServer({ sql, port });
    try {
      const base = `http://localhost:${port}`;
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'org:beta' }) });
      await fetch(`${base}/api/orgs/org:beta/members`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent_id: 'agent:zed' }) });

      const members = await (await fetch(`${base}/api/orgs/org:beta/members`)).json() as { rows: Array<{ agent_id: string }> };
      expect(members.rows.map(r => r.agent_id)).toEqual(['agent:zed']);

      const del = await fetch(`${base}/api/orgs/org:beta/members/agent:zed`, { method: 'DELETE' });
      expect((await del.json() as { removed: boolean }).removed).toBe(true);
      const after = await (await fetch(`${base}/api/orgs/org:beta/members`)).json() as { rows: unknown[] };
      expect(after.rows.length).toBe(0);
    } finally { await handle.stop(); }
  });

  test('ORG-3: mint org-scoped token for a member → token carries org claim', async () => {
    const sql = await openTestDb();
    const port = randomPort();
    const handle = await startServer({ sql, port });
    try {
      const base = `http://localhost:${port}`;
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'org:acme' }) });
      await fetch(`${base}/api/orgs/org:acme/members`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent_id: 'agent:pat' }) });
      // Issuing to someone else is possible only within the target's capability source — declare the source (resident profile) first.
      await fetch(`${base}/api/service-agents`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent_id: 'agent:pat', execution_profile: { caps: ['memory:read'] } }) });

      const res = await fetch(`${base}/api/tokens`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sub: 'agent:pat', caps: ['memory:read'], ttl_sec: 3600, org: 'org:acme' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { token: string; org: string };
      expect(body.org).toBe('org:acme');
      expect(payloadOrg(body.token)).toBe('org:acme');
    } finally { await handle.stop(); }
  });

  test('ORG-4: mint org-scoped token for a non-member → 409', async () => {
    const sql = await openTestDb();
    const port = randomPort();
    const handle = await startServer({ sql, port });
    try {
      const base = `http://localhost:${port}`;
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'org:acme' }) });
      const res = await fetch(`${base}/api/tokens`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sub: 'agent:outsider', caps: ['memory:read'], ttl_sec: 3600, org: 'org:acme' }),
      });
      expect(res.status).toBe(409);
    } finally { await handle.stop(); }
  });

  test('ORG-9: belief grant authz — holder & belief:share allowed, others 403', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const base = `http://localhost:${port}`;
      const ts = now();
      const bid = ulid(ts);
      await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, content_hash, source_event_ids, created_at, valid_at, last_accessed)
                VALUES (${bid}, 'org:acme', 'org:acme', 'agent:pat', 'semantic', 'persona', 'belief', 'agent:pat', 'My belief.', 'h', ${sql.json([])}, ${ts}, ${ts}, ${ts})`;
      const grantBody = JSON.stringify({ belief_memory_id: bid, viewer_agent_id: 'ext:auditor', scope: 'auditor' });

      const stranger = await issueToken(sql, { sub: 'agent:erin', caps: ['memory:read'], org: 'org:acme', privateKey });
      const r1 = await fetch(`${base}/api/grants/belief`, { method: 'POST', headers: { Authorization: `Bearer ${stranger.token}`, 'Content-Type': 'application/json' }, body: grantBody });
      expect(r1.status).toBe(403);

      // The holder's own door goes with the token: one that may not write the holder's memory does not open it.
      const readOnlyHolder = await issueToken(sql, { sub: 'agent:pat', caps: ['memory:read'], org: 'org:acme', privateKey });
      const r2a = await fetch(`${base}/api/grants/belief`, { method: 'POST', headers: { Authorization: `Bearer ${readOnlyHolder.token}`, 'Content-Type': 'application/json' }, body: grantBody });
      expect(r2a.status).toBe(403);

      const holder = await issueToken(sql, { sub: 'agent:pat', caps: ['memory:read', 'memory:write'], org: 'org:acme', privateKey });
      const r2 = await fetch(`${base}/api/grants/belief`, { method: 'POST', headers: { Authorization: `Bearer ${holder.token}`, 'Content-Type': 'application/json' }, body: grantBody });
      expect(r2.status).toBe(200);

      const sharer = await issueToken(sql, { sub: 'agent:ceo', caps: ['belief:share'], org: 'org:acme', privateKey });
      const r3 = await fetch(`${base}/api/grants/belief`, { method: 'POST', headers: { Authorization: `Bearer ${sharer.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ belief_memory_id: bid, viewer_agent_id: 'ext:other' }) });
      expect(r3.status).toBe(200);
    } finally {
      process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off';   // the default in this describe is off — deleting it would make the default on.
      await handle.stop();
    }
  });

  test('ORG-8: GET /api/shared-beliefs returns beliefs shared with the caller (claims.sub)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const base = `http://localhost:${port}`;
      const ts = now();
      const bid = ulid(ts);
      await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, content_hash, source_event_ids, created_at, valid_at, last_accessed)
                VALUES (${bid}, 'org:acme', 'org:acme', 'agent:pat', 'semantic', 'persona', 'belief', 'agent:pat', 'Q4 was $4.2M.', 'h', ${sql.json([])}, ${ts}, ${ts}, ${ts})`;
      await grantBeliefRead(sql, { belief_memory_id: bid, viewer_agent_id: 'ext:auditor', actor: 'agent:pat', scope: 'auditor' });

      const tok = await issueToken(sql, { sub: 'ext:auditor', caps: ['memory:read'], org: 'org:auditfirm', privateKey });
      const res = await fetch(`${base}/api/shared-beliefs`, { headers: { Authorization: `Bearer ${tok.token}` } });
      expect(res.status).toBe(200);
      const body = await res.json() as { rows: Array<{ text: string; source_org_id: string; scope: string }> };
      expect(body.rows.length).toBe(1);
      expect(body.rows[0]!.text).toBe('Q4 was $4.2M.');
      expect(body.rows[0]!.source_org_id).toBe('org:acme');

      const other = await issueToken(sql, { sub: 'ext:nobody', caps: ['memory:read'], org: 'org:auditfirm', privateKey });
      const res2 = await fetch(`${base}/api/shared-beliefs`, { headers: { Authorization: `Bearer ${other.token}` } });
      expect(((await res2.json()) as { rows: unknown[] }).rows.length).toBe(0);
    } finally {
      process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off';
      await handle.stop();
    }
  });

  test('ORG-7: confidential governance hidden from a viewer without clearance', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const base = `http://localhost:${port}`;
      const author = await issueToken(sql, { sub: 'agent:ceo', caps: ['mission:write', 'okr:write'], org: 'org:acme', privateKey });
      const ah = { Authorization: `Bearer ${author.token}`, 'Content-Type': 'application/json' };
      await fetch(`${base}/api/org/mission`, { method: 'PUT', headers: ah, body: JSON.stringify({ content: 'Public mission.' }) });
      await fetch(`${base}/api/org/okr`, { method: 'PUT', headers: ah, body: JSON.stringify({ content: 'Secret target.', confidential: true }) });

      const ext = await issueToken(sql, { sub: 'ext:freelancer', caps: ['memory:read'], org: 'org:acme', privateKey });
      const extCtx = await (await fetch(`${base}/api/org/context`, { headers: { Authorization: `Bearer ${ext.token}` } })).json() as { mission: unknown; okr: unknown; preamble: string };
      expect(extCtx.mission).not.toBeNull();
      expect(extCtx.okr).toBeNull();
      expect(extCtx.preamble).not.toContain('Secret target.');

      const emp = await issueToken(sql, { sub: 'agent:pat', caps: ['memory:read', 'governance:confidential'], org: 'org:acme', privateKey });
      const empCtx = await (await fetch(`${base}/api/org/context`, { headers: { Authorization: `Bearer ${emp.token}` } })).json() as { okr: { content: string } | null; preamble: string };
      expect(empCtx.okr?.content).toBe('Secret target.');
      expect(empCtx.preamble).toContain('Secret target.');
    } finally {
      process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off';
      await handle.stop();
    }
  });

  test('ORG-6: rename org updates display name; 404 for unknown org', async () => {
    const sql = await openTestDb();
    const port = randomPort();
    const handle = await startServer({ sql, port });
    try {
      const base = `http://localhost:${port}`;
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'org:acme', name: 'Acme' }) });

      const ren = await fetch(`${base}/api/orgs/org:acme`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Acme Corporation' }) });
      expect(ren.status).toBe(200);
      const list = await (await fetch(`${base}/api/orgs`)).json() as { rows: Array<{ id: string; name: string }> };
      expect(list.rows.find(r => r.id === 'org:acme')?.name).toBe('Acme Corporation');

      const miss = await fetch(`${base}/api/orgs/org:nope`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'X' }) });
      expect(miss.status).toBe(404);
    } finally { await handle.stop(); }
  });

  test('ORG-5: org-scoped token surfaces org in /api/me + /api/org/context', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const base = `http://localhost:${port}`;
      const t = await issueToken(sql, { sub: 'agent:pat', caps: ['memory:read'], org: 'org:acme', privateKey });
      const h = { Authorization: `Bearer ${t.token}` };

      const me = await (await fetch(`${base}/api/me`, { headers: h })).json() as { sub: string; org: string | null };
      expect(me.sub).toBe('agent:pat');
      expect(me.org).toBe('org:acme');

      const ctx = await (await fetch(`${base}/api/org/context`, { headers: h })).json() as { org: { id: string; name: string } | null };
      expect(ctx.org?.id).toBe('org:acme');
    } finally {
      process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off';
      await handle.stop();
    }
  });
});

describe('Phase S4 — per-org key rotation', () => {
  beforeEach(async () => { clearRevokedForTest(); await openTestDb(); });
  // Turn open mode on explicitly — the axis that requires a token is turned on and restored inside bootServerWithKeys.
  beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off'; });
  afterAll(() => { delete process.env['SEDEON_API_REQUIRE_TOKEN']; });

  // The org key minting path runs only if the server holds a private key (with only a publicKey, mint gives 503) — load both keys through the PEM env.
  async function bootServerWithKeys(sql: Awaited<ReturnType<typeof openTestDb>>, port: number, kek: Buffer) {
    const { privateKey, privatePem, publicPem } = await generateTestKeyPair();
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, port, kek });
    const admin = await issueToken(sql, { sub: 'agent:root', caps: ['admin:*'], privateKey });
    const H = { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' };
    const cleanup = async () => {
      process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off';
      delete process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'];
      delete process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'];
      await handle.stop();
    };
    return { H, cleanup };
  }

  test('KR-1: rotate without KEK → 503', async () => {
    const sql = await openTestDb();
    const port = randomPort();
    // kek: null = start without a KEK — if omitted, SEDEON_KEK from .env.local leaks in and this test silently loses its meaning.
    const handle = await startServer({ sql, port, kek: null });
    try {
      const base = `http://localhost:${port}`;
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'org:acme' }) });
      const rot = await fetch(`${base}/api/orgs/org:acme/keys/rotate`, { method: 'POST' });
      expect(rot.status).toBe(503);
    } finally { await handle.stop(); }
  });

  test('KR-2: rotate → minted org token signed with kid, verifies end-to-end', async () => {
    const sql = await openTestDb();
    const kek = randomBytes(32);
    const port = randomPort();
    const base = `http://localhost:${port}`;
    const { H, cleanup } = await bootServerWithKeys(sql, port, kek);
    try {
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: H, body: JSON.stringify({ id: 'org:acme' }) });
      await fetch(`${base}/api/orgs/org:acme/members`, { method: 'POST', headers: H, body: JSON.stringify({ agent_id: 'agent:pat' }) });
      await fetch(`${base}/api/service-agents`, { method: 'POST', headers: H, body: JSON.stringify({ agent_id: 'agent:pat', execution_profile: { caps: ['admin:read'] } }) });

      const rot = await fetch(`${base}/api/orgs/org:acme/keys/rotate`, { method: 'POST', headers: H });
      expect(rot.status).toBe(200);
      const { kid } = await rot.json() as { kid: string };
      expect(kid).toBeTruthy();

      const mint = await fetch(`${base}/api/tokens`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ sub: 'agent:pat', caps: ['admin:read'], ttl_sec: 3600, org: 'org:acme' }),
      });
      const minted = await mint.json() as { token: string; kid?: string };
      expect(minted.kid).toBe(kid);

      const me = await fetch(`${base}/api/orgs`, { headers: { Authorization: `Bearer ${minted.token}` } });
      expect(me.status).toBe(200);
    } finally { await cleanup(); }
  });

  test('KR-3: re-rotate → old key retiring still verifies (overlap)', async () => {
    const sql = await openTestDb();
    const kek = randomBytes(32);
    const port = randomPort();
    const base = `http://localhost:${port}`;
    const { H, cleanup } = await bootServerWithKeys(sql, port, kek);
    try {
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: H, body: JSON.stringify({ id: 'org:acme' }) });
      await fetch(`${base}/api/orgs/org:acme/members`, { method: 'POST', headers: H, body: JSON.stringify({ agent_id: 'agent:pat' }) });
      await fetch(`${base}/api/service-agents`, { method: 'POST', headers: H, body: JSON.stringify({ agent_id: 'agent:pat', execution_profile: { caps: ['admin:read'] } }) });
      await fetch(`${base}/api/orgs/org:acme/keys/rotate`, { method: 'POST', headers: H });

      const minted = await (await fetch(`${base}/api/tokens`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ sub: 'agent:pat', caps: ['admin:read'], ttl_sec: 3600, org: 'org:acme' }),
      })).json() as { token: string; kid: string };

      const rot2 = await fetch(`${base}/api/orgs/org:acme/keys/rotate`, { method: 'POST', headers: H });
      const { kid: kid2 } = await rot2.json() as { kid: string };
      expect(kid2).not.toBe(minted.kid);

      const ok = await fetch(`${base}/api/orgs`, { headers: { Authorization: `Bearer ${minted.token}` } });
      expect(ok.status).toBe(200);

      const keys = await (await fetch(`${base}/api/orgs/org:acme/keys`, { headers: H })).json() as { rows: Array<{ kid: string; status: string }> };
      const byStatus = Object.fromEntries(keys.rows.map(k => [k.status, k.kid]));
      expect(byStatus['active']).toBe(kid2);
      expect(byStatus['retiring']).toBe(minted.kid);
    } finally { await cleanup(); }
  });

  test('KR-4: JWKS exposes public keys only (no private material)', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const kek = randomBytes(32);
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port, kek });
    try {
      const base = `http://localhost:${port}`;
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'org:acme' }) });
      await fetch(`${base}/api/orgs/org:acme/keys/rotate`, { method: 'POST' });
      const jwks = await fetch(`${base}/api/orgs/org:acme/jwks`);
      expect(jwks.status).toBe(200);
      const raw = await jwks.text();
      expect(raw).not.toContain('private_enc');
      expect(raw).toContain('PUBLIC KEY');
      const body = JSON.parse(raw) as { keys: Array<{ kid: string; status: string }> };
      expect(body.keys.length).toBe(1);
      expect(body.keys[0]!.status).toBe('active');
    } finally { await handle.stop(); }
  });

  test('KR-5: with tokens required (the default) a verifier reads the JWKS without a token — and only that route, only by GET', async () => {
    const sql = await openTestDb();
    const port = randomPort();
    const { H, cleanup } = await bootServerWithKeys(sql, port, randomBytes(32));
    try {
      const base = `http://localhost:${port}`;
      await fetch(`${base}/api/orgs`, { method: 'POST', headers: H, body: JSON.stringify({ id: 'org:acme' }) });
      expect((await fetch(`${base}/api/orgs/org:acme/keys/rotate`, { method: 'POST', headers: H })).status).toBe(200);
      const jwks = await fetch(`${base}/api/orgs/org:acme/jwks`);
      expect(jwks.status).toBe(200);
      const raw = await jwks.text();
      expect(raw).not.toContain('private_enc');
      expect((JSON.parse(raw) as { keys: unknown[] }).keys).toHaveLength(1);
      expect((await fetch(`${base}/api/orgs/org:acme/keys`)).status).toBe(401);
      expect((await fetch(`${base}/api/orgs/org:acme/jwks`, { method: 'POST' })).status).toBe(401);
      expect((await fetch(`${base}/api/orgs/org:acme/jwks/x`)).status).toBe(401);
    } finally { await cleanup(); }
  });
});

describe('Phase T — meetings REST (T-E)', () => {
  beforeEach(async () => { clearRevokedForTest(); await openTestDb(); });

  async function seed(sql: Awaited<ReturnType<typeof openTestDb>>, org: string, agents: string[]) {
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${org}, ${org}, ${now()}) ON CONFLICT DO NOTHING`;
    for (const a of agents) await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${org}, ${a}, ${now()}) ON CONFLICT DO NOTHING`;
  }

  test('MTG-1: convene → turn → get → close (org-scoped token)', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    await seed(sql, 'org:acme', ['agent:alice', 'agent:pat']);
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const base = `http://localhost:${port}`;
      const tok = await issueToken(sql, { sub: 'agent:alice', caps: ['meeting:convene', 'messages:send', 'memory:read'], org: 'org:acme', privateKey });
      const H = { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' };

      const created = await fetch(`${base}/api/meetings`, { method: 'POST', headers: H, body: JSON.stringify({ topic: 'ship date', kind: 'decision', participants: [{ agent_id: 'agent:pat', criticality: 'required' }] }) });
      expect(created.status).toBe(200);
      const { id } = await created.json() as { id: string };
      expect(id).toBeTruthy();

      const turn = await fetch(`${base}/api/meetings/${id}/turns`, { method: 'POST', headers: H, body: JSON.stringify({ text: 'I propose Nov 15' }) });
      expect(turn.status).toBe(200);

      const got = await (await fetch(`${base}/api/meetings/${id}`, { headers: H })).json() as { meeting: { kind: string }; participants: unknown[]; turns: Array<{ body: string }> };
      expect(got.meeting.kind).toBe('decision');
      expect(got.participants.length).toBe(2);
      expect(got.turns[0]!.body).toBe('I propose Nov 15');

      const closed = await fetch(`${base}/api/meetings/${id}/close`, { method: 'POST', headers: H, body: JSON.stringify({ outcome: 'decided', summary: 'decided to keep the current approach' }) });
      expect((await closed.json() as { ok: boolean }).ok).toBe(true);

      const list = await (await fetch(`${base}/api/meetings`, { headers: H })).json() as { rows: Array<{ id: string; state: string }> };
      expect(list.rows.find(r => r.id === id)?.state).toBe('closed');
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('MTG-2: convene without meeting:convene cap → 403', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    await seed(sql, 'org:acme', ['agent:bob']);
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const base = `http://localhost:${port}`;
      const tok = await issueToken(sql, { sub: 'agent:bob', caps: ['memory:read'], org: 'org:acme', privateKey });
      const res = await fetch(`${base}/api/meetings`, { method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: 't', kind: 'sync' }) });
      expect(res.status).toBe(403);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });
});
