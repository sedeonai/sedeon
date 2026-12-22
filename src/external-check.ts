import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseManifest, type AdapterManifest, type ManifestChanges } from './extension-manifest.ts';
import { validateChange, applyChange, changeSourceMismatch, verifyPushSignature, type ItemState, type ValidChange } from './external-changes.ts';
import type { AdapterHost, ChangeSourceImpl } from './adapter-tools.ts';
import { now } from './db.ts';

export interface CheckItem { name: string; ok: boolean; detail: string }
export interface CheckReport {
  package: string; ok: boolean; checks: CheckItem[];
  /** Carries only the item id · kind · order key — so external text does not leak into the report. */
  sample: Array<{ item_id: string; kind: string; order_key: number }>;
}
export interface CheckOptions {
  dir: string;
  /** The receiving credential value of the test account — not put in the report. */
  secret?: string | null;
  credential_kind?: string;
  fixture?: unknown[] | null;
  push_sample?: { headers: Record<string, string>; body: string; secret: string } | null;
  pages?: number;
  now?: number;
}

const add = (r: CheckReport, name: string, ok: boolean, detail: string): void => { r.checks.push({ name, ok, detail }); if (!ok) r.ok = false; };

export function convergenceCheck(decl: ManifestChanges, changes: readonly ValidChange[], rounds = 5): { ok: boolean; detail: string; conflicts: number } {
  const run = (order: readonly ValidChange[]): { state: string; conflicts: number } => {
    const items = new Map<string, ItemState>();
    const seen = new Set<string>();
    let conflicts = 0;
    for (const c of order) {
      if (seen.has(c.change_key)) continue;   // same change key = duplicate (same as the unique key of receiving)
      seen.add(c.change_key);
      const step = applyChange(items.get(c.item_id) ?? null, c, decl, 'pull');
      if (step.disposition === 'order_conflict') conflicts++;
      items.set(c.item_id, step.next);
    }
    const out = [...items.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, s]) => [id, s.status, s.last_order_key, s.last_change_key, Object.entries(s.attributes).sort()]);
    return { state: JSON.stringify(out), conflicts };
  };
  const base = run(changes);
  for (let r = 1; r <= rounds; r++) {
    const doubled = [...changes, ...changes.slice(0, Math.ceil(changes.length / 2))];
    const shuffled = doubled.map((c, i) => ({ c, k: (i * 7919 + r * 104_729) % 1_000_003 })).sort((a, b) => a.k - b.k).map(x => x.c);
    const got = run(shuffled);
    if (got.state !== base.state) return { ok: false, detail: `round ${r}: a shuffled, duplicated order ends in a different state — the order keys do not decide the state`, conflicts: base.conflicts };
  }
  return { ok: true, detail: `${changes.length} changes · ${rounds} shuffled/duplicated orders end in the same state`, conflicts: base.conflicts };
}

