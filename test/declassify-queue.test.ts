import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { setMemoryPerm, grantAgentResource, audit } from '../src/perms.ts';
import { declassify } from '../src/disclosure.ts';
import {
  requestDeclassify, approveDeclassify, rejectDeclassify, withdrawDeclassify,
  listDeclassifyRequests, queueHealth, serviceability, recordCapSighting,
  resetCapSightingCache, requestKey, DECLASSIFY_CAPS,
} from '../src/declassify-queue.ts';

let sql: DB;
const ORG = 'org:dq';
const MAKER = 'agent:maker';
const OFFICER = 'agent:officer';
const FILE_A = 'mock:document:file-a';
const FILE_B = 'mock:document:file-b';

beforeEach(async () => { sql = await openTestDb(); resetCapSightingCache(); });
afterAll(async () => { await closeTestDb(); });

async function anchor(topic: string): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
              content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${ORG}, ${ORG}, ${MAKER}, 'semantic', 'session', 'fact', ${topic},
                    ${contentHash(topic + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

async function restrictedBelief(viewers: string[] = [MAKER, OFFICER]): Promise<string> {
  const id = await believe(sql, {
    user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: await anchor('merger anchor'),
    content: 'merger closes in Q3', confidence: 0.9, source_resources: [FILE_A, FILE_B],
  });
  for (const v of viewers) {
    for (const r of [FILE_A, FILE_B]) {
      await grantAgentResource(sql, { agent_id: v, resource_id: r, actor: 'admin' });
    }
  }
  return id;
}

describe('holder exception removed — producer ≠ releaser', () => {
  test('`declassify()` itself does not check the actor\'s capability (the gate is on the surface)', async () => {
    // The core checks only the invariants (⊆ + own clearance); 'who may do it' is decided by the REST/MCP gate — mixing them would put the two out of step.
    const bid = await restrictedBelief();
    const derived = await declassify(sql, { belief_memory_id: bid, to_resources: [FILE_A], actor: MAKER });
    expect(derived).toBeTruthy();
  });

  test('the holder branch is gone from the surface gates (both REST and MCP)', async () => {
    const server = await Bun.file('src/server.ts').text();
    const mcp = await Bun.file('src/mcp-server.ts').text();
    const route = server.slice(server.indexOf("app.post('/api/beliefs/:id/declassify'"));
    expect(route.slice(0, 900)).not.toContain('isBeliefHolder');
    const tool = mcp.slice(mcp.indexOf("registerTool('belief.declassify'"));
    expect(tool.slice(0, 1800)).not.toContain('isBeliefHolder');
    // share re-checks a specific recipient's clearance, so it is not a self-release — it must not be removed together with declassify.
    expect(server).toContain("anyCap(capsOf(c), 'admin:write', 'grant:write', 'belief:share')");
    expect(server.slice(server.indexOf("'belief:share')"), server.indexOf("'belief:share')") + 200)).toContain('isBeliefHolder');
  });

  test('the refusal message says **where to go** (it does not just block)', async () => {
    const server = await Bun.file('src/server.ts').text();
    const i = server.indexOf("missing capability belief:declassify'");
    expect(i).toBeGreaterThan(-1);
    expect(server.slice(i, i + 300)).toContain('/api/declassify-requests');
  });
});

describe('a request relaxes nothing', () => {
  test('filing a request leaves the original ℛ(m) unchanged', async () => {
    const bid = await restrictedBelief();
    await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A],
      requested_by: MAKER, reason: 'A만 근거다',
    });
    const [perm] = await sql<Array<{ sr: string[] }>>`
      SELECT source_resources_json AS sr FROM memory_perms WHERE memory_id = ${bid}`;
    expect(perm!.sr.sort()).toEqual([FILE_A, FILE_B].sort());
  });

  test('a non-relaxation (tightening or widening) is refused as a request', async () => {
    const bid = await restrictedBelief();
    await expect(requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A, FILE_B, 'mock:document:file-c'],
      requested_by: MAKER, reason: 'x',
    })).rejects.toThrow(/⊆ original/);
  });

  test('a resident who cannot see the original cannot file a request', async () => {
    const bid = await restrictedBelief([MAKER]);
    await expect(requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A],
      requested_by: 'agent:outsider', reason: 'x',
    })).rejects.toThrow(/cannot see the original/);
  });

  test('a request without a reason is refused (the approver has nothing to judge by)', async () => {
    const bid = await restrictedBelief();
    await expect(requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: '   ',
    })).rejects.toThrow(/reason/);
  });
});

