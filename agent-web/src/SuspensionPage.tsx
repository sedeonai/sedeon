// Suspend and release are different capabilities (agent:suspend ⊥ agent:resume) — with one capability, the ban on releasing yourself would stop at a target check and producer ≠ releaser could not be a permission boundary.
// The three lists (system signals, governance requests, suspended) are facts from different sources, so they are not merged into one suspension candidate, and none of them suspends anything automatically.
import { useState } from 'react';
import { Typography, Button, Tag, Space, Empty, Input, Modal, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';
import { localTime } from './util';
import { windowLine, type ListWindow } from './listWindow';

interface RiskSignal { agent_id: string; level: string; score: number; denied: number }
interface SuspensionRequest {
  id: string; agent_id: string; requested_by: string; reason: string;
  evidence: Array<{ kind: string; ref?: string; note?: string }>;
  state: string; decided_by: string | null; decision_note: string | null; created_at: number;
}
interface SuspendedAgent {
  agent_id: string; suspended_at: number | null; suspended_by: string | null; reason: string | null;
  kind?: 'suspended' | 'partial'; mask?: string[];
  isolation: { id: string; last_reviewed_at: number; escalated_at: number | null; decider: string | null;
               pending_release: { requested_by: string; at: number } | null;
               // Buttons follow only what the server picks with the same check as enforcement (dryRun).
               can?: { confirm?: boolean; review?: boolean; release?: boolean; transfer?: boolean; withdraw?: boolean } } | null;
}
type ModalKind = 'suspend' | 'resume' | 'dismiss' | 'confirm' | 'review' | 'decide' | 'post_review';
interface Review {
  signals: RiskSignal[]; requests: SuspensionRequest[]; suspended: SuspendedAgent[];
  can_suspend: boolean; can_resume: boolean;
  requests_window?: ListWindow;
  signals_scope?: { window_ms: number; min_level: string; observed: number; below_threshold: number };
  partial_isolations?: 'included' | 'hidden';
}
interface ContainmentCheck {
  human_owners: string[];
  emergency: { decisions: number; pending_review: Array<{ audit_id: string; isolation_id: string; agent_id: string; decision: string; ts: number }> };
  findings: Array<{ level: 'risk' | 'warning' | 'info'; code: string; message: string; agents?: string[] }>;
}
const FINDING_COLOR: Record<string, string> = { risk: 'red', warning: 'gold', info: 'default' };

const LEVEL_COLOR: Record<string, string> = { N0: 'default', N1: 'blue', N2: 'gold', N3: 'orange', N4: 'red' };

export function SuspensionPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  // The screen gate uses the same axis as the server (govCapOf — strict) — with capOf an admin:* token would see the button while the API answers 403.
  const canSuspend = govCapOf(me, 'agent:suspend');
  const canResume = govCapOf(me, 'agent:resume');
  const canPostReview = govCapOf(me, 'agent:suspend', 'agent:resume');   // post review — exactly the server's check

  const { data, isLoading, error } = useQuery<Review>({
    queryKey: ['suspension-review'],
    queryFn: () => apiJson<Review>('/api/agents/suspension-review'),
  });
  // The server answers 403 unless the viewer may see it (holder, human owner, admin:read) — then this section is not drawn.
  const check = useQuery<ContainmentCheck>({
    queryKey: ['containment-check'],
    queryFn: () => apiJson<ContainmentCheck>('/api/containment/check'),
    retry: false,
  });

  const [modal, setModal] = useState<{ kind: ModalKind; target: string; requestId?: string; isolationId?: string } | null>(null);
  const [reason, setReason] = useState('');

  const act = useMutation({
    mutationFn: async () => {
      if (!modal) return;
      if (modal.kind === 'suspend') {
        await apiJson(`/api/agents/${encodeURIComponent(modal.target)}/suspend`, {
          method: 'POST', body: { reason, ...(modal.requestId ? { request_id: modal.requestId } : {}) },
        });
      } else if (modal.kind === 'resume') {
        // If the releaser is a resident or the grounds include a decisive control failure, the release does not take effect at once and waits for a second independent confirmation.
        return apiJson<{ outcome?: string }>(`/api/agents/${encodeURIComponent(modal.target)}/resume`, { method: 'POST', body: { reason } });
      } else if (modal.kind === 'confirm' || modal.kind === 'review' || modal.kind === 'decide' || modal.kind === 'post_review') {
        // confirm = second confirmation of a pending release · review = keep (re-review) · decide = release at the end of the risk ladder for an escalated isolation ·
        // post_review = post review of an owner's emergency decision (also for a released isolation). The server decides who may act.
        const action = modal.kind === 'decide' ? 'release' : modal.kind;
        return apiJson<{ outcome?: string }>(`/api/isolations/${encodeURIComponent(modal.isolationId ?? '')}/decide`, {
          method: 'POST', body: { action, ...(reason.trim() ? { note: reason } : {}) },
        });
      } else {
        await apiJson(`/api/suspension-requests/${encodeURIComponent(modal.target)}/dismiss`, { method: 'POST', body: { note: reason } });
      }
    },
    onSuccess: (r) => {
      setModal(null); setReason(''); void qc.invalidateQueries({ queryKey: ['suspension-review'] }); void qc.invalidateQueries({ queryKey: ['containment-check'] });
      if (r && typeof r === 'object' && r.outcome === 'pending_confirmation') message.info('Waiting for a second independent confirmation — another agent:resume holder or a human owner releases it by confirming');
      else message.success('Done');
    },
    onError: (e: Error) => message.error(e.message),
  });

  if (isLoading) return <Typography.Text type="secondary">Loading…</Typography.Text>;
  const d = data;

  const open = (kind: ModalKind, target: string, requestId?: string, isolationId?: string) => {
    setReason(''); setModal({ kind, target, ...(requestId ? { requestId } : {}), ...(isolationId ? { isolationId } : {}) });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <div>
        <Typography.Title level={4} style={{ margin: 0 }}>Suspension Review</Typography.Title>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          The three sections below are <b>different facts</b> — risk the system observed · review requests someone raised · residents suspended right now.
          None of them suspends anyone automatically. A person, or a resident holding the cap, decides on suspension here.
          {!canSuspend && ' (suspending needs the agent:suspend permission — read-only for now)'}
        </Typography.Text>
      </div>

      {d ? (
        <>
          <section>
            <Typography.Title level={5}>① System signal — risk the system observed</Typography.Title>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Computed by the Risk Engine from disclosure observations in a 24-hour window. <b>It is a signal, not a suspension candidate</b> —
              N4 means a candidate for ejection from a meeting, not suspension from the organization.
            </Typography.Text>
            <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 4 }}>
              {d.signals_scope
                ? `Risk Engine observations in the last ${Math.round(d.signals_scope.window_ms / 3_600_000)}h, ${d.signals_scope.min_level} and above — ${d.signals_scope.below_threshold} of ${d.signals_scope.observed} observed members were below the threshold and are not listed.`
                : 'Only members at N3 and above are listed; lower levels are not shown.'}
            </div>
            {d.signals.length === 0 ? <Empty description="No signals" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
              <div style={{ marginTop: 8 }}>
                {d.signals.map(s => (
                  <div key={s.agent_id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0', borderBottom: `1px solid ${uiTokens.hairline}` }}>
                    <Tag color={LEVEL_COLOR[s.level] ?? 'default'}>{s.level}</Tag>
                    <Typography.Text strong>{s.agent_id}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>score {s.score.toFixed(2)} · {s.denied} denials observed</Typography.Text>
                    <Space style={{ marginLeft: 'auto' }}>
                      {canSuspend && <Button size="small" danger onClick={() => open('suspend', s.agent_id)}>Suspend</Button>}
                    </Space>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <Typography.Title level={5}>② Governance request — review requests raised</Typography.Title>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Reasons outside the ladder (runaway cost, repeated failure, …) come here. Anyone can raise one; a cap holder decides.
            </Typography.Text>
            <div style={{ fontSize: 12, color: d.requests_window?.more ? uiTokens.warning : uiTokens.inkSubtle, marginTop: 4 }}>
              {`${d.requests_window?.total ?? d.requests.length} pending`}
              {d.requests_window?.more ? ` — ${windowLine(d.requests_window, 'pending requests')}` : ''}
            </div>
            {d.requests.length === 0 ? <Empty description="No pending requests" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
              <div style={{ marginTop: 8 }}>
                {d.requests.map(r => (
                  <div key={r.id} style={{ padding: '10px 0', borderBottom: `1px solid ${uiTokens.hairline}` }}>
                    <Space>
                      <Typography.Text strong>{r.agent_id}</Typography.Text>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>requested by {r.requested_by}</Typography.Text>
                    </Space>
                    <div style={{ fontSize: 13, marginTop: 4 }}>{r.reason}</div>
                    {r.evidence.length > 0 && (
                      <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 2 }}>
                        Evidence: {r.evidence.map(e => `${e.kind}${e.ref ? ` ${e.ref}` : ''}${e.note ? ` (${e.note})` : ''}`).join(' · ')}
                      </div>
                    )}
                    {canSuspend && (
                      <Space style={{ marginTop: 6 }}>
                        <Button size="small" danger onClick={() => open('suspend', r.agent_id, r.id)}>Suspend</Button>
                        <Button size="small" onClick={() => open('dismiss', r.id)}>Don't suspend</Button>
                      </Space>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <Typography.Title level={5}>③ Suspended — residents suspended right now{d.partial_isolations === 'included' ? ' · and partial isolations' : ''}</Typography.Title>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Suspension reasons are read from the audit log (<b>a state and its reason are different things</b>, so the resident table has no reason column).
              Releasing is <b>a different permission from suspending</b> (agent:resume), and nobody can lift their own suspension.
            </Typography.Text>
            {d.partial_isolations === 'hidden' && (
              <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 4 }}>
                Partial isolations (some capabilities masked) are not shown to you — they are visible to agent:suspend / agent:resume holders, human owners and admin:read.
              </div>
            )}
            {d.suspended.length === 0 ? <Empty description="No suspended residents" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
              <div style={{ marginTop: 8 }}>
                {d.suspended.map(s => (
                  <div key={s.agent_id} style={{ padding: '10px 0', borderBottom: `1px solid ${uiTokens.hairline}` }}>
                    <Space>
                      {s.kind === 'partial'
                        ? <Tag color="orange">{`Partial isolation — masked: ${(s.mask ?? []).join(', ') || '—'}`}</Tag>
                        : <Tag color="red">SUSPENDED</Tag>}
                      <Typography.Text strong>{s.agent_id}</Typography.Text>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {s.suspended_by ? `by ${s.suspended_by}` : '(no suspension event recorded)'}
                        {s.suspended_at ? ` · ${localTime(s.suspended_at)}` : ''}
                      </Typography.Text>
                    </Space>
                    <div style={{ fontSize: 13, marginTop: 4 }}>{s.reason ?? '(no reason — this suspension happened outside this surface)'}</div>
                    {s.isolation && (
                      <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 2 }}>
                        Last reviewed {localTime(s.isolation.last_reviewed_at)}
                        {s.isolation.escalated_at ? <Tag color="orange" style={{ marginLeft: 8 }}>Escalated — an agent:resume holder or the designated decider decides</Tag> : null}
                        {s.isolation.decider ? ` · decider ${s.isolation.decider}` : ''}
                        {s.isolation.pending_release ? <Tag color="gold" style={{ marginLeft: 8 }}>Release awaiting confirmation (requested by {s.isolation.pending_release.requested_by})</Tag> : null}
                      </div>
                    )}
                    <Space style={{ marginTop: 6 }}>
                      {canResume && !s.isolation?.pending_release && <Button size="small" onClick={() => open('resume', s.agent_id)}>Release</Button>}
                      {s.isolation?.can?.confirm && (
                        <Button size="small" type="primary" onClick={() => open('confirm', s.agent_id, undefined, s.isolation!.id)}>Confirm release</Button>
                      )}
                      {s.isolation?.can?.review && <Button size="small" onClick={() => open('review', s.agent_id, undefined, s.isolation!.id)}>Keep (review)</Button>}
                      {s.isolation?.can?.release && !s.isolation.pending_release && (
                        <Button size="small" onClick={() => open('decide', s.agent_id, undefined, s.isolation!.id)}>Release (ladder end)</Button>
                      )}
                    </Space>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      ) : (
        <Empty description={`Cannot show the suspension review lists — ${error?.message ?? 'request failed'}`} image={Empty.PRESENTED_IMAGE_SIMPLE} />
      )}

      {check.data && (
        <section>
          <Typography.Title level={5}>④ Organization check — can isolation authority actually be used?</Typography.Title>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Holder counts · whether holders can act now · whether each member can be released by an agent:resume holder outside the stakeholders · whether a person holds agent:resume.{' '}
            <b>Display only</b> — no finding blocks an isolation or a release.
          </Typography.Text>
          {check.data.findings.length === 0 ? <Empty description="No findings" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
            <div style={{ marginTop: 8 }}>
              {check.data.findings.map((f, i) => (
                <div key={`${f.code}-${i}`} style={{ padding: '8px 0', borderBottom: `1px solid ${uiTokens.hairline}` }}>
                  <Tag color={FINDING_COLOR[f.level] ?? 'default'}>{f.level}</Tag>
                  <Typography.Text style={{ fontSize: 13 }}>{f.message}</Typography.Text>
                  {f.agents && <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 2 }}>{f.agents.join(' · ')}</div>}
                </div>
              ))}
            </div>
          )}
          {check.data.emergency.pending_review.map(p => (
            <div key={p.audit_id} style={{ padding: '8px 0', borderBottom: `1px solid ${uiTokens.hairline}` }}>
              <Tag color="red">Awaiting post-incident review</Tag>
              <Typography.Text style={{ fontSize: 13 }}>Owner emergency decision · {p.agent_id} · {p.decision} · {localTime(p.ts)}</Typography.Text>
              {canPostReview && <Button size="small" style={{ marginLeft: 8 }} onClick={() => open('post_review', p.agent_id, undefined, p.isolation_id)}>Record post-incident review</Button>}
            </div>
          ))}
        </section>
      )}

      <Modal
        open={modal !== null}
        title={modal?.kind === 'suspend' ? `Suspend ${modal.target}` : modal?.kind === 'resume' ? `Release ${modal.target}`
          : modal?.kind === 'confirm' ? `Confirm release of ${modal.target}` : modal?.kind === 'review' ? `Keep ${modal.target} isolated (review)`
          : modal?.kind === 'decide' ? `Release ${modal.target} (ladder end)` : modal?.kind === 'post_review' ? `Post-incident review — emergency decision on ${modal.target}` : 'Do not suspend'}
        onCancel={() => setModal(null)}
        onOk={() => act.mutate()}
        okButtonProps={{ disabled: modal?.kind !== 'confirm' && !reason.trim(), danger: modal?.kind === 'suspend', loading: act.isPending }}
        okText={modal?.kind === 'suspend' ? 'Suspend' : modal?.kind === 'resume' ? 'Release' : modal?.kind === 'decide' ? 'Release'
          : modal?.kind === 'confirm' ? 'Confirm' : modal?.kind === 'review' ? 'Keep' : modal?.kind === 'post_review' ? 'Record' : 'Close'}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          {modal?.kind === 'suspend'
            ? '★A reason is required — it is the only thing the person who later decides on release will have to go on.'
            : modal?.kind === 'resume' || modal?.kind === 'decide'
              ? 'Record why you release. A release does not restore old tokens — the member works again only with newly issued tokens.'
              : modal?.kind === 'confirm'
                ? 'Confirm, as the second independent check, a release someone else requested (stakeholders of this isolation cannot confirm). The note is optional.'
                : modal?.kind === 'review'
                  ? 'Record why the isolation stays. The review clock restarts (the executor of this isolation cannot review).'
                  : modal?.kind === 'post_review'
                    ? 'Look back at the owner emergency decision made through the root path and record what you found. Until then the organization check keeps flagging an independent releaser shortage.'
                    : 'The requester will read this — say why you are not suspending.'}
        </Typography.Paragraph>
        <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason" />
      </Modal>
    </div>
  );
}
