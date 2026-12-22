import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { now as clockNow } from './db.ts';
import { strictInput, inputRejectionText, acceptedFields, type InputObject } from './mcp-input.ts';
import { carriesProductRule } from './product-rules.ts';

export interface Budget { chars: number; bytes: number }
export const DEFAULT_BUDGET: Budget = { chars: 24_000, bytes: 64_000 };

// The default is about half the client's output limit (e.g. Claude Code's default 25K tokens) (Korean ≈2 chars/token).
// An env value below the floor (2,000 chars, 4,000 B) is ignored — it cannot even hold the header.
export function responseBudget(env: Record<string, string | undefined> = process.env): Budget {
  const c = Number(env['SEDEON_MCP_BUDGET_CHARS']);
  const b = Number(env['SEDEON_MCP_BUDGET_BYTES']);
  return {
    chars: Number.isFinite(c) && c >= 2_000 ? Math.floor(c) : DEFAULT_BUDGET.chars,
    bytes: Number.isFinite(b) && b >= 4_000 ? Math.floor(b) : DEFAULT_BUDGET.bytes,
  };
}

export type ToolResult = {
  content: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
  structuredContent?: unknown;
  [k: string]: unknown;
};

/** Size of the whole serialized result — measured the same way the client receives it (measuring only the text would miss the header and metadata). */
export function measure(result: unknown): { chars: number; bytes: number } {
  const s = JSON.stringify(result) ?? '';
  return { chars: s.length, bytes: Buffer.byteLength(s, 'utf8') };
}
export const fits = (m: { chars: number; bytes: number }, b: Budget): boolean => m.chars <= b.chars && m.bytes <= b.bytes;

type Path = Array<string | number>;
type TextShape = {
  kind: 'text';
  value: unknown;
  segs: Array<{ path: Path; chars: number }>;
  units: Array<{ seg: number; text: string; off: number }>;
  hash: string;
};
type Shape =
  | { kind: 'array'; items: unknown[] }
  | { kind: 'field'; field: string; items: unknown[]; envelope: Record<string, unknown> }
  | { kind: 'lines'; units: string[] }
  | TextShape;
type ItemShape = Extract<Shape, { kind: 'array' | 'field' }>;
const isItems = (s: Shape): s is ItemShape => s.kind === 'array' || s.kind === 'field';

/** Joining the pieces must give back the original text (units.join('') === text) — the reader concatenates each page's pieces. */
export function splitUnits(text: string, maxUnit: number): string[] {
  const out: string[] = [];
  const lines = text.split(/(?<=\n)/);
  for (const line of lines) {
    if (line.length <= maxUnit) { out.push(line); continue; }
    let rest = line;
    while (rest.length > maxUnit) {
      let cut = rest.lastIndexOf(' ', maxUnit);
      if (cut < maxUnit / 2) cut = maxUnit;            // cut by length if there is no space (-1) or it is too early — if cut were 0 only empty pieces would come out and the loop would never end
      // do not cut in the middle of a surrogate pair
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest.length) out.push(rest);
  }
  return out;
}

const short = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
const isPlainObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
export const pathText = (p: Path): string => p.map((k, i) => (typeof k === 'number' ? `[${k}]` : i ? `.${k}` : k)).join('');
/** Size of a JSON string placed inside the result text field (escaped once more — one extra char per quote). */
const escSize = (s: string): { c: number; b: number } => { const j = JSON.stringify(s); return { c: j.length - 2, b: Buffer.byteLength(j, 'utf8') - 2 }; };
/** Minimum length to pick as a long-text field — moving a short field would not shrink the envelope. */
const MIN_TEXT_FIELD = 200;

function getAt(v: unknown, path: Path): unknown {
  let cur = v;
  for (const k of path) { if (cur === null || typeof cur !== 'object') return undefined; cur = (cur as Record<string | number, unknown>)[k]; }
  return cur;
}
function setAt(v: unknown, path: Path, value: unknown): void {
  let cur = v as Record<string | number, unknown>;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i]!;
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== 'object') cur[k] = typeof path[i + 1] === 'number' ? [] : {};
    cur = cur[k] as Record<string | number, unknown>;
  }
  cur[path[path.length - 1]!] = value;
}
function deleteAt(v: unknown, path: Path): void {
  const parent = getAt(v, path.slice(0, -1));
  if (isPlainObj(parent)) delete parent[path[path.length - 1] as string];
}

