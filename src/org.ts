import type { DB } from './db.ts';
import { ulid, contentHash, now } from './db.ts';
import { parseCanonType, parseVolatility, parseStakes } from './canon-tier.ts';
import { beliefPermsEnabled } from './visibility.ts';

export type OrgKind = 'mission' | 'okr' | 'priority_policy' | 'resolution_policy' | 'approval_policy' | 'escalation_policy';

export interface SetOrgMemoryOpts {
  user_id: string;          // tenant id — the column is named user_id, but it is not a person
  org_id?: string;
  kind: OrgKind;
  content: string;
  summary?: string;
  quarter?: string;
  confidential?: boolean;   // when true, viewing needs the governance:confidential clearance
  ts?: number;
}

export async function setOrgMemory(sql: DB, opts: SetOrgMemoryOpts): Promise<string> {
  if (!opts.user_id) throw new Error('setOrgMemory: user_id required');
  if (!opts.content.trim()) throw new Error('setOrgMemory: content must be non-empty');
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  const summary = opts.summary ?? (opts.kind === 'okr' && opts.quarter ? `OKR ${opts.quarter}` : opts.kind);
  const meta = { kind: opts.kind, ...(opts.quarter ? { quarter: opts.quarter } : {}), ...(opts.confidential ? { confidential: true } : {}) };
  const cHash = contentHash(opts.content);

  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO memories
        (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, compiled_truth,
         content_hash, source_event_ids, storage_tier, feedback_weight, importance_weight,
         created_at, valid_at, invalid_at, last_accessed, meta_json)
      VALUES
        (${id}, ${opts.user_id}, ${opts.org_id ?? opts.user_id}, NULL, 'core', 'persona', ${summary}, ${opts.content},
         ${cHash}, ${tx.json([] as never)}, 'db_only', 0.5, 0.5,
         ${ts}, ${ts}, NULL, ${ts}, ${tx.json(meta as never)})
    `;
    // One active row per kind per org (agent_id IS NULL = the org's, not one agent's), not per tenant — the prior one is closed with invalid_at, not deleted.
    await tx`
      UPDATE memories
         SET invalid_at = ${ts}
       WHERE org_id = ${opts.org_id ?? opts.user_id} AND agent_id IS NULL AND type = 'core'
         AND invalid_at IS NULL AND id <> ${id}
         AND meta_json->>'kind' = ${opts.kind}
    `;
  });
  return id;
}

export interface OrgMemory { kind: OrgKind; content: string; quarter: string | null; confidential: boolean; valid_at: number }

export async function getActiveOrgMemories(sql: DB, org_id: string): Promise<OrgMemory[]> {
  const rows = await sql<Array<{ compiled_truth: string; meta_json: { kind?: OrgKind; quarter?: string; confidential?: boolean } | null; valid_at: string }>>`
    SELECT compiled_truth, meta_json, valid_at FROM memories
     WHERE org_id = ${org_id} AND agent_id IS NULL AND type = 'core'
       AND invalid_at IS NULL AND meta_json->>'kind' IN ('mission', 'okr')
     ORDER BY meta_json->>'kind'
  `;
  return rows.map(r => ({
    kind: (r.meta_json?.kind ?? 'mission') as OrgKind,
    content: r.compiled_truth,
    quarter: r.meta_json?.quarter ?? null,
    confidential: r.meta_json?.confidential === true,
    valid_at: Number(r.valid_at),
  }));
}

export type AuthorityLevel = 'pending' | 'candidate' | 'operational';
export function parseAuthorityLevel(meta: { authority_level?: string; canon_pending?: boolean } | null | undefined): AuthorityLevel {
  if (meta?.canon_pending) return 'pending';
  const a = meta?.authority_level;
  return (a === 'candidate' || a === 'pending') ? a : 'operational';   // a canon without the field counts as operational — do not demote what is already in operation
}

export type BeliefEvidenceState = 'valid' | 'refuted';
export type EndorsementState = 'endorsed' | 'withdrawn';
export function parseBeliefEvidenceState(meta: { belief_evidence_state?: string } | null | undefined): BeliefEvidenceState {
  return meta?.belief_evidence_state === 'refuted' ? 'refuted' : 'valid';
}

export interface CanonBelief {
  id: string; text: string; holder: string | null; canon_by: string | null; confidential: boolean; canon_type: 'empirical' | 'normative'; volatility: 'stable' | 'steady' | 'volatile'; stakes: 'normal' | 'high' | 'critical'; authority_level: AuthorityLevel; evidence_state: BeliefEvidenceState; review_required: boolean; falsification_condition: string | null; operational_by: string | null; annotations: CanonAnnotation[];
  proposed_at: number | null;
  adopted_at: number | null;
  /** When it reached its current status — newest-first ordering uses this value (ordering by the belief's record time would push an old belief that was just adopted to the oldest). */
  governance_at: number;
}

export function sortCanonNewestFirst<T extends Pick<CanonBelief, 'id' | 'governance_at'>>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => b.governance_at - a.governance_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}
export interface CanonAnnotation { id: string; note: string; annotated_by: string; source_ref: string | null; created_at: number }

/** Product surfaces require falsification_condition (the type leaves it optional for internal callers) — the code checks only that it is present, not what it says. */
export interface CanonAdoptMeta {
  falsification_condition?: string;
  /** Only a proposal, not final — normative closes evidence challenges, so a proposer who set it would make their own claim unrefutable. The adopter decides. */
  proposed_canon_type?: 'empirical' | 'normative';
}

export type CanonProposeFailure = 'restricted' | 'conflict_detected' | 'already_canon' | 'not_found';
export interface CanonProposeOutcome { ok: boolean; reason?: CanonProposeFailure }

function wasCanon(m: Record<string, unknown> | null): boolean {
  return String(m?.['canon']) === 'true' || String(m?.['canon_pending']) === 'true' || (m !== null && 'uncanon_at' in m);
}

export async function promoteToCanon(sql: DB, memory_id: string, actor: string, opts: { confidential?: boolean; ts?: number; detectOnly?: boolean; pending?: boolean } & CanonAdoptMeta = {}): Promise<boolean> {
  return (await promoteToCanonDetailed(sql, memory_id, actor, opts)).ok;
}

export async function promoteToCanonDetailed(sql: DB, memory_id: string, actor: string, opts: { confidential?: boolean; ts?: number; detectOnly?: boolean; pending?: boolean } & CanonAdoptMeta = {}): Promise<CanonProposeOutcome> {
  const ts = opts.ts ?? now();
  // a row that was already canon returns first, with no side effects (conflict audit, meeting recommendation) — the UPDATE condition below is the authoritative defense against races
  const [pre] = await sql<Array<{ m: Record<string, unknown> | null; holder: string | null; is_private_default: boolean }>>`
    SELECT meta_json AS m, holder, is_private_default FROM memories WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL`;
  // A private belief is its holder's alone (belief read permission) — only the holder can make it org-wide, even a reader with a grant cannot.
  // To anyone else it is answered as a belief that does not exist, before any other answer that would tell it does.
  if (pre?.is_private_default && beliefPermsEnabled() && pre.holder !== actor) return { ok: false, reason: 'not_found' };
  if (pre && wasCanon(pre.m)) return { ok: false, reason: 'already_canon' };

  // canon is carried to the whole organization, so promoting a belief with a restricted source leaks it — record the observation only and refuse (declassify first).
  const restr = await sql<Array<{ sr: string[] | null; org_id: string | null }>>`
    SELECT p.source_resources_json AS sr, m.org_id
      FROM memories m LEFT JOIN memory_perms p ON p.memory_id = m.id WHERE m.id = ${memory_id}`;
  if (Array.isArray(restr[0]?.sr) && restr[0]!.sr!.length > 0) {
    await sql`
      INSERT INTO disclosure_observations (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
      VALUES (${ts}, ${actor}, 'canon', NULL, ${sql.json([memory_id] as never)}, 1.0, 'deny',
              ${sql.json([{ memory_id, reason: 'restricted_to_canon' }] as never)}, ${restr[0]!.org_id ?? null})`;
    return { ok: false, reason: 'restricted' };
  }

  const conflicts = await detectCanonConflicts(sql, memory_id);
  if (conflicts.length > 0) {
    await sql`
      INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
      VALUES (${ulid(ts)}, ${ts}, ${actor}, 'WRITE', 'memory', ${memory_id},
              'canon_conflict_detected',
              ${sql.json({ conflict_canons: conflicts.map(c => c.id), conflict_holders: conflicts.map(c => c.holder).filter(Boolean) } as never)},
              ${conflicts[0]?.org_id ?? null})
    `;
    try {
      const { sendMessage, noticeOrg } = await import('./messages.ts');
      const { MEETING_SUGGEST_SCOPE } = await import('./meetings.ts');
      await sendMessage(sql, {
        from_agent: 'system', to_agent: actor, speech_act: 'ESCALATE',
        ...(await noticeOrg(sql, conflicts[0]?.org_id, [actor])),
        scope: MEETING_SUGGEST_SCOPE,
        subject: `Canon conflict on parent — consider meeting to reconcile`,
        payload: {
          reason: 'canon_conflict',
          promoted_belief_id: memory_id,
          conflicting_canon_ids: conflicts.map(c => c.id),
          conflicting_holders: conflicts.map(c => c.holder).filter((h): h is string => !!h),
        },
        ts,
      });
    } catch {
      // promote proceeds even if sendMessage fails (best-effort notification)
    }
  }
  if (opts.detectOnly) return conflicts.length === 0 ? { ok: true } : { ok: false, reason: 'conflict_detected' };

  const patch = opts.pending
    ? { canon: false, canon_pending: true, canon_proposed_at: ts, canon_proposed_by: actor, canon_by: actor,   // the gate path also puts the proposer in canon_by — the ban on adopting one's own proposal reads this value
        ...(opts.confidential ? { confidential: true } : {}) }
    : { canon: true, canon_at: ts, canon_by: actor, authority_level: 'candidate',
        ...(opts.confidential ? { confidential: true } : {}) };
  if (opts.falsification_condition?.trim()) {
    (patch as Record<string, unknown>)['falsification_condition'] = opts.falsification_condition.trim();
  }
  if (opts.proposed_canon_type) {
    (patch as Record<string, unknown>)['proposed_canon_type'] = opts.proposed_canon_type;
  }
  // a row that was ever canon (live, awaiting ratification, taken down) is not picked again — overwriting would change the proposer and drop an adopted norm back to candidate.
  const rows = await sql<Array<{ org_id: string | null }>>`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(patch as never)}
     WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL
       AND coalesce(meta_json->>'canon', 'false') <> 'true'
       AND coalesce(meta_json->>'canon_pending', 'false') <> 'true'
       AND NOT coalesce(meta_json ? 'uncanon_at', false)
    RETURNING org_id
  `;
  if (rows.length === 0) {
    const [r] = await sql<Array<{ id: string }>>`SELECT id FROM memories WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL`;
    return { ok: false, reason: r ? 'already_canon' : 'not_found' };
  }
  // awaiting ratification is not canon yet, so no endorse edge is written — it is written at ratification.
  if (!opts.pending) {
    const { recordRootBeliefEndorsement } = await import('./org-node.ts');
    await recordRootBeliefEndorsement(sql, memory_id, rows[0]!.org_id, ts);
  }
  return { ok: true };
}

/** Ratification does not overwrite the proposer (canon_by) — a row with canon_proposed_by but no canon_by gets that value moved into canon_by. */
export async function ratifyCanon(sql: DB, memory_id: string, actor: string, opts: { ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const patch = { canon: true, canon_pending: false, canon_at: ts,
                  canon_ratified_at: ts, canon_ratified_by: actor, authority_level: 'candidate' };
  const rows = await sql<Array<{ org_id: string | null }>>`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(patch as never)}
                       || CASE WHEN meta_json ? 'canon_by' OR NOT (meta_json ? 'canon_proposed_by') THEN '{}'::jsonb
                               ELSE jsonb_build_object('canon_by', meta_json->'canon_proposed_by') END
     WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon_pending' = 'true'
    RETURNING org_id
  `;
  if (rows.length > 0) {
    const { recordRootBeliefEndorsement } = await import('./org-node.ts');
    await recordRootBeliefEndorsement(sql, memory_id, rows[0]!.org_id, ts);
  }
  return rows.length > 0;
}

/** With confidential=false, confidential items are not counted — so even the count does not leak to someone who cannot see them. */
export async function countPendingCanon(sql: DB, org_id: string, opts: { confidential?: boolean } = {}): Promise<number> {
  const seeConf = opts.confidential ?? true;
  const [r] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM memories
     WHERE org_id = ${org_id} AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon_pending' = 'true'
       ${seeConf ? sql`` : sql`AND coalesce(meta_json->>'confidential', 'false') <> 'true'`}`;
  return r?.n ?? 0;
}

