import { assertUnsealed } from './seal.ts';
import type { DB } from './db.ts';
import { now, ulid } from './db.ts';
import { audit, ensureOrg } from './perms.ts';
import { currentInstall, type InstallRow } from './extension-installs.ts';
import { parsePackManifestDetailed, PackNeedSchema, type PackManifest } from './extension-manifest.ts';
import { OFFICIAL_PACK_HASHES } from './extension-package.ts';
import { itemHash } from './pack-manifest.ts';
import { findReservedMarker, stringsIn } from './product-rules.ts';
import { proposeMetric, bindMetricSource, type PackOrigin } from './okr.ts';
import { builtinConnectorKinds, connectorCapability } from './connectors.ts';

export type MetricClass = 'new' | 'identical_proposed' | 'identical_active' | 'identical_rejected' | 'differs' | 'deprecated';
type PackMetric = PackManifest['metrics'][number];
type PackNeed = PackManifest['needs'][number];

/** Sameness is judged on the definition fields (unit, raw description) — identical_proposed is not absorbed; that proposal stays with whoever made it. */
export function classifyMetric(existing: { status: string; unit: string | null; description: string | null } | null, draft: Pick<PackMetric, 'unit' | 'description'>): MetricClass {
  if (!existing) return 'new';
  if (existing.status === 'deprecated') return 'deprecated';
  const same = (existing.unit ?? null) === (draft.unit ?? null) && (existing.description ?? null) === (draft.description ?? null);
  if (!same) return 'differs';
  return existing.status === 'proposed' ? 'identical_proposed' : existing.status === 'active' ? 'identical_active' : 'identical_rejected';
}

/** The only observation sources bound at apply time are built-in and internal aggregates (system_derived) — any other binding is a separate Authority act. */
function bindableAtApply(kind: string | undefined): boolean {
  return !!kind && builtinConnectorKinds().has(kind) && connectorCapability(kind, null)?.provenance === 'system_derived';
}

export class PackApplyError extends Error {
  constructor(public readonly reason: 'not_installed' | 'disabled' | 'manifest_invalid' | 'no_longer_official' | 'already_decided' | 'not_found' | 'invalid_decision' | 'need_retired', message: string) { super(message); }
}

export interface ApplyPackOpts { org_id: string; name: string; path: 'genesis' | 'adoption'; applied_by: string; applied_jti?: string | null; ts?: number }
export interface AppliedItem { layer: 'metric' | 'need'; item_id: string; classified_as: string; target_id: string | null }
export interface ApplyPackResult { application_id: string; install_id: string; resumed: boolean; items: AppliedItem[]; effects: Record<string, string[]> }

async function loadApplicable(sql: DB, name: string, officialPackHashes: readonly string[]): Promise<{ install: InstallRow; manifest: PackManifest }> {
  const cur = await currentInstall(sql, 'pack', name);
  if (!cur.install) throw new PackApplyError('not_installed', `pack '${name}' is not installed`);
  if (cur.enabled === false) throw new PackApplyError('disabled', `pack '${name}' is disabled`);
  // whether a version is official is re-checked against the current constant at apply time — a version dropped from the fixed hash set is no longer official from then on.
  if (cur.install.origin_basis === 'product_pinned_hash' && !officialPackHashes.includes(cur.install.content_sha256)) {
    throw new PackApplyError('no_longer_official', `pack '${name}' (${cur.install.package_id}@${cur.install.version}) is no longer a pinned official version — reinstall a current one`);
  }
  const parsed = parsePackManifestDetailed(cur.install.manifest_raw);
  if (!parsed.ok) throw new PackApplyError('manifest_invalid', `pack '${name}' no longer passes the schema: ${parsed.issues.map(i => `${i.path}: ${i.code}`).join('; ')}`);
  // some versions may not have passed this check at install, so the host marker is checked at apply time too.
  const marked = findReservedMarker(stringsIn(parsed.manifest));
  if (marked) throw new PackApplyError('manifest_invalid', `pack '${name}' carries a host frame marker at ${marked.path} — '[sedeon:…]' is written only by the host (reserved_marker)`);
  return { install: cur.install, manifest: parsed.manifest };
}

