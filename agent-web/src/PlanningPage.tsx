// The Steward only advises — endorse and ratify are decisions of the Authority (okr:write).

import { useEffect, useState } from 'react';
import { Typography, Button, Select, Tag, Space, Empty, Input, App as AntApp } from 'antd';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, capOf, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';
import { localTime } from './util';
import { LoadMoreButton, loadedWindow, lastPageMore, uniqueById, windowLine, type ListWindow } from './listWindow';
import { MetricProposals } from './MetricProposals';

// pattern_ref is a pattern id the Steward named itself — a declared attribution, not evidence of causation, so never word it as "advice that came from that tendency".
interface Section { kind: string; note: string; pattern_ref?: string }
interface Review { id: string; severity: 'info' | 'warn' | 'critical'; sections: Section[]; author: string; self_review?: boolean | null; reply_to?: string | null; created_at: number }
// Verdict computed by the server — answered_and_changed means the proposer replied after the remark and the proposal changed; changed_after_review is only a time ordering, so a weak signal.
interface Conversation { asked: number; answered: number; changed_after_review: boolean; answered_and_changed: boolean }
// Re-proposing with the same ref overwrites the same row, so without the previous body there is no way to tell what was changed.
interface PrevVersion { revision: number; title: string; description: string | null; status: string; reject_reason: string | null; superseded_at: number }
interface Proposal { id: string; objective_ref: string; title: string; description: string | null; quarter: string | null; status?: string; proposed_by?: string | null; revision?: number; reject_reason?: string | null; revisions?: PrevVersion[]; created_at?: number }
interface KRProposal { id: string; objective_ref: string; description: string; kr_type: string; review_status: string; proposed_by?: string | null; created_at?: number }
interface OrgNode { id: string; label: string; kind: string }
interface OpenKRClaim { claim_id: string; kr_id: string; objective_ref: string; kr_head: string; kr_description?: string; kr_review_status: string; value: string; evidence_kind: string | null; evidence_ref: string | null; note: string | null; actor: string; created_at: number;
  current_decision: { id: string; value: string; actor: string; created_at: number } | null }
interface UnassignedItem { id: string; type: string; ref_kind: string; ref_id: string; first_seen: number; age_ms: number }
interface RoutingHealth { kinds: Array<{ kind: string; open_count: number; oldest_open_age_ms: number | null; unassigned_count: number; by_state?: Record<string, number> }>;
  unassigned: UnassignedItem[];
  unassigned_total?: number; unassigned_window?: ListWindow; unassigned_next_cursor?: string | null }
interface Objective { id: string; objective_ref: string; title: string; status: string }
interface OutcomeDetail { avg_progress: number | null; kr_total: number; measurable: number; achieved: number; partial: number; missed: number; unmeasured: number }
interface CoverageEntry { dimension: string; coverage: 'direct' | 'indirect' | 'none'; note: string }
interface ObjectiveBrief {
  observed: {
    krs: Array<{ description: string; progress: number | null; status: string }>;
    actions: { total: number; verified: number; failed: number };
    action_items: { total: number; done: number; abandoned: number };
    tasks: { total: number; done: number };
    meetings: { total: number; closed: number };
    cost: Record<string, number>;
    steward_reviews: number;
  };
  coverage: CoverageEntry[];
}
interface Raci { owner_node_id: string; owner_label: string | null; responsible_node_id: string; responsible_label: string | null; separated: boolean }
interface ObjReview { id: string; objective_id: string; outcome: string; outcome_detail: OutcomeDetail; brief: ObjectiveBrief | null; raci: Raci | null; explanation: string | null; lessons: string[]; authored_by: string | null; validation: string; validated_by: string | null; validation_note: string | null; round: number; prior_review_id: string | null }
interface MemItem { title: string; outcome: string; lessons: string[]; review_id?: string; round?: number; validation?: 'validated' | 'needs_replan'; created_at?: number }
interface MemPage { memory: MemItem[]; window?: ListWindow; next_offset?: number | null }
// A cache of an inductive result: neither a belief nor canon, and not a Challenge target — always shown with the supporting and counter-example counts and the sample window, so it reads as a prompt for attention, not as grounds for judgment.
interface OrgPattern { id?: string; kind: string; statement: string; support: string[]; counter: string[] }
interface OrgProjectionBody { patterns: OrgPattern[]; case_count: number; window_days: number; window_from: number | null; window_to: number | null; model: string | null; built_at: number }
// withheld — the precedents in the window are below the lower bound, so the stale reading was taken down.
interface OrgProjectionRead { projection: OrgProjectionBody | null; stale: boolean; case_count: number; reason?: 'insufficient_cases' | 'not_built';
  case_total_in_window?: number; withheld?: { built_at: number; case_count: number; window_days: number } }
interface ReviewQueueItem { objective_id: string; title: string; objective_ref: string; end_date: string | null; quarter: string | null; overdue_days: number }
interface ImpactCounts { krs: number; open_tasks: number; total_tasks: number; meetings: number; cost: Record<string, number> }
interface ObjectiveImpact { objective_id: string; descendant_objectives: string[]; direct: ImpactCounts; rollup: ImpactCounts }
interface Challenge { id: string; objective_id: string; impact: ObjectiveImpact | null; argument: string; opened_by: string; decision: string; decided_by: string | null; decision_note: string | null }
interface MigrationTask { kind: string; id: string; description: string; disposition: 'continue' | 'cancel' }
interface MigrationPlanBody { close_objective: boolean; krs: Array<{ id: string; description: string }>; budget: { sunk: Record<string, number>; release: Record<string, number>; note: string }; meetings: Array<{ id: string; topic: string }>; tasks: MigrationTask[]; descendant_objectives: string[] }
interface MigrationPlan { id: string; objective_id: string; challenge_id: string; plan: MigrationPlanBody; status: string; decided_by: string | null }

const SEV_COLOR: Record<string, string> = { info: uiTokens.inkSubtle, warn: uiTokens.warning, critical: uiTokens.danger };
const OUTCOME_COLOR: Record<string, string> = { achieved: uiTokens.success, partial: uiTokens.warning, missed: uiTokens.danger, unmeasured: uiTokens.inkSubtle };
const COVERAGE_COLOR: Record<string, string> = { direct: uiTokens.success, indirect: uiTokens.warning, none: uiTokens.danger };
const PATTERN_LABEL: Record<string, string> = {
  decision_tendency: 'recurring decisions', repeated_failure: 'recurring failures', preferred_evidence: 'trusted evidence',
  escalation_path: 'escalation path', planning_habit: 'planning habits',
};
// Authority is not assumed to be a human — only humans hold okr:write today, but an LLM agent could be granted it, so the screen, REST and MCP all branch on the capability alone.
// Ratify uses anyGovCap(okr:write | okr:ratify) and reject uses hasGovCap(okr:write), so canDecide and canReject are kept separate.
function KRCard({ kr, canDecide, canReject, onRatify, ratifying, onReject, rejecting }: {
  kr: KRProposal; canDecide: boolean; canReject: boolean;
  onRatify: () => void; ratifying: boolean;
  onReject: (reason: string) => void; rejecting: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Tag color={kr.review_status === 'rejected' ? uiTokens.danger
              : kr.review_status === 'withdrawn' ? uiTokens.inkSubtle
              : uiTokens.primary} style={{ borderColor: 'transparent' }}>{kr.review_status}</Tag>
            <span style={mono}>{kr.objective_ref}</span>
            <Tag>{kr.kr_type}</Tag>
            {kr.proposed_by && <span style={mono}>proposed by {kr.proposed_by}</span>}
          </div>
          <div style={{ fontSize: 14, color: uiTokens.ink, marginTop: 6 }}>{kr.description}</div>
        </div>
        {canDecide && kr.review_status === 'proposed' && (
          <Space size={6}>
            <Button size="small" type="primary" loading={ratifying} onClick={onRatify}>Ratify → active</Button>
            {canReject && <Button size="small" danger loading={rejecting} onClick={() => setOpen(v => !v)}>Reject</Button>}
          </Space>
        )}
      </div>
      {open && canReject && kr.review_status === 'proposed' && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 4 }}>
            Rejection reason — the proposer reads this. Say whether it is superseded by a newer version, or what must change.
          </div>
          <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)}
            placeholder="e.g. superseded by the v4 proposal; this one has no metric bound." />
          <Space size={6} style={{ marginTop: 6 }}>
            <Button size="small" danger disabled={!reason.trim()} loading={rejecting}
              onClick={() => { onReject(reason.trim()); setOpen(false); setReason(''); }}>Reject and send back</Button>
            <Button size="small" onClick={() => { setOpen(false); setReason(''); }}>Cancel</Button>
          </Space>
        </div>
      )}
    </div>
  );
}

