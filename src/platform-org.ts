import type { DB } from './db.ts';
import { listOrgs } from './perms.ts';

export interface PlatformOrg {
  /** SEDEON_PLATFORM_ORG, or else the only organization on the server; null when there are several and none is set. */
  id: string | null;
  pinned: boolean;
  orgs: number;
}

/** The organization that acts for the whole server — it installs extensions and may use the server-wide connector tokens. */
export async function platformOrg(sql: DB, env: NodeJS.ProcessEnv = process.env): Promise<PlatformOrg> {
  const pinned = env['SEDEON_PLATFORM_ORG']?.trim();
  const orgs = await listOrgs(sql);
  if (pinned) return { id: pinned, pinned: true, orgs: orgs.length };
  return { id: orgs.length === 1 ? orgs[0]!.id : null, pinned: false, orgs: orgs.length };
}
