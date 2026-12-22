import { test, expect, describe } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parsePackManifestDetailed, parseManifest, PACK_FORBIDDEN_KEYS } from '../src/extension-manifest.ts';
import { canonicalJson, itemHash } from '../src/pack-manifest.ts';
import { admitExtension, type PackageRead } from '../src/extension-package.ts';

const base = () => ({
  manifest_version: 1, kind: 'pack', package_id: 'community/acme/example_ops', name: 'example_ops', version: '1.0.0',
  license: { spdx: 'CC-BY-4.0' }, title: '예시',
  metric_categories: [{ id: 'Outcome' }],
  metrics: [{ id: 'm1', name: 'decisions_closed', unit: ' decisions', category: 'Outcome', source_kind: 'meeting_count', source_config: { outcome: 'decided' } }],
  kr_templates: [{ id: 't1', description: '결정 마감을 늘린다', metric: 'm1', direction: 'increase', kr_type: 'aspirational' }],
  needs: [{ id: 'n1', statement: '외부 작업 추적 시스템에서 항목을 읽는다', direction: 'acquired', examples: [{ kind: 'adapter', name: 'tracker', origin_tier: 'community', where: '발행자의 저장소' }] }],
  role_patterns: [{ id: 'r1', title: '검토자', description: '구속력 없는 참고' }],
});
const issuesOf = (m: unknown) => {
  const r = parsePackManifestDetailed(JSON.stringify(m));
  return r.ok ? [] : r.issues.map(i => `${i.code} ${i.path}`);
};

describe('pack manifest', () => {
  test('the example in the manual (doc/pack-authoring.md) passes', () => {
    const md = fs.readFileSync(path.resolve(process.cwd(), 'doc/pack-authoring.md'), 'utf8');
    const blocks = [...md.matchAll(/```json\n([\s\S]*?)```/g)].map(m => m[1]!);
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    for (const b of blocks) {
      const r = parsePackManifestDetailed(b);
      expect(r.ok ? 'ok' : JSON.stringify(r.issues)).toBe('ok');
    }
    expect(issuesOf(base())).toEqual([]);
  });

  test('forbidden keys are independent of depth — path and rule sentence · inside source_config only evidence keys', () => {
    const m = base() as Record<string, any>;
    m['needs'][0].examples[0].install = 'npm i x';
    m['role_patterns'][0].caps = ['okr:write'];
    m['metrics'][0].source_config.evidence_grade = 'strong';
    m['metrics'][0].source_config.status = 'closed';          // connector parameter — opaque (not forbidden)
    m['kr_templates'][0].objective_ref = 'O1';
    const r = parsePackManifestDetailed(JSON.stringify(m));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues.map(i => [i.code, i.path])).toEqual([
      ['forbidden_key', 'metrics.0.source_config.evidence_grade'],
      ['forbidden_key', 'kr_templates.0.objective_ref'],
      ['forbidden_key', 'needs.0.examples.0.install'],
      ['forbidden_key', 'role_patterns.0.caps'],
    ]);
    expect(r.issues.find(i => i.path === 'needs.0.examples.0.install')!.message).toBe('needs.0.examples.0.install — a pack cannot order installing, enabling or accepting (ratification decides)');
    expect(PACK_FORBIDDEN_KEYS.get('secret')).toBe('a pack cannot contain secrets');
  });

  test('a layer not in v1 is unsupported_layer, whatever its content', () => {
    expect(issuesOf({ ...base(), policies: { approval_policy: { strategy: { recovery: 'manual' } } } })).toEqual(['unsupported_layer policies']);
    expect(issuesOf({ ...base(), governance_defaults: {} })).toEqual(['unsupported_layer governance_defaults']);
  });

  test('strict · dangling reference · duplicate · limit · size — all collected', () => {
    // All schema problems are collected · cross references are checked only after the schema passes (without structure, references cannot be counted)
    const m = base() as Record<string, any>;
    m['metrics'].push({ id: 'm1', name: 'decisions_closed', category: 'Nope' });
    m['flavor'] = 'x';
    m['needs'][0].kind = 'x';
    expect(issuesOf(m).sort()).toEqual(['unknown_key flavor', 'unknown_key needs.0.kind']);
    const dupOnly = base() as Record<string, any>;
    dupOnly['metrics'].push({ id: 'm1', name: 'decisions_closed', category: 'Nope' });
    dupOnly['kr_templates'].push({ id: 't2', description: 'x', metric: 'ghost' });
    expect(issuesOf(dupOnly).sort()).toEqual(['dangling_reference kr_templates.1.metric', 'dangling_reference metrics.1.category', 'duplicate_id metrics(name).1', 'duplicate_id metrics.1']);
    const many = base() as Record<string, any>;
    many['metrics'] = Array.from({ length: 101 }, (_, i) => ({ id: `m${i}`, name: `m${i}`, category: 'Outcome' }));
    many['kr_templates'] = [];
    expect(issuesOf(many)).toEqual(['invalid_value metrics']);
    const big = JSON.stringify({ ...base(), description: 'x'.repeat(600 * 1024) });
    expect(parsePackManifestDetailed(big)).toEqual({ ok: false, issues: [{ path: '(root)', code: 'too_large', message: 'manifest exceeds 524288 bytes' }] });
    expect(parsePackManifestDetailed('{not json').ok).toBe(false);
  });

  test('there is no normative field — a need carrying work standards is refused (the vessel for work standards is the organization\'s canon)', () => {
    const m = base() as Record<string, any>;
    m['needs'][0].standards = ['외부로 나가는 글은 하지 않은 조치를 했다고 말하지 않는다'];
    m['standards'] = [{ applies_to: m['needs'][0].id, text: 'x' }];
    expect(issuesOf(m).sort()).toEqual(['unknown_key needs.0.standards', 'unknown_key standards']);
  });

  test('raw text preserved · item hash', () => {
    const r = parsePackManifestDetailed(JSON.stringify(base()));
    expect(r.ok && r.manifest.metrics[0]!.unit).toBe(' decisions');
    const a = { id: 'm1', name: 'x', source_config: { b: 1, a: [1, 2] } };
    const b = { source_config: { a: [1, 2], b: 1 }, name: 'x', id: 'm1' };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(itemHash(a)).toBe(itemHash(b));
    expect(itemHash(a)).not.toBe(itemHash({ ...a, name: 'y' }));
    expect(itemHash({ x: undefined, y: 1 })).toBe(itemHash({ y: 1 }));
  });

  test('reaches the policy table — a pack containing a forbidden key is manifest_invalid at the install judgement', () => {
    const m = base() as Record<string, any>;
    m['metrics'][0].evidence_grade = 'strong';
    const raw = JSON.stringify(m);
    const read: PackageRead = { kind: 'pack', package_dir: 'p', files: [{ path: 'manifest.json', sha256: 'x', bytes: raw.length }], content_sha256: 'c'.repeat(64),
      manifest_raw: raw, manifest_sha256: 'm'.repeat(64), signature_jws: null, path_problem: null };
    const a = admitExtension('pack', read, { status: 'none' }, { reservedNames: new Set() });
    expect(a.admitted ? 'admitted' : `${a.reason} ${a.message}`).toBe('manifest_invalid metrics.0.evidence_grade: [forbidden_key] metrics.0.evidence_grade — a pack cannot claim evidence grades or source classes (connectors and the OS decide)');
    expect(parseManifest(JSON.stringify(base())).ok).toBe(true);
  });
});
