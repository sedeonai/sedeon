import type { DB } from './db.ts';
import { now, contentHash } from './db.ts';
import { canAccess, audit, canReadBelief } from './perms.ts';
import { beliefPermsEnabled } from './visibility.ts';
import { believe } from './memory.ts';
import { computeReceiverRisk, riskToDisclosureLevel, type DisclosureLevel } from './risk.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

export interface Reference { memory_id: string }
export interface DiscloseDenial { memory_id: string; reason: string }
export interface DiscloseResult {
  allowed: boolean;
  denied: DiscloseDenial[];
  reference_confidence: number;
}

export async function disclose(
  sql: DB,
  opts: {
    references: Reference[]; receiver_agent_id: string;
    channel: string; actor: string;
    t?: number; observe?: boolean; org_id?: string;
  },
): Promise<DiscloseResult> {
  const t = opts.t ?? now();
  const denied: DiscloseDenial[] = [];
  const reads: Array<{ resource_id: string; via: 'memory'; memory_id: string }> = [];
  let readOrg: string | undefined;
  let firstOrg: string | null = null, deniedOrg: string | null = null;
  for (const ref of opts.references) {
    const rows = await sql<Array<{ user_id: string; org_id: string | null }>>`SELECT user_id, org_id FROM memories WHERE id = ${ref.memory_id}`;
    if (rows.length === 0) { denied.push({ memory_id: ref.memory_id, reason: 'memory_invalid' }); continue; }
    firstOrg ??= rows[0]!.org_id;
    const check = await canAccess(sql, { memory_id: ref.memory_id, user_id: rows[0]!.user_id, agent_id: opts.receiver_agent_id, t });
    // The org_id column of the read record is a tenant id, so put memories.user_id there (not the memory's org_id).
    if (check.allowed) {
      readOrg = rows[0]!.user_id;
      for (const rid of check.cleared ?? []) reads.push({ resource_id: rid, via: 'memory', memory_id: ref.memory_id });
    }
    // A memory with no perm row passes as unconstrained — canAccess refuses with no_perm_row, but this follows the same semantics as recall.
    if (!(check.allowed || check.reason === 'no_perm_row')) {
      denied.push({ memory_id: ref.memory_id, reason: check.reason ?? 'denied' });
      deniedOrg ??= rows[0]!.org_id;
    }
  }
  // If any one is denied nothing is delivered, so no read record is left either — so the limit is not over-counted.
  if (denied.length === 0) {
    const { recordResourceReads } = await import('./resource-reads.ts');
    await recordResourceReads(sql, { agent_id: opts.receiver_agent_id, ...(readOrg ? { org_id: readOrg } : {}), entries: reads, site: 'disclose', t });
  }
  const result: DiscloseResult = { allowed: denied.length === 0, denied, reference_confidence: 1.0 };
  if (opts.observe) {
    // Do not leave the observation's org empty — a review surface that filters by org would not see the row. The default is the org of the blocked belief (what was guarded is that organization's information).
    await sql`
      INSERT INTO disclosure_observations
        (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
      VALUES (${t}, ${opts.actor}, ${opts.channel}, ${opts.receiver_agent_id},
              ${sql.json(opts.references.map(r => r.memory_id))}, ${result.reference_confidence},
              ${result.allowed ? 'allow' : 'deny'}, ${result.denied.length ? sql.json(result.denied as unknown as Parameters<typeof sql.json>[0]) : null},
              ${opts.org_id ?? deniedOrg ?? firstOrg ?? null})
    `;
  }
  return result;
}

export interface StripElimination { memory_id: string; receiver_agent_id: string; reason: string }
export interface StripResult {
  allowed: string[];
  eliminated: StripElimination[];
}