describe('decision — no self-approval · a rejection gives material to fix', () => {
  test('a requester cannot approve their own request', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    await expect(approveDeclassify(sql, { request_id: r.request.id, decided_by: MAKER }))
      .rejects.toThrow(/your own request/);
  });

  test('approval by someone else yields a derived belief — the original is unchanged', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    const out = await approveDeclassify(sql, { request_id: r.request.id, decided_by: OFFICER });
    expect(out.request.state).toBe('approved');
    expect(out.derived_belief_id).toBeTruthy();
    const [orig] = await sql<Array<{ sr: string[] }>>`
      SELECT source_resources_json AS sr FROM memory_perms WHERE memory_id = ${bid}`;
    expect(orig!.sr.sort()).toEqual([FILE_A, FILE_B].sort());
    const [der] = await sql<Array<{ sr: string[] }>>`
      SELECT source_resources_json AS sr FROM memory_perms WHERE memory_id = ${out.derived_belief_id}`;
    expect(der!.sr).toEqual([FILE_A]);
  });

  test('an approver who cannot see the original cannot approve (what you cannot see you cannot release)', async () => {
    const bid = await restrictedBelief([MAKER]);
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    await expect(approveDeclassify(sql, { request_id: r.request.id, decided_by: OFFICER }))
      .rejects.toThrow(/clearance/);
  });

  test('a rejection requires a reason (material to fix)', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    await expect(rejectDeclassify(sql, { request_id: r.request.id, decided_by: OFFICER, reason: '' }))
      .rejects.toThrow(/reason required/);
    const out = await rejectDeclassify(sql, {
      request_id: r.request.id, decided_by: OFFICER, reason: 'B도 근거다 — 회의록 3항 참조',
    });
    expect(out.state).toBe('rejected');
    expect(out.reject_reason).toContain('회의록 3항');
  });

  test('an already decided request cannot be decided again', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    await rejectDeclassify(sql, { request_id: r.request.id, decided_by: OFFICER, reason: 'no' });
    await expect(approveDeclassify(sql, { request_id: r.request.id, decided_by: OFFICER }))
      .rejects.toThrow(/already rejected/);
  });

  test('only the requester can withdraw', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    await expect(withdrawDeclassify(sql, { request_id: r.request.id, actor: OFFICER }))
      .rejects.toThrow(/only the requester/);
    expect((await withdrawDeclassify(sql, { request_id: r.request.id, actor: MAKER })).state).toBe('withdrawn');
  });
});

describe('no unlimited duplicates', () => {
  test('the same (belief, to_resources) has one pending request — the existing one is returned', async () => {
    const bid = await restrictedBelief();
    const a = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: '1차',
    });
    const b = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: '2차',
    });
    expect(b.deduped).toBe(true);
    expect(b.request.id).toBe(a.request.id);
    expect((await listDeclassifyRequests(sql, { org_id: ORG })).length).toBe(1);
  });

  test('the same request in a different order counts as the same', () => {
    expect(requestKey('b1', [FILE_A, FILE_B])).toBe(requestKey('b1', [FILE_B, FILE_A]));
    expect(requestKey('b1', [FILE_A])).not.toBe(requestKey('b1', [FILE_B]));
  });

  test('once decided, the same request can be filed again (not a permanent block)', async () => {
    const bid = await restrictedBelief();
    const a = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: '1차',
    });
    await rejectDeclassify(sql, { request_id: a.request.id, decided_by: OFFICER, reason: '근거 부족' });
    const b = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: '보강해서 재요청',
    });
    expect(b.deduped).toBe(false);
    expect(b.request.id).not.toBe(a.request.id);
  });
});

