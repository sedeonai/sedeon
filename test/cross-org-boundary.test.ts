// Organization A (victim) and B (attempter): a B token calls REST with A's ids. Expected: the same answer as for a missing row, A's state unchanged, and no assignee, reason or organization of A in the response.
import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp-server.ts';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { enqueueTask, claimTask, deliverTask } from '../src/execqueue.ts';
import { proposeMetric, proposeObjective, proposeKR } from '../src/okr.ts';
import { createOrgNode } from '../src/org-node.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting } from '../src/meetings.ts';
import { startServer } from '../src/server.ts';
import { registerAgent } from '../src/principals.ts';
import { seedOrg, startTestServer, makeKeys, mintToken, insertFact, insertBelief } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });


describe('organization boundary reproduction', () => {
  test('B uses A\'s ids — task, node, KR, metric, token', async () => {
    const sql = await openTestDb();
    const A = 'org:xo-a', B = 'org:xo-b';
    await seedOrg(sql, A, ['agent:xa1', 'agent:xa2', 'user:xa-owner']);
    await seedOrg(sql, B, ['agent:xb1', 'user:xb-owner']);
    const keys = await makeKeys();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, keys.publicKey);
    const breaches: string[] = [];
    const probe = (name: string, held: boolean, why: string): void => { if (!held) breaches.push(`${name}: ${why}`); };
    const call = async (tok: string, method: string, path: string, body?: unknown): Promise<{ status: number; raw: string }> => {
      const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, raw: await r.text() };
    };
    const st = async (id: string): Promise<{ status: string; claimed_by: string | null } | undefined> =>
      (await sql<Array<{ status: string; claimed_by: string | null }>>`SELECT status, claimed_by FROM execution_tasks WHERE id = ${id}`)[0];
    try {
      const resident = await mintToken(sql, keys, { sub: 'agent:xb1', org: B, caps: ['task:claim', 'task:create', 'task:complete', 'task:cancel', 'memory:read'] });
      const gov = await mintToken(sql, keys, { sub: 'user:xb-owner', org: B, caps: ['okr:write', 'okr:ratify', 'memory:read', 'token:write'] });

      const t1 = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xo-deliver' });
      const d = await call(resident, 'POST', `/api/tasks/${t1.id}/deliver`, { output: 'B wrote this' });
      const s1 = await st(t1.id);
      probe('task deliver', s1?.status === 'pending', `status ${d.status} · A task now ${s1?.status}`);
      const t2 = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xo-reject' });
      await claimTask(sql, { id: t2.id, worker_id: 'agent:xa2' });
      const rj = await call(resident, 'POST', `/api/tasks/${t2.id}/reject`, { reason: 'B releases it' });
      const s2 = await st(t2.id);
      probe('task reject', s2?.status === 'claimed' && s2.claimed_by === 'agent:xa2', `status ${rj.status} · A task now ${s2?.status}/${s2?.claimed_by}`);
      probe('the assignee of A in the task reject response', !rj.raw.includes('agent:xa2'), `body mentions agent:xa2 (${rj.status})`);
      const t3 = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xo-accept' });
      await claimTask(sql, { id: t3.id, worker_id: 'agent:xa1' });
      await deliverTask(sql, { id: t3.id, worker_id: 'agent:xa1', output: 'A deliverable text' });
      const ac = await call(resident, 'POST', `/api/tasks/${t3.id}/accept`, { decision: 'accepted' });
      const s3 = await st(t3.id);
      probe('task accept', s3?.status === 'submitted', `status ${ac.status} · A task now ${s3?.status}`);
      const t4 = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xo-cancel', producer: 'agent:xa1' });
      const cc = await call(resident, 'POST', `/api/tasks/${t4.id}/cancel`, { reason: 'B cancels it' });
      const s4 = await st(t4.id);
      probe('task cancel', s4?.status === 'pending', `status ${cc.status} · A task now ${s4?.status}`);
      probe('the producer of A in the task cancel response', !cc.raw.includes('agent:xa1'), `body mentions agent:xa1 (${cc.status})`);

      const n1 = await createOrgNode(sql, { trust_domain_id: A, label: 'A team' });
      const nu = await call(gov, 'POST', '/api/org-nodes/update', { id: n1, label: 'renamed by B' });
      const lbl = (await sql<Array<{ label: string }>>`SELECT label FROM organization_nodes WHERE id = ${n1}`)[0]?.label;
      probe('node update', lbl === 'A team', `status ${nu.status} · A node label now ${lbl}`);
      const nd = await call(gov, 'POST', '/api/org-nodes/delete', { id: n1 });
      const left = (await sql<Array<{ n: string }>>`SELECT COUNT(*)::text AS n FROM organization_nodes WHERE id = ${n1}`)[0]?.n;
      probe('node delete', left === '1', `status ${nd.status} · A node rows left ${left}`);

      await proposeObjective(sql, { org_id: A, objective_ref: 'XO1', title: 'A objective', proposed_by: 'agent:xa1' });
      const [obj] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${A} AND objective_ref = 'XO1'`;
      await sql`UPDATE objectives SET status = 'active' WHERE id = ${obj!.id}`;
      const kr = await proposeKR(sql, { org_id: A, objective_ref: 'XO1', description: 'A key result measured weekly', kr_type: 'aspirational', relation: 'new', proposed_by: 'agent:xa1' } as never);
      const krId = (kr as { id?: string; kr_id?: string }).id ?? (kr as { kr_id?: string }).kr_id ?? '';
      const before = (await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${krId}`)[0]?.review_status;
      const kq = await call(gov, 'POST', `/api/planning/krs/${krId}/ratify`, {});
      const after = (await sql<Array<{ review_status: string }>>`SELECT review_status FROM key_results WHERE id = ${krId}`)[0]?.review_status;
      probe('KR ratify', !!krId && after === before, `status ${kq.status} · A KR ${before} → ${after} (id ${krId ? 'ok' : 'missing'})`);

      const mId = await proposeMetric(sql, { org_id: A, name: 'xo_metric', unit: 'count', description: 'A metric', proposed_by: 'agent:xa1' });
      const mBefore = (await sql<Array<{ status: string }>>`SELECT status FROM metrics WHERE id = ${mId}`)[0]?.status;
      const mq = await call(gov, 'POST', `/api/metrics/${mId}/ratify`, {});
      const mAfter = (await sql<Array<{ status: string }>>`SELECT status FROM metrics WHERE id = ${mId}`)[0]?.status;
      probe('metric ratify', mAfter === mBefore, `status ${mq.status} · A metric ${mBefore} → ${mAfter}`);

      const aTok = await mintToken(sql, keys, { sub: 'agent:xa1', org: A, caps: ['memory:read'] });
      const jti = (JSON.parse(Buffer.from(aTok.split('.')[1]!, 'base64url').toString()) as { jti: string }).jti;
      const tr = await call(gov, 'DELETE', `/api/tokens/${jti}`);
      const missing = await call(gov, 'DELETE', `/api/tokens/NO-SUCH-JTI-0000000000000000`);
      probe('token revoke blocked', tr.status !== 200, `status ${tr.status}`);
      probe('token revoke existence check', tr.status === missing.status, `foreign ${tr.status} vs missing ${missing.status}`);

      const gov2 = await mintToken(sql, keys, { sub: 'user:xb-owner', org: B, caps: ['okr:write', 'canon:propose', 'canon:promote', 'identity:bind', 'memory:read'] });
      const parent = await insertFact(sql, { org_id: A, topic: 'A observed fact for canon' });
      const bel = await insertBelief(sql, { org_id: A, parent_id: parent, holder: 'agent:xa1', topic: 'A belief about the customer' });
      const metaBefore = JSON.stringify((await sql<Array<{ meta_json: unknown }>>`SELECT meta_json FROM memories WHERE id = ${bel}`)[0]?.meta_json ?? null);
      const cp = await call(gov2, 'POST', '/api/canon/propose', { memory_id: bel, falsification_condition: 'if customers say otherwise', proposed_canon_type: 'empirical' });
      const metaAfter = JSON.stringify((await sql<Array<{ meta_json: unknown }>>`SELECT meta_json FROM memories WHERE id = ${bel}`)[0]?.meta_json ?? null);
      probe('canon propose', metaAfter === metaBefore && cp.status !== 200, `status ${cp.status} · A belief meta ${metaAfter === metaBefore ? 'unchanged' : 'changed'}`);
      await proposeObjective(sql, { org_id: A, objective_ref: 'XO2', title: 'A second objective', proposed_by: 'agent:xa1' });
      const [o2] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${A} AND objective_ref = 'XO2'`;
      const al = await call(gov2, 'POST', `/api/objectives/${o2!.id}/alignment`, { parent_objective_id: obj!.id });
      const edges = (await sql<Array<{ n: string }>>`SELECT COUNT(*)::text AS n FROM objective_aligns_to WHERE child_objective_id = ${o2!.id}`)[0]?.n;
      probe('objective align', edges === '0', `status ${al.status} · A alignment edges ${edges}`);
      const kr2 = await proposeKR(sql, { org_id: A, objective_ref: 'XO1', description: 'A second key result for retire', kr_type: 'aspirational', relation: 'new', proposed_by: 'agent:xa1' } as never);
      const kr2Id = (kr2 as { id?: string }).id ?? '';
      await sql`UPDATE key_results SET review_status = 'active' WHERE id = ${kr2Id}`;
      const krRow = async (): Promise<string> => JSON.stringify((await sql`SELECT * FROM key_results WHERE id = ${kr2Id}`)[0] ?? null);
      const k2Before = await krRow();
      const rt = await call(gov2, 'POST', `/api/planning/krs/${kr2Id}/retire`, { reason: 'B retires it' });
      probe('KR retire', (await krRow()) === k2Before && rt.status !== 200, `status ${rt.status} · A KR row ${(await krRow()) === k2Before ? 'unchanged' : 'changed'}`);
      const bd = await call(gov2, 'POST', `/api/service-agents/agent:xa1/bindings`, { provider: 'google', subject: 'b-chosen-subject@example.invalid' });
      const binds = (await sql<Array<{ n: string }>>`SELECT COUNT(*)::text AS n FROM identity_bindings WHERE agent_id = 'agent:xa1'`)[0]?.n;
      probe('identity bind', binds === '0', `status ${bd.status} · A resident bindings ${binds}`);
      const t5 = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xo-submit' });
      await claimTask(sql, { id: t5.id, worker_id: 'agent:xa2' });
      const sb = await call(resident, 'POST', `/api/tasks/${t5.id}/submit`, { observations: [] });
      probe('the assignee of A in the task submit response', !sb.raw.includes('agent:xa2'), `status ${sb.status} · body mentions agent:xa2`);

      const adm = await mintToken(sql, keys, { sub: 'user:xb-op', org: B, caps: ['admin:read', 'admin:write', 'messages:read', 'memory:read', 'okr:write', 'belief:share'] });
      await seedOrg(sql, B, ['user:xb-op']);
      const ren = await call(adm, 'PUT', `/api/orgs/${A}`, { name: 'renamed by B' });
      const aName = (await sql<Array<{ name: string }>>`SELECT name FROM orgs WHERE id = ${A}`)[0]?.name;
      probe('org rename', ren.status === 404 && aName !== 'renamed by B', `status ${ren.status} · A name ${aName}`);
      const mem = await call(adm, 'GET', `/api/orgs/${A}/members`);
      probe('org members read', mem.status === 404 && !mem.raw.includes('agent:xa1'), `status ${mem.status}`);
      const mk = await call(adm, 'POST', '/api/orgs', { id: 'org:xo-c', name: 'C' });
      probe('org create other', mk.status === 400, `status ${mk.status}`);
      const lst = await call(adm, 'GET', '/api/service-agents');
      probe('service-agents list', lst.status === 200 && !lst.raw.includes('agent:xa1'), `status ${lst.status} · mentions A resident ${lst.raw.includes('agent:xa1')}`);
      const reg1 = await call(adm, 'POST', '/api/service-agents', { agent_id: 'agent:xb-new', org_id: A });
      probe('register into other org', reg1.status === 400, `status ${reg1.status}`);
      const reg2 = await call(adm, 'POST', '/api/service-agents', { agent_id: 'agent:xa1', kind: 'service', purpose: 'overwritten by B' });
      const xa1 = (await sql<Array<{ purpose: string | null }>>`SELECT purpose FROM agents WHERE agent_id = 'agent:xa1'`)[0]?.purpose ?? null;
      probe('register over other org agent', reg2.status === 409 && xa1 !== 'overwritten by B', `status ${reg2.status} · A resident purpose ${xa1}`);
      const bl = await call(adm, 'GET', '/api/service-agents/agent:xa1/bindings');
      probe('bindings read', bl.status === 404, `status ${bl.status}`);
      const mid = await sendMessage(sql, { from_agent: 'agent:xa1', to_agent: 'agent:xa2', org_id: A, speech_act: 'INFORM', scope: 'work', subject: 'A private subject' } as never);
      const mg = await call(adm, 'GET', `/api/messages/${mid}`);
      const mgMissing = await call(adm, 'GET', '/api/messages/NO-SUCH-MESSAGE-000000000000');
      probe('message read', mg.status === 404 && mg.raw === mgMissing.raw && !mg.raw.includes('A private subject'), `status ${mg.status}`);
      const ib = await call(adm, 'GET', '/api/inbox/agent:xa2');
      probe('inbox read', ib.status === 404 && !ib.raw.includes('A private subject'), `status ${ib.status}`);
      const roi = await call(adm, 'GET', `/api/objectives/${obj!.id}/roi`);
      probe('objective roi read', roi.status === 404, `status ${roi.status}`);
      const n2 = await createOrgNode(sql, { trust_domain_id: A, label: 'A team 2' });
      const nm = await call(adm, 'POST', `/api/org-nodes/${n2}/members`, { agent_id: 'user:xb-op' });
      probe('node member add', nm.status === 404, `status ${nm.status}`);
      const bn = await createOrgNode(sql, { trust_domain_id: B, label: 'B team' });
      const po = await call(adm, 'POST', '/api/org-nodes/set-primary-owner', { objective_id: obj!.id, node_id: bn });
      probe('set primary owner', po.status === 404, `status ${po.status}`);
      const bal = await call(adm, 'GET', `/api/budget/balance?org_node_id=${n2}&currency_type=usd`);
      probe('budget balance read', bal.status === 404, `status ${bal.status}`);
      const mtg = await createMeeting(sql, { org_id: A, topic: 'A meeting', kind: 'discussion', convener: 'agent:xa1' } as never);
      const tok3 = await mintToken(sql, keys, { sub: 'agent:xb1', org: B, caps: ['messages:send', 'meeting:convene', 'memory:read'] });
      const tn = await call(tok3, 'POST', `/api/meetings/${mtg}/turns`, { text: 'B speaks' });
      const tnMissing = await call(tok3, 'POST', '/api/meetings/NO-SUCH-MEETING-0000000000/turns', { text: 'B speaks' });
      probe('meeting turn', tn.status === 404 && tn.raw === tnMissing.raw, `status ${tn.status} vs missing ${tnMissing.status}`);
      const cx = await call(tok3, 'GET', `/api/meetings/${mtg}/context`);
      probe('meeting context', cx.status === 404, `status ${cx.status}`);
      const ch = await call(gov2, 'POST', '/api/challenges/open', { canon_id: bel });
      const chMissing = await call(gov2, 'POST', '/api/challenges/open', { canon_id: 'NO-SUCH-CANON-00000000000000' });
      probe('canon challenge open', ch.status === 404 && ch.raw.replace(bel, 'X') === chMissing.raw.replace('NO-SUCH-CANON-00000000000000', 'X'), `status ${ch.status} vs missing ${chMissing.status}`);
      const sh = await call(adm, 'POST', '/api/grants/belief', { belief_memory_id: bel, viewer_agent_id: 'user:xb-op' });
      probe('belief share', sh.status === 404, `status ${sh.status}`);
      console.log(`[xo] breaches ${breaches.length}:\n  ${breaches.join('\n  ')}`);
      expect(breaches).toEqual([]);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  }, 120_000);

  // Expected: not in the list, the same 404 as for a missing organization, overwrite gives 409 (does not name the principal or organization), and a login token always belongs to the organization that made the link.
  test('login link — B admin tries to read, link, log in, overwrite and unlink A\'s link', async () => {
    const sql = await openTestDb();
    const A = 'org:xi-a', B = 'org:xi-b';
    await seedOrg(sql, A, ['user:xia-owner', 'agent:xia1', 'user:xi-dual']);
    await seedOrg(sql, B, ['user:xib-op', 'user:xi-dual']);
    const keys = await makeKeys();
    // Minting a login token needs the private key on the server (PEM env).
    const prev = { priv: process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'], pub: process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] };
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = keys.privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = keys.publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    let signedIn = '';
    const handle = await startServer({ sql, port: 0, googleVerifier: async () => ({ email: signedIn, email_verified: true, sub: 'g-xi', hd: signedIn.slice(signedIn.indexOf('@') + 1) }) });
    const base = `http://localhost:${handle.server.port}`;
    const breaches: string[] = [];
    const probe = (name: string, held: boolean, why: string): void => { if (!held) breaches.push(`${name}: ${why}`); };
    const call = async (tok: string, method: string, path: string, body?: unknown): Promise<{ status: number; raw: string }> => {
      const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, raw: await r.text() };
    };
    const linkRow = async (email: string): Promise<{ agent_id: string; org_id: string | null } | undefined> =>
      (await sql<Array<{ agent_id: string; org_id: string | null }>>`SELECT agent_id, org_id FROM oidc_identities WHERE email = ${email}`)[0];
    const signIn = async (email: string): Promise<{ status: number; sub?: string; org?: string }> => {
      signedIn = email;
      const r = await fetch(`${base}/api/auth/google`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id_token: 'x' }) });
      if (r.status !== 200) return { status: r.status };
      const { token } = await r.json() as { token: string };
      const p = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sub: string; org?: string };
      return { status: 200, sub: p.sub, ...(p.org ? { org: p.org } : {}) };
    };
    try {
      const aAdm = await mintToken(sql, keys, { sub: 'user:xia-owner', org: A, caps: ['admin:read', 'admin:write'] });
      const bAdm = await mintToken(sql, keys, { sub: 'user:xib-op', org: B, caps: ['admin:read', 'admin:write'] });
      expect((await call(aAdm, 'POST', '/api/oidc/identities', { email: 'owner@a.example', agent_id: 'user:xia-owner', caps: ['messages:read'] })).status).toBe(200);

      const ls = await call(bAdm, 'GET', '/api/oidc/identities');
      probe('login links read', ls.status === 200 && !ls.raw.includes('owner@a.example') && !ls.raw.includes('user:xia-owner'), `status ${ls.status} · mentions A link ${ls.raw.includes('owner@a.example')}`);
      const lk = await call(bAdm, 'POST', '/api/oidc/identities', { email: 'attacker@b.example', agent_id: 'user:xia-owner', caps: ['messages:read', 'okr:ratify'] });
      probe('login link to other org member', lk.status === 404 && !(await linkRow('attacker@b.example')), `status ${lk.status} · row ${JSON.stringify(await linkRow('attacker@b.example'))}`);
      const lo = await call(bAdm, 'POST', '/api/oidc/identities', { email: 'attacker@b.example', agent_id: 'user:xi-dual', org: A });
      probe('login link naming other org', lo.status === 404 && !(await linkRow('attacker@b.example')), `status ${lo.status} · row ${JSON.stringify(await linkRow('attacker@b.example'))}`);
      const si = await signIn('attacker@b.example');
      probe('sign-in into other org', si.status !== 200 || si.org !== A, `status ${si.status} · token ${si.sub}@${si.org}`);
      // A principal in two organizations — a link made by B logs in as B (deriving the organization from membership could give A).
      const dl = await call(bAdm, 'POST', '/api/oidc/identities', { email: 'dual@b.example', agent_id: 'user:xi-dual', caps: ['messages:read'] });
      const ds = await signIn('dual@b.example');
      probe('dual member link signs into the linking org', dl.status === 200 && ds.status === 200 && ds.org === B, `link ${dl.status} · sign-in ${ds.status} ${ds.sub}@${ds.org}`);
      const ow = await call(bAdm, 'POST', '/api/oidc/identities', { email: 'owner@a.example', agent_id: 'user:xib-op', caps: ['messages:read'] });
      const owRow = await linkRow('owner@a.example');
      probe('login link overwrite', ow.status === 409 && owRow?.agent_id === 'user:xia-owner' && owRow.org_id === A, `status ${ow.status} · A link now ${JSON.stringify(owRow)}`);
      probe('login link overwrite reply', !ow.raw.includes('user:xia-owner') && !ow.raw.includes(A), `body ${ow.raw}`);
      const ul = await call(bAdm, 'DELETE', '/api/oidc/identities', { email: 'owner@a.example' });
      const ulMissing = await call(bAdm, 'DELETE', '/api/oidc/identities', { email: 'nobody@a.example' });
      probe('login unlink', ul.status === 404 && !!(await linkRow('owner@a.example')), `status ${ul.status} · A link ${(await linkRow('owner@a.example')) ? 'kept' : 'gone'}`);
      probe('login unlink reveals existence', ul.status === ulMissing.status && ul.raw.replace('owner@a.example', 'X') === ulMissing.raw.replace('nobody@a.example', 'X'), `foreign ${ul.status} vs missing ${ulMissing.status}`);
      const ao = await signIn('owner@a.example');
      probe('A sign-in intact', ao.status === 200 && ao.sub === 'user:xia-owner' && ao.org === A, `status ${ao.status} · ${ao.sub}@${ao.org}`);
      console.log(`[xo-login] breaches ${breaches.length}:\n  ${breaches.join('\n  ')}`);
      expect(breaches).toEqual([]);

      const al = await call(aAdm, 'GET', '/api/oidc/identities');
      expect(al.raw).toContain('owner@a.example');
      expect(al.raw).not.toContain('dual@b.example');
      expect((await call(bAdm, 'GET', '/api/oidc/identities')).raw).toContain('dual@b.example');
      expect((await call(bAdm, 'DELETE', '/api/oidc/identities', { email: 'dual@b.example' })).status).toBe(200);
      expect(await linkRow('dual@b.example')).toBeUndefined();
    } finally {
      for (const [k, v] of [['SEDEON_AUTH_PRIVATE_KEY_PEM', prev.priv], ['SEDEON_AUTH_PUBLIC_KEY_PEM', prev.pub]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  // Adding a principal registered in or belonging to another organization as a member would allow issuing tokens for that organization, linking logins and suspension (server-wide).
  // Expected: 409 (does not say which organization the principal belongs to) and no membership row.
  test('adding members — B admin adds A\'s resident, human and server-level principal as B members, then issues, links and suspends', async () => {
    const sql = await openTestDb();
    const A = 'org:xm-a', B = 'org:xm-b';
    await seedOrg(sql, A, ['user:xma-owner', 'user:xma-person', 'user:xm-dual']);
    await seedOrg(sql, B, ['user:xmb-op', 'user:xm-dual']);
    await registerAgent(sql, { agent_id: 'agent:xma-resident', kind: 'service', org_id: A, created_by: 'system:test', execution_profile: { caps: ['memory:read'] } });
    await registerAgent(sql, { agent_id: 'agent:xm-server', kind: 'service', created_by: 'system:test' });
    const keys = await makeKeys();
    // To exercise the issuance and login-link paths the server needs the private key (PEM env).
    const prev = { priv: process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'], pub: process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] };
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = keys.privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = keys.publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, port: 0 });
    const base = `http://localhost:${handle.server.port}`;
    const breaches: string[] = [];
    const probe = (name: string, held: boolean, why: string): void => { if (!held) breaches.push(`${name}: ${why}`); };
    const call = async (tok: string, method: string, path: string, body?: unknown): Promise<{ status: number; raw: string }> => {
      const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, raw: await r.text() };
    };
    const inB = async (id: string): Promise<boolean> => (await sql`SELECT 1 FROM org_members WHERE org_id = ${B} AND agent_id = ${id}`).length > 0;
    const status = async (id: string): Promise<string | undefined> => (await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${id}`)[0]?.status;
    try {
      const bAdm = await mintToken(sql, keys, { sub: 'user:xmb-op', org: B, caps: ['admin:read', 'admin:write', 'agent:suspend'] });
      const aResident = await mintToken(sql, keys, { sub: 'agent:xma-resident', org: A, caps: ['memory:read'] });
      const add = (id: string): Promise<{ status: number; raw: string }> => call(bAdm, 'POST', `/api/orgs/${B}/members`, { agent_id: id });

      const resident = await add('agent:xma-resident');
      probe('member add — other org resident', resident.status === 409 && !(await inB('agent:xma-resident')), `status ${resident.status} · in B ${await inB('agent:xma-resident')}`);
      const person = await add('user:xma-person');
      probe('member add — other org person', person.status === 409 && !(await inB('user:xma-person')), `status ${person.status} · in B ${await inB('user:xma-person')}`);
      const server = await add('agent:xm-server');
      probe('member add — server-wide subject', server.status === 409 && !(await inB('agent:xm-server')), `status ${server.status} · in B ${await inB('agent:xm-server')}`);
      probe('member add reply names no organization', !resident.raw.includes(A) && !person.raw.includes(A), `bodies ${resident.raw} · ${person.raw}`);
      const alike = (raw: string, id: string): string => raw.replace(id, 'X');
      probe('member add replies alike', alike(resident.raw, 'agent:xma-resident') === alike(server.raw, 'agent:xm-server') && alike(person.raw, 'user:xma-person') === alike(server.raw, 'agent:xm-server'),
        `resident ${resident.raw} · person ${person.raw} · server ${server.raw}`);

      // Suspend last — issuance to a suspended principal is blocked.
      const mt = await call(bAdm, 'POST', '/api/tokens', { sub: 'agent:xma-resident', caps: ['memory:read'], ttl_sec: 3600, org: B });
      probe('B token for other org resident', mt.status !== 200, `status ${mt.status}`);
      const lk = await call(bAdm, 'POST', '/api/oidc/identities', { email: 'b-holds@b.example', agent_id: 'user:xma-person', caps: ['memory:read'] });
      probe('login link to other org person', lk.status === 404, `status ${lk.status}`);
      const sp = await call(bAdm, 'POST', '/api/agents/agent:xma-resident/suspend', { reason: 'B suspends the A resident' });
      probe('suspend other org resident', sp.status !== 200 && (await status('agent:xma-resident')) === 'active', `status ${sp.status} · A resident ${await status('agent:xma-resident')}`);
      const me = await call(aResident, 'GET', '/api/me');
      probe('A resident token intact', me.status === 200, `status ${me.status}`);
      console.log(`[xo-members] breaches ${breaches.length}:\n  ${breaches.join('\n  ')}`);
      expect(breaches).toEqual([]);

      expect((await add('agent:xmb-new')).status).toBe(200);
      expect(await inB('agent:xmb-new')).toBe(true);
      expect((await call(bAdm, 'POST', `/api/orgs/${B}/members`, { agent_id: 'user:xmb-op', directory_role: 'Operator' })).status).toBe(200);
      expect((await add('user:xm-dual')).status).toBe(200);
      const aAdm = await mintToken(sql, keys, { sub: 'user:xma-owner', org: A, caps: ['admin:write'] });
      expect((await call(aAdm, 'POST', `/api/orgs/${A}/members`, { agent_id: 'agent:xma-resident' })).status).toBe(200);
      expect((await call(aAdm, 'POST', `/api/orgs/${A}/members`, { agent_id: 'agent:xmb-new' })).status).toBe(409);
    } finally {
      for (const [k, v] of [['SEDEON_AUTH_PRIVATE_KEY_PEM', prev.priv], ['SEDEON_AUTH_PUBLIC_KEY_PEM', prev.pub]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  // A member spanning two organizations arises only on the operator root path. Adding it reports the other membership and that a suspension applies server-wide, and a missing organization is not created (typo).
  test('operator root path — sedeon org member add also adds a principal of another organization and says so; a missing organization is not created', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:xr-a', ['user:xr-person']);
    await seedOrg(sql, 'org:xr-b', ['user:xr-op']);
    const run = (args: string[]): { code: number; out: string; err: string } => {
      const p = Bun.spawnSync({ cmd: ['bun', 'run', 'src/cli.ts', ...args], cwd: new URL('../', import.meta.url).pathname,
        env: { ...process.env, SEDEON_DATABASE_URL: process.env['SEDEON_DATABASE_URL']! } });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const r = run(['org', 'member', 'add', 'org:xr-b', 'user:xr-person', '--role', 'Advisor']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('also belongs to org:xr-a');
    expect(r.out).toContain('a suspension applies on the whole server');
    const [row] = await sql<Array<{ directory_role: string | null }>>`SELECT directory_role FROM org_members WHERE org_id = 'org:xr-b' AND agent_id = 'user:xr-person'`;
    expect(row?.directory_role).toBe('Advisor');
    const audit = await sql<Array<{ actor: string }>>`SELECT actor FROM audit_log WHERE op = 'GRANT' AND target_id = 'user:xr-person' AND org_id = 'org:xr-b'`;
    expect(audit.map((a) => a.actor)).toEqual(['system:operator']);
    const miss = run(['org', 'member', 'add', 'org:xr-typo', 'user:xr-person']);
    expect(miss.code).toBe(1);
    expect(miss.err).toContain("organization 'org:xr-typo' does not exist");
    expect((await sql`SELECT 1 FROM orgs WHERE id = 'org:xr-typo'`).length).toBe(0);
    const fresh = run(['org', 'member', 'add', 'org:xr-b', 'agent:xr-new', '--json']);
    expect(JSON.parse(fresh.out)).toEqual({ ok: true, org_id: 'org:xr-b', agent_id: 'agent:xr-new', other_orgs: [] });
    expect(run(['org', 'member', 'add', 'org:xr-b', 'agent:xr-new', '--role']).code).toBe(2);
  }, 60_000);

  // Only an operator of the platform organization installs and enables or disables server-level extensions (adapters, connectors, packs).
  test('platform organization — refused when there are several organizations and no setting, only the SEDEON_PLATFORM_ORG organization passes, and with one organization it works as before', async () => {
    const sql = await openTestDb();
    const keys = await makeKeys();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const prev = process.env['SEDEON_PLATFORM_ORG'];
    const { handle, base } = await startTestServer(sql, keys.publicKey);
    const sw = async (org: string): Promise<{ status: number; raw: string }> => {
      const tok = await mintToken(sql, keys, { sub: `user:${org.slice(4)}-op`, org, caps: ['pack:install', 'adapter:install', 'connector:install'] });
      const r = await fetch(`${base}/api/packs/no-such-pack/disable`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: '{}' });
      return { status: r.status, raw: await r.text() };
    };
    try {
      delete process.env['SEDEON_PLATFORM_ORG'];
      await seedOrg(sql, 'org:pl-a', ['user:pl-a-op']);
      expect((await sw('org:pl-a')).status).toBe(404);
      await seedOrg(sql, 'org:pl-b', ['user:pl-b-op']);
      const many = await sw('org:pl-b');
      expect(many.status).toBe(403);
      expect(many.raw).toContain('SEDEON_PLATFORM_ORG');
      process.env['SEDEON_PLATFORM_ORG'] = 'org:pl-a';
      expect((await sw('org:pl-a')).status).toBe(404);
      const other = await sw('org:pl-b');
      expect(other.status).toBe(403);
      expect(other.raw).toContain('platform organization (org:pl-a)');
    } finally {
      if (prev === undefined) delete process.env['SEDEON_PLATFORM_ORG']; else process.env['SEDEON_PLATFORM_ORG'] = prev;
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});

describe('MCP direct mode — no REST guard in front of the task tools', () => {
  test('a B token on A task ids: report_findings · reject · incapable · cancel · deliver · accept answer like a missing task and change nothing', async () => {
    const sql = await openTestDb();
    const A = 'org:xm-a', B = 'org:xm-b';
    await seedOrg(sql, A, ['agent:xma1', 'agent:xma2']);
    await seedOrg(sql, B, ['agent:xmb1']);
    const keys = await makeKeys();
    const tok = await mintToken(sql, keys, { sub: 'agent:xmb1', org: B, caps: ['task:claim', 'task:create', 'task:cancel', 'task:complete', 'memory:read'] });
    const server = await buildMcpServer({ sql, apiToken: tok, userId: B, publicKey: keys.publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'xo-mcp-direct', version: '0' });
    await c.connect(ct);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    const row = async (id: string) => (await sql<Array<{ status: string; claimed_by: string | null; submitted_by: string | null }>>`
      SELECT status, claimed_by, submitted_by FROM execution_tasks WHERE id = ${id}`)[0];
    try {
      const claimed = (await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xm-claimed' })).id;
      await claimTask(sql, { id: claimed, worker_id: 'agent:xma2' });
      const pending = (await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xm-pending', producer: 'agent:xma1' })).id;
      const submitted = (await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'xm-submitted' })).id;
      await claimTask(sql, { id: submitted, worker_id: 'agent:xma1' });
      await deliverTask(sql, { id: submitted, worker_id: 'agent:xma1', output: 'A deliverable' });

      const attempts: Array<[string, Record<string, unknown>]> = [
        ['task.report_findings', { id: claimed, observations: [{ content: 'B finding' }] }],
        ['task.reject', { id: claimed, reason: 'B releases it' }],
        ['task.incapable', { id: claimed, reason: 'B cannot' }],
        ['task.cancel', { id: pending, reason: 'B withdraws it' }],
        ['task.deliver', { id: pending, output: 'B wrote this' }],
        ['task.accept', { id: submitted, decision: 'accepted' }],
      ];
      const answers: string[] = [];
      for (const [name, args] of attempts) {
        const r = await call(name, args);
        answers.push(`${name}: ${r.isError ? 'error' : 'ok'} · ${r.content[0]!.text}`);
      }
      expect(answers).toEqual(attempts.map(([name, args]) => `${name}: error · no task ${String(args['id'])} in this organization`));
      expect(await row(claimed)).toEqual({ status: 'claimed', claimed_by: 'agent:xma2', submitted_by: null });
      expect((await row(pending))!.status).toBe('pending');
      expect((await row(submitted))!.status).toBe('submitted');
    } finally { await c.close(); }
  });
});