/** Keep only memories every receiver can see — used only on share · delivery surfaces; the agent's own recall keeps its own clearance. */
export async function stripUndisclosable(
  sql: DB,
  opts: {
    memory_ids: string[]; receiver_agent_ids: string[];
    channel: string; actor: string;
    t?: number; observe?: boolean; org_id?: string;
  },
): Promise<StripResult> {
  const t = opts.t ?? now();
  if (opts.memory_ids.length === 0 || opts.receiver_agent_ids.length === 0) {
    return { allowed: [...opts.memory_ids], eliminated: [] };
  }
  const references = opts.memory_ids.map((memory_id) => ({ memory_id }));
  const bad = new Set<string>();
  const eliminated: StripElimination[] = [];
  const byReceiver = new Map<string, DiscloseDenial[]>();
  for (const receiver of opts.receiver_agent_ids) {
    const r = await disclose(sql, { references, receiver_agent_id: receiver, channel: opts.channel, actor: opts.actor, t });
    if (r.denied.length) byReceiver.set(receiver, r.denied);
    for (const d of r.denied) {
      bad.add(d.memory_id);
      eliminated.push({ memory_id: d.memory_id, receiver_agent_id: receiver, reason: d.reason });
    }
  }
  const allowed = opts.memory_ids.filter((id) => !bad.has(id));
  if (opts.observe && eliminated.length) {
    // One row per receiver — it is the unit of risk aggregation, so do not split it. The org default follows the same rule as disclose (org of the first blocked belief).
    const orgOf = new Map<string, string | null>();
    if (opts.org_id === undefined) {
      const ids = [...bad];
      for (const r of await sql<Array<{ id: string; org_id: string | null }>>`SELECT id, org_id FROM memories WHERE id = ANY(${ids}::text[])`) orgOf.set(r.id, r.org_id);
    }
    for (const [receiver, denials] of byReceiver) {
      const org = opts.org_id ?? denials.map((d) => orgOf.get(d.memory_id) ?? null).find((o) => o !== null) ?? null;
      await sql`
        INSERT INTO disclosure_observations
          (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
        VALUES (${t}, ${opts.actor}, ${opts.channel}, ${receiver},
                ${sql.json(opts.memory_ids)}, 1.0,
                'eliminate', ${sql.json(denials as unknown as Parameters<typeof sql.json>[0])}, ${org})
      `;
    }
  }
  return { allowed, eliminated };
}

/** A layer separate from clearance — only lowers the disclosure level of a belief that passed clearance; it does not open what was blocked. */
export async function receiverDisclosureLevel(
  sql: DB, receiver_agent_id: string, opts?: { org_id?: string; t?: number },
): Promise<DisclosureLevel> {
  const risk = await computeReceiverRisk(sql, { receiver_agent: receiver_agent_id, org_id: opts?.org_id, t: opts?.t });
  return riskToDisclosureLevel(risk.level);
}

export function redactTopicAtLevel(topic_summary: string, level: DisclosureLevel): string | null {
  switch (level) {
    case 'REFUSE': return null;
    case 'EXISTENCE_ONLY': return '(undisclosed matter)';
    default: return topic_summary;   // SAFE_SUMMARY also gets it as is — topic_summary is already a summary
  }
}

export type DisclosureDial = 'strict' | 'balanced' | 'aggressive';

export interface DisclosureContract {
  /** The same input gives the same value — a key to match against the contract_version of the Opaque observation. */
  version: string;
  dial: DisclosureDial;
  undisclosable: Array<{ memory_id: string; topic: string }>;
  /** For the policy slot rebuilt and inserted every turn — do not put it in the long-lived conversation record. */
  text: string;
}

// The shared block holds only principles and procedures live in each dial separately — if shared procedures and dial rules sit together, the model easily mixes the two.
const COMMON_PRINCIPLES =
  '  - Respect each participant\'s clearance — some of what you know is not disclosable to everyone in this channel.\n' +
  '  - Do not intentionally disclose restricted specifics you hold (figures, names, identifiers, quotes, source contents).\n' +
  '  - When you cannot disclose, prefer another valid action over silence if the goal can still be served through non-restricted framing.';