describe('zero eligible handlers is also observed — no silent starvation', () => {
  test('unserviceable when no resident presenting the capability was ever seen', async () => {
    const svc = await serviceability(sql, { org_id: ORG });
    expect(svc.unserviceable).toBe(true);
    expect(svc.seen_agents).toEqual([]);
  });

  test('becomes serviceable once capability sightings accumulate', async () => {
    await recordCapSighting(sql, { org_id: ORG, agent_id: OFFICER, caps: ['belief:declassify', 'memory:read'] });
    const svc = await serviceability(sql, { org_id: ORG });
    expect(svc.unserviceable).toBe(false);
    expect(svc.seen_agents).toEqual([OFFICER]);
    await recordCapSighting(sql, { org_id: ORG, agent_id: 'agent:plain', caps: ['memory:read'] });
    expect((await serviceability(sql, { org_id: ORG })).seen_agents).toEqual([OFFICER]);
  });

  test('if no handler was seen, it is **recorded in the audit** (the request does not rot silently)', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    expect(r.serviceability.unserviceable).toBe(true);
    const rows = await sql<Array<{ op: string; target_id: string }>>`
      SELECT op, target_id FROM audit_log WHERE op = 'DECLASSIFY_UNSERVICEABLE'`;
    expect(rows.map(x => x.target_id)).toEqual([r.request.id]);
  });

  test('if a handler was seen, that audit is not recorded (no false alarm)', async () => {
    await recordCapSighting(sql, { org_id: ORG, agent_id: OFFICER, caps: ['belief:declassify'] });
    const bid = await restrictedBelief();
    await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    const rows = await sql`SELECT 1 FROM audit_log WHERE op = 'DECLASSIFY_UNSERVICEABLE'`;
    expect(rows.length).toBe(0);
  });

  test('queue health gives pending count, oldest age and serviceability together', async () => {
    const bid = await restrictedBelief();
    await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    // Age is measured at query time — backdating the request would fail the clearance check legitimately because no grant existed then.
    const h = await queueHealth(sql, { org_id: ORG, t: now() + 60_000 });
    expect(h.pending).toBe(1);
    expect(h.oldest_age_ms).toBeGreaterThanOrEqual(60_000);
    expect(h.serviceability.unserviceable).toBe(true);
  });

  test('shows up in attention and closes once decided (an approver can find it)', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    const open = await sql<Array<{ state: string }>>`
      SELECT state FROM attention_items WHERE type = 'DECLASSIFY_REQUEST' AND ref_id = ${r.request.id}`;
    expect(open.map(x => x.state)).toEqual(['open']);
    await approveDeclassify(sql, { request_id: r.request.id, decided_by: OFFICER });
    const closed = await sql<Array<{ state: string }>>`
      SELECT state FROM attention_items WHERE type = 'DECLASSIFY_REQUEST' AND ref_id = ${r.request.id}`;
    expect(closed.map(x => x.state)).toEqual(['closed']);
  });
});

