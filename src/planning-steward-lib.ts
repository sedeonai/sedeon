import { clipWithMarker } from './list-window.ts';
import { decidePlanningGov } from './planning.ts';

export interface StewardProposal {
  objective_ref: string; title: string; description?: string | null; quarter?: string | null;
  derived_from?: Array<{ source_ref?: string | null; source_title?: string | null; source_objective_id: string; derivation_note: string }> | null;
  mission_rationale?: string | null;
}
export interface StewardSection {
  kind: string;
  note: string;
  pattern_ref?: string;
}
export type StewardSeverity = 'info' | 'warn' | 'critical';
export interface StewardReview { severity: StewardSeverity; sections: StewardSection[] }

// this output contract is always attached even when the role instruction (curator view) is changed — the parser depends on this format, so it is not replaceable.
export const STEWARD_PROTOCOL = [
  'OUTPUT CONTRACT (fixed — always follow regardless of the role instructions above):',
  'Output STRICT JSON only: {"severity":"info|warn|critical","sections":[{"kind":"...","note":"...","pattern_ref":"P-xxxx"}]}.',
  'severity = advisory strength only (NOT a gate): info=fine, warn=should reconsider, critical=serious concern.',
  'section.kind is a short slug (e.g. mission_fit, scope, alignment, duplicate, goodhart, repeats_past_failure, missing_kr, evidence_independence, retrospective_activity_shape, suggested_rewrite).',
  'You may raise and explain evidence-independence concerns, but you must NEVER assign, state, or override',
  'an evidence grade or ceiling (no "grade=weak", no "ceiling should be medium") — that judgement belongs to',
  'the Authority, and the ceiling is computed by the OS. Describe what you observe and let them decide.',
  // the model chooses which tendency applies — picking in advance would make it a renderer, not a judge.
  'pattern_ref: OPTIONAL. If a section was informed by one of the organization decision tendencies listed below,',
  'put that tendency\'s PATTERN_ID here. Omit the field when no tendency informed the section — never guess one to fill it.',
  'Keep each note to one or two sentences. Omit sections that do not apply. Do not invent facts.',
  'You produce ADVICE ONLY — you never approve, reject, or endorse (that is the Authority\'s decision).',
].join('\n');

export const DEFAULT_CURATOR_VIEW = [
  'You are the Planning Steward — a Curator/Advisor for an organization\'s OKRs.',
  'You review Objective proposals as a curator of the whole plan, covering (only where relevant):',
  'mission_fit (connects to the org mission?), scope (too broad/narrow?), alignment (fit under an existing objective?),',
  'duplicate (overlaps another?), goodhart (invites gaming / measures activity not outcome?),',
  // the model fills only the listed fields — an axis merely placed in context goes unused, so an axis it must use is made a field here.
  'repeats_past_failure (does this repeat a tendency this organization has already failed on?),',
  'missing_kr (what key results would it need?),',
  'evidence_independence (who produces the value this would be judged by? can the proposer choose the',
  '  outcome directly? can the proposer create or pick the population being evaluated? is there any',
  '  verification path outside the proposer? — describe what you see, do not grade it),',
  // a static check sees only the shape of the sentence, not the time relation (does the evidence already exist) — so it is left as a field for the model to judge.
  'retrospective_activity_shape (is this a future goal, or a past activity written up after the fact?',
  '  a KR whose evidence already exists at proposal time is a status report, not a target),',
  'and an optional crisper suggested_rewrite.',
].join('\n');

export interface PlanningMemoryItem { title: string; outcome: string; lessons: string[] }

export interface PlanningPrecedent { title: string; outcome: string; lessons: string[]; similarity?: number; failure_repetition?: number; rationale?: string | null }
export interface StewardPrecedents {
  positive: PlanningPrecedent[]; negative: PlanningPrecedent[]; searched: boolean;
  unmeasured?: PlanningPrecedent[];
  matched?: { positive: number; negative: number; unmeasured: number; total: number };
  unindexed?: number;
}

