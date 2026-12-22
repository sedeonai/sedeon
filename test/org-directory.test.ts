import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { addOrgMember, listOrgDirectory } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { getOrgPreamble, setOrgMemory, DIRECTORY_INLINE_BUDGET } from '../src/org.ts';

afterAll(async () => { await closeTestDb(); });
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function resident(sql: SQL, org: string, id: string, opts: {
  name?: string; purpose?: string; role?: string; caps?: string[]; status?: 'active' | 'suspended';
} = {}): Promise<void> {
  await registerAgent(sql, {
    agent_id: id, display_name: opts.name ?? id, kind: 'service', ...(opts.purpose ? { purpose: opts.purpose } : {}),
    org_id: org, created_by: 'user:founder',
    ...(opts.caps ? { execution_profile: { caps: opts.caps } } : {}),
  });
  if (opts.status === 'suspended') await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = ${id}`;
  await addOrgMember(sql, org, id, 'user:founder', now(), opts.role ? { directory_role: opts.role } : {});
}

describe('organization directory (layer A)', () => {
  test('does not cross the org boundary · ids without a registry are not shown · suspended ones are left out', async () => {
    const sql = await openTestDb();
    const ORG = 'org:dir-1', OTHER = 'org:dir-1-other';
    await resident(sql, ORG, 'agent:a');
    await resident(sql, ORG, 'agent:gone', { status: 'suspended' });
    await resident(sql, OTHER, 'agent:elsewhere');
    // An id with membership but no registry row (agent:okr looks like this) — it must drop out through the single rule "only what is declared is shown", with no hard-coded denylist.
    await addOrgMember(sql, ORG, 'agent:okr', 'system', now());

    const dir = await listOrgDirectory(sql, { org_id: ORG, viewer: 'agent:a' });
    expect(dir.map(d => d.agent_id)).toEqual(['agent:a']);
  });

  test('directory_role is not derived from capabilities (regression guard)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:dir-2';
    // Holding okr:ratify without being given a role must not make it 'Authority'.
    await resident(sql, ORG, 'agent:powerful', { caps: ['okr:write', 'okr:ratify', 'admin:write'] });
    await resident(sql, ORG, 'agent:labeled', { caps: ['memory:read'], role: 'Authority' });

    const dir = await listOrgDirectory(sql, { org_id: ORG, viewer: 'agent:labeled' });
    const byId = new Map(dir.map(d => [d.agent_id, d]));
    expect(byId.get('agent:powerful')!.directory_role).toBeNull();
    expect(byId.get('agent:labeled')!.directory_role).toBe('Authority');
  });

  test('the viewer comes first — "what is my role here" is the first line', async () => {
    const sql = await openTestDb();
    const ORG = 'org:dir-3';
    for (const id of ['agent:z', 'agent:a', 'agent:m']) await resident(sql, ORG, id);
    const dir = await listOrgDirectory(sql, { org_id: ORG, viewer: 'agent:m' });
    expect(dir[0]!.agent_id).toBe('agent:m');
  });

  test('the preamble carries the member block and the lookup pointer together', async () => {
    const sql = await openTestDb();
    const ORG = 'org:dir-4';
    await setOrgMemory(sql, { user_id: ORG, kind: 'mission', content: 'm' });
    await resident(sql, ORG, 'agent:a', { name: 'A', role: 'Builder', purpose: '실행' });
    await resident(sql, ORG, 'user:founder', { name: '하늘', role: 'Authority', purpose: '목표 채택' });

    const pre = await getOrgPreamble(sql, ORG, { agent_id: 'agent:a' });
    expect(pre).toContain('## Organization Members (2)');
    expect(pre).toContain('user:founder — 하늘 [Authority]');
    expect(pre).toContain('org.directory');
    expect(pre).toContain('a role label is not a permission');
  });

  test('when the directory exceeds the budget, only the data shrinks and the pointer stays (regression guard)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:dir-5';
    await setOrgMemory(sql, { user_id: ORG, kind: 'mission', content: 'm' });
    for (let i = 0; i < 30; i++) {
      await resident(sql, ORG, `agent:resident-${String(i).padStart(2, '0')}`, {
        name: `Resident ${i}`, role: 'Builder', purpose: '아주 긴 목적 문장을 넣어 문자 예산을 넘긴다'.repeat(2),
      });
    }
    const pre = await getOrgPreamble(sql, ORG, { agent_id: 'agent:resident-00' });
    expect(pre).toContain('## Organization Members (30)');
    expect(pre).toContain('org.directory');
    expect(pre).not.toContain('agent:resident-29');
    const block = pre.split('## Organization Members')[1]!;
    expect(block.length).toBeLessThan(DIRECTORY_INLINE_BUDGET);
  });
});