export async function checkChangeSource(o: CheckOptions): Promise<CheckReport> {
  const r: CheckReport = { package: o.dir, ok: true, checks: [], sample: [] };
  const t = o.now ?? now();
  const mpath = path.join(o.dir, 'manifest.json');
  const parsed = parseManifest(fs.existsSync(mpath) ? fs.readFileSync(mpath, 'utf8') : null);
  if (!parsed.ok || parsed.manifest.kind !== 'adapter') { add(r, 'manifest', false, parsed.ok ? 'not an adapter manifest' : parsed.issues.slice(0, 5).join(' · ')); return r; }
  const m = parsed.manifest as AdapterManifest;
  if (!m.changes) { add(r, 'manifest', false, 'the manifest declares no changes — this package is not a change source'); return r; }
  const decl = m.changes;
  add(r, 'manifest', true, `item_type ${decl.item_type} · kinds ${decl.kinds.join(',')} · order_key ${decl.order_key} · scope ${decl.scope} · ${decl.pull ? 'pull' : ''}${decl.pull && decl.push ? '+' : ''}${decl.push ? 'push' : ''}${!decl.pull ? ' (push only — no verifiable resync)' : ''}`);
  let cs: ChangeSourceImpl | undefined;
  try {
    const mod = await import(path.resolve(o.dir, m.entry)) as { toolProvider?: { changeSource?: ChangeSourceImpl }; default?: { changeSource?: ChangeSourceImpl } };
    cs = (mod.toolProvider ?? mod.default)?.changeSource;
  } catch (e) { add(r, 'code', false, `cannot import ${m.entry}: ${(e as Error).message}`); return r; }
  const mismatch = changeSourceMismatch(decl, cs);
  add(r, 'declared = implemented', !mismatch, mismatch ?? 'pull/parse match the manifest');
  if (mismatch) return r;
  const host: AdapterHost = { ctx: { org_id: 'check', agent_id: 'check' }, async credential() { return o.secret ? { kind: o.credential_kind ?? m.credential?.kind ?? 'raw_token', secret: o.secret, expires_at: t + 3_600_000 } : null; } };
  const raw: unknown[] = [];
  const pages = Math.max(1, Math.min(o.pages ?? 3, 20));
  let firstPage: { input: { cursor: string | null; since: string | null; limit: number }; keys: string[] } | null = null;
  if (o.fixture) raw.push(...o.fixture);
  else if (decl.pull && o.secret) {
    let cursor: string | null = null, cursorOk = true, cursorDetail = '';
    for (let i = 0; i < pages; i++) {
      const input = { cursor, since: null, limit: 50 };
      let page: { changes: unknown[]; next_cursor: string | null; more?: boolean };
      try { page = await cs!.pull!(input, host); } catch (e) { add(r, 'pull', false, `page ${i + 1} failed: ${(e as Error).message?.slice(0, 200)}`); break; }
      const changes = Array.isArray(page?.changes) ? page.changes : [];
      raw.push(...changes);
      if (i === 0) firstPage = { input, keys: changes.map(c => validateChange(decl, c)).filter(v => v.ok).map(v => (v as { change: ValidChange }).change.change_key) };
      if (page?.more && (!page.next_cursor || page.next_cursor === cursor)) { cursorOk = false; cursorDetail = `page ${i + 1} says more but the cursor did not move`; break; }
      cursor = page?.next_cursor ?? cursor;
      if (!page?.more) break;
    }
    add(r, 'cursor', cursorOk, cursorOk ? 'the cursor moves while more pages remain' : cursorDetail);
  } else if (decl.pull) add(r, 'pull', true, 'skipped — give a test credential (--credential-file) or recorded changes (--fixture) to run the source');
  const valid: ValidChange[] = [];
  const reasons = new Map<string, number>(), dropped = new Map<string, number>();
  for (const c of raw) {
    const v = validateChange(decl, c);
    if (!v.ok) { reasons.set(v.reason, (reasons.get(v.reason) ?? 0) + 1); continue; }
    valid.push(v.change);
    for (const d of v.change.dropped) dropped.set(d, (dropped.get(d) ?? 0) + 1);
  }
  if (raw.length) {
    add(r, 'changes valid', reasons.size === 0, reasons.size ? [...reasons.entries()].slice(0, 5).map(([k, n]) => `${n}× ${k}`).join(' · ') : `${valid.length} changes match the manifest`);
    add(r, 'undeclared fields', dropped.size === 0, dropped.size
      ? `the core drops these fields before anything reaches a resident — return metadata only (they may carry external text): ${[...dropped.entries()].map(([k, n]) => `${k}(${n})`).join(', ')}`
      : 'only declared fields');
    r.sample = valid.slice(0, 10).map(c => ({ item_id: c.item_id, kind: c.kind, order_key: c.order_key }));
  }
  if (valid.length) {
    const byKey = new Map<string, Set<string>>();
    for (const c of valid) { const k = `${c.item_id}\u0000${c.order_key}`; byKey.set(k, new Set([...(byKey.get(k) ?? []), c.change_key])); }
    const clashes = [...byKey.values()].filter(s => s.size > 1).length;
    add(r, 'order keys', clashes === 0, clashes ? `${clashes} item(s) have different changes with the same order key — order keys must increase per item (the core picks one by change_key and counts order_conflict)` : 'one change per item per order key');
    const conv = convergenceCheck(decl, valid);
    add(r, 'convergence', conv.ok, conv.detail);
  }
  if (firstPage && cs?.pull) {
    try {
      const again = await cs.pull(firstPage.input, host);
      const keys = (Array.isArray(again?.changes) ? again.changes : []).map(c => validateChange(decl, c)).filter(v => v.ok).map(v => (v as { change: ValidChange }).change.change_key);
      const same = keys.length === firstPage.keys.length && keys.every(k => firstPage!.keys.includes(k));
      add(r, 'repeat page', same, same ? 'asking for the same page again returns the same change keys (duplicates are filtered)' : 'the same page returned different change keys — give a stable change_key (or let the core derive one from item_id, kind and order_key)');
    } catch (e) { add(r, 'repeat page', false, `repeat failed: ${(e as Error).message?.slice(0, 200)}`); }
    if (valid.length) {
      const min = Math.min(...valid.map(c => c.order_key));
      try {
        const since = await cs.pull({ cursor: null, since: String(min), limit: 50 }, host);
        const older = (Array.isArray(since?.changes) ? since.changes : []).map(c => validateChange(decl, c)).filter(v => v.ok && (v as { change: ValidChange }).change.order_key <= min).length;
        add(r, 'since', older === 0, older ? `${older} change(s) at or before since=${min} came back — 'since' must return only later changes (resync and reconnect use it)` : `since=${min} returns only later changes`);
      } catch (e) { add(r, 'since', false, `since failed: ${(e as Error).message?.slice(0, 200)}`); }
    }
  }
  if (decl.push && o.push_sample) {
    const s = o.push_sample;
    const lowered: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.headers)) lowered[k.toLowerCase()] = v;
    const good = verifyPushSignature(decl.push, lowered, s.body, s.secret, t);
    add(r, 'push signature', good === 'ok', good === 'ok' ? 'the sample verifies with the given secret' : `the sample does not verify (${good}) — check signature_header, signature_prefix and signed_payload`);
    const tampered = verifyPushSignature(decl.push, lowered, s.body + ' ', s.secret, t);
    add(r, 'push tamper', tampered !== 'ok', tampered !== 'ok' ? 'a changed body is refused' : 'a changed body still verifies — the signature does not cover the body');
    if (decl.push.timestamp_header) {
      const stale = verifyPushSignature(decl.push, lowered, s.body, s.secret, t + (decl.push.max_skew_s + 60) * 1000);
      add(r, 'push replay window', stale !== 'ok', stale !== 'ok' ? 'an old timestamp is refused' : 'an old timestamp still verifies');
    } else if (!decl.push.delivery_header) add(r, 'push replay', true, 'note: no timestamp_header or delivery_header — replays are only filtered by change_key');
    try {
      const parsed2 = await cs!.parse!({ headers: lowered, body: s.body });
      const list = Array.isArray(parsed2) ? parsed2 : [];
      const bad = list.map(c => validateChange(decl, c)).filter(v => !v.ok).length;
      add(r, 'push parse', bad === 0, `${list.length} change(s) parsed${bad ? ` · ${bad} do not match the manifest` : ''}`);
    } catch (e) { add(r, 'push parse', false, `parse failed: ${(e as Error).message?.slice(0, 200)}`); }
  }
  return r;
}