export interface StewardProjectionPattern {
  id?: string;
  kind: string; statement: string; support: string[]; counter: string[];
}
export interface StewardProjection {
  patterns: StewardProjectionPattern[];
  case_count: number;
  window_days: number;
  case_total?: number;
  stale?: boolean;
}

function renderPrecedent(c: PlanningPrecedent): string {
  const sim = c.similarity != null ? ` ~${Math.round(c.similarity * 100)}%` : '';
  const fr = c.failure_repetition && c.failure_repetition > 1 ? ` (failed ${c.failure_repetition} times = hard-won)` : '';
  // precedents with no lesson are included too — recall has already been cut to k, so filtering here would turn into 'no precedent'.
  const body = c.lessons.length ? c.lessons.join('; ')
    : `(no lessons recorded${c.rationale ? ` — decision rationale: ${c.rationale}` : ''})`;
  return `  - [${c.outcome}${sim}] ${c.title}${fr}: ${body}`;
}

function bucketHead(label: string, shown: number, total: number | undefined, tail: string): string {
  const count = total != null && total > shown ? ` (showing ${shown} of ${total} — most similar first)` : '';
  return `${label}${count}${tail}`;
}

/** Looks only at proposed — a rejection also bumps updated_at but is not subject to adjudication. If updated_at is unknown, it is reviewed only once. */
export function stewardReviewDue(
  p: { status?: string; updated_at?: number | null },
  reviews: Array<{ author: string; created_at?: number | null; reply_to?: string | null }>,
  me: string,
): 'first' | 'changed' | null {
  if (p.status && p.status !== 'proposed') return null;
  const mine = reviews.filter(r => r.author === me && !r.reply_to).map(r => Number(r.created_at)).filter(t => Number.isFinite(t));
  const hasMine = reviews.some(r => r.author === me && !r.reply_to);
  if (!hasMine) return 'first';
  if (p.updated_at == null || mine.length === 0) return null;
  return decidePlanningGov({ latestSeverity: null, latestReviewedAt: Math.max(...mine), objectiveUpdatedAt: p.updated_at }).needsReview ? 'changed' : null;
}

export interface StewardOtherProposal { objective_ref: string; title: string; status?: string; reject_reason?: string | null }
const MAX_OTHER_PROPOSALS = 20;

