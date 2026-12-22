import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { targetOrg, inCallerOrg, agentInCallerOrg, outsideOrgText, type OrgScopedKind } from '../src/org-scope.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const KINDS: OrgScopedKind[] = ['task', 'objective', 'kr', 'metric', 'node', 'memory', 'challenge', 'migration_plan', 'review', 'dimension', 'declassify', 'action', 'meeting', 'message', 'suspension_request', 'binding'];

describe('shared organization boundary gate', () => {
  test('for each kind, the lookup matches the real table and column (unknown id → found=false)', async () => {
    const sql = await openTestDb();
    for (const k of KINDS) expect(await targetOrg(sql, k, 'NO-SUCH-ID-00000000000000000')).toEqual({ found: false, org: null });
  });

  test('same organization · other organization · missing row · caller without an organization · empty organization column', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:os-a', ['agent:os-a1']);
    await seedOrg(sql, 'org:os-b', ['agent:os-b1']);
    const t = await enqueueTask(sql, { org_id: 'org:os-a', kind: 'work', ref: 'os-1' });
    const g = await enqueueTask(sql, { kind: 'work', ref: 'os-global' });
    expect(await inCallerOrg(sql, 'task', t.id, 'org:os-a')).toBe(true);
    expect(await inCallerOrg(sql, 'task', t.id, 'org:os-b')).toBe(false);
    expect(await inCallerOrg(sql, 'task', 'NO-SUCH', 'org:os-a')).toBe(false);
    expect(await inCallerOrg(sql, 'task', t.id, undefined)).toBe(true);     // caller without an organization — passes if the row exists (same as taskOrgScope)
    expect(await inCallerOrg(sql, 'task', 'NO-SUCH', undefined)).toBe(false);
    expect(await inCallerOrg(sql, 'task', g.id, 'org:os-a')).toBe(false);  // empty organization column = outside for a caller that has an organization (same answer as the read side)
    expect(await agentInCallerOrg(sql, 'agent:os-a1', 'org:os-a')).toBe(true);
    expect(await agentInCallerOrg(sql, 'agent:os-a1', 'org:os-b')).toBe(false);
    expect(outsideOrgText('task', 'X1')).toBe('no task X1 in this organization');
  });

  test('structural guard — a route that takes an id in its path checks the organization first (or has a reason written down)', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'server.ts'), 'utf8');
    const re = /app\.(get|post|put|delete|patch)\('(\/api\/[^']*:[A-Za-z_]+[^']*)'/g;
    const GUARDS = ['outsideOrg(', 'outsideOrgAgent(', 'outsideOrgParam(', 'meetingOutsideScope(', 'requireInOrg(', 'messageOfOtherOrg(', 'actionActor(', 'agentInCallerOrg(', 'attachmentInOrg(', 'platformOrgRefusal('];
    const missing: string[] = [];
    const all: string[] = [];
    for (const m of src.matchAll(re)) {
      const key = `${m[1]!.toUpperCase()} ${m[2]}`;
      all.push(key);
      const start = m.index!;
      const next = src.indexOf('\n  app.', start + 10);
      const body = src.slice(start, next < 0 ? undefined : next);
      if (GUARDS.some((g) => body.includes(g))) continue;
      if (ALLOW[key]) continue;
      missing.push(key);
    }
    expect(missing).toEqual([]);
    expect(Object.keys(ALLOW).filter((k) => !all.includes(k))).toEqual([]);
  });
});

