import { generateTestKeyPair, issueToken } from '../../src/auth.ts';
import { ensureOrg, addOrgMember } from '../../src/perms.ts';
import { ulid, contentHash, now } from '../../src/db.ts';
import type { DB } from '../../src/db.ts';
import { startServer } from '../../src/server.ts';
import type { CryptoKey } from 'jose';

/** port:0 lets the OS assign a free port — no port collisions. */
export async function startTestServer(sql: DB, publicKey: CryptoKey | Uint8Array): Promise<{
  handle: Awaited<ReturnType<typeof startServer>>; base: string;
}> {
  const handle = await startServer({ sql, publicKey, port: 0 });
  return { handle, base: `http://localhost:${handle.server.port}` };
}

export type Keys = Awaited<ReturnType<typeof generateTestKeyPair>>;
export const makeKeys = (): Promise<Keys> => generateTestKeyPair();

export async function mintToken(
  sql: DB, keys: Keys,
  opts: { sub: string; caps: string[]; org?: string; ttl_sec?: number },
): Promise<string> {
  const { token } = await issueToken(sql, {
    sub: opts.sub, caps: opts.caps, ttl_sec: opts.ttl_sec ?? 3600,
    privateKey: keys.privateKey, ...(opts.org ? { org: opts.org } : {}),
  });
  return token;
}

export async function seedOrg(sql: DB, org_id: string, members: string[]): Promise<void> {
  await ensureOrg(sql, org_id, org_id);
  for (const m of members) await addOrgMember(sql, org_id, m, 'system:test');
}

/** topic is written in English for FTS matching. */
export async function insertFact(
  sql: DB, opts: { org_id: string; topic: string; id?: string },
): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.org_id}, ${opts.org_id}, NULL, 'semantic', 'session', 'fact',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

export async function insertBelief(
  sql: DB,
  opts: { org_id: string; parent_id: string; holder: string; topic: string; id?: string; confidence?: number; canon?: boolean; warrant?: string; embedding?: number[]; minted_by?: string; grounded?: boolean },
): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  const merged = {
    ...(opts.canon ? { canon: true, canon_at: t, canon_by: opts.holder } : {}),
    ...(opts.warrant ? { warrant: opts.warrant } : {}),
    ...(opts.minted_by ? { provenance: { minted_by: opts.minted_by } } : {}),
  };
  const meta = Object.keys(merged).length > 0 ? merged : null;
  // A DIRECT warrant must be backed by source_event_ids — a DIRECT without grounds is demoted in verification.
  const eventIds: string[] = [];
  if (opts.grounded) {
    const evId = ulid(t);
    await sql`
      INSERT INTO events (id, ts, recorded_at, agent_id, user_id, org_id, session_id, kind, content, content_hash, meta_json)
      VALUES (${evId}, ${t}, ${t}, ${opts.holder}, ${opts.org_id}, ${opts.org_id}, NULL, 'observation',
              ${opts.topic}, ${contentHash('obs:' + id)},
              ${sql.json({ observe_parent: opts.parent_id, observation_type: opts.warrant ?? 'direct_observation' } as never)})
    `;
    eventIds.push(evId);
  }
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
       parent_id, holder, confidence, content_hash, created_at, valid_at, last_accessed,
       source_event_ids, storage_tier, meta_json)
    VALUES
      (${id}, ${opts.org_id}, ${opts.org_id}, NULL, 'semantic', 'session', 'belief',
       ${opts.topic}, ${opts.parent_id}, ${opts.holder}, ${opts.confidence ?? 0.8},
       ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json(eventIds)}, 'db_only', ${meta === null ? null : sql.json(meta)})
  `;
  if (opts.embedding) {
    await sql`UPDATE memories SET embedding = ${`[${opts.embedding.join(',')}]`}::vector WHERE id = ${id}`;
  }
  return id;
}