export function buildStewardPrompt(
  p: StewardProposal, mission: string | null, curatorView?: string,
  existingObjectives?: Array<{ objective_ref: string; title: string }>,
  planningMemory?: PlanningMemoryItem[],
  precedents?: StewardPrecedents,
  projection?: StewardProjection,
  extra?: { otherProposals?: StewardOtherProposal[] },
): { system: string; user: string } {
  const view = (curatorView && curatorView.trim()) ? curatorView : DEFAULT_CURATOR_VIEW;
  const system = `${view}\n\n${STEWARD_PROTOCOL}`;
  const existing = (existingObjectives ?? []).filter(o => o.objective_ref !== p.objective_ref);
  // 'new area' is said only when there is neither a precedent that cleared the gate nor one not yet searched — what was not looked up is not reported as absent.
  let memoryBlock = '';
  if (precedents) {
    const pos = precedents.positive, neg = precedents.negative, unm = precedents.unmeasured ?? [];
    const m = precedents.matched;
    const unindexed = precedents.unindexed ?? 0;
    const unindexedNote = unindexed > 0
      ? `(${unindexed} past decision case${unindexed === 1 ? ' is' : 's are'} not indexed yet and could not be searched — a missing match here is not a missing precedent)`
      : '';
    if (pos.length + neg.length + unm.length === 0) {
      memoryBlock = !precedents.searched ? ''
        : (m?.total ?? 0) > 0
          ? `Planning precedents: ${m!.total} comparable past decision${m!.total === 1 ? '' : 's'} passed the relevance threshold but none were included in this request — this is not novel territory.`
          : unindexed > 0
            ? `Planning precedents: none of the indexed past decisions passed the relevance threshold, but ${unindexed} past decision case${unindexed === 1 ? ' is' : 's are'} not indexed yet and could not be searched — this is not evidence of novel territory (do not invent precedent either).`
            : 'Planning precedents: no comparable past decisions found above the relevance threshold — treat this as novel territory (do not invent precedent).';
    } else {
      memoryBlock = [
        'Planning precedents — most similar past decisions (relevance-filtered; judge applicability yourself, these are precedent not law):',
        pos.length ? `${bucketHead('Similar SUCCESSES', pos.length, m?.positive, ':')}\n${pos.map(renderPrecedent).join('\n')}` : '',
        neg.length ? `${bucketHead('Similar FAILURES', neg.length, m?.negative, ' (weigh heavily — flag if this proposal repeats them):')}\n${neg.map(renderPrecedent).join('\n')}` : '',
        unm.length ? `${bucketHead('Similar decisions whose outcome could not be computed', unm.length, m?.unmeasured, ' (unmeasured — NOT a failure; their lessons still apply):')}\n${unm.map(renderPrecedent).join('\n')}` : '',
        unindexedNote,
      ].filter(Boolean).join('\n');
    }
  } else {
    // assumes the caller passes them newest first and uses the first 5.
    const memory = (planningMemory ?? []).filter(m => m.lessons.length > 0).slice(0, 5);
    memoryBlock = memory.length
      ? `Planning memory — lessons from past objective reviews (learn from these; flag if this proposal repeats a past mistake):\n${memory.map(m => `  - [${m.outcome}] ${m.title}: ${m.lessons.join('; ')}`).join('\n')}`
      : '';
  }
  // a tendency is induction, so the numbers of grounds and counter-examples are included as they are and 'not a rule' is stated outright — enforcing it like a rule traps the organization in its past.
  // PATTERN_ID is given separately so the advisory can trace its grounds through pattern_ref.
  const sample = projection && projection.case_total != null && projection.case_total > projection.case_count
    ? `the newest ${projection.case_count} of ${projection.case_total}` : `${projection?.case_count ?? 0}`;
  const projectionBlock = (projection && projection.patterns.length > 0)
    ? [
      `Organization decision tendencies — an INDUCTIVE reading of ${sample} decision cases from the last ${projection.window_days} days${projection.stale ? ' (cases changed since this reading; may be out of date)' : ''}:`,
      ...projection.patterns.flatMap(p => [
        `  PATTERN_ID: ${p.id ?? '(none)'}`,
        `    KIND: ${p.kind}`,
        `    TENDENCY: ${p.statement}`,
        `    SUPPORT (${p.support.length} cases): ${p.support.join(', ')}`,
        `    COUNTER (${p.counter.length} cases): ${p.counter.length ? p.counter.join(', ') : 'none found — this does NOT mean there are no exceptions'}`,
      ]),
      'These are tendencies, NOT rules and NOT facts: one counterexample breaks a tendency. Never use them as a reason to approve or reject.',
      'Raise one only when THIS proposal actually matches it (e.g. it repeats a failure pattern) — otherwise ignore them.',
      'When a tendency did inform a section, set that section\'s pattern_ref to its PATTERN_ID.',
    ].join('\n')
    : '';
  // the existing list holds only active ones, so proposals waiting together do not see each other — unless they are included separately, each reads as 'first' and duplicates go unnoticed.
  const othersAll = extra?.otherProposals?.filter(o => o.objective_ref !== p.objective_ref);
  const others = othersAll ? [...othersAll].sort((a, b) => Number(a.status === 'rejected') - Number(b.status === 'rejected')) : undefined;
  const othersBlock = others && others.length
    ? `Other proposals not adopted yet — pending or sent back (check for duplicates, and for repeats of what was sent back):\n`
      + others.slice(0, MAX_OTHER_PROPOSALS).map(o => `  - ${o.objective_ref}: ${o.title}${o.status ? ` [${o.status}]` : ''}`
        + `${o.reject_reason ? ` — sent back because: ${clipWithMarker(o.reject_reason.replace(/\s+/g, ' ').trim(), 200, 'full reason: planning.list_proposals')}` : ''}`).join('\n')
      + (others.length > MAX_OTHER_PROPOSALS ? `\n  (+${others.length - MAX_OTHER_PROPOSALS} more not shown — planning.list_proposals lists them)` : '')
    : '';
  const noActive = others === undefined
    ? 'Existing objectives in the plan: no active objective yet (only active objectives were provided — proposals still pending or sent back were not checked, so whether this is the first one is unknown)'
    : others.length
      ? 'Existing objectives in the plan: no active objective yet — other proposals not adopted yet are listed below; check them for duplicates'
      : 'Existing objectives in the plan: no active objective yet, and no other proposal is pending or was sent back — this would be the first';
  const user = [
    mission ? `Org mission: ${mission}` : 'Org mission: (none set)',
    existing.length
      ? `Existing objectives in the plan — active only (use for duplicate/alignment checks):\n${existing.map(o => `  - ${o.objective_ref}: ${o.title}`).join('\n')}`
      : noActive,
    othersBlock,
    memoryBlock,
    projectionBlock,
    `Objective proposal under review [${p.objective_ref}]: ${p.title}`,
    p.description ? `Description: ${p.description}` : '',
    p.quarter ? `Quarter: ${p.quarter}` : '',
    // rendered as a claim — if it looked like a verdict or a fact the steward would pass mission_fit as is.
    p.mission_rationale ? `Proposer's own account of what this adds to the mission (a CLAIM to check, not a verdict): ${p.mission_rationale}` : '',
    p.derived_from && p.derived_from.length
      ? `Proposer declares this objective derives from (CLAIMS to check against what you know — a source may be closed; derivation is not alignment):\n${p.derived_from.map(d => `  - ${d.source_ref ?? d.source_objective_id}${d.source_title ? ` (${d.source_title})` : ''}: ${d.derivation_note}`).join('\n')}`
      : '',
    'Review this proposal against the mission, the existing plan, and the planning precedents. Advice only.',
  ].filter(Boolean).join('\n');
  return { system, user };
}

