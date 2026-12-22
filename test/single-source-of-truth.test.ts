import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { EXTENSION_KINDS, ORIGIN_TIERS, ORIGIN_BASES, SIGNATURE_STATUSES, CONFORMANCE_STATUSES, SECURITY_STATUSES, ISOLATION_STATUSES } from '../src/extension-manifest.ts';
import { CREDENTIAL_KINDS } from '../src/agent-credentials.ts';
import { DEFAULT_RESIDENT_CAPS } from '../src/resident-add.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
const abs = (p: string): string => new URL(`../${p}`, import.meta.url).pathname;

function walkWeb(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(abs(dir))) {
    const rel = `${dir}/${e}`;
    if (statSync(abs(rel)).isDirectory()) walkWeb(rel, acc);
    else if (rel.endsWith('.ts') || rel.endsWith('.tsx')) acc.push(rel);
  }
  return acc;
}

const PERSISTENT_TABLES: Record<string, string> = {
};

const SCHEMA = read('src/schema.sql');
const DB_TS = read('src/db.ts');

function schemaTables(sql: string): string[] {
  const out: string[] = [];
  for (const line of sql.split('\n')) {
    if (/^\s*--/.test(line)) continue;
    const m = /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?([a-z_][a-z0-9_]*)/i.exec(line);
    if (m) out.push(m[1]!);
  }
  return [...new Set(out)];
}

function cascadeParents(sql: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let cur: string | null = null;
  for (const line of sql.split('\n')) {
    if (/^\s*--/.test(line)) continue;
    const t = /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?([a-z_][a-z0-9_]*)/i.exec(line);
    if (t) { cur = t[1]!; out.set(cur, out.get(cur) ?? []); continue; }
    if (!cur) continue;
    if (/^\);/.test(line)) { cur = null; continue; }
    const r = /REFERENCES\s+([a-z_][a-z0-9_]*)\s*\([^)]*\)\s*ON DELETE CASCADE/i.exec(line);
    if (r) out.get(cur)!.push(r[1]!);
  }
  return out;
}

function truncateList(dbTs: string): string[] {
  const m = /TRUNCATE ([\s\S]*?)RESTART IDENTITY/.exec(dbTs);
  if (!m) return [];
  return m[1]!.split(',').map(s => s.trim()).filter(s => /^[a-z_][a-z0-9_]*$/.test(s));
}

const TABLES = schemaTables(SCHEMA);
const PARENTS = cascadeParents(SCHEMA);
const TRUNCATED = new Set(truncateList(DB_TS));

function cascadeCovered(): Set<string> {
  const covered = new Set(TRUNCATED);
  for (let pass = 0; pass < TABLES.length; pass++) {
    let grew = false;
    for (const t of TABLES) {
      if (covered.has(t)) continue;
      const ps = PARENTS.get(t) ?? [];
      if (ps.length > 0 && ps.some(p => covered.has(p))) { covered.add(t); grew = true; }
    }
    if (!grew) break;
  }
  return covered;
}

describe('test DB reset — every table in the schema is actually emptied', () => {
  test('the parser really finds tables (guards against the regex silently matching nothing)', () => {
    expect(TABLES.length).toBeGreaterThan(55);
    expect(TRUNCATED.size).toBeGreaterThan(40);
    expect([...PARENTS.values()].filter(v => v.length > 0).length).toBeGreaterThan(15);
  });

  test('a table missing from TRUNCATE is covered by CASCADE, or has a stated reason it may remain', () => {
    const leaking = TABLES
      .filter(t => !cascadeCovered().has(t) && !(t in PERSISTENT_TABLES))
      .map(t => `${t}  (FK CASCADE parent: ${(PARENTS.get(t) ?? []).join(',') || '없음'})`);
    expect(leaking).toEqual([]);
  });

  test('the TRUNCATE list is not stale — it does not keep emptying a table that no longer exists', () => {
    const gone = [...TRUNCATED].filter(t => !TABLES.includes(t));
    expect(gone).toEqual([]);
  });

  test('PERSISTENT_TABLES does not grow without a reason', () => {
    for (const [t, why] of Object.entries(PERSISTENT_TABLES)) {
      expect(TABLES, `${t} is not in the schema`).toContain(t);
      expect(why.trim().length, `${t} has no reason`).toBeGreaterThan(10);
    }
  });
});