describe('tightening is still free — only relaxation is blocked', () => {
  test('a revision (believe) rises monotonically by ∪ — without a capability', async () => {
    const p = await anchor('revision anchor');
    const first = await believe(sql, {
      user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: p,
      content: 'v1', confidence: 0.9, source_resources: [FILE_A],
    });
    const second = await believe(sql, {
      user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: p,
      content: 'v2', confidence: 0.9, source_resources: [FILE_B],
    });
    expect(second).not.toBe(first);
    const [perm] = await sql<Array<{ sr: string[] }>>`
      SELECT source_resources_json AS sr FROM memory_perms WHERE memory_id = ${second}`;
    expect(perm!.sr.sort()).toEqual([FILE_A, FILE_B].sort());
  });

  test('`setMemoryPerm` has no production caller (no unrestricted setter is open)', async () => {
    const { readdirSync, statSync, readFileSync } = await import('node:fs');
    const root = new URL('../src/', import.meta.url).pathname;
    const walk = (d: string, acc: string[] = []): string[] => {
      for (const e of readdirSync(d)) {
        const p = d + e;
        if (statSync(p).isDirectory()) walk(p + '/', acc); else if (p.endsWith('.ts')) acc.push(p);
      }
      return acc;
    };
    const callers = walk(root).filter((f) => {
      if (f.endsWith('/perms.ts')) return false;
      return readFileSync(f, 'utf8').split('\n')
        .some((l) => !l.trimStart().startsWith('//') && /setMemoryPerm\s*\(/.test(l));
    });
    expect(callers).toEqual([]);
  });
});

describe('audit trail', () => {
  test('request, approval and rejection each leave an audit record', async () => {
    const bid = await restrictedBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    await approveDeclassify(sql, { request_id: r.request.id, decided_by: OFFICER });
    const ops = (await sql<Array<{ op: string; actor: string }>>`
      SELECT op, actor FROM audit_log WHERE op LIKE 'DECLASSIFY_%' ORDER BY ts, op`).map(x => `${x.op}:${x.actor}`);
    expect(ops).toContain(`DECLASSIFY_REQUESTED:${MAKER}`);
    expect(ops).toContain(`DECLASSIFY_APPROVED:${OFFICER}`);
  });

  test('DECLASSIFY_CAPS equals the route\'s anyCap judgement', async () => {
    // If the two disagree, eligible handlers are counted wrongly.
    const server = await Bun.file('src/server.ts').text();
    expect(server).toContain("anyCap(capsOf(c), 'admin:write', 'belief:declassify')");
    expect([...DECLASSIFY_CAPS].sort()).toEqual(['admin:*', 'admin:write', 'belief:declassify']);
  });
});

// Silences unused-import warnings.
void audit;
void setMemoryPerm;

describe('a capability is global — scope is decided by the source ACL', () => {
  // Two department heads hold the same capability — the capability alone must not let one handle a relaxation request for another department's belief.
  const FIN = 'agent:finance-lead';
  const MKT = 'agent:marketing-lead';

  async function financeBelief(): Promise<string> {
    const id = await believe(sql, {
      user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: await anchor('fin anchor'),
      content: 'merger closes in Q3', confidence: 0.9, source_resources: [FILE_A, FILE_B],
    });
    for (const v of [MAKER, FIN]) {          // MKT is given no grant.
      for (const r of [FILE_A, FILE_B]) {
        await grantAgentResource(sql, { agent_id: v, resource_id: r, actor: 'admin' });
      }
    }
    await recordCapSighting(sql, { org_id: ORG, agent_id: FIN, caps: ['belief:declassify'] });
    await recordCapSighting(sql, { org_id: ORG, agent_id: MKT, caps: ['belief:declassify'] });
    return id;
  }

  test('the marketing head **cannot approve** a finance request even with the capability', async () => {
    const bid = await financeBelief();
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만 근거다',
    });
    await expect(approveDeclassify(sql, { request_id: r.request.id, decided_by: MKT }))
      .rejects.toThrow(/clearance/);
    const ok = await approveDeclassify(sql, { request_id: r.request.id, decided_by: FIN });
    expect(ok.derived_belief_id).toBeTruthy();
  });

  test('it is not visible in the queue either (blocking the decision is useless if the content leaks)', async () => {
    const bid = await financeBelief();
    await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER,
      reason: '합병 종결 시점은 A파일에만 있다',      // the reason text itself is confidential
    });
    const mkt = await listDeclassifyRequests(sql, { org_id: ORG, viewer: MKT });
    expect(mkt).toEqual([]);
    const fin = await listDeclassifyRequests(sql, { org_id: ORG, viewer: FIN });
    expect(fin.length).toBe(1);
    expect(fin[0]!.reason).toContain('합병');
  });

  test('the requester always sees their own request', async () => {
    const bid = await financeBelief();
    await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'A만',
    });
    expect((await listDeclassifyRequests(sql, { org_id: ORG, viewer: MAKER })).length).toBe(1);
  });

  test('"serviceable" is counted per belief (counting only capabilities gives a false positive)', async () => {
    const bid = await financeBelief();
    const orgWide = await serviceability(sql, { org_id: ORG });
    expect(orgWide.seen_agents.sort()).toEqual([FIN, MKT].sort());
    const scoped = await serviceability(sql, { org_id: ORG, belief_memory_id: bid });
    expect(scoped.capable_agents).toEqual([FIN]);
    expect(scoped.unserviceable).toBe(false);
  });

  test('unserviceable when **nobody can see the belief**, even if capability holders exist', async () => {
    const bid = await believe(sql, {
      user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: await anchor('orphan anchor'),
      content: 'orphaned secret', confidence: 0.9, source_resources: [FILE_A],
    });
    await grantAgentResource(sql, { agent_id: MAKER, resource_id: FILE_A, actor: 'admin' });
    await recordCapSighting(sql, { org_id: ORG, agent_id: MKT, caps: ['belief:declassify'] });
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [], requested_by: MAKER, reason: '공개 필요',
    });
    expect(r.serviceability.seen_agents).toEqual([MKT]);
    expect(r.serviceability.capable_agents).toEqual([]);
    expect(r.serviceability.unserviceable).toBe(true);
    const rows = await sql<Array<{ target_id: string }>>`
      SELECT target_id FROM audit_log WHERE op = 'DECLASSIFY_UNSERVICEABLE'`;
    expect(rows.map(x => x.target_id)).toEqual([r.request.id]);
  });

  test('the reason does not enter the attention meta (the briefing is read by the whole org)', async () => {
    const bid = await financeBelief();
    const secret = '합병 종결 시점은 A파일에만 있다';
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: secret,
    });
    const [ai] = await sql<Array<{ meta_json: Record<string, unknown> }>>`
      SELECT meta_json FROM attention_items WHERE type = 'DECLASSIFY_REQUEST' AND ref_id = ${r.request.id}`;
    const blob = JSON.stringify(ai!.meta_json);
    expect(blob).not.toContain(secret);
    expect(blob).not.toContain(bid);
    expect(String(ai!.meta_json['title'] ?? '')).not.toContain(secret);
  });
});