/** Does not descend into nested arrays — arrays are the job of the item-wise split shapes ('array' and 'field'). */
function textShapeOf(value: unknown, budget: Budget, maxUnit: number): TextShape | null {
  let root: Record<string, unknown>, prefix: Path;
  if (Array.isArray(value)) {
    if (value.length !== 1 || !isPlainObj(value[0])) return null;
    root = value[0]; prefix = [0];
  } else if (isPlainObj(value)) { root = value; prefix = []; } else return null;
  const leaves: Array<{ path: Path; text: string; order: number }> = [];
  const walk = (o: Record<string, unknown>, base: Path): void => {
    for (const [k, x] of Object.entries(o)) {
      if (typeof x === 'string') { if (x.length >= MIN_TEXT_FIELD) leaves.push({ path: [...prefix, ...base, k], text: x, order: leaves.length }); }
      else if (isPlainObj(x)) walk(x, [...base, k]);
    }
  };
  walk(root, []);
  if (leaves.length === 0) return null;
  const target = { c: Math.floor(budget.chars / 2), b: Math.floor(budget.bytes / 2) };
  const env = structuredClone(value);
  let size = escSize(JSON.stringify(env));
  const chosen: typeof leaves = [];
  for (const l of [...leaves].sort((a, b) => b.text.length - a.text.length || a.order - b.order)) {
    if (size.c <= target.c && size.b <= target.b) break;
    const s = escSize(JSON.stringify(l.text));
    setAt(env, l.path, '');
    size = { c: size.c - s.c + 4, b: size.b - s.b + 4 };     // estimate (the empty-string placeholder \"\" remains) — measured for real at the end
    chosen.push(l);
  }
  if (chosen.length === 0) return null;
  const exact = escSize(JSON.stringify(env));
  if (exact.c > target.c || exact.b > target.b) return null;
  chosen.sort((a, b) => a.order - b.order);
  const units: TextShape['units'] = [];
  chosen.forEach((l, seg) => {
    let off = 0;
    for (const u of splitUnits(l.text, maxUnit)) { units.push({ seg, text: u, off }); off += u.length; }
  });
  return {
    kind: 'text', value: env, units,
    segs: chosen.map((l) => ({ path: l.path, chars: l.text.length })),
    hash: short(JSON.stringify(chosen.map((l) => [pathText(l.path), l.text]))),
  };
}

function shapeOf(result: ToolResult, maxUnit: number, budget: Budget): Shape | { kind: 'unsplittable'; why: string } {
  const texts = result.content.filter(c => c.type === 'text');
  if (result.content.length !== 1 || texts.length !== 1) {
    return { kind: 'unsplittable', why: `${result.content.length} content blocks (${texts.length} text) — only a single text block can be split` };
  }
  if (result.structuredContent !== undefined) return { kind: 'unsplittable', why: 'it carries structuredContent — structured results are not split' };
  const text = texts[0]!.text ?? '';
  const t = text.trimStart();
  const textUnit = Math.max(400, Math.floor(budget.chars / 6));
  if (t.startsWith('[') || t.startsWith('{')) {
    let v: unknown;
    try { v = JSON.parse(text); } catch { v = undefined; }
    if (v !== undefined) {
      if (Array.isArray(v)) {
        // A one-element list split item-wise would omit that element entirely — if there is a long-text field, split that instead.
        if (v.length === 1) { const ts = textShapeOf(v, budget, textUnit); if (ts) return ts; }
        return { kind: 'array', items: v };
      }
      if (v && typeof v === 'object') {
        let best: string | null = null;
        let bestLen = -1;
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
          if (Array.isArray(x)) { const L = JSON.stringify(x).length; if (L > bestLen) { best = k; bestLen = L; } }
        }
        if (best) {
          const { [best]: items, ...envelope } = v as Record<string, unknown>;
          const es = escSize(JSON.stringify(envelope));
          if (es.c <= budget.chars / 2 && es.b <= budget.bytes / 2) return { kind: 'field', field: best, items: items as unknown[], envelope };
          // If the envelope is large, try splitting the long-text field first, and if there is none, still try item-wise — overflow ends in an explicit failure.
          const ts = textShapeOf(v, budget, textUnit);
          return ts ?? { kind: 'field', field: best, items: items as unknown[], envelope };
        }
        const ts = textShapeOf(v, budget, textUnit);
        if (ts) return ts;
      }
      return { kind: 'unsplittable', why: 'it is JSON with no array to page and no long text field to split' };
    }
  }
  return { kind: 'lines', units: splitUnits(text, maxUnit) };
}
const idOf = (x: unknown): string | null =>
  x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' ? (x as { id: string }).id : null;