async function applyWith(sql: DB, o: ApplyPackOpts, officialPackHashes: readonly string[]): Promise<ApplyPackResult> {
  const ts = o.ts ?? now();
  const { install, manifest } = await loadApplicable(sql, o.name, officialPackHashes);
  await ensureOrg(sql, o.org_id, o.org_id);
  const existing = await sql<Array<{ id: string }>>`SELECT id FROM pack_applications WHERE org_id = ${o.org_id} AND install_id = ${install.id}`;
  let application_id: string;
  let resumed = false;
  if (existing[0]) { application_id = existing[0].id; resumed = true; }
  else {
    application_id = ulid(ts);
    await sql.begin(async (tx) => {
      await tx`INSERT INTO pack_applications (id, org_id, install_id, path, applied_by, applied_jti, applied_at)
               VALUES (${application_id}, ${o.org_id}, ${install.id}, ${o.path}, ${o.applied_by}, ${o.applied_jti ?? null}, ${ts})`;
      for (const m of manifest.metrics) {
        const [ex] = await tx<Array<{ status: string; unit: string | null; description: string | null }>>`
          SELECT status, unit, description FROM metrics WHERE org_id = ${o.org_id} AND name = ${m.name}`;
        await tx`INSERT INTO pack_application_items (id, application_id, org_id, layer, item_id, item_hash, draft_json, target_kind, target_id, classified_as, created_at)
                 VALUES (${ulid(ts)}, ${application_id}, ${o.org_id}, 'metric', ${m.id}, ${itemHash(m)}, ${tx.json(m as never)}, 'metric', NULL, ${classifyMetric(ex ?? null, m)}, ${ts})`;
      }
      for (const n of manifest.needs) {
        const h = itemHash(n);
        const plan = await carryPlan(tx as unknown as DB, o.org_id, install.name, n.id, h);
        if (plan.kind === 'carried') {
          await tx`INSERT INTO pack_application_items (id, application_id, org_id, layer, item_id, item_hash, draft_json, target_kind, target_id, classified_as, carried_from, created_at)
                   VALUES (${ulid(ts)}, ${application_id}, ${o.org_id}, 'need', ${n.id}, ${h}, ${tx.json(n as never)}, 'candidate', NULL, 'carried', ${plan.decision_id}, ${ts})`;
          continue;
        }
        const cid = ulid(ts);
        const state = plan.kind === 'carried_open' ? plan.state : 'pending';
        await tx`INSERT INTO pack_candidates (id, application_id, org_id, item_id, item_hash, proposed, state, created_at, updated_at)
                 VALUES (${cid}, ${application_id}, ${o.org_id}, ${n.id}, ${h}, ${tx.json(n as never)}, ${state}, ${ts}, ${ts})`;
        await tx`INSERT INTO pack_application_items (id, application_id, org_id, layer, item_id, item_hash, draft_json, target_kind, target_id, classified_as, carried_from, prior_decision_id, created_at)
                 VALUES (${ulid(ts)}, ${application_id}, ${o.org_id}, 'need', ${n.id}, ${h}, ${tx.json(n as never)}, 'candidate', ${cid},
                         ${plan.kind === 'carried_open' ? 'carried_open' : 'new'}, ${plan.kind === 'carried_open' ? plan.latest_decision_id : null},
                         ${plan.kind === 'reask' ? plan.prior_decision_id : null}, ${ts})`;
      }
      // open candidates left on the previous version of the same lineage are replaced by the new version — what carries over was moved above as a new candidate, and items dropped from the new version are closed here.
      await tx`UPDATE pack_candidates c SET state = 'superseded', updated_at = ${ts}
                 FROM pack_applications a JOIN extension_installs e ON e.id = a.install_id
                WHERE c.application_id = a.id AND a.org_id = ${o.org_id} AND e.kind = 'pack' AND e.name = ${install.name}
                  AND a.id <> ${application_id} AND c.state IN ('pending', 'deferred')`;
    });
  }
  const effects = await materializePending(sql, application_id, install, o.applied_by, ts);
  const items = await sql<Array<AppliedItem>>`
    SELECT layer, item_id, classified_as, target_id FROM pack_application_items WHERE application_id = ${application_id} ORDER BY layer, item_id`;
  await audit(sql, { actor: o.applied_by, op: 'PACK_APPLIED', target_kind: 'pack_application', target_id: application_id, org_id: o.org_id, ts,
    meta: { install_id: install.id, package_id: install.package_id, version: install.version, path: o.path, resumed,
      classified: Object.fromEntries([...new Set(items.map(i => i.classified_as))].map(k => [k, items.filter(i => i.classified_as === k).length])), effects } });
  return { application_id, install_id: install.id, resumed, items: [...items], effects };
}