export async function getPendingCanonBeliefs(sql: DB, org_id: string): Promise<Array<{ id: string; parent_id: string | null; text: string; holder: string | null; proposed_by: string | null; proposed_at: number | null; confidential: boolean }>> {
  const rows = await sql<Array<{ id: string; parent_id: string | null; topic_summary: string; holder: string | null; meta_json: { canon_proposed_by?: string; canon_proposed_at?: number; confidential?: boolean } | null }>>`
    SELECT id, parent_id, topic_summary, holder, meta_json FROM memories
     WHERE org_id = ${org_id} AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon_pending' = 'true'
     ORDER BY valid_at, id
  `;
  return rows.map(r => ({
    id: r.id, parent_id: r.parent_id, text: r.topic_summary, holder: r.holder,
    proposed_by: r.meta_json?.canon_proposed_by ?? null,
    proposed_at: r.meta_json?.canon_proposed_at ?? null,
    confidential: r.meta_json?.confidential === true,
  }));
}

/** Looks only at other holders' canon — the memory INSERT guarantees there is only one live belief per (parent, holder). */
export async function detectCanonConflicts(sql: DB, memory_id: string): Promise<Array<{ id: string; holder: string | null; org_id: string | null; topic_summary: string }>> {
  const target = await sql<Array<{ parent_id: string | null; holder: string | null; org_id: string | null }>>`
    SELECT parent_id, holder, org_id FROM memories WHERE id = ${memory_id}
  `;
  if (target.length === 0) return [];
  const t = target[0]!;
  if (!t.parent_id) return [];
  const orgFilter = t.org_id ?? null;
  const conflicts = await sql<Array<{ id: string; holder: string | null; org_id: string | null; topic_summary: string }>>`
    SELECT id, holder, org_id, topic_summary FROM memories
     WHERE parent_id = ${t.parent_id}
       AND id <> ${memory_id}
       AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon' = 'true'
       AND (holder IS DISTINCT FROM ${t.holder})
       AND ${orgFilter === null ? sql`org_id IS NULL` : sql`org_id = ${orgFilter}`}
  `;
  return conflicts;
}

