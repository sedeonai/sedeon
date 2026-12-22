import { Typography, Button, Tag, Space, Empty, Popconfirm, Statistic, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';

interface Dimension {
  id: string; source: 'seed' | 'emergent'; status: string; label: string | null;
  member_ids: string[]; independent_actors: number; warrant: string | null;
  warrant_weighted: number; parents: string[]; size: number; internal_relevance: number;
  samples: string[];
}
interface AllocItem { kind: string; ref: string; label: string; lane: 'exploit' | 'explore'; mode: string; cost_class: string; priority: number }
interface Plan { epsilon: number; budget: number; exploit_slots: number; explore_slots: number; items_considered: number; exploit: AllocItem[]; explore: AllocItem[] }
interface Telemetry { explore_exploit_ratio: number; exploit_gini: number; shannon_entropy: number; new_dimension_ratio: number }

const WARRANT_COLOR: Record<string, string> = {
  direct_observation: 'green', external_claim: 'blue', inference: 'default', rumor: 'orange',
};
const WARRANT_LABEL: Record<string, string> = {
  direct_observation: 'DIRECT', external_claim: 'CLAIM', inference: 'INFERENCE', rumor: 'RUMOR',
};

export function DimensionsPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canVeto = govCapOf(me, 'dimension:veto');

  const { data: awaitingData } = useQuery<{ rows: Dimension[] }>({
    queryKey: ['dimensions', 'awaiting_veto'], queryFn: () => apiJson('/api/dimensions?status=awaiting_veto'),
  });
  const { data: activeData } = useQuery<{ rows: Dimension[] }>({
    queryKey: ['dimensions', 'active'], queryFn: () => apiJson('/api/dimensions?status=active'),
  });
  const { data: tele } = useQuery<{ plan: Plan; telemetry: Telemetry }>({
    queryKey: ['allocator-telemetry'], queryFn: () => apiJson('/api/allocator/telemetry'),
  });

  const awaiting = awaitingData?.rows ?? [];
  const active = activeData?.rows ?? [];

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['dimensions'] });
    qc.invalidateQueries({ queryKey: ['allocator-telemetry'] });
    qc.invalidateQueries({ queryKey: ['org-context'] });
  };
  const accept = useMutation({
    mutationFn: (id: string) => apiJson(`/api/dimensions/${id}/accept`, { method: 'POST' }),
    onSuccess: () => { message.success('Dimension accepted'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const veto = useMutation({
    mutationFn: (id: string) => apiJson(`/api/dimensions/${id}/veto`, { method: 'POST' }),
    onSuccess: () => { message.success('Dimension vetoed'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });

  const sectionTitle: React.CSSProperties = { fontSize: 12, fontWeight: 700, letterSpacing: '0.04em', color: uiTokens.inkSubtle, textTransform: 'uppercase' };
  const card: React.CSSProperties = { border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16, background: uiTokens.surface1 };

  const t = tele?.telemetry;
  const plan = tele?.plan;
  const pct = (x: number) => `${Math.round(x * 100)}%`;

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 880, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Dimensions</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          Where the organization handles what it is *not* looking at (ignorance). Reality Scout proposes dimensions
          from the data; people can only veto them (not propose). {!canVeto && '(accepting or vetoing needs the dimension:veto permission — read-only for now)'}
        </Typography.Paragraph>

        {t && plan && (
          <div style={{ marginBottom: 36 }}>
            <div style={{ ...sectionTitle, marginBottom: 12 }}>Allocator telemetry · exploration budget audit</div>
            <div style={{ ...card, display: 'flex', gap: 28, flexWrap: 'wrap' }}>
              <Statistic title="ε (explore share)" value={plan.epsilon} precision={2} valueStyle={{ fontSize: 20 }} />
              <Statistic title="explore / exploit" value={pct(t.explore_exploit_ratio)} valueStyle={{ fontSize: 20 }} />
              <Statistic title="exploit Gini (concentration)" value={t.exploit_gini} precision={2} valueStyle={{ fontSize: 20, color: t.exploit_gini > 0.7 ? (uiTokens.danger ?? '#ff5757') : uiTokens.ink }} />
              <Statistic title="Shannon entropy" value={t.shannon_entropy} precision={2} valueStyle={{ fontSize: 20 }} />
              <Statistic title="New-dimension ratio (awaiting/active)" value={t.new_dimension_ratio} precision={2} valueStyle={{ fontSize: 20 }} />
              <Statistic title="Frontier items" value={plan.items_considered} valueStyle={{ fontSize: 20 }} />
            </div>
            {(plan.exploit.length > 0 || plan.explore.length > 0) && (
              <div style={{ ...card, marginTop: 12 }}>
                <div style={{ fontSize: 11, color: uiTokens.inkSubtle, marginBottom: 8 }}>Current budget split (budget {plan.budget} · exploit {plan.exploit_slots} / explore {plan.explore_slots})</div>
                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                  {[...plan.exploit, ...plan.explore].map((it, i) => (
                    <div key={`${it.lane}-${it.ref}-${i}`} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                      <Tag color={it.lane === 'exploit' ? 'purple' : 'cyan'} style={{ width: 64, textAlign: 'center' }}>{it.lane}</Tag>
                      <span style={{ flex: 1, color: uiTokens.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.label}</span>
                      <Tag style={{ fontSize: 10 }}>{it.mode}</Tag>
                      <Tag color={it.cost_class === 'escalate' ? 'red' : 'default'} style={{ fontSize: 10 }}>{it.cost_class}</Tag>
                      <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 11, color: uiTokens.inkSubtle, width: 48, textAlign: 'right' }}>{it.priority.toFixed(2)}</span>
                    </div>
                  ))}
                </Space>
              </div>
            )}
          </div>
        )}

        <div style={{ marginBottom: 36 }}>
          <div style={{ ...sectionTitle, marginBottom: 12 }}>Proposed dimensions · awaiting veto ({awaiting.length})</div>
          {awaiting.length === 0 ? (
            <Empty description="No proposed dimensions" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          ) : (
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {awaiting.map(d => (
                <div key={d.id} style={card}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ marginBottom: 6 }}>
                        {d.warrant && <Tag color={WARRANT_COLOR[d.warrant]}>{WARRANT_LABEL[d.warrant] ?? d.warrant}</Tag>}
                        <Tag>{d.independent_actors} independent actors</Tag>
                        <Tag>warrant {d.warrant_weighted.toFixed(1)}</Tag>
                        <Tag>{d.size} obs</Tag>
                        {d.parents.length > 0 && <Tag>{d.parents.length} parents crossed</Tag>}
                      </div>
                      {d.samples.length > 0 ? (
                        <Space direction="vertical" size={2} style={{ width: '100%' }}>
                          {d.samples.map((s, i) => (
                            <div key={i} style={{ fontSize: 13, color: uiTokens.ink }}>· {s}</div>
                          ))}
                        </Space>
                      ) : (
                        <div style={{ fontSize: 13, color: uiTokens.inkSubtle }}>(no samples)</div>
                      )}
                    </div>
                    {canVeto && (
                      <Space size={6}>
                        <Button type="primary" loading={accept.isPending && accept.variables === d.id} onClick={() => accept.mutate(d.id)}>Accept</Button>
                        <Popconfirm title="Veto this proposed dimension? (it cannot be proposed again)" okText="Veto" okButtonProps={{ danger: true }} onConfirm={() => veto.mutate(d.id)}>
                          <Button danger loading={veto.isPending && veto.variables === d.id}>Veto</Button>
                        </Popconfirm>
                      </Space>
                    )}
                  </div>
                </div>
              ))}
            </Space>
          )}
        </div>

        <div>
          <div style={{ ...sectionTitle, marginBottom: 12 }}>Active dimensions · frontier ({active.length})</div>
          {active.length === 0 ? (
            <Empty description="No active dimensions" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          ) : (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              {active.map(d => (
                <div key={d.id} style={{ ...card, display: 'flex', alignItems: 'center', gap: 10 }}>
                  <Tag color={d.source === 'seed' ? 'geekblue' : 'green'}>{d.source}</Tag>
                  <div style={{ flex: 1, fontSize: 14, color: uiTokens.ink }}>
                    {d.label ?? (d.samples[0] ?? '(emergent)')}
                  </div>
                  <span style={{ fontSize: 12, color: uiTokens.inkSubtle }}>{d.size} obs · relevance {d.internal_relevance}</span>
                </div>
              ))}
            </Space>
          )}
        </div>
      </div>
    </div>
  );
}