const ageText = (ms: number): string => ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`;

// If the KR already has a verdict, show this as a correction and point at it with supersedes — never overwrite silently. A claim you made yourself cannot be judged (the server returns 403 — the screen says so up front).
function KRClaimCard({ c, me, canDecide, onDecide, deciding }: {
  c: OpenKRClaim; me: Me; canDecide: boolean;
  onDecide: (v: { kr_id: string; claim_id: string; outcome: string; note: string; basis?: string; supersedes?: string }) => void; deciding: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState(c.value);
  const [basis, setBasis] = useState<string | undefined>(undefined);
  const [note, setNote] = useState('');
  const own = c.actor === me.sub;
  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Tag color={c.value === 'satisfied' ? uiTokens.success : uiTokens.danger} style={{ borderColor: 'transparent' }}>claim: {c.value}</Tag>
            <span style={mono}>{c.objective_ref}</span>
            <Tag>{c.evidence_kind ?? 'evidence unknown'}</Tag>
            <span style={mono}>by {c.actor} · waiting {ageText(Date.now() - c.created_at)}</span>
          </div>
          <Typography.Paragraph style={{ fontSize: 14, color: uiTokens.ink, marginTop: 6, marginBottom: 0, whiteSpace: 'pre-wrap' }}
            ellipsis={{ rows: 3, expandable: 'collapsible', symbol: (expanded: boolean) => (expanded ? 'show less' : 'show the full KR') }}>
            {c.kr_description ?? c.kr_head}
          </Typography.Paragraph>
          {c.note && <div style={{ fontSize: 13, color: uiTokens.inkSubtle, marginTop: 6, whiteSpace: 'pre-wrap' }}>{c.note}</div>}
          {c.current_decision && (
            <div style={{ fontSize: 12, color: uiTokens.warning, marginTop: 6 }}>
              Current decision: {c.current_decision.value} — {c.current_decision.actor} · {new Date(c.current_decision.created_at).toISOString().slice(0, 16).replace('T', ' ')}Z. A new decision corrects it (the earlier one stays in the history).
            </div>
          )}
        </div>
        {canDecide && (own
          ? <span style={{ ...mono, color: uiTokens.inkSubtle }}>You cannot decide on a claim you made yourself</span>
          : <Button size="small" type="primary" onClick={() => setOpen(v => !v)}>Decide</Button>)}
      </div>
      {open && !own && (
        <div style={{ marginTop: 10 }}>
          <Space size={8} wrap>
            <Select size="small" value={outcome} onChange={setOutcome} style={{ width: 160 }}
              options={[{ value: 'satisfied', label: 'satisfied' }, { value: 'not_satisfied', label: 'not_satisfied' }, { value: 'unknown', label: 'unknown (undo)' }]} />
            <Select size="small" allowClear placeholder="basis (empty = the claim's evidence grade)" value={basis} onChange={setBasis} style={{ width: 220 }}
              options={[{ value: 'self_report', label: 'self_report' }, ...(c.evidence_kind === 'external_evidence' ? [{ value: 'external_evidence', label: 'external_evidence' }] : [])]} />
          </Space>
          <div style={{ fontSize: 12, color: uiTokens.inkSubtle, margin: '8px 0 4px' }}>
            Reason for the decision — the organization reads this. What you checked against the source, and what is still open.
          </div>
          <Input.TextArea rows={3} value={note} onChange={e => setNote(e.target.value)} />
          <Space size={6} style={{ marginTop: 6 }}>
            <Button size="small" type="primary" disabled={!note.trim()} loading={deciding}
              onClick={() => { onDecide({ kr_id: c.kr_id, claim_id: c.claim_id, outcome, note: note.trim(), ...(basis ? { basis } : {}), ...(c.current_decision ? { supersedes: c.current_decision.id } : {}) }); setOpen(false); setNote(''); }}>Record decision</Button>
            <Button size="small" onClick={() => { setOpen(false); setNote(''); }}>Cancel</Button>
          </Space>
        </div>
      )}
    </div>
  );
}

const card: React.CSSProperties = { background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16 };
const mono: React.CSSProperties = { fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle };

function ProposalCard({ p, nodes, canEndorse, onEndorse, endorsing, onReject, rejecting, patterns }: {
  p: Proposal; nodes: OrgNode[]; canEndorse: boolean;
  onEndorse: (objective_id: string, node_id: string) => void; endorsing: boolean;
  onReject: (objective_ref: string, reason: string) => void; rejecting: boolean;
  patterns: OrgPattern[];
}) {
  const { data } = useQuery<{ reviews: Review[]; conversation?: Conversation }>({ queryKey: ['planning-reviews', p.id], queryFn: () => apiJson(`/api/planning/objectives/${p.id}/reviews`) });
  const all = data?.reviews ?? [];
  // Attach each reply under its advice — listed flat, a reply would read like another piece of advice.
  const reviews = all.filter(r => !r.reply_to);
  const repliesOf = (id: string) => all.filter(r => r.reply_to === id).sort((a, b) => a.created_at - b.created_at);
  const conv = data?.conversation;
  // nodes load later through a query, so do not rely on the useState initial value — use selection ?? first node so the Select is never empty.
  const [picked, setNode] = useState<string | undefined>(undefined);
  const node = picked ?? nodes[0]?.id;
  const [rejecting_, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const isRejected = p.status === 'rejected';
  // An older response without status is treated as proposed.
  const isProposed = (p.status ?? 'proposed') === 'proposed';
  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Tag color={isRejected ? uiTokens.danger : uiTokens.primary} style={{ borderColor: 'transparent' }}>
          {isRejected ? 'rejected — awaiting re-proposal' : 'proposed'}
        </Tag>
        <span style={mono}>{p.objective_ref}</span>
        {p.quarter && <Tag>{p.quarter}</Tag>}
        {p.proposed_by && <span style={mono}>proposed by {p.proposed_by}</span>}
        {!!p.revision && <Tag style={{ borderColor: 'transparent' }}>proposal #{p.revision + 1}</Tag>}
      </div>
      <div style={{ fontSize: 15, color: uiTokens.ink, marginTop: 6 }}>{p.title}</div>
      {p.description && <div style={{ fontSize: 13, color: uiTokens.inkSubtle, marginTop: 4 }}>{p.description}</div>}

      {isRejected && p.reject_reason && (
        <div style={{ ...mono, color: uiTokens.danger, marginTop: 6 }}>Sent back because: {p.reject_reason}</div>
      )}

      {!!p.revisions?.length && (
        <details style={{ marginTop: 8 }}>
          <summary style={{ ...mono, cursor: 'pointer' }}>
            {p.revisions.length} earlier version(s) — check here whether the review points were actually addressed
          </summary>
          {[...p.revisions].sort((a, b) => b.revision - a.revision).map(v => (
            <div key={v.revision} style={{ borderLeft: `3px solid ${uiTokens.hairline}`, paddingLeft: 10, marginTop: 8 }}>
              <div style={mono}>
                rev {v.revision} · {v.status === 'rejected' ? 'sent back' : 'refined'} · {localTime(v.superseded_at)}
              </div>
              <div style={{ fontSize: 13, color: uiTokens.inkSubtle, marginTop: 2, textDecoration: 'line-through' }}>{v.title}</div>
              {v.description && <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 2 }}>{v.description}</div>}
              {v.reject_reason && <div style={{ ...mono, color: uiTokens.danger, marginTop: 2 }}>reason: {v.reject_reason}</div>}
            </div>
          ))}
        </details>
      )}

      <div style={{ marginTop: 12 }}>
        {conv && (conv.asked > 0 || conv.answered > 0) && (
          <div style={{ ...mono, marginBottom: 8 }}>
            {conv.asked} point(s) raised · {conv.answered} answered
            {conv.answered_and_changed
              ? <Tag color={uiTokens.primary} style={{ borderColor: 'transparent', marginLeft: 6 }}>Points were answered and the proposal changed (system-derived)</Tag>
              : conv.changed_after_review
                ? <Tag style={{ marginLeft: 6 }}>The proposal changed after review (time order only — a weak signal)</Tag>
                : <Tag style={{ marginLeft: 6 }}>The proposal has not changed yet</Tag>}
          </div>
        )}
        {reviews.length === 0
          ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>No reviews yet (Steward or residents)</Typography.Text>
          : reviews.map(r => (
            <div key={r.id} style={{ borderLeft: `3px solid ${SEV_COLOR[r.severity]}`, paddingLeft: 10, marginTop: 8 }}>
              <div style={{ fontSize: 12, marginBottom: 2 }}>
                <Tag color={SEV_COLOR[r.severity]} style={{ borderColor: 'transparent' }}>{r.severity}</Tag>
                <span style={mono}>{r.author}</span>
                {r.self_review === true && (
                  <Tag color={uiTokens.warning} style={{ borderColor: 'transparent', marginLeft: 6 }}>
                    self-review — not independent advice
                  </Tag>
                )}
              </div>
              {r.sections.map((s, i) => {
                // pattern_ref is only a related basis the model pointed to, not verified causation — a person opens that tendency's supporting and counter examples and judges for themselves.
                const pat = s.pattern_ref ? patterns.find(x => x.id === s.pattern_ref) : undefined;
                return (
                  <div key={i} style={{ fontSize: 13, color: uiTokens.ink, marginTop: 3 }}>
                    <b style={{ color: uiTokens.inkSubtle }}>{s.kind}:</b> {s.note}
                    {s.pattern_ref && (
                      <div style={{ ...mono, marginTop: 2 }}>
                        ↳ the model <b>named</b> this as relevant (declared, not a verified cause): <span>{s.pattern_ref}</span>
                        {pat
                          ? <> · {pat.statement} <span>(support {pat.support.length}{pat.counter.length ? ` · counterexamples ${pat.counter.length}` : ''})</span></>
                          : <span style={{ color: uiTokens.warning }}> · this tendency is not in the current Projection (the cases changed and it was re-read)</span>}
                      </div>
                    )}
                  </div>
                );
              })}
              {repliesOf(r.id).map(rr => (
                <div key={rr.id} style={{ borderLeft: `2px solid ${uiTokens.hairline}`, paddingLeft: 10, marginTop: 6, marginLeft: 6 }}>
                  <div style={{ ...mono }}>↳ reply from {rr.author}</div>
                  {rr.sections.map((s, i) => (
                    <div key={i} style={{ fontSize: 13, color: uiTokens.ink, marginTop: 2 }}>{s.note}</div>
                  ))}
                </div>
              ))}
              {r.sections.some(s => s.kind === 'question') && repliesOf(r.id).length === 0 && (
                <div style={{ ...mono, color: uiTokens.warning, marginTop: 4 }}>↳ awaiting a reply</div>
              )}
            </div>
          ))}
      </div>

      {canEndorse && isProposed && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
          {nodes.length === 0 ? (
            <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>
              This is the first endorsement, so the <b>Authority Root is created automatically</b> (no need to pick an org node)
            </span>
          ) : (
            <>
              <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>endorse as</span>
              <Select
                size="small" style={{ minWidth: 160 }} value={node} onChange={setNode}
                options={nodes.map(n => ({ value: n.id, label: `${n.label} (${n.kind})` }))}
                placeholder="OrganizationNode"
                allowClear
              />
            </>
          )}
          <Button size="small" type="primary" loading={endorsing}
            onClick={() => onEndorse(p.id, node ?? '')}>Endorse → active</Button>
          <Button size="small" danger loading={rejecting} onClick={() => setRejecting(v => !v)}>
            Reject
          </Button>
        </div>
      )}

      {canEndorse && isProposed && rejecting_ && (
        <div style={{ marginTop: 10, padding: 12, background: uiTokens.surface2, borderRadius: 6 }}>
          <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 6 }}>
            Rejection reason — the proposer reads this and re-proposes. Name which of the advice above they must address.
          </div>
          <Input.TextArea
            rows={3} value={reason} onChange={e => setReason(e.target.value)} autoFocus
            placeholder="e.g. No KR, so completion becomes a matter of interpretation. Attach the KRs the review suggested and re-propose."
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <Button size="small" danger type="primary" loading={rejecting} disabled={!reason.trim()}
              onClick={() => { onReject(p.objective_ref, reason.trim()); setRejecting(false); setReason(''); }}>
              Reject and send back
            </Button>
            <Button size="small" onClick={() => { setRejecting(false); setReason(''); }}>Cancel</Button>
          </div>
        </div>
      )}

      {isRejected && (
        <div style={{ marginTop: 12, fontSize: 12, color: uiTokens.inkSubtle }}>
          The Authority sent this back. Waiting for the proposer to address the advice above and <b>re-propose</b>.
        </div>
      )}
    </div>
  );
}

function ObjectiveReviewCard({ o, canOpen, canAuthor, canValidate, onOpen, onAuthor, onValidate, busy }: {
  o: Objective; canOpen: boolean; canAuthor: boolean; canValidate: boolean;
  onOpen: (objective_id: string) => void;
  onAuthor: (v: { review_id: string; explanation: string; lessons: string[] }) => void;
  onValidate: (v: { review_id: string; validation: 'validated' | 'needs_replan'; note?: string }) => void;
  busy: boolean;
}) {
  const { data } = useQuery<{ reviews: ObjReview[] }>({ queryKey: ['objective-reviews', o.id], queryFn: () => apiJson(`/api/objectives/${o.id}/reviews`) });
  const reviews = data?.reviews ?? [];
  const [expl, setExpl] = useState('');
  const [lessonsStr, setLessons] = useState('');
  const [vnote, setVnote] = useState('');
  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Tag>{o.status}</Tag>
        <span style={mono}>{o.objective_ref}</span>
        <span style={{ fontSize: 14, color: uiTokens.ink }}>{o.title}</span>
        {reviews.length === 0 && canOpen && (
          <Button size="small" style={{ marginLeft: 'auto' }} loading={busy} onClick={() => onOpen(o.id)}>Open review</Button>
        )}
      </div>
      {reviews.map(r => {
        const d = r.outcome_detail;
        const pendingAuthor = r.explanation === null;
        const pendingValidate = r.explanation !== null && r.validation === 'pending';
        return (
          <div key={r.id} style={{ borderLeft: `3px solid ${OUTCOME_COLOR[r.outcome]}`, paddingLeft: 10, marginTop: 12 }}>
            <div style={{ fontSize: 12, marginBottom: 2 }}>
              {r.round > 1 && <Tag style={{ borderColor: 'transparent' }} color={uiTokens.primary}>round {r.round}</Tag>}
              <Tag color={OUTCOME_COLOR[r.outcome]} style={{ borderColor: 'transparent' }}>{r.outcome}</Tag>
              <span style={mono}>System · KR {d.achieved}✓/{d.partial}◐/{d.missed}✗{d.unmeasured ? `/${d.unmeasured}?` : ''}{d.avg_progress != null ? ` · avg ${Math.round(d.avg_progress * 100)}%` : ''}</span>
            </div>
            {r.brief && (
              <div style={{ background: uiTokens.surface2, border: `1px solid ${uiTokens.hairline}`, borderRadius: 6, padding: '8px 10px', marginTop: 8, marginBottom: 4 }}>
                <div style={{ ...mono, marginBottom: 6 }}>
                  Observed: actions {r.brief.observed.actions.total}(✓{r.brief.observed.actions.verified}/✗{r.brief.observed.actions.failed}) · action items {r.brief.observed.action_items.total}(done {r.brief.observed.action_items.done}) · meetings {r.brief.observed.meetings.total} · Steward {r.brief.observed.steward_reviews}
                  {Object.keys(r.brief.observed.cost).length > 0 ? ` · cost ${Object.entries(r.brief.observed.cost).map(([c, v]) => `${v}${c}`).join(',')}` : ''}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {r.brief.coverage.map(cv => (
                    <Tag key={cv.dimension} color={COVERAGE_COLOR[cv.coverage]} style={{ borderColor: 'transparent', fontSize: 11 }} title={cv.note}>
                      {cv.dimension}: {cv.coverage}
                    </Tag>
                  ))}
                </div>
                <div style={{ fontSize: 11, color: uiTokens.inkSubtle, marginTop: 4 }}>Coverage — dimensions that were not observed (none/indirect) are this review's blind spots. Do not mistake it for complete.</div>
              </div>
            )}
            {r.raci && (
              <div style={{ ...mono, marginTop: 4 }}>
                RACI · Responsible: {r.raci.owner_label ?? r.raci.owner_node_id}
                {' · Accountable: '}{r.raci.responsible_label ?? r.raci.responsible_node_id}
                {r.raci.separated
                  ? <Tag color={uiTokens.inkSubtle} style={{ borderColor: 'transparent', marginLeft: 6, fontSize: 11 }}>independent approval</Tag>
                  : <Tag color={uiTokens.warning} style={{ borderColor: 'transparent', marginLeft: 6, fontSize: 11 }} title="solo/root — owner == validator (Outcome Independence is the anchor)">solo (one person in both roles)</Tag>}
              </div>
            )}
            {pendingAuthor ? (
              canAuthor ? (
                <div style={{ marginTop: 6 }}>
                  <Input.TextArea rows={2} placeholder="Explanation — why this outcome happened (Owner)" value={expl} onChange={e => setExpl(e.target.value)} />
                  <Input style={{ marginTop: 6 }} placeholder="Lessons (comma-separated) — for the next plan" value={lessonsStr} onChange={e => setLessons(e.target.value)} />
                  <Button size="small" style={{ marginTop: 6 }} loading={busy} disabled={!expl.trim()}
                    onClick={() => onAuthor({ review_id: r.id, explanation: expl, lessons: lessonsStr.split(',').map(s => s.trim()).filter(Boolean) })}>Write explanation</Button>
                </div>
              ) : <Typography.Text type="secondary" style={{ fontSize: 12 }}>Waiting for the owner's explanation…</Typography.Text>
            ) : (
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: 13, color: uiTokens.ink }}><b style={{ color: uiTokens.inkSubtle }}>Why:</b> {r.explanation}</div>
                {r.lessons.length > 0 && <div style={{ fontSize: 13, color: uiTokens.ink, marginTop: 2 }}><b style={{ color: uiTokens.inkSubtle }}>Lessons:</b> {r.lessons.join(' · ')}</div>}
                <div style={{ ...mono, marginTop: 2 }}>owner: {r.authored_by}</div>
              </div>
            )}
            {pendingValidate ? (
              canValidate ? (
                <div style={{ marginTop: 8 }}>
                  <Input.TextArea rows={2} placeholder="Comment (optional) — for needs_replan, tell the owner what to fix and how" value={vnote} onChange={e => setVnote(e.target.value)} />
                  <Space style={{ marginTop: 6 }}>
                    <Button size="small" type="primary" loading={busy} onClick={() => { onValidate({ review_id: r.id, validation: 'validated', note: vnote.trim() || undefined }); setVnote(''); }}>Validate (enough learned)</Button>
                    <Button size="small" danger loading={busy} onClick={() => { onValidate({ review_id: r.id, validation: 'needs_replan', note: vnote.trim() || undefined }); setVnote(''); }}>Needs replan (ask for a rewrite)</Button>
                  </Space>
                </div>
              ) : <div style={{ ...mono, marginTop: 6 }}>Waiting for the authority's decision…</div>
            ) : r.validation !== 'pending' && (
              <div style={{ marginTop: 6 }}>
                <Tag color={r.validation === 'validated' ? uiTokens.success : uiTokens.warning} style={{ borderColor: 'transparent' }}>{r.validation}</Tag>
                <span style={mono}>by {r.validated_by}</span>
                {r.validation_note && <div style={{ fontSize: 13, color: uiTokens.ink, marginTop: 3 }}><b style={{ color: uiTokens.inkSubtle }}>Decision comment:</b> {r.validation_note}</div>}
                {r.validation === 'needs_replan' && <div style={{ fontSize: 12, color: uiTokens.warning, marginTop: 2 }}>↻ Rewrite requested — the owner writes the explanation again in the new round below.</div>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const CHALLENGE_COLOR: Record<string, string> = { pending: uiTokens.inkSubtle, keep: uiTokens.success, supersede: uiTokens.warning };

function ImpactLine({ imp }: { imp: ObjectiveImpact | null }) {
  if (!imp) return null;
  const casc = imp.descendant_objectives.length;
  return (
    <div style={{ ...mono, marginTop: 2 }}>
      Impact: KR {imp.direct.krs}{casc ? `→${imp.rollup.krs}` : ''} · open tasks {imp.direct.open_tasks}{casc ? `→${imp.rollup.open_tasks}` : ''} · meetings {imp.direct.meetings}
      {casc ? ` · cascades to ${casc} child objective(s)` : ''}
      {Object.keys(imp.rollup.cost).length > 0 ? ` · cost ${Object.entries(imp.rollup.cost).map(([c, v]) => `${v}${c}`).join(',')}` : ''}
    </div>
  );
}

const MIGRATION_STATUS_COLOR: Record<string, string> = { draft: uiTokens.inkSubtle, approved: uiTokens.success, rejected: uiTokens.danger, executed: uiTokens.primary };

function MigrationPlanPanel({ challengeId, canGenerate, canDecide }: { challengeId: string; canGenerate: boolean; canDecide: boolean }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { data } = useQuery<{ plan: MigrationPlan | null }>({ queryKey: ['migration-plan', challengeId], queryFn: () => apiJson(`/api/planning/challenges/${challengeId}/migration-plan`) });
  const plan = data?.plan ?? null;
  const invalidate = () => qc.invalidateQueries({ queryKey: ['migration-plan', challengeId] });
  const gen = useMutation({
    mutationFn: () => apiJson(`/api/planning/challenges/${challengeId}/migration-plan`, { method: 'POST', body: {} }),
    onSuccess: () => { message.success('Migration plan created (draft) — not run yet'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const disp = useMutation({
    mutationFn: (v: { task_id: string; disposition: 'continue' | 'cancel' }) => apiJson(`/api/planning/migration-plans/${plan!.id}/task-disposition`, { method: 'POST', body: v }),
    onSuccess: invalidate, onError: (e: Error) => message.error(e.message),
  });
  const decide = useMutation({
    mutationFn: (decision: 'approved' | 'rejected') => apiJson(`/api/planning/migration-plans/${plan!.id}/decide`, { method: 'POST', body: { decision } }),
    onSuccess: (_r, d) => { message.success(d === 'approved' ? 'Plan approved — awaiting execution (C2)' : 'Plan rejected'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const exec = useMutation({
    mutationFn: () => apiJson<{ result: { objective_closed: boolean; krs_retired: number; tasks_cancelled: number; tasks_continued: number; meetings_notified: number } }>(`/api/planning/migration-plans/${plan!.id}/execute`, { method: 'POST', body: {} }),
    onSuccess: (r) => { const x = r.result; message.success(`Migration executed — objective closed, ${x.krs_retired} KR(s) retired, tasks cancelled ${x.tasks_cancelled} / continued ${x.tasks_continued}, ${x.meetings_notified} meeting(s) notified`); qc.invalidateQueries(); },
    onError: (e: Error) => message.error(e.message),
  });

  if (!plan) {
    return canGenerate
      ? <Button size="small" style={{ marginTop: 8 }} loading={gen.isPending} onClick={() => gen.mutate()}>Create migration plan (drop-only)</Button>
      : null;
  }
  const b = plan.plan;
  const draft = plan.status === 'draft';
  return (
    <div style={{ background: uiTokens.surface2, border: `1px solid ${uiTokens.hairline}`, borderRadius: 6, padding: '8px 10px', marginTop: 8 }}>
      <div style={{ marginBottom: 4 }}>
        <Tag color={MIGRATION_STATUS_COLOR[plan.status]} style={{ borderColor: 'transparent' }}>Migration {plan.status}</Tag>
        <span style={mono}>Objective close · KR retire {b.krs.length} · meeting notify {b.meetings.length}</span>
      </div>
      <div style={{ fontSize: 12, color: uiTokens.inkSubtle }}>
        Budget: sunk {Object.entries(b.budget.sunk).map(([c, v]) => `${v}${c}`).join(',') || '0'} kept · nothing released ({b.budget.note})
      </div>
      {b.descendant_objectives.length > 0 && (
        <div style={{ fontSize: 12, color: uiTokens.warning, marginTop: 2 }}>⚠ {b.descendant_objectives.length} child objective(s) will be orphaned (handle them separately).</div>
      )}
      {b.tasks.length > 0 && (
        <div style={{ marginTop: 6 }}>
          <div style={{ ...mono, marginBottom: 2 }}>{b.tasks.length} open task(s) — not cancelled automatically; decide each:</div>
          {b.tasks.map(t => (
            <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 }}>
              <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: uiTokens.ink }}>{t.description} <span style={mono}>({t.kind})</span></span>
              {draft && canDecide ? (
                <Select size="small" value={t.disposition} style={{ width: 110 }} disabled={disp.isPending}
                  onChange={(v) => disp.mutate({ task_id: t.id, disposition: v })}
                  options={[{ value: 'continue', label: 'continue' }, { value: 'cancel', label: 'cancel' }]} />
              ) : <Tag color={t.disposition === 'cancel' ? uiTokens.danger : uiTokens.inkSubtle} style={{ borderColor: 'transparent' }}>{t.disposition}</Tag>}
            </div>
          ))}
        </div>
      )}
      {draft && canDecide && (
        <Space style={{ marginTop: 8 }}>
          <Button size="small" type="primary" loading={decide.isPending} onClick={() => decide.mutate('approved')}>Approve plan (awaits execution, C2)</Button>
          <Button size="small" danger loading={decide.isPending} onClick={() => decide.mutate('rejected')}>Reject</Button>
        </Space>
      )}
      {plan.status === 'approved' && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 12, color: uiTokens.danger, marginBottom: 4 }}>⚠ Execution cannot be undone — the objective is closed and the KR retirements and task cancellations are applied.</div>
          <Button size="small" danger type="primary" loading={exec.isPending} disabled={!canDecide} onClick={() => exec.mutate()}>Run migration (irreversible)</Button>
        </div>
      )}
      {plan.status === 'executed' && <div style={{ ...mono, marginTop: 6, color: uiTokens.primary }}>Executed by {plan.decided_by} — objective closed</div>}
    </div>
  );
}

function ObjectiveChallengeCard({ o, canOpen, canDecide, canDecidePlan, onOpen, onDecide, busy }: {
  o: Objective; canOpen: boolean; canDecide: boolean; canDecidePlan: boolean;
  onOpen: (v: { objective_id: string; argument: string }) => void;
  onDecide: (v: { challenge_id: string; decision: 'keep' | 'supersede' }) => void;
  busy: boolean;
}) {
  const { data } = useQuery<{ challenges: Challenge[] }>({ queryKey: ['objective-challenges', o.id], queryFn: () => apiJson(`/api/objectives/${o.id}/challenges`) });
  const challenges = data?.challenges ?? [];
  const hasPending = challenges.some(ch => ch.decision === 'pending');
  const [arg, setArg] = useState('');
  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Tag>{o.status}</Tag>
        <span style={mono}>{o.objective_ref}</span>
        <span style={{ fontSize: 14, color: uiTokens.ink }}>{o.title}</span>
      </div>
      {canOpen && !hasPending && (
        <div style={{ marginTop: 8 }}>
          <Input.TextArea rows={2} placeholder="Is this objective still worth holding on to? — why it should change (Argument)" value={arg} onChange={e => setArg(e.target.value)} />
          <Button size="small" style={{ marginTop: 6 }} loading={busy} disabled={!arg.trim()}
            onClick={() => { onOpen({ objective_id: o.id, argument: arg }); setArg(''); }}>Raise challenge</Button>
        </div>
      )}
      {challenges.map(ch => (
        <div key={ch.id} style={{ borderLeft: `3px solid ${CHALLENGE_COLOR[ch.decision]}`, paddingLeft: 10, marginTop: 12 }}>
          <ImpactLine imp={ch.impact} />
          <div style={{ fontSize: 13, color: uiTokens.ink, marginTop: 2 }}><b style={{ color: uiTokens.inkSubtle }}>Argument:</b> {ch.argument}</div>
          <div style={{ ...mono, marginTop: 2 }}>by {ch.opened_by}</div>
          {ch.decision === 'pending' ? (
            canDecide ? (
              <Space style={{ marginTop: 8 }}>
                <Button size="small" type="primary" loading={busy} onClick={() => onDecide({ challenge_id: ch.id, decision: 'keep' })}>Keep</Button>
                <Button size="small" danger loading={busy} onClick={() => onDecide({ challenge_id: ch.id, decision: 'supersede' })}>Supersede (replace)</Button>
              </Space>
            ) : <div style={{ ...mono, marginTop: 6 }}>Waiting for the authority's decision…</div>
          ) : (
            <div style={{ marginTop: 6 }}>
              <Tag color={CHALLENGE_COLOR[ch.decision]} style={{ borderColor: 'transparent' }}>{ch.decision}</Tag>
              <span style={mono}>by {ch.decided_by}</span>
            </div>
          )}
          {ch.decision === 'supersede' && <MigrationPlanPanel challengeId={ch.id} canGenerate={canOpen} canDecide={canDecidePlan} />}
        </div>
      ))}
    </div>
  );
}

// Closed proposals (rejected or withdrawn) are folded under the pending ones and expanded a few at a time, newest first — mixed together, a new proposal gets buried under history cards.
const CLOSED_STEP = 10;
function ClosedProposals<T>({ items, noun, render }: { items: T[]; noun: string; render: (x: T) => React.ReactNode }) {
  const [limit, setLimit] = useState(CLOSED_STEP);
  if (items.length === 0) return null;
  const shown = items.slice(0, limit);
  return (
    <details style={{ marginTop: 10 }}>
      <summary style={{ ...mono, cursor: 'pointer' }}>
        {`Closed ${noun} (${items.length}) — rejected or withdrawn, newest first; kept so the proposer can read why`}
      </summary>
      <Space direction="vertical" style={{ width: '100%', marginTop: 8 }} size={10}>
        {shown.map(render)}
      </Space>
      {items.length > shown.length && (
        <div style={{ marginTop: 8 }}>
          <span style={{ ...mono, marginRight: 8 }}>{`showing ${shown.length} of ${items.length} closed ${noun} — ${items.length - shown.length} not shown`}</span>
          <Button size="small" onClick={() => setLimit(n => n + CLOSED_STEP)}>Show more</Button>
        </div>
      )}
    </details>
  );
}
const newestFirst = (a: { created_at?: number }, b: { created_at?: number }): number => (b.created_at ?? 0) - (a.created_at ?? 0);

export function PlanningPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canEndorse = govCapOf(me, 'okr:write');                              // authority axis — orgNodeWrite = hasGovCap
  const canRatify = govCapOf(me, 'okr:write', 'okr:ratify');                 // authority axis — KR ratify = anyGovCap
  const canRejectKR = govCapOf(me, 'okr:write');                             // authority axis — KR reject = hasGovCap(okr:write)
  const canDecidePlan = govCapOf(me, 'okr:write');                           // authority axis — disposing of, approving and executing a previous plan = hasGovCap(okr:write)
  const canOpenReview = govCapOf(me, 'okr:write');                           // authority axis — opening a review = hasGovCap
  const canAuthorReview = capOf(me, 'planning:propose', 'okr:write');        // operations axis — review author = anyCap
  const canValidateReview = govCapOf(me, 'okr:ratify', 'okr:write');         // authority axis — review validate = anyGovCap
  const canOpenChallenge = capOf(me, 'planning:propose', 'okr:write');       // operations axis — raising a challenge = anyCap
  const canDecideChallenge = govCapOf(me, 'okr:write', 'okr:ratify');        // authority axis — challenge decide = anyGovCap

  const { data: propData } = useQuery<{ proposals: Proposal[] }>({ queryKey: ['planning-obj-proposals'], queryFn: () => apiJson('/api/planning/objectives/proposals') });
  const { data: krData } = useQuery<{ proposals: KRProposal[] }>({ queryKey: ['planning-kr-proposals'], queryFn: () => apiJson('/api/planning/krs/proposals') });
  const { data: nodeData } = useQuery<{ nodes: OrgNode[] }>({ queryKey: ['org-nodes'], queryFn: () => apiJson('/api/org-nodes'), enabled: canEndorse });
  const { data: objData } = useQuery<{ objectives: Objective[] }>({ queryKey: ['objectives-all'], queryFn: () => apiJson('/api/objectives?all=1') });
  // The header count is window.total (a COUNT under the same condition) — never show the length of what was received as the lesson count.
  const memQ = useInfiniteQuery({
    queryKey: ['planning-memory'],
    queryFn: ({ pageParam }) => apiJson<MemPage>(pageParam ? `/api/planning/memory?offset=${pageParam}` : '/api/planning/memory'),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
  });
  const { data: queueData } = useQuery<{ queue: ReviewQueueItem[] }>({ queryKey: ['planning-review-queue'], queryFn: () => apiJson('/api/planning/reviews/required') });
  // Read only when the verdict capability is held (shares the query key with the App badge).
  const { data: claimData } = useQuery<{ claims: OpenKRClaim[] }>({ queryKey: ['kr-claims-open'], queryFn: () => apiJson('/api/planning/kr-claims/open'), enabled: canRatify });
  const { data: healthData } = useQuery<RoutingHealth>({ queryKey: ['routing-health'], queryFn: () => apiJson('/api/routing/health'), enabled: canRatify });
  // Read-only — when stale, the server hands recomputation to a job, and the screen survives a failure.
  const { data: projData } = useQuery<OrgProjectionRead>({ queryKey: ['org-projection'], queryFn: () => apiJson('/api/planning/projection') });
  const proposals = propData?.proposals ?? [];
  const krProposals = krData?.proposals ?? [];
  const nodes = nodeData?.nodes ?? [];
  const reviewable = (objData?.objectives ?? []).filter(o => o.status === 'active' || o.status === 'closed');
  const challengeable = (objData?.objectives ?? []).filter(o => o.status === 'active');
  const memPages = memQ.data?.pages ?? [];
  const memory = memPages.flatMap(p => p.memory ?? []);
  const memWindow = loadedWindow(memPages[0]?.window, memory.length, lastPageMore(memPages, memQ.hasNextPage));
  const memTotal = memPages[0]?.window?.total ?? memory.length;
  const reviewQueue = queueData?.queue ?? [];
  const openClaims = claimData?.claims ?? [];
  // When the head changes (an item is closed), discard the appended pages.
  const [moreUnassigned, setMoreUnassigned] = useState<{ rows: UnassignedItem[]; next: string | null } | null>(null);
  const [loadingUnassigned, setLoadingUnassigned] = useState(false);
  const headCursor = healthData?.unassigned_next_cursor ?? null;
  useEffect(() => { setMoreUnassigned(null); }, [headCursor]);
  const unassigned = uniqueById([...(healthData?.unassigned ?? []), ...(moreUnassigned?.rows ?? [])]);
  const unassignedNext = moreUnassigned ? moreUnassigned.next : headCursor;
  const unassignedTotal = healthData?.unassigned_total ?? unassigned.length;
  const unassignedWin = loadedWindow(healthData?.unassigned_window, unassigned.length, !!unassignedNext);
  const loadMoreUnassigned = async (): Promise<void> => {
    if (!unassignedNext) return;
    setLoadingUnassigned(true);
    try {
      const r = await apiJson<RoutingHealth>(`/api/routing/health?unassigned_cursor=${encodeURIComponent(unassignedNext)}`);
      setMoreUnassigned(prev => ({ rows: [...(prev?.rows ?? []), ...(r.unassigned ?? [])], next: r.unassigned_next_cursor ?? null }));
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setLoadingUnassigned(false);
    }
  };
  const pendingProposals = proposals.filter(p => (p.status ?? 'proposed') === 'proposed');
  const closedProposals = proposals.filter(p => (p.status ?? 'proposed') !== 'proposed').sort(newestFirst);
  const pendingKRs = krProposals.filter(k => k.review_status === 'proposed');
  const closedKRs = krProposals.filter(k => k.review_status !== 'proposed').sort(newestFirst);
  const projTotal = projData?.case_total_in_window;
  const projTruncated = !!projData?.projection && projTotal !== undefined && projTotal > projData.projection.case_count;

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['planning-obj-proposals'] });
    qc.invalidateQueries({ queryKey: ['planning-kr-proposals'] });
    qc.invalidateQueries({ queryKey: ['objectives'] });
    qc.invalidateQueries({ queryKey: ['objectives-all'] });
    qc.invalidateQueries({ queryKey: ['objective-reviews'] });
    qc.invalidateQueries({ queryKey: ['objective-challenges'] });
    qc.invalidateQueries({ queryKey: ['planning-memory'] });
    qc.invalidateQueries({ queryKey: ['planning-review-queue'] });
    qc.invalidateQueries({ queryKey: ['org-context'] });
    qc.invalidateQueries({ queryKey: ['kr-claims-open'] });
    qc.invalidateQueries({ queryKey: ['routing-health'] });
  };
  // On 409 (verdict conflict) the server reports the verdict now in force, so refresh the screen, look at it and judge again.
  const decideClaim = useMutation({
    mutationFn: (v: { kr_id: string; claim_id: string; outcome: string; note: string; basis?: string; supersedes?: string }) =>
      apiJson(`/api/planning/krs/${encodeURIComponent(v.kr_id)}/outcome`, { method: 'POST', body: { outcome: v.outcome, note: v.note, claim_id: v.claim_id,
        ...(v.basis ? { basis: v.basis } : {}), ...(v.supersedes ? { supersedes: v.supersedes } : {}) } }),
    onSuccess: () => { message.success('Decision recorded'); invalidate(); },
    onError: (e: Error) => { message.error(e.message); invalidate(); },
  });

  const endorse = useMutation({
    // Do not send node_id when empty — the server creates the Authority Root lazily, and an empty string is treated as a node id and fails.
    mutationFn: (v: { objective_id: string; node_id: string }) => apiJson('/api/org-nodes/endorse', {
      method: 'POST',
      body: { objective_id: v.objective_id, ...(v.node_id ? { node_id: v.node_id } : {}) },
    }),
    onSuccess: () => { message.success('Endorsed → active'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const reject = useMutation({
    mutationFn: (v: { objective_ref: string; reason: string }) =>
      apiJson(`/api/planning/objectives/${encodeURIComponent(v.objective_ref)}/reject`, { method: 'POST', body: { reason: v.reason } }),
    onSuccess: () => { message.success('Rejected — it stays in the proposer list as rejected, awaiting re-proposal'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const ratify = useMutation({
    mutationFn: (kr_id: string) => apiJson<{ active?: boolean }>(`/api/planning/krs/${kr_id}/ratify`, { method: 'POST', body: {} }),
    onSuccess: (r) => { message.success(r?.active ? 'KR ratified → active' : 'KR still rejected (static review failed)'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const rejectKR = useMutation({
    mutationFn: (v: { kr_id: string; reason: string }) =>
      apiJson(`/api/planning/krs/${v.kr_id}/reject`, { method: 'POST', body: { reason: v.reason } }),
    onSuccess: () => { message.success('KR rejected — the proposer was notified with your reason'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const openReview = useMutation({
    mutationFn: (objective_id: string) => apiJson(`/api/objectives/${objective_id}/reviews`, { method: 'POST', body: {} }),
    onSuccess: () => { message.success('Review opened — outcome computed automatically'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const authorReview = useMutation({
    mutationFn: (v: { review_id: string; explanation: string; lessons: string[] }) => apiJson(`/api/planning/reviews/${v.review_id}/author`, { method: 'POST', body: { explanation: v.explanation, lessons: v.lessons } }),
    onSuccess: () => { message.success('Explanation and lessons written (owner)'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const validateReview = useMutation({
    mutationFn: (v: { review_id: string; validation: 'validated' | 'needs_replan'; note?: string }) => apiJson(`/api/planning/reviews/${v.review_id}/validate`, { method: 'POST', body: { validation: v.validation, ...(v.note ? { note: v.note } : {}) } }),
    onSuccess: (_r, v) => { message.success(v.validation === 'needs_replan' ? 'Rewrite requested → new round created (waiting for the owner to rewrite)' : 'Decision recorded (authority) → added to Planning Memory'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const openChallenge = useMutation({
    mutationFn: (v: { objective_id: string; argument: string }) => apiJson(`/api/objectives/${v.objective_id}/challenges`, { method: 'POST', body: { argument: v.argument } }),
    onSuccess: () => { message.success('Challenge raised — impact computed automatically; waiting for a decision by the authority'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const decideChallenge = useMutation({
    mutationFn: (v: { challenge_id: string; decision: 'keep' | 'supersede' }) => apiJson(`/api/planning/challenges/${v.challenge_id}/decide`, { method: 'POST', body: { decision: v.decision } }),
    onSuccess: (_r, v) => { message.success(v.decision === 'supersede' ? 'Decided to supersede → waiting for migration (Slice C)' : 'Decided to keep (the commitment stays)'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 880, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Planning</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          Proposals waiting to be adopted, with advice from the Planning Steward. <b>The Steward only advises</b> — adopting (endorse / ratify) is the authority's decision.
          {!canEndorse && ' (endorsing needs the okr:write permission — read-only for now)'}
        </Typography.Paragraph>

        <Typography.Text strong style={{ color: uiTokens.ink }}>Objective proposals ({pendingProposals.length})</Typography.Text>
        <span style={{ ...mono, marginLeft: 8 }}>{`pending ${pendingProposals.length} · closed ${closedProposals.length}`}</span>
        <div style={{ marginTop: 12, marginBottom: 32 }}>
          {pendingProposals.length === 0
            ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No proposals waiting to be adopted" />
            : (
              <Space direction="vertical" style={{ width: '100%' }} size={10}>
                {pendingProposals.map(p => (
                  <ProposalCard key={p.id} p={p} nodes={nodes} canEndorse={canEndorse}
                    endorsing={endorse.isPending} patterns={projData?.projection?.patterns ?? []}
                    onEndorse={(objective_id, node_id) => endorse.mutate({ objective_id, node_id })}
                    rejecting={reject.isPending}
                    onReject={(objective_ref, reason) => reject.mutate({ objective_ref, reason })} />
                ))}
              </Space>
            )}
          <ClosedProposals items={closedProposals} noun="objective proposals" render={p => (
            <ProposalCard key={p.id} p={p} nodes={nodes} canEndorse={canEndorse}
              endorsing={endorse.isPending} patterns={projData?.projection?.patterns ?? []}
              onEndorse={(objective_id, node_id) => endorse.mutate({ objective_id, node_id })}
              rejecting={reject.isPending}
              onReject={(objective_ref, reason) => reject.mutate({ objective_ref, reason })} />
          )} />
        </div>

        <Typography.Text strong style={{ color: uiTokens.ink }}>KR proposals ({pendingKRs.length})</Typography.Text>
        <span style={{ ...mono, marginLeft: 8 }}>{`pending ${pendingKRs.length} · closed ${closedKRs.length}`}</span>
        <div style={{ marginTop: 12 }}>
          {pendingKRs.length === 0
            ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No KR proposals waiting to be adopted" />
            : (
              <Space direction="vertical" style={{ width: '100%' }} size={10}>
                {pendingKRs.map(k => (
                  <KRCard key={k.id} kr={k} canDecide={canRatify} canReject={canRejectKR}
                    onRatify={() => ratify.mutate(k.id)} ratifying={ratify.isPending}
                    onReject={reason => rejectKR.mutate({ kr_id: k.id, reason })} rejecting={rejectKR.isPending} />
                ))}
              </Space>
            )}
          <ClosedProposals items={closedKRs} noun="KR proposals" render={k => (
            <KRCard key={k.id} kr={k} canDecide={canRatify} canReject={canRejectKR}
              onRatify={() => ratify.mutate(k.id)} ratifying={ratify.isPending}
              onReject={reason => rejectKR.mutate({ kr_id: k.id, reason })} rejecting={rejectKR.isPending} />
          )} />
        </div>

        <MetricProposals me={me} />

        {canRatify && (
          <div style={{ marginTop: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>KR satisfaction claims awaiting a decision ({openClaims.length})</Typography.Text>
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
              Claims by residents that "this KR is satisfied (or not)". A decision cannot go beyond the claim's evidence grade, and if there is already a decision, the new one is recorded as a correction of it.
            </Typography.Paragraph>
            {openClaims.length === 0
              ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No satisfaction claims awaiting a decision" />
              : (
                <Space direction="vertical" style={{ width: '100%' }} size={10}>
                  {openClaims.map(c => (
                    <KRClaimCard key={c.claim_id} c={c} me={me} canDecide={canRatify} deciding={decideClaim.isPending}
                      onDecide={v => decideClaim.mutate(v)} />
                  ))}
                </Space>
              )}
          </div>
        )}

        {canRatify && unassignedTotal > 0 && (
          <div style={{ marginTop: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>Unassigned attention ({unassignedTotal})</Typography.Text>
            {unassignedWin?.more && <span style={{ ...mono, marginLeft: 8, color: uiTokens.warning }}>{`oldest ${unassignedWin.shown} of ${unassignedWin.total ?? unassignedTotal} shown`}</span>}
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
              Items the OS detected that nobody is responsible for yet (oldest first). A way to decide who takes them comes in a later step — for now this shows that they exist.
            </Typography.Paragraph>
            <Space direction="vertical" style={{ width: '100%' }} size={6}>
              {unassigned.map(u => (
                <div key={u.id} style={{ ...card, padding: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
                  <Tag style={{ borderColor: 'transparent' }}>{u.type}</Tag>
                  <span style={mono}>{u.ref_kind}:{u.ref_id}</span>
                  <span style={{ ...mono, marginLeft: 'auto' }}>{ageText(u.age_ms)}</span>
                </div>
              ))}
            </Space>
            {unassignedNext && (
              <div style={{ marginTop: 8 }}>
                <LoadMoreButton label="Load more" onClick={() => { void loadMoreUnassigned(); }} loading={loadingUnassigned} remaining={unassignedWin?.omitted} />
              </div>
            )}
          </div>
        )}

        {reviewQueue.length > 0 && (
          <div style={{ marginTop: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>Awaiting review (Planning Debt) ({reviewQueue.length})</Typography.Text>
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
              Objectives past their end date whose review has not been validated yet. The longer they sit, the more <b>Planning Debt</b> builds up — open a review in <b>Objective Review</b> below to clear it.
            </Typography.Paragraph>
            <Space direction="vertical" style={{ width: '100%' }} size={8}>
              {reviewQueue.map(q => (
                <div key={q.objective_id} style={{ ...card, display: 'flex', alignItems: 'center', gap: 12 }}>
                  <Tag color={q.overdue_days >= 14 ? uiTokens.danger : uiTokens.warning} style={{ borderColor: 'transparent' }}>
                    {q.overdue_days} days overdue
                  </Tag>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, color: uiTokens.ink }}>{q.title}</div>
                    <div style={{ ...mono, marginTop: 2 }}>{q.objective_ref}{q.quarter ? ` · ${q.quarter}` : ''}{q.end_date ? ` · due ${q.end_date}` : ''}</div>
                  </div>
                </div>
              ))}
            </Space>
          </div>
        )}

        <div style={{ marginTop: 32 }}>
          <Typography.Text strong style={{ color: uiTokens.ink }}>Objective Review — outcome retrospectives ({reviewable.length})</Typography.Text>
          <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
            The <b>outcome</b> is computed from the KRs (system). The <b>explanation and lessons</b> come from the owner, the <b>decision</b> from the authority — writing and deciding are separate.
          </Typography.Paragraph>
          {reviewable.length === 0
            ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No active or closed objectives to review" />
            : (
              <Space direction="vertical" style={{ width: '100%' }} size={10}>
                {reviewable.map(o => (
                  <ObjectiveReviewCard key={o.id} o={o}
                    canOpen={canOpenReview} canAuthor={canAuthorReview} canValidate={canValidateReview}
                    busy={openReview.isPending || authorReview.isPending || validateReview.isPending}
                    onOpen={(id) => openReview.mutate(id)}
                    onAuthor={(v) => authorReview.mutate(v)}
                    onValidate={(v) => validateReview.mutate(v)} />
                ))}
              </Space>
            )}
        </div>

        {challengeable.length > 0 && (
          <div style={{ marginTop: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>Objective Challenge — rethinking commitments ({challengeable.length})</Typography.Text>
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
              Not "is this true?" but <b>"is it still worth holding on to?"</b>. The <b>impact</b> (what comes along with it) is computed automatically; the <b>argument</b> (why it should change) is written by a person — the authority weighs both and decides keep or supersede. A supersede is carried out by a migration (the next step).
            </Typography.Paragraph>
            <Space direction="vertical" style={{ width: '100%' }} size={10}>
              {challengeable.map(o => (
                <ObjectiveChallengeCard key={o.id} o={o}
                  canOpen={canOpenChallenge} canDecide={canDecideChallenge} canDecidePlan={canDecidePlan}
                  busy={openChallenge.isPending || decideChallenge.isPending}
                  onOpen={(v) => openChallenge.mutate(v)}
                  onDecide={(v) => decideChallenge.mutate(v)} />
              ))}
            </Space>
          </div>
        )}

        {(projData?.projection?.patterns.length ?? 0) > 0 && (
          <div style={{ marginTop: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>Organizational decision tendencies ({projData!.projection!.patterns.length})</Typography.Text>
            {projData!.stale && <Tag style={{ marginLeft: 8, borderColor: 'transparent' }} color={uiTokens.warning}>stale — the cases changed; waiting to recompute</Tag>}
            {projTruncated && (
              <div style={{ ...mono, color: uiTokens.warning, marginTop: 4 }}>
                {`Read the newest ${projData!.projection!.case_count} of ${projTotal} cases from the last ${projData!.projection!.window_days} days — older cases in the window were not read.`}
              </div>
            )}
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
              <b>Recurring ways of deciding</b>, read from {projData!.projection!.case_count} cases over the last {projData!.projection!.window_days} days.
              They are <b>inductions</b>, not facts, so a single counterexample breaks them — use them only as <b>a prompt to pay attention</b>, not as grounds to adopt or reject.
              The Steward sees the same thing with the same cues (support and counterexample counts) and <b>names on its own</b> which tendency it looked at in its advice (declared — not a verified cause).
              ★<b>No counterexample does not mean there are no exceptions</b> — only that none was found in this sample.
            </Typography.Paragraph>
            <div style={card}>
              {projData!.projection!.patterns.map((p, i) => (
                <div key={i} style={{ fontSize: 13, color: uiTokens.ink, marginTop: i ? 12 : 0 }}>
                  <Tag style={{ borderColor: 'transparent' }}>{PATTERN_LABEL[p.kind] ?? p.kind}</Tag>
                  {p.statement}
                  <div style={{ ...mono, marginTop: 4 }}>
                    {p.id && <span>{p.id} · </span>}
                    support ({p.support.length}): {p.support.join(', ')}
                    {p.counter.length > 0
                      ? <span style={{ color: uiTokens.warning }}> · counterexamples ({p.counter.length}): {p.counter.join(', ')}</span>
                      : <span> · no counterexample found (that does not mean there is none)</span>}
                  </div>
                </div>
              ))}
              <div style={{ ...mono, marginTop: 12 }}>
                built {localTime(projData!.projection!.built_at)}{projData!.projection!.model ? ` · ${projData!.projection!.model}` : ''}
              </div>
            </div>
          </div>
        )}

        {!projData?.projection && projData?.withheld && (
          <div style={{ marginTop: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>Organization decision tendencies</Typography.Text>
            <div style={{ ...mono, marginTop: 4 }}>
              {`A reading over ${projData.withheld.case_count} cases exists but is withheld — fewer than 3 cases are in the window (last ${projData.withheld.window_days} days) now. Built ${localTime(projData.withheld.built_at)}.`}
            </div>
          </div>
        )}

        {memTotal > 0 && (
          <div style={{ marginTop: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>Planning Memory — accumulated lessons ({memTotal})</Typography.Text>
            {memWindow?.more && <span style={{ ...mono, marginLeft: 8, color: uiTokens.warning }}>{windowLine(memWindow, 'entries')}</span>}
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
              Lessons from completed reviews. The Steward draws on this experience when it reviews new proposals (the learning loop).
            </Typography.Paragraph>
            <div style={card}>
              {memory.map((m, i) => (
                <div key={m.review_id ?? i} style={{ fontSize: 13, color: uiTokens.ink, marginTop: i ? 8 : 0 }}>
                  <Tag color={OUTCOME_COLOR[m.outcome]} style={{ borderColor: 'transparent' }}>{m.outcome}</Tag>
                  {m.validation === 'needs_replan' && <Tag color={uiTokens.warning} style={{ borderColor: 'transparent' }}>needs replan</Tag>}
                  {(m.round ?? 1) > 1 && <Tag style={{ borderColor: 'transparent' }}>{`round ${m.round}`}</Tag>}
                  <b>{m.title}:</b> {m.lessons.join(' · ')}
                </div>
              ))}
            </div>
            {memQ.hasNextPage && (
              <div style={{ marginTop: 8 }}>
                <LoadMoreButton label="Load more" onClick={() => { void memQ.fetchNextPage(); }} loading={memQ.isFetchingNextPage} remaining={memWindow?.omitted} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