/** An opaque key (never parsed) — the source (package_id) is read from the installed version of the decision that created the need. */
export const packNeedKey = (lineage: string, item_id: string): string => `pack:${lineage}#${item_id}`;

type CarryPlan =
  | { kind: 'carried'; decision_id: string }
  | { kind: 'carried_open'; state: 'pending' | 'deferred'; latest_decision_id: string | null }
  | { kind: 'reask'; prior_decision_id: string | null };
/** Does not filter by hash first — doing so would let a version whose hash reverted skip the decisions made under other hashes in between and carry on the old decision. */
async function carryPlan(sql: DB, org_id: string, lineage: string, item_id: string, h: string): Promise<CarryPlan> {
  const [fin] = await sql<Array<{ id: string; item_hash: string }>>`
    SELECT d.id, c.item_hash FROM pack_decisions d
      JOIN pack_candidates c ON c.id = d.candidate_id
      JOIN pack_applications a ON a.id = c.application_id
      JOIN extension_installs e ON e.id = a.install_id
     WHERE a.org_id = ${org_id} AND e.kind = 'pack' AND e.name = ${lineage} AND c.item_id = ${item_id}
       AND d.decision IN ('accept', 'modify', 'reject')
     ORDER BY d.decided_at DESC, d.id DESC LIMIT 1`;
  if (fin) return fin.item_hash === h ? { kind: 'carried', decision_id: fin.id } : { kind: 'reask', prior_decision_id: fin.id };
  const [open] = await sql<Array<{ id: string; item_hash: string; state: 'pending' | 'deferred' }>>`
    SELECT c.id, c.item_hash, c.state FROM pack_candidates c
      JOIN pack_applications a ON a.id = c.application_id
      JOIN extension_installs e ON e.id = a.install_id
     WHERE a.org_id = ${org_id} AND e.kind = 'pack' AND e.name = ${lineage} AND c.item_id = ${item_id}
       AND c.state IN ('pending', 'deferred')
     ORDER BY c.created_at DESC, c.id DESC LIMIT 1`;
  if (!open) return { kind: 'reask', prior_decision_id: null };
  const [latest] = await sql<Array<{ id: string }>>`
    SELECT d.id FROM pack_decisions d
      JOIN pack_candidates c ON c.id = d.candidate_id
      JOIN pack_applications a ON a.id = c.application_id
      JOIN extension_installs e ON e.id = a.install_id
     WHERE a.org_id = ${org_id} AND e.kind = 'pack' AND e.name = ${lineage} AND c.item_id = ${item_id}
     ORDER BY d.decided_at DESC, d.id DESC LIMIT 1`;
  if (open.item_hash !== h) return { kind: 'reask', prior_decision_id: latest?.id ?? null };
  return { kind: 'carried_open', state: open.state, latest_decision_id: latest?.id ?? null };
}

export async function applyPack(sql: DB, o: ApplyPackOpts): Promise<ApplyPackResult> {
  return applyWith(sql, o, OFFICIAL_PACK_HASHES);
}
/** Test only — it swaps in the official hash set, so product code does not call it (a guard enforces this). */
export async function applyPackForTest(sql: DB, o: ApplyPackOpts, officialPackHashes: readonly string[]): Promise<ApplyPackResult> {
  return applyWith(sql, o, officialPackHashes);
}