/** Use id as the anchor (keyset) only when every item has an id and they are all distinct — items added in between cause neither omissions nor duplicates. */
function idMode(items: unknown[]): boolean {
  const ids = items.map(idOf);
  return ids.every(x => x !== null) && new Set(ids).size === ids.length;
}
const prefixHash = (items: unknown[], end: number, byId: boolean): string =>
  short(JSON.stringify(byId ? items.slice(0, end).map(idOf) : items.slice(0, end)));

export interface CursorPayload {
  v: 1;
  t: string;                 // tool
  a: unknown;                // validated arguments (for re-running)
  k: 'array' | 'field' | 'lines' | 'text';
  f?: string;                // array name for the field shape
  p: number;                 // start position of the next page (item or piece number)
  anc?: string;              // id mode — id of the last item shown
  h: string;                 // fingerprint — items: the leading part shown; long text: the whole raw text
  s: string; o: string | null;   // issuer (token identity) and organization
  e: number;                 // expiry (epoch ms)
  r: string;                 // id of the call that first split — links the page records of the same flow
  n: number;                 // next page number (first page = 1)
  q?: { ids?: string[]; fields?: string[] };   // selection made by result.query
}
const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');
export function signCursor(p: CursorPayload, key: Uint8Array): string {
  const body = b64u(JSON.stringify(p));
  const mac = createHmac('sha256', key).update(body).digest().subarray(0, 18);
  return `${body}.${b64u(mac)}`;
}
export function verifyCursor(cursor: string, key: Uint8Array, nowMs: number): { ok: true; p: CursorPayload } | { ok: false; why: string } {
  const [body, mac] = String(cursor ?? '').split('.');
  if (!body || !mac) return { ok: false, why: 'not a cursor' };
  const want = createHmac('sha256', key).update(body).digest().subarray(0, 18);
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, why: 'the signature does not match (a cursor from another server run, or an edited cursor)' };
  let p: CursorPayload;
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CursorPayload; } catch { return { ok: false, why: 'cannot read the cursor' }; }
  if (p.v !== 1) return { ok: false, why: 'unknown cursor version' };
  if (p.e < nowMs) return { ok: false, why: 'the cursor has expired' };
  return { ok: true, p };
}

export interface GuardEvent {
  tool: string;
  event: 'paged' | 'failed' | 'read' | 'query';
  chars: number; bytes: number;          // paged and failed = original response size; read and query = this page's size
  root_id: string;                       // the call that first split — links the pages of the same flow
  page: number;
  done: boolean;
  note?: string;
}

export interface GuardOptions {
  sub: string;
  org: string | null;
  budget?: Budget;
  key?: Uint8Array;
  now?: () => number;
  cursorTtlMs?: number;
  record?: (ev: GuardEvent) => Promise<void> | void;
  newId?: () => string;
  onInputRejected?: (tool: string, text: string) => Promise<string> | string;
  /** Called only for the first page that actually carried the product rule block — a response that failed to split has no block, so it is not counted. */
  onRuleServed?: (ev: { tool: string; via: 'result' }) => Promise<void> | void;
}

/** Counts only the top-level product_rule field — a block sentence copied into a work product's body is not a rule the tool carried. */
function servedProductRule(result: ToolResult): boolean {
  if (!result || result.isError || !Array.isArray(result.content)) return false;
  for (const c of result.content) {
    const t = typeof c.text === 'string' ? c.text.trimStart() : '';
    if (!t.startsWith('{')) continue;
    try { const v = JSON.parse(t) as Record<string, unknown>; if (typeof v['product_rule'] === 'string' && carriesProductRule(v['product_rule'])) return true; } catch { /* not JSON */ }
  }
  return false;
}

type Cb = (...a: unknown[]) => unknown;
interface Entry { hasInput: boolean; cb: Cb }

export interface ResponseGuard {
  budget: Budget;
  /** Read only by tests — compared with every registered tool name to check that no tool skipped the budget. */
  guarded: Set<string>;
}

const HEADER_TAG = '[split into pages]';

function describe(kind: Shape['kind']): string { return kind === 'lines' || kind === 'text' ? 'pieces' : 'items'; }

