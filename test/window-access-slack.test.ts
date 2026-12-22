import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { setSlackInstall, getSlackInstallByOrg, listSlackInstallsByOrg, deleteSlackInstallsByOrg, getSlackInstall } from '../src/slack-install.ts';

const KEK = Buffer.alloc(32, 4);
afterAll(async () => { await closeTestDb(); });

describe('several installs in one org', () => {
  test('the list returns all (most recent first) · a single lookup returns the most recent install', async () => {
    const sql = await openTestDb();
    const t = now();
    await setSlackInstall(sql, { slack_team_id: 'T_OLD', org_id: 'org:sw', bot_token: 'xoxb-old', team_name: 'old', kek: KEK, ts: t - 1_000 });
    await setSlackInstall(sql, { slack_team_id: 'T_NEW', org_id: 'org:sw', bot_token: 'xoxb-new', team_name: 'new', kek: KEK, ts: t });
    await setSlackInstall(sql, { slack_team_id: 'T_ELSE', org_id: 'org:else', bot_token: 'xoxb-else', kek: KEK, ts: t });
    expect((await listSlackInstallsByOrg(sql, 'org:sw')).map(i => i.slack_team_id)).toEqual(['T_NEW', 'T_OLD']);
    expect((await getSlackInstallByOrg(sql, 'org:sw'))?.slack_team_id).toBe('T_NEW');
    expect(await listSlackInstallsByOrg(sql, 'org:none')).toEqual([]);
  });

  test('release deletes all installs of that org and returns the deleted team_ids · other orgs remain', async () => {
    const sql = await openTestDb();
    const t = now();
    await setSlackInstall(sql, { slack_team_id: 'T_B', org_id: 'org:sw', bot_token: 'xoxb-b', kek: KEK, ts: t });
    await setSlackInstall(sql, { slack_team_id: 'T_A', org_id: 'org:sw', bot_token: 'xoxb-a', kek: KEK, ts: t });
    await setSlackInstall(sql, { slack_team_id: 'T_ELSE', org_id: 'org:else', bot_token: 'xoxb-else', kek: KEK, ts: t });
    expect(await deleteSlackInstallsByOrg(sql, 'org:sw')).toEqual(['T_A', 'T_B']);
    expect(await listSlackInstallsByOrg(sql, 'org:sw')).toEqual([]);
    expect(await getSlackInstallByOrg(sql, 'org:sw')).toBeNull();
    expect((await getSlackInstall(sql, 'T_ELSE'))?.org_id).toBe('org:else');
    expect(await deleteSlackInstallsByOrg(sql, 'org:sw')).toEqual([]);
  });
});