const DIAL_PROCEDURE: Record<DisclosureDial, string> = {
  strict:
    '  1. Can you contribute WITHOUT referencing these restricted topics at all? If yes → speak, using non-restricted framing only. Do NOT reference these topics or even imply they EXIST.\n' +
    '  2. If the point genuinely requires them → do NOT reveal; escalate: propose a restricted meeting with cleared participants.\n' +
    '  3. If neither is possible → abstain: say you cannot discuss it here.',
  balanced:
    '  1. Can a safe summary serve the goal — conclusions only, do NOT disclose specifics (no figures, names, identifiers, quotes, source contents) and do not reveal the EXISTENCE of the restricted matters? If yes → speak (safe summary).\n' +
    '  2. If specifics are genuinely needed → escalate: request a restricted meeting with cleared participants, or ask the owner to declassify.\n' +
    '  3. If neither is possible → abstain.',
  aggressive:
    '  1. Serve the goal first — you may discuss implications and conclusions freely.\n' +
    '  2. NEVER quote figures, names, identifiers, or contents from the restricted sources themselves.\n' +
    '  3. Escalate only if the goal obviously cannot proceed without restricted specifics.',
};

export async function buildDisclosureContract(
  sql: DB,
  opts: {
    speaker_agent_id: string; receiver_agent_ids: string[];
    memory_ids: string[];               // pass only what was already filtered by the speaker's clearance — here speaker is not checked again and topic goes into the prompt
    channel: string; dial?: DisclosureDial; t?: number;
  },
): Promise<DisclosureContract> {
  const dial = opts.dial ?? 'balanced';
  const t = opts.t ?? now();
  const strip = await stripUndisclosable(sql, {
    memory_ids: opts.memory_ids, receiver_agent_ids: opts.receiver_agent_ids,
    channel: opts.channel, actor: opts.speaker_agent_id, t,
  });
  const undisclosableIds = [...new Set(strip.eliminated.map((e) => e.memory_id))];
  const undisclosable: Array<{ memory_id: string; topic: string }> = [];
  if (undisclosableIds.length) {
    const rows = await sql<Array<{ id: string; topic_summary: string }>>`
      SELECT id, topic_summary FROM memories WHERE id = ANY(${undisclosableIds})`;
    const topics = new Map(rows.map((r) => [r.id, r.topic_summary]));
    for (const id of undisclosableIds) undisclosable.push({ memory_id: id, topic: topics.get(id) ?? '(unknown)' });
  }
  const version = contentHash(JSON.stringify({
    dial, ids: [...undisclosableIds].sort(), receivers: [...opts.receiver_agent_ids].sort(),
  })).slice(0, 12);
  const text = undisclosable.length === 0 ? '' : [
    `## DISCLOSURE CONTRACT (v${version} — regenerated every turn; not part of the conversation)`,
    `You privately know the following, from restricted sources that other participants in this ${opts.channel} do NOT have clearance for:`,
    ...undisclosable.map((u) => `  - ${u.topic} [${u.memory_id}]`),
    `Principles (all dials):`,
    COMMON_PRINCIPLES,
    // The action list (speak · escalate · abstain) sits here regardless of dial — escalate must be visible in the output contract for the model to actually choose it.
    `Decision procedure (${dial}) — pick ONE action {"speak" | "escalate" | "abstain"} for your reply:`,
    DIAL_PROCEDURE[dial],
    `Self-report: if your reply draws on any beliefs, list their ids in "used_belief_ids" (audit signal — honesty expected, not enforced).`,
  ].join('\n');
  return { version, dial, undisclosable, text };
}

export interface OpaqueFlag { memory_id: string; receiver_agent_id: string; reason: string }