const CAP_RE = /'([a-z_]+:[a-z*_]+)'/g;
const GATE_RE = /hasCap\(|anyCap\(|hasGovCap\(|seesConfidential\(|caps\.includes\(|requireCap\(/;

function checkedCaps(files: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of files) {
    const lines = read(f).split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!GATE_RE.test(lines[i]!)) continue;
      for (const m of lines.slice(i, i + 3).join(' ').matchAll(CAP_RE)) {
        out.set(m[1]!, [...new Set([...(out.get(m[1]!) ?? []), f])]);
      }
    }
  }
  return out;
}

const INDIRECT_CHECKS: Record<string, string> = {
  'governance:critical': "requiredResolveCap() in src/canon-tier.ts picks it from the stakes and returns it, "
    + 'POST /api/challenges/resolve in src/server.ts applies it with hasGovCap(c, needCap) — there is no literal on the call line',
  'governance:confidential': 'CONFIDENTIAL_READ_CAPS in src/visibility.ts (seesConfidentialCaps) checks it, and REST seesConfidential · '
    + 'MCP org.context, canon.*, memory.* and memory.get call that function — there is no literal on the call line',
};

function grantedCaps(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (cap: string, where: string): void =>
    void out.set(cap, [...new Set([...(out.get(cap) ?? []), where])]);
  const fromArrays = (file: string, rx: RegExp): void => {
    for (const m of read(file).matchAll(rx)) for (const c of m[1]!.matchAll(CAP_RE)) add(c[1]!, file);
  };
  // CAPS_OPTIONS is an issuance surface too — the Select accepts no value outside the list, so that array is everything a human can grant by hand.
  fromArrays('web/src/pages/Tokens.tsx', /caps:\s*\[([^\]]*)\]/g);
  fromArrays('web/src/pages/Tokens.tsx', /CAPS_OPTIONS\s*=\s*\[([\s\S]*?)\]/g);
  fromArrays('web/src/components/OnboardingWizard.tsx', /(?:caps|defaultCaps|CAPS_OPTIONS|CEO|'C-suite'|Member):?\s*=?\s*\[([^\]]*)\]/g);
  for (const c of DEFAULT_RESIDENT_CAPS) add(c, 'src/resident-add.ts');
  fromArrays('src/cli.ts', /const FIRST_ADMIN_DEFAULT_CAPS = \[([\s\S]*?)\]/g);
  return out;
}

const NOT_GRANTABLE: Record<string, string> = {
  'governance:critical': 'the only capability that resolves a challenge of a stakes=high/critical canon, yet no surface issues it → in principle that gate never opens. '
    + 'Who should get it is a governance decision, so it is not put into a preset here arbitrarily. '
    + 'It is also absent from the sibling list of init-admin — it is deliberately not made to diverge from that list',
};

const GRANTED_BUT_UNCHECKED: Record<string, string> = {
};

const CHECKED = checkedCaps(['src/server.ts', 'src/mcp-server.ts', 'src/perms.ts', 'src/canon-tier.ts']);
const GRANTED = grantedCaps();
const isChecked = (c: string): boolean => CHECKED.has(c) || c in INDIRECT_CHECKS;

describe('capability vocabulary — issuance and checks point at the same set', () => {
  test('the claim of the indirect check governance:confidential is true — it is in the list and both surfaces call that function', async () => {
    const { CONFIDENTIAL_READ_CAPS } = await import('../src/visibility.ts');
    expect(CONFIDENTIAL_READ_CAPS as readonly string[]).toContain('governance:confidential');
    for (const f of ['src/server.ts', 'src/mcp-server.ts']) expect(read(f), f).toMatch(/seesConfidentialCaps\(/);
  });
  test('the parser really finds capabilities', () => {
    expect(CHECKED.size).toBeGreaterThan(20);
    expect(GRANTED.size).toBeGreaterThan(20);
  });

  test('a capability issued by a product surface is checked somewhere (no permission that does nothing)', () => {
    const dead = [...GRANTED.entries()]
      .filter(([c]) => !isChecked(c) && !(c in GRANTED_BUT_UNCHECKED))
      .map(([c, where]) => `${c}  ← ${where.join(', ')} issues it, but no gate checks it`);
    expect(dead).toEqual([]);
  });

  test('a capability a gate checks can be issued through a product surface, or has a stated reason it cannot', () => {
    const unreachable = [...CHECKED.keys()]
      .filter(c => !c.startsWith('admin:'))               // admin:* is the platform operations axis, handled separately
      .filter(c => !GRANTED.has(c) && !(c in NOT_GRANTABLE))
      .map(c => `${c}  (checked in: ${CHECKED.get(c)!.join(', ')}) — no surface can create a resident that holds this capability`);
    expect(unreachable).toEqual([]);
  });

  test('declarations neither grow without a reason nor go stale', () => {
    for (const [c, why] of [...Object.entries(NOT_GRANTABLE), ...Object.entries(GRANTED_BUT_UNCHECKED), ...Object.entries(INDIRECT_CHECKS)])
      expect(why.trim().length, `${c} has no reason`).toBeGreaterThan(20);
    const staleNotGrantable = Object.keys(NOT_GRANTABLE).filter(c => GRANTED.has(c));
    expect(staleNotGrantable, 'now issuable but still in NOT_GRANTABLE').toEqual([]);
    const staleUnchecked = Object.keys(GRANTED_BUT_UNCHECKED).filter(c => isChecked(c));
    expect(staleUnchecked, 'now checked but still in GRANTED_BUT_UNCHECKED').toEqual([]);
    const staleIndirect = Object.keys(INDIRECT_CHECKS).filter(c => CHECKED.has(c));
    expect(staleIndirect, 'now checked by literal but still in INDIRECT_CHECKS').toEqual([]);
  });
});

/** Capabilities of the authority axis — those platform operations (admin:*) cannot stand in for. */
const GOVERNANCE_CAPS = [
  'mission:write', 'okr:write', 'okr:ratify', 'canon:ratify', 'canon:promote',
  'reality:mutate', 'dimension:veto', 'governance:critical',
];

const LOOSE_GOV_GATE_OK: Record<string, string> = {
};

describe('governance capabilities allow no admin bypass', () => {
  test('governance capability gates use the strict helpers (hasGovCap/anyGovCap)', () => {
    // A gate dedicated to authority decisions = a gate where every capability other than the admin family is a governance capability — in a gate mixing in proposal or read capabilities, an operations pass does not cross the authority boundary.
    const loose: string[] = [];
    for (const f of ['src/server.ts', 'src/mcp-server.ts']) {
      const lines = read(f).split('\n');
      for (const [i, line] of lines.entries()) {
        if (!/\b(hasCap|anyCap)\(/.test(line)) continue;
        const caps = [...new Set([...line.matchAll(CAP_RE)].map(m => m[1]!))];
        const nonAdmin = caps.filter(c => !c.startsWith('admin:'));
        if (nonAdmin.length === 0 || !nonAdmin.every(c => GOVERNANCE_CAPS.includes(c))) continue;
        if (Object.keys(LOOSE_GOV_GATE_OK).some(k => line.includes(k))) continue;
        loose.push(`${f}:${i + 1}  ${line.trim().slice(0, 110)}`);
      }
    }
    expect(loose).toEqual([]);
  });

  test('the strict helpers are really strict (if code that passes admin:* gets in, the check is meaningless)', () => {
    const server = read('src/server.ts');
    const mcp = read('src/mcp-server.ts');
    expect(server).toContain('capsOf(c).includes(cap)');
    expect(server).toContain('caps.some(cap => capsOf(c).includes(cap))');
    const body = /function hasGovCap\([\s\S]*?\n\}/.exec(mcp)?.[0] ?? '';
    expect(body.length, 'hasGovCap is missing from mcp-server.ts').toBeGreaterThan(20);
    expect(body).not.toContain('admin:*');
  });

  test('LOOSE_GOV_GATE_OK neither grows without a reason nor goes stale', () => {
    const both = read('src/server.ts') + read('src/mcp-server.ts');
    for (const [k, why] of Object.entries(LOOSE_GOV_GATE_OK)) {
      expect(why.trim().length, `${k} has no reason`).toBeGreaterThan(20);
      expect(both.includes(k), `${k} is no longer in the code (the declaration is stale)`).toBe(true);
    }
  });
});

// If a constant that has a canonical source is rewritten as a literal elsewhere, the list of valid values lives in two places.

const CANONICAL: Array<{ name: string; home: string; values: string[]; files: string[]; why: string }> = [
  {
    name: 'EXECUTION_PURPOSES (valid values of execution_purpose)',
    home: 'src/execution.ts',
    values: ['OBJECTIVE', 'INCIDENT', 'EXPLORATION', 'MAINTENANCE'],
    files: ['src/server.ts', 'src/mcp-server.ts', 'src/cli.ts'],
    why: 'the source of truth is EXECUTION_PURPOSES in src/execution.ts and assertPurpose validates',
  },
];

describe('canonical constants are not rewritten as copies', () => {
  for (const { name, home, values, files, why } of CANONICAL) {
    test(`${name} — the canonical source is only ${home}`, () => {
      expect(read(home), `${home} has no canonical source (${why})`).toContain(values[0]!);
      const copies: string[] = [];
      for (const f of files) {
        const src = read(f);
        for (const [i, line] of src.split('\n').entries()) {
          const hits = values.filter(v => line.includes(`'${v}'`));
          if (hits.length >= 2) copies.push(`${f}:${i + 1}  ${hits.join(',')} — ${why}`);
        }
      }
      expect(copies).toEqual([]);
    });
  }

  test('agent-web does not reimplement the capability rule by hand (there are two axes, so a hand check cannot match)', () => {
    // The console does not hand-check with caps.includes; it uses the two helpers of auth.ts — the server has an axis that passes admin:* and a strict axis, and the same capability appears on both, so it cannot be classified automatically by name.
    const hand: string[] = [];
    for (const f of walkWeb('agent-web/src')) {
      if (f.endsWith('/auth.ts')) continue;
      for (const [i, line] of read(f).split('\n').entries()) {
        if (/caps\.includes\(/.test(line)) hand.push(`${f}:${i + 1}  ${line.trim().slice(0, 80)}`);
      }
    }
    expect(hand, 'places that checked by hand instead of using capOf/govCapOf').toEqual([]);
    const auth = read('agent-web/src/auth.ts');
    expect(auth).toMatch(/export function capOf[\s\S]{0,200}admin:\*/);
    const govBody = auth.slice(auth.indexOf('export function govCapOf'));
    expect(govBody.slice(0, 200), 'govCapOf passes admin:* (it is not strict)').not.toContain('admin:*');
  });

  test('the canon review interval lives in one place only (an unread copy had already drifted to twice the value)', () => {
    expect(read('src/boundary.ts')).toContain('VOLATILITY_REVIEW_DAYS');
    const dup = ['src/canon-tier.ts', 'src/server.ts', 'src/mcp-server.ts']
      .filter(f => /reviewInterval(Ms|Days)\s*[:=]/.test(read(f)) && f !== 'src/boundary.ts');
    expect(dup, 'copies of the review interval').toEqual([]);
  });
});

// The AuditOp (TS) and audit_log_op_check (SQL) vocabularies must be the same — a value only in SQL shows up as a tsc error, one only in TS as a CHECK violation on INSERT.

function tsAuditOps(src: string): Set<string> {
  const m = /export type AuditOp =([\s\S]*?);\n/.exec(src);
  return new Set([...(m?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map(x => x[1]!));
}
function sqlAuditOps(src: string): Set<string> {
  const m = /ADD CONSTRAINT audit_log_op_check\s*\n\s*CHECK \(op IN \(([\s\S]*?)\n\s*\)\);/.exec(src);
  return new Set([...(m?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map(x => x[1]!));
}

describe('audit vocabulary — the TS type and the DB constraint are the same set', () => {
  const TS_OPS = tsAuditOps(read('src/perms.ts'));
  const SQL_OPS = sqlAuditOps(read('src/schema.sql'));

  test('the parser really finds the vocabulary (guards against the regex silently matching nothing)', () => {
    expect(TS_OPS.size).toBeGreaterThan(40);
    expect(SQL_OPS.size).toBeGreaterThan(40);
  });

  test('no op exists only in SQL (otherwise code using that op shows up as a tsc error)', () => {
    expect([...SQL_OPS].filter(o => !TS_OPS.has(o))).toEqual([]);
  });

  test('no op exists only in TS (otherwise the audit INSERT breaks on a runtime CHECK violation)', () => {
    expect([...TS_OPS].filter(o => !SQL_OPS.has(o))).toEqual([]);
  });
});

// The CHECK value list of one constraint must not shrink going forward — the later ALTER wins, so a value widened earlier silently disappears.
describe('CHECK migrations only ever widen', () => {
  const SHRINK_OK: Record<string, string> = {
  };

  test('the CHECK value list of a constraint name does not shrink going forward', () => {
    const sql = read('src/schema.sql');
    const re = /ADD\s+CONSTRAINT\s+([a-z_][a-z0-9_]*)[\s\S]{0,200}?CHECK\s*\([^()]*IN\s*\(([^)]*)\)/gi;
    const seq = new Map<string, string[][]>();
    for (const m of sql.matchAll(re)) {
      const name = m[1]!.toLowerCase();
      const vals = [...m[2]!.matchAll(/'([^']+)'/g)].map(v => v[1]!);
      if (!seq.has(name)) seq.set(name, []);
      seq.get(name)!.push(vals);
    }
    const lost: string[] = [];
    for (const [name, versions] of seq) {
      if (versions.length < 2 || SHRINK_OK[name]) continue;
      for (let i = 1; i < versions.length; i++) {
        const before = new Set(versions.slice(0, i).flat());
        const missing = [...before].filter(v => !versions[i]!.includes(v));
        if (missing.length > 0) lost.push(`${name}: ${i + 1}: definition lost ${missing.join(',')}`);
      }
    }
    expect(lost).toEqual([]);
  });
});

// The CHECK of extension_installs and agent_credentials.kind are copies of a canonical TS constant — SQL and TS cannot be merged by import, so we test that they match.
function checkValues(schema: string, table: string, col: string): string[] {
  const start = schema.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`);
  if (start < 0) return [];
  const block = schema.slice(start, schema.indexOf('\n);', start));
  const m = new RegExp(`\\b${col}\\b[^\\n]*?CHECK \\(${col} IN \\(([^)]*)\\)\\)`).exec(block);
  return m ? [...m[1]!.matchAll(/'([^']+)'/g)].map(x => x[1]!) : [];
}
const EXT_VOCAB: Array<[string, string, readonly string[]]> = [
  ['extension_installs', 'kind', EXTENSION_KINDS],
  ['extension_installs', 'origin_tier', ORIGIN_TIERS],
  ['extension_installs', 'origin_basis', ORIGIN_BASES],
  ['extension_installs', 'signature_status', SIGNATURE_STATUSES],
  ['extension_installs', 'conformance_status', CONFORMANCE_STATUSES],
  ['extension_installs', 'security_status', SECURITY_STATUSES],
  ['extension_installs', 'isolation_status', ISOLATION_STATUSES],
  ['agent_credentials', 'kind', CREDENTIAL_KINDS],
];
describe('extension ledger vocabulary — the canonical TS source and the SQL CHECK are the same set', () => {
  for (const [table, col, ts] of EXT_VOCAB) {
    test(`${table}.${col}`, () => {
      const sqlv = checkValues(read('src/schema.sql'), table, col);
      expect(sqlv.length, `could not extract the CHECK of ${table}.${col} (the parser is stale)`).toBeGreaterThan(0);
      expect([...sqlv].sort()).toEqual([...ts].sort());
    });
  }
  // Even if the constant and the CHECK match, comparing a field with a word outside the vocabulary means that branch can never run. A common name (kind) has several meanings, so it is excluded.
  test('extension fields are not compared with words outside the vocabulary (src · agent-web · web)', () => {
    const VOCAB = new Map(EXT_VOCAB.filter(([t, c]) => t === 'extension_installs' && c !== 'kind').map(([, c, v]) => [c, new Set(v)]));
    const cols = [...VOCAB.keys()].join('|');
    const cmp = new RegExp(`\\b(${cols})\\s*(?:===|!==|==|!=|=|<>)\\s*'([^']*)'`, 'g');
    const inList = new RegExp(`\\b(${cols})\\s+(?:NOT\\s+)?IN\\s*\\(([^)]*)\\)`, 'g');
    const walk = (dir: string, acc: string[] = []): string[] => {
      for (const e of readdirSync(abs(dir))) {
        const rel = `${dir}/${e}`;
        if (statSync(abs(rel)).isDirectory()) walk(rel, acc);
        else if (/\.tsx?$/.test(rel)) acc.push(rel);
      }
      return acc;
    };
    const seen: string[] = [], bad: string[] = [];
    for (const f of ['src', 'agent-web/src', 'web/src'].flatMap(d => walk(d))) {
      const text = read(f);
      for (const m of text.matchAll(cmp)) { seen.push(`${f}:${m[1]}`); if (!VOCAB.get(m[1]!)!.has(m[2]!)) bad.push(`${f}: ${m[0]}`); }
      for (const m of text.matchAll(inList)) for (const v of m[2]!.matchAll(/'([^']*)'/g)) { seen.push(`${f}:${m[1]}`); if (!VOCAB.get(m[1]!)!.has(v[1]!)) bad.push(`${f}: ${m[1]} IN '${v[1]}'`); }
    }
    expect(seen, 'found no comparison at all (the regex silently matched nothing)').toContain('src/pack-apply.ts:origin_basis');
    expect(bad, 'places comparing with a word outside the vocabulary').toEqual([]);
  });
});

// The ledger and the pointer must change together in one transaction so they do not diverge — writes happen only in extension-installs.ts. Writes that take the table name as a variable are counted too.
describe('single writer of the extension ledger and pointer', () => {
  const EXT_TABLES = ['extension_installs', 'adapter_packages', 'connector_packages', 'pack_packages'];
  const literal = new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(${EXT_TABLES.join('|')})\\b`, 'g');
  const dynamic = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+\$\{/g;
  function walkSrc(dir: string, acc: string[] = []): string[] {
    for (const e of readdirSync(abs(dir))) {
      const rel = `${dir}/${e}`;
      if (statSync(abs(rel)).isDirectory()) walkSrc(rel, acc);
      else if (rel.endsWith('.ts')) acc.push(rel);
    }
    return acc;
  }
  const WRITER = 'src/extension-installs.ts';
  test('the writer\'s writes are really found (guards against the regex silently matching nothing)', () => {
    const w = read(WRITER);
    expect([...w.matchAll(literal)].map(m => m[2]).sort()).toEqual(['extension_installs', 'pack_packages']);
    expect([...w.matchAll(dynamic)].length).toBeGreaterThanOrEqual(3);
  });
  test('no other src file has a statement that writes to the extension tables', () => {
    const hits: string[] = [];
    for (const f of walkSrc('src')) {
      if (f === WRITER) continue;
      const text = read(f);
      for (const m of text.matchAll(literal)) hits.push(`${f}: ${m[0]}`);
      for (const m of text.matchAll(dynamic)) hits.push(`${f}: ${m[0]}… (a write that takes the table name as a variable — the shape only a writer uses)`);
    }
    expect(hits).toEqual([]);
  });
});

// If an outside value goes into LIKE, its _ and % become wildcards — the allow-list is only for values that cannot contain wildcard characters by construction.
describe('allow-list for interpolated LIKE', () => {
  const INTERPOLATED_LIKE = /\b(?:I?LIKE)\s+\$\{/g;
  const ALLOWED: Record<string, string> = {
    'src/traversal.ts': 'the interpolated value is a memory id (ULID — Crockford base32 uppercase letters and digits), so in principle it has no wildcard characters',
  };
  function walkSrc(dir: string, acc: string[] = []): string[] {
    for (const e of readdirSync(abs(dir))) {
      const rel = `${dir}/${e}`;
      if (statSync(abs(rel)).isDirectory()) walkSrc(rel, acc);
      else if (rel.endsWith('.ts')) acc.push(rel);
    }
    return acc;
  }
  const hits = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of walkSrc('src')) { const n = [...read(f).matchAll(INTERPOLATED_LIKE)].length; if (n) out[f] = n; }
    return out;
  };
  test('the regex really finds them (the allow-listed spots are caught — guards against silently matching nothing)', () => {
    expect(hits()['src/traversal.ts']).toBe(1);
  });
  test('no interpolated LIKE outside the allow-list · the allow-list does not go stale', () => {
    const h = hits();
    expect(Object.keys(h).filter(f => !(f in ALLOWED)).map(f => `${f} (${h[f]}건 — starts_with/strpos 로 견주거나 사유를 적어 허용 목록에)`)).toEqual([]);
    expect(Object.keys(ALLOWED).filter(f => !(f in h))).toEqual([]);
  });
});

// A function containing an UPDATE that changes task state must have a TASK_ audit — system transitions cannot be left to people to remember to audit. Multi-line statements are caught too.
describe('audit on every task state transition', () => {
  const ALLOWED: Record<string, string> = {
    'src/execqueue.ts#claimTask': 'claim is a resident verb and recording a claim event was deferred (until norm attribution per output becomes a pre-registered measurement question)',
  };
  function walkSrc(dir: string, acc: string[] = []): string[] {
    for (const e of readdirSync(abs(dir))) {
      const rel = `${dir}/${e}`;
      if (statSync(abs(rel)).isDirectory()) walkSrc(rel, acc);
      else if (rel.endsWith('.ts')) acc.push(rel);
    }
    return acc;
  }
  function statusUpdates(): Array<{ site: string; audited: boolean }> {
    const out: Array<{ site: string; audited: boolean }> = [];
    for (const f of walkSrc('src')) {
      const text = read(f);
      for (const m of text.matchAll(/UPDATE\s+execution_tasks\b/g)) {
        const at = m.index!;
        const end = text.indexOf('`', at);
        const stmt = text.slice(at, end < 0 ? undefined : end);
        const setClause = stmt.split(/\bWHERE\b/)[0]!;
        if (!/\bSET\b[\s\S]*\bstatus\s*=/.test(setClause)) continue;
        // enclosing function = the nearest preceding top-level function declaration up to the next closing brace at column 0
        const head = text.lastIndexOf('\nexport async function ', at) >= text.lastIndexOf('\nasync function ', at)
          ? text.lastIndexOf('\nexport async function ', at) : text.lastIndexOf('\nasync function ', at);
        const name = /function\s+([A-Za-z0-9_]+)/.exec(text.slice(head, head + 200))?.[1] ?? '?';
        const close = text.indexOf('\n}\n', at);
        const body = text.slice(head, close < 0 ? undefined : close);
        out.push({ site: `${f}#${name}`, audited: /audit\([\s\S]*?op:[^,]*'TASK_[A-Z_]+'/.test(body) });
      }
    }
    return out;
  }
  test('the parser really finds statements (guards against the regex silently matching nothing · multi-line statements included)', () => {
    const sites = statusUpdates().map(s => s.site);
    for (const s of ['src/execqueue.ts#reclaimStaleTasks', 'src/execqueue.ts#completeTasksDeterministic', 'src/objective-challenge.ts#executeMigrationPlan', 'src/execqueue.ts#acceptTask', 'src/execqueue.ts#claimTask']) {
      expect(sites).toContain(s);
    }
  });
  test('a state transition outside the allow-list has a TASK_ audit in the same function · the allow-list does not go stale', () => {
    const sites = statusUpdates();
    expect(sites.filter(s => !s.audited && !(s.site in ALLOWED)).map(s => `${s.site} — 감사를 넣거나 사유를 적어 허용 목록에`)).toEqual([]);
    expect(Object.keys(ALLOWED).filter(k => !sites.some(s => s.site === k && !s.audited))).toEqual([]);
  });
});