export async function setCanonConfidential(sql: DB, memory_id: string, confidential: boolean): Promise<boolean> {
  const res = await sql`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json({ confidential } as never)}
     WHERE id = ${memory_id} AND kind = 'belief'
         AND meta_json->>'canon' = 'true' AND invalid_at IS NULL
  `;
  return res.count > 0;
}

/** Given an actor, canon that actor proposed is left unchanged — a proposer must not set the verdict regime of their own canon. */
export async function setCanonTier(
  sql: DB, memory_id: string, opts: { canon_type?: 'empirical' | 'normative'; volatility?: 'stable' | 'steady' | 'volatile'; stakes?: 'normal' | 'high' | 'critical' },
  actor?: string,
): Promise<boolean> {
  const patch: Record<string, string> = {};
  if (opts.canon_type) patch['canon_type'] = opts.canon_type;
  if (opts.volatility) patch['volatility'] = opts.volatility;
  if (opts.stakes) patch['stakes'] = opts.stakes;
  if (Object.keys(patch).length === 0) return false;
  const res = await sql`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(patch as never)}
     WHERE id = ${memory_id} AND kind = 'belief'
         AND meta_json->>'canon' = 'true' AND invalid_at IS NULL
         ${actor !== undefined ? sql`AND coalesce(meta_json->>'canon_by', '') <> ${actor}` : sql``}
  `;
  return res.count > 0;
}