function textPageLine(shape: TextShape, start: number, end: number): string {
  const fields = shape.segs.map((s) => `${pathText(s.path)} (${s.chars.toLocaleString('en-US')} chars)`).join(', ');
  const spans: string[] = [];
  for (let seg = 0; seg < shape.segs.length; seg++) {
    let from = -1, to = -1;
    for (let i = start; i < end; i++) {
      const u = shape.units[i]!;
      if (u.seg !== seg) continue;
      if (from < 0) from = u.off;
      to = u.off + u.text.length;
    }
    if (from >= 0) spans.push(`${pathText(shape.segs[seg]!.path)} chars ${(from + 1).toLocaleString('en-US')}–${to.toLocaleString('en-US')}`);
  }
  return `long text fields split across pages: ${fields} — this page carries ${spans.join(' and ') || 'no text'}. `
    + 'Join each field\'s pieces in page order to get its full text.';
}

/** Call right after creating the McpServer, before any tool — a tool registered earlier has neither the budget wrapper nor the input contract. */
export function installResponseGuard(server: { registerTool: (...a: never[]) => unknown }, opts: GuardOptions): ResponseGuard {
  const budget = opts.budget ?? responseBudget();
  const key = opts.key ?? randomBytes(32);
  const nowFn = opts.now ?? clockNow;   // clock injected instead of Date.now() — tests and simulations set the time
  const ttl = opts.cursorTtlMs ?? 3_600_000;
  const newId = opts.newId ?? (() => randomBytes(8).toString('hex'));
  const registry = new Map<string, Entry>();
  const guarded = new Set<string>();
  const raw = (server.registerTool as unknown as (...a: unknown[]) => unknown).bind(server);
  const maxUnit = Math.max(500, Math.floor(budget.chars / 4));

  const record = async (ev: GuardEvent): Promise<void> => {
    if (!opts.record) return;
    try { await opts.record(ev); } catch (e) { console.error(`[response-guard] failed to record (${ev.tool} ${ev.event}): ${(e as Error).message}`); }
  };

  function buildPage(tool: string, shape: Shape, start: number, ctx: {
    args: unknown; root: string; page: number; origSize?: { chars: number; bytes: number }; changed?: boolean; q?: CursorPayload['q'];
  }): { result: ToolResult; end: number; more: boolean } {
    const items = isItems(shape);
    const total = items ? shape.items.length : shape.units.length;
    const byId = items && idMode(shape.items);
    const fullHash = shape.kind === 'lines' ? short(shape.units.join('')) : shape.kind === 'text' ? shape.hash : '';
    const assemble = (end: number, omitted: Set<number>): ToolResult => {
      const more = end < total;
      // If any item was omitted, give a cursor even on the last page — it is the only way to fetch that item with result.query.
      const needCursor = more || (items && omitted.size > 0);
      let cursor = '';
      if (needCursor) {
        const p: CursorPayload = {
          v: 1, t: tool, a: ctx.args, k: shape.kind, ...(shape.kind === 'field' ? { f: shape.field } : {}),
          p: end, h: items ? prefixHash(shape.items, end, byId) : fullHash,
          ...(byId && end > 0 ? { anc: idOf((shape as ItemShape).items[end - 1])! } : {}),
          s: opts.sub, o: opts.org, e: nowFn() + ttl, r: ctx.root, n: ctx.page + 1, ...(ctx.q ? { q: ctx.q } : {}),
        };
        cursor = signCursor(p, key);
      }
      const unit = describe(shape.kind);
      const head = [
        `${HEADER_TAG} the ${tool} response exceeded the limit (${budget.chars.toLocaleString('en-US')} chars · ${budget.bytes.toLocaleString('en-US')} B) and was split into pages`
          + (ctx.origSize ? ` — originally ${ctx.origSize.chars.toLocaleString('en-US')} chars` : ''),
        `this page: ${shape.kind === 'field' ? `"${shape.field}" ` : ''}${unit} ${total === 0 ? 0 : start + 1}–${end} of ${total}`
          + ` (page ${ctx.page} · ${more ? 'more follows' : 'last page'})`,
        ...(shape.kind === 'text' ? [textPageLine(shape, start, end)] : []),
        ...(omitted.size ? [`${omitted.size} item(s) exceed the limit on their own and are left as placeholders (_omitted) — pick fields with result.query's fields to read them`,
          `an item too large for one page: result.query {"cursor":"${cursor}","ids":["<its id>"]} returns that one item with its long text fields split across pages`] : []),
        ...(ctx.changed ? ['the start of the list changed after the first page — items may overlap with or be missing from pages already read. Call again from the start if you need the exact whole'] : []),
        ...(more ? [`next page: result.read {"cursor":"${cursor}"}`] : []),
        ...(needCursor && items ? [`specific items only: result.query {"cursor":"${cursor}","ids":[…],"fields":[…]}`] : []),
        'each page re-runs the call — it gives current content, so changes between pages show as they are (deleted items disappear).',
      ].join('\n');
      let data: string;
      if (shape.kind === 'lines') data = shape.units.slice(start, end).join('');
      else if (shape.kind === 'text') {
        // Remove a field that has no piece on the first page — so the '' placeholder is not read as empty text.
        const out: unknown = ctx.page === 1 ? structuredClone(shape.value) : (Array.isArray(shape.value) ? [] : {});
        const touched = new Set<number>();
        for (let i = start; i < end; i++) {
          const u = shape.units[i]!;
          const path = shape.segs[u.seg]!.path;
          const cur = getAt(out, path);
          setAt(out, path, (typeof cur === 'string' ? cur : '') + u.text);
          touched.add(u.seg);
        }
        if (ctx.page === 1) shape.segs.forEach((s, i) => { if (!touched.has(i)) deleteAt(out, s.path); });
        data = JSON.stringify(out);
      } else {
        const page = shape.items.slice(start, end).map((it, i) => omitted.has(start + i)
          ? { ...(idOf(it) ? { id: idOf(it) } : { index: start + i }), _omitted: true, _chars: JSON.stringify(it).length }
          : it);
        data = shape.kind === 'array' ? JSON.stringify(page)
          : JSON.stringify({ ...(ctx.page === 1 ? shape.envelope : {}), [shape.field]: page });
      }
      return { content: [{ type: 'text', text: head }, { type: 'text', text: data }] };
    };
    // The estimate measures the shape as carried (after escaping) — counting by raw length would overflow and then be slow removing items one by one. The final judgement is the real measurement.
    // A text piece is carried inside a JSON string and escaped once more.
    const omitted = new Set<number>();
    const esc = escSize;
    const sizes = shape.kind === 'lines' ? shape.units.slice(start).map(esc)
      : shape.kind === 'text' ? shape.units.slice(start).map(u => esc(JSON.stringify(u.text).slice(1, -1)))
        : shape.items.slice(start).map(x => { const e = esc(JSON.stringify(x) ?? 'null'); return { c: e.c + 1, b: e.b + 1 }; });
    const env = ctx.page !== 1 ? { c: 0, b: 0 }
      : shape.kind === 'field' ? esc(JSON.stringify(shape.envelope))
        : shape.kind === 'text' ? esc(JSON.stringify(shape.value)) : { c: 0, b: 0 };
    let ac = 2_500 + env.c, ab = 3_000 + env.b, end = start;
    const room = { c: budget.chars - ac, b: budget.bytes - ab };
    while (end < total) {
      let s = sizes[end - start]!;
      // An item that alone exceeds a page is replaced with an omission marker and filling continues — so that item does not stall the page.
      if (items && (s.c > room.c || s.b > room.b)) { omitted.add(end); s = { c: 120, b: 120 }; }
      if (ac + s.c > budget.chars || ab + s.b > budget.bytes) { omitted.delete(end); break; }
      ac += s.c; ab += s.b; end++;
    }
    for (;;) {
      if (end === start && end < total) {
        // If none fit, carry one — an item becomes an omission marker, and a piece must not overflow because of splitUnits' length cap.
        if (items) omitted.add(start);
        end = start + 1;
      }
      const r = assemble(end, omitted);
      if (fits(measure(r), budget)) return { result: r, end, more: end < total };
      if (end - start <= 1) {
        if (items && !omitted.has(start)) { omitted.add(start); continue; }
        throw new Error('the header and the envelope leave no room for even one item or piece on a page');
      }
      end = end - start > 8 ? start + Math.floor((end - start) * 0.9) : end - 1;
    }
  }

  async function fit(tool: string, args: unknown, result: ToolResult): Promise<ToolResult> {
    if (!result || !Array.isArray(result.content)) return result;
    const size = measure(result);
    if (fits(size, budget)) return result;
    const root = newId();
    const shape = shapeOf(result, maxUnit, budget);
    const fail = async (why: string): Promise<ToolResult> => {
      await record({ tool, event: 'failed', ...size, root_id: root, page: 1, done: true, note: why });
      return {
        content: [{ type: 'text', text:
          `[${tool}] the response is ${size.chars.toLocaleString('en-US')} chars (${size.bytes.toLocaleString('en-US')} bytes), over the `
          + `${budget.chars.toLocaleString('en-US')}-char / ${budget.bytes.toLocaleString('en-US')}-byte limit, and it cannot be split while keeping its structure (${why}). `
          + 'Nothing was cut silently. ' + recoveryPath(tool) + ' '
          + 'This failure was recorded as a defect signal of this tool\'s response contract.' }],
        isError: true,
      };
    };
    if (result.isError) {
      // Errors are not split into pages — splitting would lose isError on the first page. Carry only the leading part and say it was truncated.
      const text = result.content.map(c => c.text ?? '').join('\n');
      const keep = Math.max(500, Math.floor(budget.chars / 3));
      await record({ tool, event: 'failed', ...size, root_id: root, page: 1, done: true, note: 'error response over budget' });
      return { content: [{ type: 'text', text: `[${tool}] the error response is ${size.chars.toLocaleString('en-US')} chars, over the limit — `
        + `only the first ${keep.toLocaleString('en-US')} chars are included (the rest was cut):\n${text.slice(0, keep)}` }], isError: true };
    }
    if (shape.kind === 'unsplittable') return fail(shape.why);
    try {
      const { result: page, end, more } = buildPage(tool, shape, 0, { args, root, page: 1, origSize: size });
      await record({ tool, event: 'paged', ...size, root_id: root, page: 1, done: !more, note: `${end}/${isItems(shape) ? shape.items.length : shape.units.length}` });
      return page;
    } catch (e) { return fail((e as Error).message); }
  }

  /** Suggest only fields the tool actually accepts — suggesting a nonexistent argument only trips the strict input check. */
  function recoveryPath(tool: string): string {
    const obj = inputs.get(tool);
    const fields = obj ? acceptedFields(obj) : [];
    const list = fields.map((f) => (f.required ? `${f.name} (required)` : f.name)).join(', ');
    const narrowing = fields.filter((f) => !f.required);
    if (narrowing.length > 0) return `This tool takes: ${list} — call it again with narrower values for ${narrowing.map((f) => f.name).join(', ')}.`;
    return `This tool takes ${list ? `only: ${list}` : 'no arguments'}, so there is no narrower call for this content through it — `
      + 'a response that cannot be read is what platform.report_gap records.';
  }

  const err = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

  // A cursor grants no access — the original tool is re-run only when the issuing identity and organization match, and that run goes through the capability check again on every page.
  // The arguments were validated on the first call and the cursor is signed, so they are not validated again.
  async function reopen(cursor: string, extra: unknown): Promise<{ ok: true; p: CursorPayload; shape: Shape; start: number; changed: boolean } | { ok: false; result: ToolResult }> {
    const v = verifyCursor(cursor, key, nowFn());
    if (!v.ok) return { ok: false, result: err(`cannot accept the cursor: ${v.why}. Call the original tool again to get a new cursor.`) };
    const p = v.p;
    if (p.s !== opts.sub || (p.o ?? null) !== (opts.org ?? null)) return { ok: false, result: err('this cursor was issued to a different identity — a cursor is not a permission. Call the original tool directly.') };
    const entry = registry.get(p.t);
    if (!entry) return { ok: false, result: err(`the cursor's tool (${p.t}) is not on this server.`) };
    let res: ToolResult;
    try { res = (entry.hasInput ? await entry.cb(p.a, extra) : await entry.cb(extra)) as ToolResult; }
    catch (e) { return { ok: false, result: err(`re-running ${p.t} failed: ${(e as Error).message}`) }; }
    if (!res || !Array.isArray(res.content)) return { ok: false, result: err(`${p.t} returned no result.`) };
    if (res.isError) return { ok: false, result: { ...res, content: [{ type: 'text', text: `[re-running ${p.t} returned an error — paging stopped]` }, ...res.content] } };
    let shape = shapeOf(res, maxUnit, budget);
    if (p.k === 'text' && p.q) {
      // A flow that split the long text of one item picked with result.query — the re-run response is a list, so pick again to rebuild that item's shape.
      if (shape.kind !== 'array' && shape.kind !== 'field') return { ok: false, result: err(`${p.t}: the response no longer has the list the item was picked from — call the tool again.`) };
      const picked = (applyQuery(shape, p.q) as ItemShape).items;
      if (picked.length !== 1) return { ok: false, result: err(`${p.t}: the picked item is gone (or is no longer one item) — call the tool again.`) };
      const ts = textShapeOf(picked[0], budget, Math.max(400, Math.floor(budget.chars / 6)));
      if (!ts || ts.hash !== p.h) return { ok: false, result: err(`${p.t}: the picked item's text changed after the first page — read it again from the start.`) };
      return { ok: true, p, shape: ts, start: p.p, changed: false };
    }
    if (shape.kind === 'unsplittable' || shape.kind !== p.k || (shape.kind === 'field' && shape.field !== p.f)) {
      return { ok: false, result: err(`the shape of the ${p.t} response differs from the first page — call again from the start.`) };
    }
    if (p.q && isItems(shape)) shape = applyQuery(shape, p.q);
    let start = p.p;
    let changed = false;
    if (shape.kind === 'lines') {
      if (short(shape.units.join('')) !== p.h) return { ok: false, result: err(`the ${p.t} content changed after the first page — paging by line position is not possible. Call again from the start.`) };
    } else if (shape.kind === 'text') {
      if (shape.hash !== p.h) return { ok: false, result: err(`${p.t}: its long text changed after the first page — piece positions no longer line up. Call the tool again from the start.`) };
    } else if (p.anc !== undefined) {
      const idx = shape.items.findIndex(x => idOf(x) === p.anc);
      if (idx < 0) return { ok: false, result: err(`the anchor item for paging (${p.anc}) is gone from the list — call again from the start.`) };
      start = idx + 1;
      changed = prefixHash(shape.items, start, true) !== p.h;
    } else if (prefixHash(shape.items, start, false) !== p.h) {
      return { ok: false, result: err(`the start of the ${p.t} list changed after the first page — paging by position is not possible. Call again from the start.`) };
    }
    return { ok: true, p, shape, start, changed };
  }

  function applyQuery(shape: Extract<Shape, { kind: 'array' | 'field' }>, q: NonNullable<CursorPayload['q']>): Shape {
    let items = shape.items;
    if (q.ids?.length) { const want = new Set(q.ids); items = items.filter(x => { const i = idOf(x); return i !== null && want.has(i); }); }
    if (q.fields?.length) {
      const keep = new Set(['id', ...q.fields]);
      items = items.map(x => x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([k]) => keep.has(k))) : x);
    }
    return { ...shape, items };
  }

  // Swap in the SDK's input-validation slot — even raw registrations outside the wrapper (result.read, result.query) take one path, and the refusal text lists the accepted fields.
  const inputs = new Map<string, InputObject>();
  (server as unknown as { validateToolInput: (tool: unknown, args: unknown, toolName: string) => Promise<unknown> }).validateToolInput = async (_tool, args, toolName) => {
    const obj = inputs.get(toolName);
    if (!obj) throw new Error(`input rejected — ${toolName} has no registered input contract (did not run).`);
    const r = obj.safeParse(args ?? {});
    if (r.success) return r.data;
    const text = inputRejectionText(toolName, obj, r.error.issues, args);
    // Throw an Error, not an McpError — the SDK then returns it as a tool error result (isError) without the 'MCP error -32602:' prefix.
    throw new Error(opts.onInputRejected ? await opts.onInputRejected(toolName, text) : text);
  };

  // A tool with no input is also registered with an empty strict object — the SDK silently drops the arguments of a tool without a schema.
  // So the SDK calls that handler with (args, extra) too — only extra is passed on to the original cb.
  (server as unknown as { registerTool: (name: string, config: { inputSchema?: unknown }, cb: Cb) => unknown }).registerTool = (name: string, config: { inputSchema?: unknown }, cb: Cb) => {
    const hasInput = config?.inputSchema !== undefined;
    const strict = strictInput(config?.inputSchema);
    const served = async (r: ToolResult): Promise<ToolResult> => {
      if (opts.onRuleServed && servedProductRule(r)) {
        try { await opts.onRuleServed({ tool: name, via: 'result' }); } catch (e) { console.error(`[product-rule] failed to record serving (${name}): ${(e as Error).message}`); }
      }
      return r;
    };
    const wrapped = hasInput
      ? async (args: unknown, extra: unknown) => served(await fit(name, args, (await cb(args, extra)) as ToolResult))
      : async (_args: unknown, extra: unknown) => served(await fit(name, undefined, (await cb(extra)) as ToolResult));
    // The SDK rejects the same name twice (throws) — attach the ledger and contract only after registration succeeds (attaching first would let a rejected handler take the original tool's place).
    const out = raw(name, { ...config, inputSchema: strict }, wrapped);
    registry.set(name, { hasInput, cb });
    guarded.add(name);
    inputs.set(name, strict);
    return out;
  };

  const rawInput = (name: string, shape: z.ZodRawShape): InputObject => { const o = z.strictObject(shape); inputs.set(name, o); return o; };

  // result.read and result.query do not go through the wrapper — a page is already within budget, so no page of a page is made.
  raw('result.read', {
    description: 'Read the next page of a tool response that was too large to send at once. When any tool\'s answer is split, its first block says so '
      + '("[split into pages]" — total, which part you got, and a cursor). Pass that cursor here to get the next page; repeat until a page says it is the last. '
      + '★The tool is run again under your identity for each page, so you see the current state; something that changed between pages shows as changed. '
      + 'A cursor is not a permission and only works in this session.',
    inputSchema: rawInput('result.read', { cursor: z.string().min(1).describe('the cursor from the previous page\'s header') }),
  }, async (input: { cursor: string }, extra: unknown) => {
    const o = await reopen(input.cursor, extra);
    if (!o.ok) return o.result;
    try {
      const { result, more } = buildPage(o.p.t, o.shape, o.start, { args: o.p.a, root: o.p.r, page: o.p.n, changed: o.changed, ...(o.p.q ? { q: o.p.q } : {}) });
      await record({ tool: o.p.t, event: 'read', ...measure(result), root_id: o.p.r, page: o.p.n, done: !more });
      return result;
    } catch (e) { return err(`cannot build the next page: ${(e as Error).message}`); }
  });
  guarded.add('result.read');

  raw('result.query', {
    description: 'Pick only some items out of a large list response instead of paging through all of it: pass the cursor from that response\'s header, '
      + 'plus `ids` (only these items) and/or `fields` (only these fields of each item; `id` is always kept). The tool is run again under your identity. '
      + 'If the selection is still too large it is paged the same way (result.read) — one picked item whose long text fields do not fit comes back with that text split across pages.',
    inputSchema: rawInput('result.query', {
      cursor: z.string().min(1).describe('the cursor from a split response\'s header'),
      ids: z.array(z.string()).optional().describe('only items with these ids'),
      fields: z.array(z.string()).optional().describe('only these fields of each item'),
    }),
  }, async (input: { cursor: string; ids?: string[]; fields?: string[] }, extra: unknown) => {
    if (!input.ids?.length && !input.fields?.length) return err('give ids or fields — use result.read to read everything.');
    const v = verifyCursor(input.cursor, key, nowFn());
    if (!v.ok) return err(`cannot accept the cursor: ${v.why}.`);
    if (v.p.k === 'lines' || v.p.k === 'text') return err('this response is text, so items cannot be picked — read it with result.read.');
    // The selection counts again from position 0 — the fingerprint must also become the empty-prefix one to pass reopen's prefix check.
    const q = { ...(input.ids?.length ? { ids: input.ids } : {}), ...(input.fields?.length ? { fields: input.fields } : {}) };
    const fresh: CursorPayload = { ...v.p, p: 0, h: '', q, n: 1 };
    delete (fresh as Partial<CursorPayload>).anc;
    fresh.h = prefixHash([], 0, false);
    const o = await reopen(signCursor(fresh, key), extra);
    if (!o.ok) return o.result;
    try {
      const shape = o.shape;
      if (!isItems(shape)) return err(`${o.p.t}: this response has no items to pick from — read it with result.read.`);
      const whole: ToolResult = { content: [{ type: 'text', text: shape.kind === 'array' ? JSON.stringify(shape.items)
        : JSON.stringify({ ...shape.envelope, [shape.field]: shape.items }) }] };
      if (fits(measure(whole), budget)) {
        await record({ tool: o.p.t, event: 'query', ...measure(whole), root_id: o.p.r, page: 1, done: true });
        return whole;
      }
      // If the one picked item overflows alone, item-wise splitting leaves only a placeholder — split that item's long-text field into pages.
      if (shape.items.length === 1) {
        const ts = textShapeOf(shape.items[0], budget, Math.max(400, Math.floor(budget.chars / 6)));
        if (ts) {
          const { result, more } = buildPage(o.p.t, ts, 0, { args: o.p.a, root: o.p.r, page: 1, q });
          await record({ tool: o.p.t, event: 'query', ...measure(result), root_id: o.p.r, page: 1, done: !more });
          return result;
        }
      }
      const { result, more } = buildPage(o.p.t, shape, 0, { args: o.p.a, root: o.p.r, page: 1, q });
      await record({ tool: o.p.t, event: 'query', ...measure(result), root_id: o.p.r, page: 1, done: !more });
      return result;
    } catch (e) { return err(`could not include the selected items: ${(e as Error).message}`); }
  });
  guarded.add('result.query');

  return { budget, guarded };
}