/** An idempotent follow-up step outside the apply transaction (proposeMetric opens its own) — applying again creates only what is left, and does not overwrite a same-named metric that appeared in between. */
export async function materializePending(sql: DB, application_id: string, install: InstallRow, actor: string, ts: number = now()): Promise<Record<string, string[]>> {
  const effects: Record<string, string[]> = {};
  const note = (k: string, item: string): void => { (effects[k] ??= []).push(item); };
  const pending = await sql<Array<{ id: string; org_id: string; item_id: string; draft_json: PackMetric }>>`
    SELECT id, org_id, item_id, draft_json FROM pack_application_items
     WHERE application_id = ${application_id} AND layer = 'metric' AND classified_as = 'new' AND target_id IS NULL ORDER BY item_id`;
  for (const it of pending) {
    const m = it.draft_json;
    const [ex] = await sql<Array<{ id: string }>>`SELECT id FROM metrics WHERE org_id = ${it.org_id} AND name = ${m.name}`;
    if (ex) { note('appeared_concurrently', it.item_id); continue; }
    const origin: PackOrigin = { package_id: install.package_id, version: install.version, item_id: it.item_id, install_id: install.id, content_sha256: install.content_sha256, application_id };
    const metric_id = await proposeMetric(sql, { org_id: it.org_id, name: m.name, ...(m.unit !== undefined ? { unit: m.unit } : {}),
      ...(m.description !== undefined ? { description: m.description } : {}), proposed_by: actor, origin, ts });
    await sql`UPDATE pack_application_items SET target_id = ${metric_id} WHERE id = ${it.id} AND target_id IS NULL`;
    note('metric_proposed', it.item_id);
    if (m.source_kind && bindableAtApply(m.source_kind)) {
      await bindMetricSource(sql, { org_id: it.org_id, metric_id, source_kind: m.source_kind, ...(m.source_config ? { source_config: m.source_config } : {}), changed_by: actor, ts });
      note('source_bound', it.item_id);
    } else if (m.source_kind) {
      note('source_proposed_only', it.item_id);
    }
  }
  return effects;
}

export type NeedDecision = 'accept' | 'modify' | 'reject' | 'defer';
export interface DecideNeedOpts {
  candidate_id: string;
  decision: NeedDecision;
  after?: PackNeed;
  reason?: string;
  rule_id?: string;
  ts?: number;
}
const NEXT_STATE: Record<NeedDecision, string> = { accept: 'accepted', modify: 'modified', reject: 'rejected', defer: 'deferred' };
const LOCK_NS = 0x5041434b;   // 'PACK'
/** Test only — forces the order of two decisions to produce the race for real (a race test left to timing passes even with the lock removed). Null on product paths. */
let DECIDE_HOOK: ((phase: 'in_tx' | 'after_read') => Promise<void>) | null = null;
export function setDecideHookForTest(h: typeof DECIDE_HOOK): void { assertUnsealed('setDecideHookForTest'); DECIDE_HOOK = h; }