export async function canonProposer(sql: DB, memory_id: string): Promise<string | null> {
  const [r] = await sql<Array<{ p: string | null }>>`SELECT meta_json->>'canon_by' AS p FROM memories WHERE id = ${memory_id} AND kind = 'belief'`;
  return r?.p ?? null;
}

/** Taking canon down is easier than putting it up (a wrong premise left standing costs more) — but canon:revoke is a separate capability, not included in canon:promote. */
export async function revokeCanon(
  sql: DB, memory_id: string, ts = now(),
  opts: { reason?: 'revoked' | 'superseded'; actor?: string; superseded_by?: string } = {},
): Promise<boolean> {
  const patch: Record<string, unknown> = { canon: false, uncanon_at: ts, uncanon_reason: opts.reason ?? 'revoked' };
  if (opts.actor) patch['uncanon_by'] = opts.actor;
  if (opts.superseded_by) patch['superseded_by'] = opts.superseded_by;
  const res = await sql`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(patch as never)}
     WHERE id = ${memory_id} AND kind = 'belief'
         AND meta_json->>'canon' = 'true'
  `;
  if (res.count > 0) {
    const { removeAllBeliefEndorsements } = await import('./org-node.ts');
    await removeAllBeliefEndorsements(sql, memory_id);
  }
  return res.count > 0;
}

export async function getCanonBeliefs(sql: DB, org_id: string): Promise<CanonBelief[]> {
  const rows = await sql<Array<{ id: string; topic_summary: string; holder: string | null; valid_at: string | number; meta_json: { canon_by?: string; confidential?: boolean; canon_type?: string; volatility?: string; stakes?: string; authority_level?: string; canon_pending?: boolean; belief_evidence_state?: string; review_required?: boolean; falsification_condition?: string; operational_by?: string; operational_at?: number; canon_at?: number; canon_proposed_at?: number; canon_ratified_at?: number } | null }>>`
    SELECT id, topic_summary, holder, valid_at, meta_json FROM memories
     WHERE org_id = ${org_id} AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon' = 'true'
     ORDER BY valid_at, id
  `;
  const at = (v: unknown): number | null => (v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Number(v));
  const ids = rows.map(r => r.id);
  const noteRows = ids.length === 0 ? [] : await sql<Array<{ id: string; canon_id: string; note: string; annotated_by: string; source_ref: string | null; created_at: string | number }>>`
    SELECT id, canon_id, note, annotated_by, source_ref, created_at FROM canon_annotations
     WHERE org_id = ${org_id} AND canon_id = ANY(${ids}) ORDER BY created_at DESC`;
  const notes = new Map<string, CanonAnnotation[]>();
  for (const n of noteRows) notes.set(n.canon_id, [...(notes.get(n.canon_id) ?? []), { id: n.id, note: n.note, annotated_by: n.annotated_by, source_ref: n.source_ref, created_at: Number(n.created_at) }]);
  return rows.map(r => ({
    id: r.id, text: r.topic_summary, holder: r.holder,
    canon_by: r.meta_json?.canon_by ?? null, confidential: r.meta_json?.confidential === true,
    canon_type: parseCanonType(r.meta_json?.canon_type), volatility: parseVolatility(r.meta_json?.volatility),
    stakes: parseStakes(r.meta_json?.stakes), authority_level: parseAuthorityLevel(r.meta_json),
    evidence_state: parseBeliefEvidenceState(r.meta_json), review_required: r.meta_json?.review_required === true,
    falsification_condition: r.meta_json?.falsification_condition ?? null,
    operational_by: r.meta_json?.operational_by ?? null,
    annotations: notes.get(r.id) ?? [],
    proposed_at: at(r.meta_json?.canon_proposed_at) ?? at(r.meta_json?.canon_at),
    adopted_at: at(r.meta_json?.operational_at),
    governance_at: at(r.meta_json?.operational_at) ?? at(r.meta_json?.canon_ratified_at) ?? at(r.meta_json?.canon_at)
      ?? at(r.meta_json?.canon_proposed_at) ?? Number(r.valid_at),
  }));
}

/** Only appends — the raw text and grade are untouched; the calling surface checks the capability. */
export async function annotateCanon(sql: DB, opts: { org_id: string; canon_id: string; note: string; annotated_by: string; source_ref?: string | null; ts?: number }): Promise<string> {
  const note = opts.note?.trim();
  if (!note) throw new Error('annotateCanon: note required — say what is corrected or added');
  const [c] = await sql<Array<{ id: string }>>`
    SELECT id FROM memories WHERE id = ${opts.canon_id} AND org_id = ${opts.org_id} AND kind = 'belief'
       AND invalid_at IS NULL AND meta_json->>'canon' = 'true'`;
  if (!c) throw new Error(`annotateCanon: not_canon — ${opts.canon_id} is not a live canon of this organization`);
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  await sql`INSERT INTO canon_annotations (id, org_id, canon_id, note, annotated_by, source_ref, created_at)
            VALUES (${id}, ${opts.org_id}, ${opts.canon_id}, ${note}, ${opts.annotated_by}, ${opts.source_ref?.trim() || null}, ${ts})`;
  return id;
}