// Routes that check the organization some other way than the shared gate — the reason is written down.
const ALLOW: Record<string, string> = {
  'GET /api/tasks/:id': 'token organization in getTaskDetail (taskOrgScope)',
  'POST /api/tasks/:id/claim': 'claim CAS and the reason lookup share the same organization scope (visibleWhere · claimTaskDetailed)',
  'POST /api/tasks/:id/complete': 'only returns 410 (no lookup)',
  'GET /api/objectives/:id/alignment': 'getObjectiveAlignmentView(organization, id)',
  'GET /api/planning/objectives/:id/reviews': 'filters the lookup by the token organization',
  'POST /api/planning/objectives/:ref/reject': 'finds the ref inside the token organization',
  'POST /api/planning/review-requests/:id/accept': 'filters the lookup by the token organization',
  'POST /api/planning/review-requests/:id/reject': 'filters the lookup by the token organization',
  'POST /api/planning/reviews/:id/reply': 'filters the lookup by the token organization',
  'GET /api/memories/:id': 'token organization in getMemory',
  'GET /api/meetings/:id': 'meetingInScope(token organization · attendee)',
  'GET /api/isolations/:id': 'isolation lookup uses the token organization (member-isolation · another organization is 404)',
  'GET /api/oauth/requests/:id': 'a connection request belongs to no organization until it is approved — its id is a random secret carried only in the consent link; approving binds the connection to the token organization (oauth.approveRequest)',
  'POST /api/oauth/requests/:id/approve': 'same — the connection is made in the approver\'s token organization; the approver, and a resident it connects, must be members of it (oauth.approveRequest)',
  'POST /api/oauth/requests/:id/deny': 'same — declining records only who declined',
  'POST /api/oauth/grants/:id/revoke': 'revokeGrantBy finds the connection by id and answers 404 for one of another organization (oauth.ts)',
  'POST /api/isolations/:id/decide': 'decideIsolation finds by id and organization',
  'GET /api/urgent-reports/:id': 'filters the lookup by the token organization',
  'GET /api/urgent-reports/:id/detail': 'filters the lookup by the token organization',
  'POST /api/urgent-reports/:id/refs': 'filters the lookup by the token organization',
  'POST /api/urgent-reports/:id/respond': 'filters the lookup by the token organization',
  'POST /api/stop-cords/:id/decide': 'filters the lookup by the token organization',
  'POST /api/agents/:id/resume': 'checks the target is a member of the token organization (assertGovernanceActor)',
  'POST /api/agents/:id/suspend': 'checks the target is a member of the token organization (assertGovernanceActor)',
  'POST /api/agents/:id/revoke-tokens': 'checks the target is a member of the token organization',
  'POST /api/agents/:id/suspension-requests': 'checks the target is a member of the token organization',
  'GET /api/needs/:id/revive': 'filters the lookup by the token organization',
  'POST /api/needs/:id/implementations': 'filters the lookup by the token organization',
  'POST /api/needs/:id/retire': 'filters the lookup by the token organization',
  'POST /api/needs/:id/revive': 'filters the lookup by the token organization',
  'POST /api/needs/implementations/:id/unlink': 'filters the lookup by the token organization',
  'GET /api/pack-applications/:id/decisions': '404 if the organization of the applied row ≠ token organization',
  'GET /api/pack-applications/:id/items': '404 if the organization of the applied row ≠ token organization',
  'POST /api/pack-candidates/:id/decide': '404 if the organization of the candidate ≠ token organization',
  'POST /api/packs/:name/apply': 'applies to the token organization',
  'POST /api/platform/gaps/:id/corroborate': 'filters the lookup by the token organization',
  'POST /api/platform/gaps/:id/verify': 'filters the lookup by the token organization',
  'POST /api/platform/gaps/:id/withdraw': 'filters the lookup by the token organization',
  'POST /api/resolutions/:id/ratify': 'token organization in ratifyResolution',
  'POST /api/resolutions/:id/reject': 'token organization in rejectResolution',
  'POST /api/adapter-tools/:name': 'the tool call context is the token organization (install · allocation · resident credentials)',
  'GET /api/service-agents/:id/credentials': '404 if the organization of the principal ≠ token organization',
  'DELETE /api/service-agents/:id/credentials/:credId': 'the revoke query matches the path resident and the token org',
 'GET /api/orgs/:id/credentials': 'outsideOrgParam inside listCredentialsRoute',
 'POST /api/orgs/:id/credentials': 'credOrgMismatch inside putCredentialRoute (refuses path organization ≠ token organization)',
 'DELETE /api/orgs/:id/credentials/:credId': 'outsideOrgParam, then the revoke query matches the path org (org-level credentials only)',
  'DELETE /api/tokens/:jti': '404 if the organization of the issuance record ≠ token organization (same as a missing token)',
  'POST /api/external/sources/:key/binding/confirm': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/binding/propose': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/mode': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/push-secrets': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/push-secrets/retire': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/remove': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/restore': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/resync': 'sourceCall — only sources of the token organization',
  'POST /api/external/sources/:key/urgent-rule': 'sourceCall — only sources of the token organization',
  'POST /api/inbound/:push_id': 'webhook authenticated by a per-source secret, not a token (push_id decides the source and organization)',
  'GET /api/orgs/:id/jwks': 'public verification key (not secret)',
  'GET /api/adapters/:provider/history': 'read — install records of server-wide extensions (changes nothing · the way to change is platformOrgRefusal)',
  'GET /api/connectors/:kind/history': 'read — install records of server-wide extensions (changes nothing)',
};
