import { useState } from 'react';
import { Typography, Button, Tag, Space, Empty, Popconfirm, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';

interface Corroboration { holder_count: number; source_count: number; independence_ratio: number; sockpuppet_suspected: boolean; near_dup_source_count: number | null; near_dup_suspected: boolean; controller_count: number; controller_collusion_suspected: boolean }
interface PendingCanon {
  id: string; text: string; holder: string | null; proposed_by: string | null;
  corroboration: Corroboration | null;
}
interface AttentionMetrics {
  suspected: number; charged: number; resolved: number; total: number;
  promotion_rate: number; resolution: { upheld: number; revoked: number };
  overturn_rate: number; oldest_suspected_age_ms: number | null;
}
/** holders are those whose belief you can read; hidden_holders counts the others (a position none of whose beliefs you can read comes with placeholder text). */
interface ChallengePosition { text: string; holders: string[]; hidden_holders?: number }
interface ChallengeEvidence {
  id: string; text: string; holder: string | null;
  opened_by: string | null; independent_divergence: number | null;
  canon_type: 'empirical' | 'normative'; volatility: 'stable' | 'steady' | 'volatile';
  stakes: 'normal' | 'high' | 'critical';
  quorum_required: number; approvals_upheld: string[]; approvals_revoked: string[];
  positions: ChallengePosition[];
  near_dup_divergence: number | null; near_dup_suspected: boolean;
  divergent_holder_count: number;
  divergent_controller_count: number;
  divergent_controller_collusion_suspected: boolean;
}
interface ChallengeCluster { challenge_ids: string[]; size: number; shared_actors: string[]; shared_controllers: string[] }
interface CanonBelief {
  id: string; text: string; holder: string | null; confidential: boolean;
  canon_type: 'empirical' | 'normative'; volatility: 'stable' | 'steady' | 'volatile';
  stakes: 'normal' | 'high' | 'critical';
  authority_level: 'pending' | 'candidate' | 'operational';
}
interface ReviewItem {
  id: string; text: string; holder: string | null;
  authority_level: 'pending' | 'candidate' | 'operational';
  review_reason: string | null; review_opened_at: number | null; review_opened_by: string | null;
  endorsers: Array<{ id: string; label: string }>;
}
type ExposureCounts = { USED_BY_DECISION: number; REALITY_CONFIRMED: number; CHALLENGE_OPENED: number; CHALLENGE_UPHELD: number };
interface CanonReadiness {
  counts: ExposureCounts;
  has_passive_exposure: boolean; has_been_tested: boolean; survived_testing: boolean;
  suggested_ready: boolean; guidance: string;
}

const VOL_COLOR: Record<string, string> = { stable: 'blue', steady: 'default', volatile: 'gold' };
const STAKES_COLOR: Record<string, string> = { normal: 'default', high: 'orange', critical: 'red' };
const requiredResolveCap = (stakes: string) => (stakes === 'normal' ? 'canon:ratify' : 'governance:critical');

const pct = (x: number) => `${Math.round(x * 100)}%`;
function fmtAge(ms: number): string {
  const d = Math.floor(ms / 86_400_000);
  if (d >= 1) return `${d}d`;
  const h = Math.floor(ms / 3_600_000);
  if (h >= 1) return `${h}h`;
  return `${Math.max(1, Math.floor(ms / 60_000))}m`;
}

export function ReviewsPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canRatify = govCapOf(me, 'canon:ratify');        // authority axis — admin:* does not pass

  const { data: pendingData } = useQuery<{ rows: PendingCanon[] }>({
    queryKey: ['pending-canon'], queryFn: () => apiJson('/api/canon/pending'), enabled: canRatify,
  });
  const { data: challengeData } = useQuery<{ rows: ChallengeEvidence[] }>({
    queryKey: ['challenges'], queryFn: () => apiJson('/api/challenges'),
  });
  const { data: clusterData } = useQuery<{ clusters: ChallengeCluster[] }>({
    queryKey: ['challenge-clusters'], queryFn: () => apiJson('/api/challenges/clusters'),
  });
  const { data: canonData } = useQuery<{ rows: CanonBelief[] }>({
    queryKey: ['org-canon'], queryFn: () => apiJson('/api/canon'),
  });
  const { data: metricsData } = useQuery<{ metrics: AttentionMetrics }>({
    queryKey: ['attention-metrics'], queryFn: () => apiJson('/api/anomalies/metrics'),
  });
  const { data: reviewData } = useQuery<{ queue: ReviewItem[] }>({
    queryKey: ['canon-review-queue'], queryFn: () => apiJson('/api/canon/review-queue'),
  });
  const reviewQueue = reviewData?.queue ?? [];
  const pending = pendingData?.rows ?? [];
  const challenges = challengeData?.rows ?? [];
  const campaigns = (clusterData?.clusters ?? []).filter(cl => cl.size > 1);
  const campaignOf = new Map<string, ChallengeCluster>();
  for (const cl of campaigns) for (const id of cl.challenge_ids) campaignOf.set(id, cl);
  const candidates = (canonData?.rows ?? []).filter(b => b.authority_level === 'candidate');
  const metrics = metricsData?.metrics;

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['pending-canon'] });
    qc.invalidateQueries({ queryKey: ['challenges'] });
    qc.invalidateQueries({ queryKey: ['challenge-clusters'] });
    qc.invalidateQueries({ queryKey: ['org-canon'] });
    qc.invalidateQueries({ queryKey: ['canon-review-queue'] });
    qc.invalidateQueries({ queryKey: ['org-context'] });
  };
  const ratify = useMutation({
    mutationFn: (id: string) => apiJson('/api/canon/ratify', { method: 'POST', body: { memory_id: id } }),
    onSuccess: () => { message.success('Canon ratified'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const promote = useMutation({
    mutationFn: (id: string) => apiJson('/api/canon/operational', { method: 'POST', body: { memory_id: id } }),
    onSuccess: () => { message.success('Promoted to operational canon'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const resolve = useMutation({
    mutationFn: ({ id, resolution }: { id: string; resolution: 'upheld' | 'revoked' }) =>
      apiJson('/api/challenges/resolve', { method: 'POST', body: { canon_id: id, resolution } }),
    onSuccess: (_d, v) => { message.success(v.resolution === 'revoked' ? 'Canon revoked' : 'Canon upheld'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const review = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'continue' | 'withdraw' }) =>
      apiJson('/api/canon/review', { method: 'POST', body: { memory_id: id, decision } }),
    onSuccess: (_d, v) => { message.success(v.decision === 'withdraw' ? 'Endorsement withdrawn' : 'Endorsement kept'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });

  const sectionTitle: React.CSSProperties = { fontSize: 12, fontWeight: 700, letterSpacing: '0.04em', color: uiTokens.inkSubtle, textTransform: 'uppercase' };
  const card: React.CSSProperties = { border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16, background: uiTokens.surface1 };

  const nothing = pending.length === 0 && challenges.length === 0 && candidates.length === 0 && reviewQueue.length === 0;

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 880, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Reviews</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          Governance items that need review or a decision. {!canRatify && '(deciding needs the canon:ratify permission — read-only for now)'}
        </Typography.Paragraph>

        {metrics && metrics.total > 0 && (
          <div style={{ marginBottom: 36 }}>
            <div style={{ ...sectionTitle, marginBottom: 12 }}>Attention gate · anomaly→challenge</div>
            <div style={{ ...card, display: 'flex', flexWrap: 'wrap', gap: 28 }}>
              {([
                ['Not promoted', metrics.suspected, metrics.oldest_suspected_age_ms != null ? `oldest ${fmtAge(metrics.oldest_suspected_age_ms)}` : null],
                ['Under review', metrics.charged, null],
                ['Resolved', metrics.resolved, `${metrics.resolution.revoked} revoked · ${metrics.resolution.upheld} upheld`],
                ['Promotion rate', pct(metrics.promotion_rate), `${metrics.total} total`],
                ['Overturn rate', pct(metrics.overturn_rate), 'revoked / resolved'],
              ] as [string, string | number, string | null][]).map(([label, value, sub]) => (
                <div key={label} style={{ minWidth: 84 }}>
                  <div style={{ fontSize: 11, color: uiTokens.inkSubtle, textTransform: 'uppercase', letterSpacing: '0.03em' }}>{label}</div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: uiTokens.ink, lineHeight: 1.2 }}>{value}</div>
                  {sub && <div style={{ fontSize: 11, color: uiTokens.inkSubtle, marginTop: 2 }}>{sub}</div>}
                </div>
              ))}
            </div>
          </div>
        )}

        {nothing && metrics && metrics.total === 0 && <Empty description="Nothing to review" style={{ marginTop: 80 }} />}

        {/* Evidence-challenge review — belief⊥endorsement: the grounds were refuted but the endorsement (canon) was not withdrawn automatically (automatic revocation
            is a pathology; endorsement is a policy a human approved). A human decides continue (keep) or withdraw. The most urgent gate, so it sits at the top. */}
        {reviewQueue.length > 0 && (
          <div style={{ marginBottom: 36 }}>
            <div style={{ ...sectionTitle, marginBottom: 6 }}>Evidence refuted · endorsement still in place ({reviewQueue.length})</div>
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, marginBottom: 12 }}>
              The supporting evidence was refuted, but the organization's endorsement (canon) was <b>not withdrawn automatically</b> — retiring it automatically would be a pathology (an endorsement is a policy a person approved).
              Decide whether to keep it (continue) or withdraw it.{!canRatify && ' — deciding needs the canon:ratify permission.'}
            </Typography.Paragraph>
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {reviewQueue.map(r => (
                <div key={r.id} style={{ ...card, display: 'flex', alignItems: 'center', gap: 12 }}>
                  <Tag color="red" style={{ borderColor: 'transparent' }}>evidence refuted</Tag>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 14, color: uiTokens.ink }}>{r.text}</div>
                    <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 2, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Tag style={{ fontSize: 11, margin: 0 }}>{r.authority_level}</Tag>
                      {r.endorsers.length > 0 && r.endorsers.map(n => (
                        <Tag key={n.id} color={uiTokens.primary} style={{ fontSize: 11, margin: 0, borderColor: 'transparent' }} title="A node that endorsed this canon (the authority that reviews it)">endorsed by {n.label}</Tag>
                      ))}
                      {r.holder && <span>holder {r.holder}</span>}
                      {r.review_opened_at != null && <span>· review opened {fmtAge(Date.now() - r.review_opened_at)} ago</span>}
                      {r.review_opened_by && <span>· by {r.review_opened_by}</span>}
                    </div>
                  </div>
                  {canRatify && (
                    <Space>
                      <Button
                        loading={review.isPending && review.variables?.id === r.id && review.variables?.decision === 'continue'}
                        onClick={() => review.mutate({ id: r.id, decision: 'continue' })}
                      >Keep</Button>
                      <Button danger
                        loading={review.isPending && review.variables?.id === r.id && review.variables?.decision === 'withdraw'}
                        onClick={() => review.mutate({ id: r.id, decision: 'withdraw' })}
                      >Withdraw</Button>
                    </Space>
                  )}
                </div>
              ))}
            </Space>
          </div>
        )}

        {pending.length > 0 && (
          <div style={{ marginBottom: 36 }}>
            <div style={{ ...sectionTitle, marginBottom: 12 }}>Pending canon · awaiting ratification ({pending.length})</div>
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {pending.map(p => (
                <div key={p.id} style={{ ...card, display: 'flex', alignItems: 'center', gap: 12 }}>
                  <Tag color="orange" style={{ borderColor: 'transparent' }}>pending</Tag>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 14, color: uiTokens.ink }}>{p.text}</div>
                    <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 2, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {p.proposed_by && <span>proposed by {p.proposed_by}</span>}
                      {p.corroboration && (
                        p.corroboration.sockpuppet_suspected ? (
                          <Tag color="orange" style={{ fontSize: 11, margin: 0 }}>
                            ⚠ {p.corroboration.holder_count} holders → {p.corroboration.source_count} independent source{p.corroboration.source_count === 1 ? '' : 's'} (duplicate wording)
                          </Tag>
                        ) : (
                          <span>· {p.corroboration.source_count} independent source{p.corroboration.source_count === 1 ? '' : 's'}</span>
                        )
                      )}
                      {p.corroboration?.near_dup_suspected && (
                        <Tag color="gold" style={{ fontSize: 11, margin: 0 }}>
                          near-dup: ~{p.corroboration.near_dup_source_count} independent (paraphrase-like)
                        </Tag>
                      )}
                      {p.corroboration?.controller_collusion_suspected && (
                        <Tag color="volcano" style={{ fontSize: 11, margin: 0 }}>
                          ⚠ {p.corroboration.holder_count} holders → {p.corroboration.controller_count} controller{p.corroboration.controller_count === 1 ? '' : 's'} (same token)
                        </Tag>
                      )}
                    </div>
                  </div>
                  {canRatify && (
                    <Button type="primary" loading={ratify.isPending && ratify.variables === p.id} onClick={() => ratify.mutate(p.id)}>Ratify</Button>
                  )}
                </div>
              ))}
            </Space>
          </div>
        )}

        {candidates.length > 0 && (
          <div style={{ marginBottom: 36 }}>
            <div style={{ ...sectionTitle, marginBottom: 6 }}>Candidate canon · promotion review ({candidates.length})</div>
            <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, marginBottom: 12 }}>
              Candidate doctrine (a non-binding suggestion for agents). Once evidence of real use and surviving refutation builds up, promote it to operational (strongly defended).
              {!canRatify && ' — promoting needs the canon:ratify permission.'}
            </Typography.Paragraph>
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {candidates.map(cand => (
                <CandidateCard
                  key={cand.id} cand={cand} card={card} canRatify={canRatify}
                  promoting={promote.isPending && promote.variables === cand.id}
                  onPromote={() => promote.mutate(cand.id)}
                />
              ))}
            </Space>
          </div>
        )}

        {challenges.length > 0 && (
          <div>
            <div style={{ ...sectionTitle, marginBottom: 12 }}>Challenged canon · needs review ({challenges.length})</div>
            {campaigns.length > 0 && (
              <div style={{ ...card, borderColor: uiTokens.warning, marginBottom: 12, padding: 12 }}>
                <div style={{ fontSize: 12, color: uiTokens.warning, fontWeight: 600, marginBottom: 6 }}>
                  ⚠ {campaigns.length} campaign(s) detected · sign of a volume attack
                </div>
                <div style={{ fontSize: 12, color: uiTokens.inkSubtle }}>
                  Some of the challenges below were opened against several canons by the same challenging actor / controller — you can handle one review per campaign.
                </div>
                <Space direction="vertical" size={4} style={{ width: '100%', marginTop: 8 }}>
                  {campaigns.map((cl, i) => (
                    <div key={i} style={{ fontSize: 12, color: uiTokens.ink }}>
                      <Tag color="purple" style={{ fontSize: 11 }}>{cl.size} challenges</Tag>
                      {cl.shared_actors.length > 0 && <span style={{ color: uiTokens.inkSubtle }}>actors: {cl.shared_actors.join(', ')}</span>}
                      {cl.shared_controllers.length > 0 && <span style={{ color: uiTokens.inkSubtle }}> · controllers: {cl.shared_controllers.join(', ')}</span>}
                    </div>
                  ))}
                </Space>
              </div>
            )}
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              {challenges.map(ch => (
                <div key={ch.id} style={card}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 12 }}>
                    <Tag color="red" style={{ borderColor: 'transparent', marginTop: 2 }}>challenged</Tag>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 11, color: uiTokens.inkSubtle, marginBottom: 4 }}>
                        CURRENT CANON{ch.holder ? ` · ${ch.holder}` : ''}
                        <Tag style={{ marginLeft: 8, fontSize: 10 }}>{ch.canon_type}</Tag>
                        <Tag color={VOL_COLOR[ch.volatility]} style={{ fontSize: 10 }}>{ch.volatility}</Tag>
                        <Tag color={STAKES_COLOR[ch.stakes]} style={{ fontSize: 10 }}>{ch.stakes} stakes</Tag>
                      </div>
                      <div style={{ fontSize: 15, fontWeight: 600, color: uiTokens.ink }}>{ch.text}</div>
                      <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 4, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span>challenged{ch.opened_by ? ` by ${ch.opened_by}` : ''}
                        {ch.independent_divergence != null && ` · ${ch.independent_divergence} independent source${ch.independent_divergence === 1 ? '' : 's'}`}</span>
                        {ch.near_dup_suspected && (
                          <Tag color="gold" style={{ fontSize: 11, margin: 0 }}>
                            near-dup: ~{ch.near_dup_divergence} independent (paraphrase-like)
                          </Tag>
                        )}
                        {ch.divergent_controller_collusion_suspected && (
                          <Tag color="volcano" style={{ fontSize: 11, margin: 0 }}>
                            ⚠ farm: {ch.divergent_holder_count} holders → {ch.divergent_controller_count} controller{ch.divergent_controller_count === 1 ? '' : 's'} (same token)
                          </Tag>
                        )}
                        {campaignOf.has(ch.id) && (
                          <Tag color="purple" style={{ fontSize: 11, margin: 0 }}>
                            campaign · {campaignOf.get(ch.id)!.size} challenges, 1 review
                          </Tag>
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                      {govCapOf(me, requiredResolveCap(ch.stakes)) ? (
                        <Space size={6}>
                          <Button loading={resolve.isPending && resolve.variables?.id === ch.id && resolve.variables?.resolution === 'upheld'} onClick={() => resolve.mutate({ id: ch.id, resolution: 'upheld' })}>Uphold</Button>
                          <Popconfirm title="Vote to revoke this canon?" okText="Revoke" okButtonProps={{ danger: true }} onConfirm={() => resolve.mutate({ id: ch.id, resolution: 'revoked' })}>
                            <Button danger loading={resolve.isPending && resolve.variables?.id === ch.id && resolve.variables?.resolution === 'revoked'}>Revoke</Button>
                          </Popconfirm>
                        </Space>
                      ) : (
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>needs {requiredResolveCap(ch.stakes)}</Typography.Text>
                      )}
                      {ch.quorum_required > 1 && (
                        <div style={{ fontSize: 11, color: uiTokens.inkSubtle, textAlign: 'right' }}>
                          quorum {ch.quorum_required} · revoke {ch.approvals_revoked.length}/{ch.quorum_required} · uphold {ch.approvals_upheld.length}/{ch.quorum_required}
                          {(ch.approvals_revoked.length + ch.approvals_upheld.length > 0) && (
                            <div style={{ fontSize: 10 }}>
                              {ch.approvals_revoked.length > 0 && <>revoke: {ch.approvals_revoked.join(', ')} </>}
                              {ch.approvals_upheld.length > 0 && <>uphold: {ch.approvals_upheld.join(', ')}</>}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, paddingTop: 12 }}>
                    <div style={{ fontSize: 11, color: uiTokens.inkSubtle, marginBottom: 8 }}>
                      CONTRADICTING EVIDENCE · challenging positions ({ch.positions.length} independent)
                    </div>
                    {ch.positions.length === 0 ? (
                      <div style={{ fontSize: 13, color: uiTokens.inkSubtle }}>(no supporting positions found)</div>
                    ) : (
                      <Space direction="vertical" size={8} style={{ width: '100%' }}>
                        {ch.positions.map((pos, i) => {
                          const hidden = pos.hidden_holders ?? 0;
                          const total = pos.holders.length + hidden;
                          const unreadable = pos.holders.length === 0 && hidden > 0;
                          const heldBy = [pos.holders.join(', '), hidden > 0 ? `${hidden} ${hidden === 1 ? 'agent' : 'agents'} you cannot see` : ''].filter(Boolean).join(' + ');
                          return (
                            <div key={i} style={{ display: 'flex', gap: 10, padding: '8px 10px', background: uiTokens.surface2, borderRadius: 6 }}>
                              <span style={{ color: uiTokens.danger ?? '#ff5757', fontWeight: 700, fontSize: 13 }}>↯</span>
                              <div style={{ flex: 1 }}>
                                <div style={{ fontSize: 13, color: unreadable ? uiTokens.inkSubtle : uiTokens.ink, ...(unreadable ? { fontStyle: 'italic' } : {}) }}>{pos.text}</div>
                                <div style={{ fontSize: 11, color: uiTokens.inkSubtle, marginTop: 2 }}>
                                  held by {heldBy}
                                  {total > 1 && ` (${total} agents, same wording — 1 source)`}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </Space>
                    )}
                  </div>
                </div>
              ))}
            </Space>
          </div>
        )}
      </div>
    </div>
  );
}

// Read the exposure grounds only on expanding — calling for every card makes N calls.
function CandidateCard({ cand, card, canRatify, promoting, onPromote }: {
  cand: CanonBelief; card: React.CSSProperties; canRatify: boolean; promoting: boolean; onPromote: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useQuery<{ exposure: ExposureCounts; readiness: CanonReadiness }>({
    queryKey: ['canon-exposure', cand.id],
    queryFn: () => apiJson(`/api/canon/exposure?canon_id=${encodeURIComponent(cand.id)}`),
    enabled: open,
  });
  const readiness = data?.readiness;
  const cx = data?.exposure;
  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Tag color="blue" style={{ borderColor: 'transparent' }}>candidate</Tag>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 14, color: uiTokens.ink }}>{cand.text}</div>
          <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 2, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Tag style={{ fontSize: 10, margin: 0 }}>{cand.canon_type}</Tag>
            <Tag color={VOL_COLOR[cand.volatility]} style={{ fontSize: 10, margin: 0 }}>{cand.volatility}</Tag>
            <Tag color={STAKES_COLOR[cand.stakes]} style={{ fontSize: 10, margin: 0 }}>{cand.stakes} stakes</Tag>
            <a style={{ color: uiTokens.inkSubtle }} onClick={() => setOpen(o => !o)}>{open ? 'Hide evidence' : 'Show exposure evidence'}</a>
          </div>
        </div>
        {canRatify && (
          <Button type="primary" loading={promoting} onClick={onPromote}>Promote</Button>
        )}
      </div>

      {open && (
        <div style={{ borderTop: `1px solid ${uiTokens.hairline}`, paddingTop: 12, marginTop: 12 }}>
          {isLoading && <Typography.Text type="secondary" style={{ fontSize: 12 }}>Loading exposure evidence…</Typography.Text>}
          {cx && readiness && (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, marginBottom: 10 }}>
                {([
                  ['Used (decision)', cx.USED_BY_DECISION],
                  ['Confirmed by reality', cx.REALITY_CONFIRMED],
                  ['Refutation attempts', cx.CHALLENGE_OPENED],
                  ['Survived testing', cx.CHALLENGE_UPHELD],
                ] as [string, number][]).map(([label, v]) => (
                  <div key={label} style={{ minWidth: 72 }}>
                    <div style={{ fontSize: 10, color: uiTokens.inkSubtle, textTransform: 'uppercase', letterSpacing: '0.03em' }}>{label}</div>
                    <div style={{ fontSize: 18, fontWeight: 700, color: uiTokens.ink }}>{v}</div>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                <Tag color={readiness.has_passive_exposure ? 'green' : 'default'} style={{ fontSize: 11, margin: 0 }}>
                  {readiness.has_passive_exposure ? '✓' : '·'} used (passive)
                </Tag>
                <Tag color={readiness.survived_testing ? 'green' : 'default'} style={{ fontSize: 11, margin: 0 }}>
                  {readiness.survived_testing ? '✓' : '·'} survived refutation (active)
                </Tag>
                {readiness.suggested_ready && <Tag color="blue" style={{ fontSize: 11, margin: 0 }}>Ready to consider promotion (advisory)</Tag>}
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>{readiness.guidance}</Typography.Text>
            </>
          )}
        </div>
      )}
    </div>
  );
}