/** The correct name for promoteToCanon — it proposes (candidate), it does not adopt. New code uses this name. */
export const proposeCanon = promoteToCanon;

export type CanonAdoptFailure = 'not_found' | 'not_canon' | 'self_adoption' | 'already_operational';
export interface CanonAdoptOutcome { ok: boolean; reason?: CanonAdoptFailure; proposer?: string | null }

/** A proposer cannot adopt their own proposal (maker ⊥ verifier) — there is no bypass option. */
export async function adoptCanon(
  sql: DB, memory_id: string, actor: string,
  opts: { ts?: number; canon_type?: 'empirical' | 'normative' } = {},
): Promise<CanonAdoptOutcome> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ meta_json: { canon?: boolean | string; canon_by?: string; authority_level?: string } | null }>>`
    SELECT meta_json FROM memories
     WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL
  `;
  if (rows.length === 0) return { ok: false, reason: 'not_found' };
  const meta = rows[0]!.meta_json;
  // canon can be stored in the jsonb as boolean true or as the string 'true'.
  if (!(meta?.canon === true || String(meta?.canon) === 'true')) return { ok: false, reason: 'not_canon' };
  const proposer = meta?.canon_by ?? null;
  if (parseAuthorityLevel(meta) === 'operational') return { ok: false, reason: 'already_operational', proposer };
  if (proposer !== null && proposer === actor) return { ok: false, reason: 'self_adoption', proposer };
  // the adopter sets the verdict regime here — unspecified means empirical, which evidence can refute (normative closes the evidence path).
  const adoptPatch: Record<string, unknown> = {
    authority_level: 'operational', operational_at: ts, operational_by: actor,
    canon_type: opts.canon_type ?? 'empirical',
  };
  const res = await sql`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(adoptPatch as never)}
     WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon' = 'true'
  `;
  return res.count > 0 ? { ok: true, proposer } : { ok: false, reason: 'not_canon', proposer };
}

export async function promoteToOperational(sql: DB, memory_id: string, actor: string, opts: { ts?: number } = {}): Promise<boolean> {
  return (await adoptCanon(sql, memory_id, actor, opts)).ok;
}

export type CanonSupersedeFailure = 'same_id' | 'old_not_canon' | 'new_not_canon' | 'cross_org';

/** The old canon is not deleted; superseded_by keeps the lineage — the new canon is untouched (adoption goes only through adoptCanon, so the ban on self-adoption cannot be bypassed). */
export async function supersedeCanon(
  sql: DB, opts: { old_id: string; new_id: string; actor: string; ts?: number },
): Promise<{ ok: boolean; reason?: CanonSupersedeFailure }> {
  const ts = opts.ts ?? now();
  if (opts.old_id === opts.new_id) return { ok: false, reason: 'same_id' };
  const rows = await sql<Array<{ id: string; org_id: string | null; is_canon: boolean }>>`
    SELECT id, org_id, (meta_json->>'canon' = 'true') AS is_canon FROM memories
     WHERE id IN (${opts.old_id}, ${opts.new_id}) AND kind = 'belief' AND invalid_at IS NULL
  `;
  const oldRow = rows.find(r => r.id === opts.old_id), newRow = rows.find(r => r.id === opts.new_id);
  if (!oldRow?.is_canon) return { ok: false, reason: 'old_not_canon' };
  if (!newRow?.is_canon) return { ok: false, reason: 'new_not_canon' };
  if ((oldRow.org_id ?? null) !== (newRow.org_id ?? null)) return { ok: false, reason: 'cross_org' };
  const ok = await revokeCanon(sql, opts.old_id, ts,
    { reason: 'superseded', actor: opts.actor, superseded_by: opts.new_id });
  return ok ? { ok: true } : { ok: false, reason: 'old_not_canon' };
}

/** Marks only the evidence refuted, leaves the adoption (canon, endorse edge) as is, and opens a human review — a premise a human approved is not revoked automatically on evidence refutation alone. */
export async function markEvidenceRefuted(sql: DB, memory_id: string, actor: string, opts: { ts?: number; org_id?: string } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const patch = { belief_evidence_state: 'refuted', review_required: true, review_reason: 'evidence_refuted', review_opened_at: ts, review_opened_by: actor };
  const res = await sql`
    UPDATE memories
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json(patch as never)}
     WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon' = 'true'
  `;
  if (res.count > 0) {
    await sql`
      INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
      VALUES (${ulid(ts)}, ${ts}, ${actor}, 'WRITE', 'memory', ${memory_id}, 'canon_evidence_refuted',
              ${sql.json({ review_reason: 'evidence_refuted' } as never)}, ${opts.org_id ?? null})`;
  }
  return res.count > 0;
}