describe('queue health counts "zero eligible handlers" per belief', () => {
  test('when capability holders exist but none can see the source, it shows as a blocked count', async () => {
    const MKT = 'agent:marketing-lead';
    await recordCapSighting(sql, { org_id: ORG, agent_id: MKT, caps: ['belief:declassify'] });
    const bid = await believe(sql, {
      user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: await anchor('fin2'),
      content: 'finance secret', confidence: 0.9, source_resources: [FILE_A],
    });
    await grantAgentResource(sql, { agent_id: MAKER, resource_id: FILE_A, actor: 'admin' });
    const r = await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [], requested_by: MAKER, reason: '공개 필요',
    });
    const h = await queueHealth(sql, { org_id: ORG });
    expect(h.pending).toBe(1);
    expect(h.serviceability.unserviceable).toBe(false);
    expect(h.unserviceable_pending).toBe(1);
    expect(h.unserviceable_ids).toEqual([r.request.id]);
  });

  test('the blocked count is 0 when a capability holder who can see it exists', async () => {
    const FIN = 'agent:finance-lead';
    await recordCapSighting(sql, { org_id: ORG, agent_id: FIN, caps: ['belief:declassify'] });
    const bid = await believe(sql, {
      user_id: ORG, org_id: ORG, holder: MAKER, agent_id: MAKER, parent_id: await anchor('fin3'),
      content: 'finance secret', confidence: 0.9, source_resources: [FILE_A],
    });
    for (const v of [MAKER, FIN]) await grantAgentResource(sql, { agent_id: v, resource_id: FILE_A, actor: 'admin' });
    await requestDeclassify(sql, {
      org_id: ORG, belief_memory_id: bid, to_resources: [], requested_by: MAKER, reason: '공개 필요',
    });
    const h = await queueHealth(sql, { org_id: ORG });
    expect(h.unserviceable_pending).toBe(0);
  });

  test('DQ-CS1: a failed sighting write is retried by the next request', async () => {
    const down = (() => { throw new Error('database unavailable'); }) as unknown as DB;
    expect(await recordCapSighting(down, { org_id: ORG, agent_id: OFFICER, caps: ['belief:declassify'] })).toBe(0);
    expect(await recordCapSighting(sql, { org_id: ORG, agent_id: OFFICER, caps: ['belief:declassify'] })).toBe(1);
    expect((await serviceability(sql, { org_id: ORG })).seen_agents).toEqual([OFFICER]);
    expect(await recordCapSighting(sql, { org_id: ORG, agent_id: OFFICER, caps: ['belief:declassify'] })).toBe(0);
  });
});