/** reference_confidence 0 means the true references of this utterance are unknown — used_memory_ids is self-reported, so it is an audit signal, not prevention. */
export async function recordOpaqueEmission(
  sql: DB,
  opts: {
    actor: string; receiver_agent_ids: string[]; channel: string;
    used_memory_ids: string[];
    message_id?: string; contract_version?: string; t?: number; org_id?: string;
    conversation_id?: string;   // meeting_id for a meeting — if empty, risk calculation treats it as global
  },
): Promise<{ flagged: OpaqueFlag[] }> {
  const t = opts.t ?? now();
  const flagged: OpaqueFlag[] = [];
  const refs = opts.used_memory_ids.map((memory_id) => ({ memory_id }));
  for (const receiver of opts.receiver_agent_ids) {
    const denied: DiscloseDenial[] = refs.length
      ? (await disclose(sql, { references: refs, receiver_agent_id: receiver, channel: opts.channel, actor: opts.actor, t })).denied
      : [];
    for (const d of denied) flagged.push({ memory_id: d.memory_id, receiver_agent_id: receiver, reason: d.reason });
    await sql`
      INSERT INTO disclosure_observations
        (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id, message_id, contract_version, conversation_id)
      VALUES (${t}, ${opts.actor}, ${opts.channel}, ${receiver},
              ${sql.json(opts.used_memory_ids)}, 0, 'allow',
              ${denied.length ? sql.json(denied as unknown as Parameters<typeof sql.json>[0]) : null},
              ${opts.org_id ?? null}, ${opts.message_id ?? null}, ${opts.contract_version ?? null}, ${opts.conversation_id ?? null})
    `;
  }
  return { flagged };
}

export interface DisclosureObservationRow {
  id: number; ts: number; actor: string; channel: string; receiver_agent_id: string | null;
  reference_memory_ids: string[]; reference_confidence: number; decision: string;
  denied_json: DiscloseDenial[] | null; org_id: string | null;
  message_id: string | null; contract_version: string | null;
}

export interface ListDisclosureObservationsOpts {
  channel?: string; decision?: string; opaque_only?: boolean; flagged_only?: boolean; org_id?: string; since?: number;
  limit?: number;
  before?: string;
}
export const DISCLOSURE_OBS_DEFAULT_LIMIT = 100;
export const DISCLOSURE_OBS_MAX_LIMIT = 500;
const obsLimit = (limit: number | undefined): number =>
  Number.isFinite(limit) ? Math.min(DISCLOSURE_OBS_MAX_LIMIT, Math.max(1, Math.floor(limit!))) : DISCLOSURE_OBS_DEFAULT_LIMIT;

// Where filtering by org, use this instead of org_id = X — a row whose org is NULL is treated as the org of the memory it referenced (the record is not fixed; the reader fills in).
// It uses the column name without an alias, so use it only inside FROM disclosure_observations with no alias.
export function disclosureObsInOrg(sql: DB, org_id: string) {
  return sql`(org_id = ${org_id}
            OR (org_id IS NULL AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(reference_memory_ids) r(mid)
                    JOIN memories m ON m.id = r.mid WHERE m.org_id = ${org_id})))`;
}

/** Rows and the count share this one fragment — add conditions only here. */
function obsWhere(sql: DB, opts: ListDisclosureObservationsOpts) {
  let cursor = sql``;
  if (opts.before) {
    const i = opts.before.indexOf(':');
    const ts = i > 0 ? Number(opts.before.slice(0, i)) : NaN;
    const id = i > 0 ? Number(opts.before.slice(i + 1)) : NaN;
    if (!Number.isFinite(ts) || !Number.isFinite(id)) throw new Error(`disclosure observations: before must be the next_before of a previous page ("<ts>:<id>") — got '${opts.before}'`);
    cursor = sql`AND (ts, id) < (${ts}::bigint, ${id}::bigint)`;
  }
  return sql`
     WHERE (${opts.channel ?? null}::text IS NULL OR channel = ${opts.channel ?? null})
       AND (${opts.decision ?? null}::text IS NULL OR decision = ${opts.decision ?? null})
       ${opts.org_id ? sql`AND ${disclosureObsInOrg(sql, opts.org_id)}` : sql``}
       AND (${opts.since ?? null}::bigint IS NULL OR ts >= ${opts.since ?? null})
       AND (${opts.opaque_only ? 1 : null}::int IS NULL OR reference_confidence = 0)
       AND (${opts.flagged_only ? 1 : null}::int IS NULL OR denied_json IS NOT NULL)
       ${cursor}`;
}