export type CanonReviewDecision = 'continue' | 'withdraw';
export async function resolveCanonReview(sql: DB, memory_id: string, decision: CanonReviewDecision, actor: string, opts: { ts?: number; org_id?: string } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ review_required: string | null }>>`
    SELECT meta_json->>'review_required' AS review_required
      FROM memories WHERE id = ${memory_id} AND kind = 'belief' AND invalid_at IS NULL AND meta_json->>'canon' = 'true'`;
  if (rows[0]?.review_required !== 'true') return false;

  if (decision === 'withdraw') {
    await revokeCanon(sql, memory_id, ts);
    await sql`UPDATE memories SET meta_json = coalesce(meta_json,'{}'::jsonb) || ${sql.json({ review_required: false, review_resolved: 'withdraw', review_resolved_at: ts, review_resolved_by: actor } as never)} WHERE id = ${memory_id}`;
  } else {
    // even when the adoption continues, the evidence stays refuted — only the review is closed.
    await sql`UPDATE memories SET meta_json = coalesce(meta_json,'{}'::jsonb) || ${sql.json({ review_required: false, review_resolved: 'continue', review_resolved_at: ts, review_resolved_by: actor, endorsement_reaffirmed_at: ts } as never)} WHERE id = ${memory_id}`;
  }
  await sql`
    INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
    VALUES (${ulid(ts)}, ${ts}, ${actor}, 'WRITE', 'memory', ${memory_id}, 'canon_review_resolved',
            ${sql.json({ decision } as never)}, ${opts.org_id ?? null})`;
  return true;
}

/** confidential is carried so a surface can leave the item out for a viewer without the confidential grade, as the canon index does. */
export interface CanonReviewItem { id: string; text: string; holder: string | null; confidential: boolean; authority_level: AuthorityLevel; review_reason: string | null; review_opened_at: number | null; review_opened_by: string | null; endorsers: Array<{ id: string; label: string }> }
export async function getCanonReviewQueue(sql: DB, org_id: string): Promise<CanonReviewItem[]> {
  const rows = await sql<Array<{ id: string; topic_summary: string; holder: string | null; meta_json: { authority_level?: string; review_reason?: string; review_opened_at?: number; review_opened_by?: string; confidential?: boolean | string } | null }>>`
    SELECT id, topic_summary, holder, meta_json FROM memories
     WHERE org_id = ${org_id} AND kind = 'belief' AND invalid_at IS NULL
       AND meta_json->>'canon' = 'true' AND meta_json->>'review_required' = 'true'
     ORDER BY (meta_json->>'review_opened_at')::bigint NULLS LAST
  `;
  const { getEndorserNodesForBeliefs } = await import('./org-node.ts');
  const endorsers = await getEndorserNodesForBeliefs(sql, rows.map(r => r.id));
  return rows.map(r => ({
    id: r.id, text: r.topic_summary, holder: r.holder,
    confidential: r.meta_json?.confidential === true || r.meta_json?.confidential === 'true',
    authority_level: parseAuthorityLevel(r.meta_json),
    review_reason: r.meta_json?.review_reason ?? null,
    review_opened_at: r.meta_json?.review_opened_at ?? null,
    review_opened_by: r.meta_json?.review_opened_by ?? null,
    endorsers: endorsers.get(r.id) ?? [],
  }));
}

export const DIRECTORY_INLINE_BUDGET = 1200;

/** Kept well below the response guard (mcp-budget.ts) — a short version that is always read to the end beats a long one that is read only sometimes. */
export const PREAMBLE_CHAR_BUDGET = 18_000;
export const CANON_HEAD_CHARS = 120;
export const CANON_FALSIFICATION_HEAD_CHARS = 80;
export const CANON_NOTE_HEAD_CHARS = 100;
/** Folds the source parenthetical at the head only when truncation is needed ('correction(date, who…): body' → 'correction: body') — otherwise the head fills up with the source. */
export function headOf(s: string, n: number): string {
  let t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const m = /^([^():]{1,24}?)\(([^()]{0,300})\):\s*/.exec(t);
  if (m) t = `${m[1]!.trimEnd()}: ${t.slice(m[0].length)}`;
  return t.length <= n ? t : `${t.slice(0, n).trimEnd()}…`;
}

/** The same fact as the MCP connection instructions (URGENT_PATH_INSTRUCTIONS) — change both together. */
export const URGENT_PATH_SECTION = '## Urgent Path\n'
  + '- urgent.report — anyone may file it (no capability needed). It goes to the owner of the object it points to, members who can convene meetings and the human owners, wakes them, and climbs a ladder if nobody takes it.\n'
  + '- stop.pull — anyone may briefly hold one thing that an open urgent report points to directly (a task, a resource, a credential, an outbound target).\n'
  + '- meeting.open with its urgent fields — a decision with a deadline (members who can convene). Required members are woken and have a short window to answer.\n'
  + '- A message — speech_act ESCALATE included — wakes no one and has no deadline or escalation.';

