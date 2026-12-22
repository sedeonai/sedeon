import type { DB } from './db.ts';
import { parseManifest, type PackManifest } from './extension-manifest.ts';

export type TemplateView = 'resident' | 'governance';

export interface KRTemplate {
  template_id: string; description: string;
  kr_type?: string; direction?: string; example_target?: number; baseline?: number; note?: string;
  metric: { item_id: string; name: string; unit: string | null; status: string | null; metric_id: string | null };
  origin: { package_id: string; version: string; install_id: string; origin_tier: string; origin_basis: string };
}

interface Applied { application_id: string; install_id: string; package_id: string; version: string; origin_tier: string; origin_basis: string; manifest: PackManifest }

async function appliedPacks(sql: DB, org_id: string): Promise<Applied[]> {
  const rows = await sql<Array<{ application_id: string; install_id: string; package_id: string; version: string; origin_tier: string; origin_basis: string; manifest_raw: string; security_status: string; enabled: boolean | null }>>`
    SELECT a.id AS application_id, e.id AS install_id, e.package_id, e.version, e.origin_tier, e.origin_basis, e.manifest_raw, e.security_status, p.enabled
      FROM pack_applications a
      JOIN extension_installs e ON e.id = a.install_id
      LEFT JOIN pack_packages p ON p.name = e.name
     WHERE a.org_id = ${org_id}
     ORDER BY a.applied_at DESC, a.id DESC`;
  const seen = new Set<string>(), out: Applied[] = [];
  for (const r of rows) {
    if (seen.has(r.package_id)) continue;   // the most recent apply wins (once a new version is applied the old version's templates are no longer shown)
    seen.add(r.package_id);
    // 'revoked' is a value of SECURITY_STATUSES — change it together if the vocabulary changes.
    if (r.enabled === false || r.security_status === 'revoked') continue;
    const parsed = parseManifest(r.manifest_raw);
    if (!parsed.ok || parsed.manifest.kind !== 'pack') continue;
    out.push({ application_id: r.application_id, install_id: r.install_id, package_id: r.package_id, version: r.version, origin_tier: r.origin_tier, origin_basis: r.origin_basis, manifest: parsed.manifest });
  }
  return out;
}

/** A resident sees a pack's template only while the pack's metric (the row the pack created, or one already active with the same definition) is active — pack text is an injection surface into the resident's context, so applying alone does not make it visible. */
export async function listKRTemplates(sql: DB, org_id: string, opts: { view?: TemplateView } = {}): Promise<{ applied: boolean; templates: KRTemplate[] }> {
  const view = opts.view ?? 'resident';
  const [cnt] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pack_applications WHERE org_id = ${org_id}`;
  const applied = (cnt?.n ?? 0) > 0;
  const templates: KRTemplate[] = [];
  for (const a of await appliedPacks(sql, org_id)) {
    const items = await sql<Array<{ item_id: string; classified_as: string; target_id: string | null }>>`
      SELECT item_id, classified_as, target_id FROM pack_application_items WHERE application_id = ${a.application_id} AND layer = 'metric'`;
    for (const t of a.manifest.kr_templates) {
      const item = items.find(i => i.item_id === t.metric);
      const seed = a.manifest.metrics.find(m => m.id === t.metric);
      let m: { id: string; name: string; unit: string | null; status: string } | undefined;
      if (item?.target_id) [m] = await sql<Array<{ id: string; name: string; unit: string | null; status: string }>>`SELECT id, name, unit, status FROM metrics WHERE id = ${item.target_id}`;
      else if (item?.classified_as === 'identical_active' && seed) [m] = await sql<Array<{ id: string; name: string; unit: string | null; status: string }>>`SELECT id, name, unit, status FROM metrics WHERE org_id = ${org_id} AND name = ${seed.name}`;
      const visible = m?.status === 'active';
      if (view === 'resident' && !visible) continue;
      templates.push({
        template_id: t.id, description: t.description,
        ...(t.kr_type ? { kr_type: t.kr_type } : {}), ...(t.direction ? { direction: t.direction } : {}),
        ...(t.example_target !== undefined ? { example_target: t.example_target } : {}), ...(t.baseline !== undefined ? { baseline: t.baseline } : {}),
        ...(t.note ? { note: t.note } : {}),
        metric: { item_id: t.metric, name: m?.name ?? seed?.name ?? t.metric, unit: m?.unit ?? seed?.unit ?? null, status: m?.status ?? null, metric_id: m?.id ?? null },
        origin: { package_id: a.package_id, version: a.version, install_id: a.install_id, origin_tier: a.origin_tier, origin_basis: a.origin_basis },
      });
    }
  }
  return { applied, templates };
}

/** Accepts only templates visible to the resident — so an invisible template cannot be named to leave a record. */
export async function resolveTemplateRef(sql: DB, org_id: string, ref: { pack: string; version?: string; template_id: string }): Promise<KRTemplate | null> {
  const { templates } = await listKRTemplates(sql, org_id, { view: 'resident' });
  return templates.find(t => t.origin.package_id === ref.pack && t.template_id === ref.template_id && (!ref.version || t.origin.version === ref.version)) ?? null;
}

/** Use is computed by the OS (a KR on that metric, and with the same direction when a direction is given) — the resident's own report (template_use) is carried separately and not mixed in. */
export async function templateMatches(sql: DB, org_id: string): Promise<Array<{ kr_id: string; package_id: string; version: string; template_id: string; basis: 'metric' | 'metric+direction'; reported_use: string | null }>> {
  const { templates } = await listKRTemplates(sql, org_id, { view: 'governance' });
  const krs = await sql<Array<{ id: string; metric_id: string | null; direction: string; template_use: string | null }>>`
    SELECT id, metric_id, direction, template_use FROM key_results WHERE org_id = ${org_id} AND metric_id IS NOT NULL ORDER BY created_at, id`;
  const out: Array<{ kr_id: string; package_id: string; version: string; template_id: string; basis: 'metric' | 'metric+direction'; reported_use: string | null }> = [];
  for (const k of krs) {
    for (const t of templates) {
      if (!t.metric.metric_id || t.metric.metric_id !== k.metric_id) continue;
      if (t.direction && t.direction !== k.direction) continue;
      out.push({ kr_id: k.id, package_id: t.origin.package_id, version: t.origin.version, template_id: t.template_id, basis: t.direction ? 'metric+direction' : 'metric', reported_use: k.template_use });
    }
  }
  return out;
}