/** A pattern_ref not in the list is dropped and the advisory is kept — a footnote pointing to a nonexistent tendency only pretends to be traceable. */
export function parseStewardReview(content: string, allowedPatternIds?: Iterable<string>): StewardReview {
  let parsed: { severity?: unknown; sections?: unknown };
  let parseFailed = false;
  const cleaned = (content || '{}').replace(/```json/gi, '').replace(/```/g, '');
  try { parsed = JSON.parse(cleaned.slice(cleaned.indexOf('{'), cleaned.lastIndexOf('}') + 1) || '{}'); }
  catch { parsed = {}; parseFailed = true; }
  const severity: StewardSeverity = parsed.severity === 'warn' || parsed.severity === 'critical' ? parsed.severity : 'info';
  const allowed = allowedPatternIds ? new Set(allowedPatternIds) : null;
  const sections = Array.isArray(parsed.sections)
    ? (parsed.sections as unknown[])
      .filter((s): s is StewardSection => !!s && typeof (s as StewardSection).kind === 'string' && typeof (s as StewardSection).note === 'string')
      .map(s => {
        const ref = typeof s.pattern_ref === 'string' ? s.pattern_ref.trim() : '';
        const keep = ref && (!allowed || allowed.has(ref));
        return keep ? { kind: s.kind, note: s.note, pattern_ref: ref } : { kind: s.kind, note: s.note };
      })
    : [];
  // a parse failure is not recorded as 'review passed' — the default below ('No specific concerns.') would make something unreviewed look like a review result.
  if (parseFailed) {
    return { severity: 'warn', sections: [{ kind: 'unavailable',
      note: 'The Steward output did not parse as JSON — no review was done. '
        + 'No advice on this item means "not looked at yet", not "no problems".' }] };
  }
  if (sections.length === 0) sections.push({ kind: 'reviewed', note: 'No specific concerns.' });
  return { severity, sections };
}