export async function getOrgPreamble(sql: DB, org_id: string, opts: { confidential?: boolean; agent_id?: string; nodeScopedCanon?: boolean } = {}): Promise<string> {
  const seeConf = opts.confidential ?? true;
  const mems = (await getActiveOrgMemories(sql, org_id)).filter(m => seeConf || !m.confidential);
  const mission = mems.find(m => m.kind === 'mission');
  const okr = mems.find(m => m.kind === 'okr');
  let canon = (await getCanonBeliefs(sql, org_id)).filter(c => seeConf || !c.confidential);
  const nodeScoped = opts.nodeScopedCanon ?? (typeof process !== 'undefined' && process.env.SEDEON_NODE_SCOPED_CANON === 'on');
  let scopedOut = 0;
  if (nodeScoped && opts.agent_id) {
    const { getAgentNodes, getNodeEndorsedCanonIds, getEndorsedAmong } = await import('./org-node.ts');
    const nodes = await getAgentNodes(sql, opts.agent_id);
    if (nodes.length > 0) {
      const visible = new Set<string>();
      for (const n of nodes) for (const id of await getNodeEndorsedCanonIds(sql, n)) visible.add(id);
      // the root's adoptions belong to the whole organization — a node created without a parent does not have root as an ancestor, so they are added separately.
      const [root] = await sql<Array<{ id: string }>>`SELECT id FROM organization_nodes WHERE trust_domain_id = ${org_id} AND is_root LIMIT 1`;
      if (root) for (const id of await getNodeEndorsedCanonIds(sql, root.id)) visible.add(id);
      const hasEdge = await getEndorsedAmong(sql, canon.map(c => c.id));
      const all = canon.length;
      canon = canon.filter(c => !hasEdge.has(c.id) || visible.has(c.id));   // hides only explicit endorsements of other nodes
      scopedOut = all - canon.length;
    }
  }
  const parts: string[] = [];
  if (mission) parts.push(`## Company Mission (the final tiebreaker for every decision)\n${mission.content.trim()}`);
  // even when the roster exceeds the budget the pointer line stays — without it a resident has no way to find org.directory.
  const { listOrgDirectoryWindow } = await import('./perms.ts');
  const dir = await listOrgDirectoryWindow(sql, { org_id, viewer: opts.agent_id ?? '' });
  const members = dir.members;
  if (members.length > 0 || dir.not_shown.suspended > 0) {
    const lines = members.map(m => `- ${m.agent_id}`
      + (m.display_name ? ` — ${m.display_name}` : '')
      + (m.directory_role ? ` [${m.directory_role}]` : '')
      + (m.purpose ? ` · ${m.purpose}` : ''));
    const body = lines.join('\n');
    const POINTER = 'More detail: org.directory (a role label is not a permission — each member\'s token decides what they can actually do)';
    // suspended and isolated members are left out but their count stays — without it a colleague cannot tell 'gone' from 'isolated'.
    const away = dir.not_shown.suspended;
    parts.push(`## Organization Members (${members.length})${away ? ` · +${away} suspended or isolated, not listed (they still belong — org.directory)` : ''}\n`
      + (body && body.length <= DIRECTORY_INLINE_BUDGET ? `${body}\n${POINTER}` : POINTER));
  }
  // included only for an organization that has members — with no one to notify the path means nothing, and an empty organization's preamble stays ''.
  try {
    const [om] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM org_members WHERE org_id = ${org_id}`;
    if ((om?.n ?? 0) > 0) parts.push(URGENT_PATH_SECTION);
  } catch { /* old schema (no table): no section is built */ }

  if (opts.agent_id) {
    try {
      const { collectAdapterTools } = await import('./adapter-tools.ts');
      const { tools } = await collectAdapterTools({ org_id, agent_id: opts.agent_id }, sql);
      if (tools.length > 0) {
        const names = tools.map((t) => t.name).join(', ');
        parts.push('## External Sources\n'
          + `This resident can reach sources outside the organization: ${names}\n`
          + 'Use the list tools to see what is there. Access differs from resident to resident — other residents may see '
          + 'what you cannot, and the other way round.\n'
          + 'When you form a belief from what you got there, declare its sources with it (source_resources in memory.believe). '
          + 'Without that, the belief flows to people who cannot see those sources. '
          + 'The system knows only what you could read, not what you actually based the belief on.');
      }
    } catch { /* no adapter, or the credential backend is off: no section is built */ }
  }
  // no section without an accepted need — the preamble of an organization that does not use packs must stay unchanged.
  try {
    const [acc] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM org_needs WHERE org_id = ${org_id} AND retired_at IS NULL`;
    const nNeeds = acc?.n ?? 0;
    if (nNeeds > 0) parts.push(`## Accepted Needs (${nNeeds})\nThis organization has accepted ${nNeeds} needed capabilities — accepting one is not having it. Choosing an implementation and actually getting it: org.needs`);
  } catch { /* old schema (no table): no section is built */ }
  if (okr) parts.push(`## Current OKRs${okr.quarter ? ` (${okr.quarter})` : ''}\n${okr.content.trim()}`);
  const sorted = sortCanonNewestFirst(canon);
  const operational = sorted.filter(c => c.authority_level === 'operational');
  const candidate = sorted.filter(c => c.authority_level === 'candidate');
  // up to the 3 newest per canon — with only one, the newest 'supplement' hides the 'correction' before it.
  const NOTE_MAX = 3;
  const notesOf = (c: CanonBelief): string => !c.annotations.length ? ''
    : c.annotations.slice(0, NOTE_MAX).map(n => `\n  ↳ ${n.annotated_by} notes (${new Date(n.created_at).toISOString().slice(0, 10)}): ${headOf(n.note, CANON_NOTE_HEAD_CHARS)}`).join('')
      + (c.annotations.length > NOTE_MAX ? `\n  ↳ (+${c.annotations.length - NOTE_MAX} older notes — canon.get)` : '');
  // each line carries the id and the falsification condition — without the id there is nothing to pass to canon.adopt, revoke or supersede,
  // and the falsification condition must be in view for a stale premise to be noticed.
  const opLine = (c: CanonBelief): string => `- "${headOf(c.text, CANON_HEAD_CHARS)}"\n`
    + `  ↳ id=${c.id}`
    + `${c.canon_by ? ` · proposed by ${c.canon_by}` : ''}`
    + `${c.operational_by ? ` · adopted by ${c.operational_by}` : ''}`
    + `${c.evidence_state === 'refuted' ? ' · ⚠ backing evidence refuted — under review' : ''}`
    + `${c.falsification_condition ? `\n  ↳ no longer true if: ${headOf(c.falsification_condition, CANON_FALSIFICATION_HEAD_CHARS)}` : ''}`
    + notesOf(c);
  // the subject of a proposal line is the proposer, not the organization — so one resident's opinion is not read as the organization's voice.
  const candLine = (c: CanonBelief): string => `- ${c.canon_by ?? c.holder ?? 'someone'} proposes: "${headOf(c.text, CANON_HEAD_CHARS)}"  (id=${c.id})${notesOf(c)}`;
  // canon gets what remains after the sections before and after it (including the OKR progress that follows) are measured — the 4,000-character floor exists because if canon is not visible at all, its binding force is not visible either.
  const { renderOkrProgress } = await import('./okr.ts');
  const okrProgress = await renderOkrProgress(sql, org_id, opts.agent_id ? { agent_id: opts.agent_id } : {});
  const fixedChars = parts.reduce((a, x) => a + x.length + 2, 0) + (okrProgress ? okrProgress.length + 2 : 0);
  let room = Math.max(4_000, PREAMBLE_CHAR_BUDGET - fixedChars);
  const take = (rows: CanonBelief[], line: (c: CanonBelief) => string, budget: number): { lines: string[]; omitted: number; used: number } => {
    const lines: string[] = [];
    let used = 0;
    for (const c of rows) {
      const l = line(c);
      if (used + l.length + 1 > budget) break;
      lines.push(l); used += l.length + 1;
    }
    return { lines, omitted: rows.length - lines.length, used };
  };
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  // if none fit, at least the newest id is included — canon.get can only be called with an id.
  const omittedLine = (rows: CanonBelief[], shown: number, noun: string, verb: string, tail: string): string => {
    const omitted = rows.length - shown;
    if (!omitted) return '';
    if (shown === 0) return `\n- (none of the ${rows.length} ${noun} fit here — newest ids: ${rows.slice(0, 3).map(c => c.id).join(', ')}${tail})`;
    return `\n- (+${omitted} older ${noun} not shown here${noun === 'adopted canon' ? ' — they still bind' : ''}; each was ${verb} on or before ${day(rows[shown]!.governance_at)}${tail})`;
  };
  const EACH = '(each line is only the opening of the entry — the full text, its "no longer true if" condition and all notes: canon.get {id} · the whole list: canon.list)';
  // the proposals' share (newest 3, up to 1,500 characters) is set aside first — if adopted canon used the whole budget the proposals would be invisible, and another resident must see a proposal for it to be adopted.
  const OP_HEAD = 900, CAND_HEAD = 700;
  const candReserve = candidate.length
    ? Math.min(1_500, candidate.slice(0, 3).reduce((a, c) => a + candLine(c).length + 1, 0))
    : 0;
  if (operational.length) {
    room -= OP_HEAD;   // share for header and footer
    const op = take(operational, opLine, room - (candidate.length ? CAND_HEAD + candReserve : 0));
    room -= op.used;
    parts.push(`## Canon — the organization has adopted these (binding premises) · ${operational.length}, newest first\n${EACH}\n`
      + op.lines.join('\n')
      + omittedLine(operational, op.lines.length, 'adopted canon', 'adopted', '. canon.list lists them')
      + '\n★If one of these has become false, the organization is carrying a wrong premise — '
      + 'replace it with canon.supersede (keeps the lineage) or drop it with canon.revoke; if only part of it is wrong, canon.annotate attaches the correction to it. '
      + 'Canon does not update itself.');
  }
  // proposals awaiting ratification are not in getCanonBeliefs (only canon='true'), so only their count and where to read them are stated separately.
  const pending = await countPendingCanon(sql, org_id, { confidential: seeConf });
  const pendingLine = pending ? `\n- (+${pending} proposal${pending === 1 ? '' : 's'} awaiting ratification, not listed here — canon.list_pending)` : '';
  if (candidate.length) {
    room -= CAND_HEAD;
    const cd = take(candidate, candLine, Math.max(room, candReserve));
    parts.push(`## Proposals on the table — these are individual members' proposals, NOT organizational decisions · ${candidate.length}, newest first\n`
      + cd.lines.join('\n')
      + omittedLine(candidate, cd.lines.length, 'proposals', 'put on the table', ' — canon.list')
      + pendingLine
      + '\n★No one has adopted these. They are not rules and they did not come from the organization — '
      + 'each one is one member\'s view. If you think one should become a shared premise, adopt it with '
      + 'canon.adopt — you cannot adopt your own proposal.');
  } else if (pendingLine) {
    parts.push(`## Proposals awaiting ratification · ${pending}${pendingLine}`);
  }
  if (scopedOut) parts.push(`(+${scopedOut} canon endorsed only by other org nodes are not shown here — they bind those nodes, not yours. canon.list lists every canon.)`);
  if (okrProgress) parts.push(okrProgress);
  // operational state such as stale verification is not included — the preamble carries only facts about how the organization is constituted; a consumer that needs operational state reads it by choice.
  return parts.join('\n\n');
}