async function decideWith(sql: DB, o: DecideNeedOpts, who: { decided_by: string; decided_via: 'product' | 'fixture'; decided_jti: string | null }) {
  const ts = o.ts ?? now();
  if (o.decision !== 'accept' && !o.reason?.trim()) throw new PackApplyError('invalid_decision', `${o.decision} needs a reason — what is changed or deferred, and why, is what the decision says`);
  if (o.decision === 'modify' && !o.after) throw new PackApplyError('invalid_decision', 'modify needs the adopted item (after)');
  // an after attached to another decision is not used — refused so nobody believes it was.
  if (o.decision !== 'modify' && o.after !== undefined) throw new PackApplyError('invalid_decision', `after is only for modify — ${o.decision} does not adopt an edited item`);
  // REST and CLI pass it through as received, so the shape of the adopted version is checked here, in one place — otherwise a missing field becomes a 500 and an unknown key becomes part of the accepted version as is.
  let after: PackNeed | undefined;
  if (o.decision === 'modify') {
    const p = PackNeedSchema.safeParse(o.after);
    if (!p.success) throw new PackApplyError('invalid_decision', `after is not a need item — ${p.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
    after = p.data;
  }
  if (o.rule_id !== undefined && !/^[A-Za-z0-9_.:-]{1,64}$/.test(o.rule_id)) throw new PackApplyError('invalid_decision', 'rule_id must match ^[A-Za-z0-9_.:-]{1,64}$');
  const [c0] = await sql<Array<{ org_id: string; item_id: string; application_id: string }>>`SELECT org_id, item_id, application_id FROM pack_candidates WHERE id = ${o.candidate_id}`;
  if (!c0) throw new PackApplyError('not_found', `candidate ${o.candidate_id} not found`);
  if (after && after.id !== c0.item_id) throw new PackApplyError('invalid_decision', `after.id must be the candidate's item id (${c0.item_id}) — a modification changes that item`);
  const [app] = await sql<Array<{ name: string }>>`
    SELECT e.name FROM pack_applications a JOIN extension_installs e ON e.id = a.install_id WHERE a.id = ${c0.application_id}`;
  const need_key = packNeedKey(app!.name, c0.item_id);
  return sql.begin(async (tx) => {
    if (DECIDE_HOOK) await DECIDE_HOOK('in_tx');
    await tx`SELECT pg_advisory_xact_lock(${LOCK_NS}, hashtext(${`${c0.org_id}|need|${need_key}`}))`;
    const [c] = await tx<Array<{ state: string; proposed: PackNeed }>>`SELECT state, proposed FROM pack_candidates WHERE id = ${o.candidate_id} FOR UPDATE`;
    if (DECIDE_HOOK) await DECIDE_HOOK('after_read');
    if (!c || !['pending', 'deferred'].includes(c.state)) throw new PackApplyError('already_decided', `candidate ${o.candidate_id} is ${c?.state ?? 'gone'}`);
    const adopted = o.decision === 'accept' ? c.proposed : o.decision === 'modify' ? after! : null;
    const [existing] = await tx<Array<{ id: string; statement: string; rationale: string | null; direction: string; retired_by: string | null; retired_at: number | null; retire_reason: string | null }>>`
      SELECT id, statement, rationale, direction, retired_by, retired_at, retire_reason FROM org_needs WHERE org_id = ${c0.org_id} AND need_key = ${need_key}`;
    // a withdrawn need is not revived by a pack decision (reviving is separate, via reviveNeed) — reject and defer are allowed because they do not change that need.
    if (existing?.retired_at != null && (o.decision === 'accept' || o.decision === 'modify')) {
      throw new PackApplyError('need_retired', `need ${existing.id} was retired (${existing.retire_reason ?? 'no reason'}) — a pack decision does not revive it; revive it first (POST /api/needs/:id/revive) or reject/defer`);
    }
    const id = ulid(ts);
    const effects: Record<string, unknown> = {};
    await tx`INSERT INTO pack_decisions (id, candidate_id, org_id, decision, rule_id, reason, before_json, after_json, existing_json, effects, decided_by, decided_via, decided_jti, decided_at)
             VALUES (${id}, ${o.candidate_id}, ${c0.org_id}, ${o.decision}, ${o.rule_id ?? null}, ${o.reason?.trim() ?? null}, ${tx.json(c.proposed as never)},
                     ${adopted ? tx.json(adopted as never) : null}, ${existing ? tx.json(existing as never) : null}, ${tx.json({} as never)},
                     ${who.decided_by}, ${who.decided_via}, ${who.decided_jti}, ${ts})`;
    if (adopted) {
      if (existing) {
        await tx`UPDATE org_needs SET statement = ${adopted.statement}, rationale = ${adopted.rationale ?? null}, direction = ${adopted.direction},
                        examples = ${tx.json((adopted.examples ?? []) as never)}, decision_id = ${id}
                  WHERE id = ${existing.id} AND retired_at IS NULL`;
        effects['need'] = 'updated';
      } else {
        await tx`INSERT INTO org_needs (id, org_id, need_key, statement, rationale, direction, examples, decision_id, accepted_by, accepted_at)
                 VALUES (${ulid(ts)}, ${c0.org_id}, ${need_key}, ${adopted.statement}, ${adopted.rationale ?? null}, ${adopted.direction},
                         ${tx.json((adopted.examples ?? []) as never)}, ${id}, ${who.decided_by}, ${ts})`;
        effects['need'] = 'accepted';
      }
      await tx`UPDATE pack_decisions SET effects = ${tx.json(effects as never)} WHERE id = ${id}`;
    }
    // status CAS — the second decision in a race gets 0 rows here and the transaction rolls back (the lock is the first defense, this the second).
    const upd = await tx`UPDATE pack_candidates SET state = ${NEXT_STATE[o.decision]}, updated_at = ${ts}
                          WHERE id = ${o.candidate_id} AND state IN ('pending', 'deferred') RETURNING id`;
    if (upd.length === 0) throw new PackApplyError('already_decided', `candidate ${o.candidate_id} was decided concurrently`);
    await audit(tx as unknown as DB, { actor: who.decided_by, op: 'PACK_ITEM_DECIDED', target_kind: 'pack_application', target_id: c0.application_id, org_id: c0.org_id, ts,
      meta: { layer: 'need', item_id: c0.item_id, candidate_id: o.candidate_id, decision: o.decision, decision_id: id, decided_via: who.decided_via, need_key, effects } });
    return { decision_id: id, state: NEXT_STATE[o.decision], need_key, effects };
  });
}

/** decided_by is the token sub and decided_jti is that token's jti — a human decision is never recorded without a jti (the calling surface checks okr:write). */
export async function decidePackNeed(sql: DB, o: DecideNeedOpts & { decided_by: string; decided_jti: string }) {
  if (o.decided_by.startsWith('system:')) throw new PackApplyError('invalid_decision', 'system actors decide only through decidePackNeedForFixture');
  if (!o.decided_jti) throw new PackApplyError('invalid_decision', 'a product decision needs the token jti');
  return decideWith(sql, o, { decided_by: o.decided_by, decided_via: 'product', decided_jti: o.decided_jti });
}
/** Test and fixture only — pins the actor to 'system:fixture' so it is not recorded as a human identity (a DB CHECK enforces the same). */
export async function decidePackNeedForFixture(sql: DB, o: DecideNeedOpts) {
  return decideWith(sql, o, { decided_by: 'system:fixture', decided_via: 'fixture', decided_jti: null });
}

/** A link row has no status — for a metric the status is read from metrics.status, for a needed capability from the candidate status. */
export async function listPackItems(sql: DB, application_id: string) {
  return sql<Array<{ layer: string; item_id: string; classified_as: string; target_id: string | null; carried_from: string | null; prior_decision_id: string | null; state: string | null; draft_json: unknown }>>`
    SELECT i.layer, i.item_id, i.classified_as, i.target_id, i.carried_from, i.prior_decision_id, i.draft_json,
           CASE WHEN i.layer = 'metric' THEN (SELECT status FROM metrics m WHERE m.id = i.target_id)
                ELSE (SELECT state FROM pack_candidates c WHERE c.id = i.target_id) END AS state
      FROM pack_application_items i WHERE i.application_id = ${application_id} ORDER BY i.layer, i.item_id`;
}

/** The pending count excludes deferred — the founder already postponed those, and the console badge reads this count. */
export async function listPackApplications(sql: DB, org_id: string) {
  const rows = await sql<Array<{ id: string; path: string; applied_by: string; applied_at: string | number; package_id: string; version: string; origin_tier: string; origin_basis: string; content_sha256: string; pending: number }>>`
    SELECT a.id, a.path, a.applied_by, a.applied_at, e.package_id, e.version, e.origin_tier, e.origin_basis, e.content_sha256,
           (SELECT count(*)::int FROM pack_application_items i JOIN metrics m ON m.id = i.target_id
             WHERE i.application_id = a.id AND i.layer = 'metric' AND m.status = 'proposed')
         + (SELECT count(*)::int FROM pack_application_items i JOIN pack_candidates c ON c.id = i.target_id
             WHERE i.application_id = a.id AND i.layer = 'need' AND c.state = 'pending') AS pending
      FROM pack_applications a JOIN extension_installs e ON e.id = a.install_id WHERE a.org_id = ${org_id} ORDER BY a.applied_at DESC, a.id DESC`;
  return rows.map(r => ({ ...r, applied_at: Number(r.applied_at) }));
}

/** For both layers the audit PACK_ITEM_DECIDED is authoritative — a metric decision is recorded under the same op by the lifecycle function in okr.ts and is not in pack_decisions (which carries over only the reason and rule of needed-capability decisions). */
export async function listPackDecisions(sql: DB, application_id: string) {
  const rows = await sql<Array<{ id: string; ts: string | number; actor: string; layer: string; item_id: string; decision: string; decided_via: string; reason: string | null; rule_id: string | null }>>`
    SELECT a.id, a.ts, a.actor, a.meta_json->>'layer' AS layer, a.meta_json->>'item_id' AS item_id, a.meta_json->>'decision' AS decision,
           a.meta_json->>'decided_via' AS decided_via, COALESCE(d.reason, a.meta_json->>'reason') AS reason, d.rule_id
      FROM audit_log a LEFT JOIN pack_decisions d ON d.id = a.meta_json->>'decision_id'
     WHERE a.op = 'PACK_ITEM_DECIDED' AND a.target_kind = 'pack_application' AND a.target_id = ${application_id}
     ORDER BY a.ts, a.id`;
  return rows.map(r => ({ ...r, ts: Number(r.ts) }));
}