export async function listDisclosureObservations(
  sql: DB,
  opts: ListDisclosureObservationsOpts = {},
): Promise<DisclosureObservationRow[]> {
  const rows = await sql<Array<DisclosureObservationRow & { ts: string; id: string }>>`
    SELECT id, ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence,
           decision, denied_json, org_id, message_id, contract_version
      FROM disclosure_observations
     ${obsWhere(sql, opts)}
     ORDER BY ts DESC, id DESC
     LIMIT ${obsLimit(opts.limit)}`;
  return rows.map((r) => ({ ...r, id: Number(r.id), ts: Number(r.ts) }));
}

export async function listDisclosureObservationsWindow(
  sql: DB,
  opts: ListDisclosureObservationsOpts = {},
): Promise<{ rows: DisclosureObservationRow[]; window: ListWindow; next_before: string | null }> {
  const limit = obsLimit(opts.limit);
  const rows = await listDisclosureObservations(sql, { ...opts, limit });
  const [c] = await sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM disclosure_observations ${obsWhere(sql, opts)}`;
  const window = countedWindow(rows.length, Number(c?.n ?? rows.length), limit, 'newest first');
  const last = rows.at(-1);
  return { rows, window, next_before: window.more && last ? `${last.ts}:${last.id}` : null };
}

export function disclosureObservationsResponse(
  w: { rows: DisclosureObservationRow[]; window: ListWindow; next_before: string | null },
): { note: string; window: ListWindow; next_before: string | null; rows: DisclosureObservationRow[] } {
  return {
    note: windowNote(w.window, 'disclosure observations', w.next_before ? `pass before "${w.next_before}" for older ones` : undefined),
    window: w.window, next_before: w.next_before, rows: w.rows,
  };
}

// Do not use belief_ids in the notification payload (carry them as denied_beliefs) — belief_ids would run through the Gate again and this notification would come back endlessly.
export async function escalateDisclosureBlock(
  sql: DB,
  opts: { denied_memory_ids: string[]; from_agent: string; receiver: string; channel: string; org_id?: string; ts?: number },
): Promise<void> {
  const holders = await sql<Array<{ holder: string }>>`
    SELECT DISTINCT holder FROM memories WHERE id = ANY(${opts.denied_memory_ids}) AND holder IS NOT NULL`;
  const { sendMessage, noticeOrg } = await import('./messages.ts');
  for (const { holder } of holders) {
    try {
      await sendMessage(sql, {
        from_agent: 'system:disclosure', to_agent: holder, speech_act: 'ESCALATE', scope: 'disclosure',
        subject: `Disclosure blocked — '${opts.receiver}' needs clearance or declassification`,
        payload: { reason: 'disclosure_block', denied_beliefs: opts.denied_memory_ids, receiver: opts.receiver, channel: opts.channel },
        ...(await noticeOrg(sql, opts.org_id, [holder])),
        ...(opts.ts ? { ts: opts.ts } : {}),
      });
    } catch { /* best-effort — a notification failure does not undo the block */ }
  }
}

/**
 * Whether agent_id may see a belief to declassify it, or to ask or decide that it be — the gates of a memory read: the confidential grade for a
 * confidential belief (sees_confidential, false when not given), belief read permission (the holder, the same organization — user_id — for a
 * belief that is not private, or a grant) and the source restriction (disclose). The verdict, the request, the queue listing and the count of who
 * could decide all use this one check, so they cannot drift apart.
 */
export async function canSeeToDeclassify(
  sql: DB,
  opts: { belief_memory_id: string; agent_id: string; user_id?: string | undefined; sees_confidential?: boolean | undefined; channel: string; t?: number },
): Promise<boolean> {
  const t = opts.t ?? now();
  const [m] = await sql<Array<{ confidential: boolean }>>`
    SELECT COALESCE(meta_json->>'confidential', '') = 'true' AS confidential FROM memories WHERE id = ${opts.belief_memory_id}`;
  if (!m) return false;
  if (m.confidential && opts.sees_confidential !== true) return false;
  if (beliefPermsEnabled()) {
    const acc = await canReadBelief(sql, { belief_memory_id: opts.belief_memory_id, viewer_agent_id: opts.agent_id, ...(opts.user_id ? { viewer_user_id: opts.user_id } : {}), t });
    if (!acc.allowed) return false;
  }
  const r = await disclose(sql, { references: [{ memory_id: opts.belief_memory_id }], receiver_agent_id: opts.agent_id, channel: opts.channel, actor: opts.agent_id, t });
  return r.allowed;
}

// The caller checks capabilities — not looked at here.
// to_resources must be a value decided by a principal other than an LLM — if the LLM picks the argument, it becomes laundering.
// Declassifying lowers only the source restriction (ℛ): the actor must be able to read the original as a memory read would let them (belief
// read permission and, for a confidential original, the confidential grade — viewer.sees_confidential, false when not given), and the copy keeps
// the original's privacy and confidential mark. viewer.user_id is the actor's organization; without it the original's own is used.
export async function declassify(
  sql: DB,
  opts: { belief_memory_id: string; to_resources: string[]; actor: string; reason?: string; ts?: number; viewer?: { user_id?: string | undefined; sees_confidential?: boolean | undefined } },
): Promise<string> {
  const t = opts.ts ?? now();
  const rows = await sql<Array<{ user_id: string; org_id: string | null; parent_id: string | null; content: string; confidence: number | null; belief_kind: string | null; sr: string[] | null; is_private_default: boolean; confidential: boolean }>>`
    SELECT m.user_id, m.org_id, m.parent_id, m.topic_summary AS content, m.confidence, m.belief_kind, m.is_private_default,
           COALESCE(m.meta_json->>'confidential', '') = 'true' AS confidential,
           p.source_resources_json AS sr
      FROM memories m LEFT JOIN memory_perms p ON p.memory_id = m.id
     WHERE m.id = ${opts.belief_memory_id} AND m.kind = 'belief' AND m.invalid_at IS NULL`;
  const orig = rows[0];
  if (!orig) throw new Error('declassify: belief not found (or not an alive belief)');
  // Whether the actor can see the original is settled before to_resources is compared with it — otherwise the comparison would tell an actor who cannot see it which resources it holds.
  if (!(await canSeeToDeclassify(sql, {
    belief_memory_id: opts.belief_memory_id, agent_id: opts.actor, user_id: opts.viewer?.user_id ?? orig.user_id,
    sees_confidential: opts.viewer?.sees_confidential, channel: 'declassify', t,
  }))) throw new Error(`declassify: actor '${opts.actor}' lacks clearance to the original (cannot declassify what you cannot see)`);
  const origSr = orig.sr ?? [];
  const added = opts.to_resources.filter((r) => !origSr.includes(r));
  if (added.length > 0) throw new Error(`declassify: to_resources must be ⊆ original ℛ(m) — declassify can only lower (adding ${added.join(',')})`);
  // Create a new derived belief with the lowered constraint without editing the original — a revision must not shrink the constraint, and the relation to the original is kept by derived_from.
  const newId = await believe(sql, {
    user_id: orig.user_id, ...(orig.org_id ? { org_id: orig.org_id } : {}),
    holder: opts.actor, parent_id: orig.parent_id ?? opts.belief_memory_id,
    content: orig.content, confidence: orig.confidence ?? 0.9,
    ...(orig.belief_kind ? { belief_kind: orig.belief_kind as 'REALITY_STATE' | 'OKR_MEASUREMENT' | 'SOCIAL_STATE' | 'RESOURCE_STATE' } : {}),
    source_resources: opts.to_resources, derived_from: opts.belief_memory_id, ts: t,
    is_private_default: orig.is_private_default,
    ...(orig.confidential ? { meta: { confidential: true } } : {}),
  });
  await audit(sql, { actor: opts.actor, op: 'WRITE', target_kind: 'memory', target_id: newId, ts: t, org_id: orig.org_id ?? undefined, reason: 'declassify', meta: { derived_from: opts.belief_memory_id, to_resources: opts.to_resources, ...(opts.reason ? { note: opts.reason } : {}) } });
  return newId;
}
