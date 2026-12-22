// Shows only pending metrics whose proposer is a resident (agent:) — items a pack made are decided on the pack screen. Button conditions match the server's check (okr:write).
import { useState } from 'react';
import { Typography, Button, Input, Space, Tag, Empty, Modal, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';

interface MetricRow { id: string; name: string; unit: string | null; description: string | null; status: string; proposed_by: string | null }
type Open = { kind: 'reject'; m: MetricRow } | { kind: 'modify'; m: MetricRow };

const card: React.CSSProperties = { background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16 };
const mono: React.CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12, color: uiTokens.inkSubtle };

export function MetricProposals({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canDecide = govCapOf(me, 'okr:write');
  const { data } = useQuery<{ metrics: MetricRow[] }>({ queryKey: ['metric-proposals'], queryFn: () => apiJson('/api/metrics') });
  const rows = (data?.metrics ?? []).filter((m) => m.status === 'proposed' && (m.proposed_by ?? '').startsWith('agent:'));
  const [open, setOpen] = useState<Open | null>(null);
  const [reason, setReason] = useState('');
  const [unit, setUnit] = useState('');
  const [desc, setDesc] = useState('');
  const act = useMutation({
    mutationFn: async ({ path, body }: { path: string; body?: unknown }) => apiJson(path, { method: 'POST', body: body ?? {} }),
    onSuccess: () => { message.success('Recorded'); setOpen(null); qc.invalidateQueries({ queryKey: ['metric-proposals'] }); qc.invalidateQueries({ queryKey: ['packs'] }); },
    onError: (e: Error) => message.error(e.message),
  });
  const begin = (o: Open) => { setReason(''); setUnit(o.m.unit ?? ''); setDesc(o.m.description ?? ''); setOpen(o); };
  const submit = () => {
    if (!open) return;
    if (open.kind === 'reject') act.mutate({ path: `/api/metrics/${open.m.id}/reject`, body: { reason } });
    else act.mutate({ path: `/api/metrics/${open.m.id}/modify`, body: { before: { unit: open.m.unit, description: open.m.description },
      after: { unit: unit.trim() || null, description: desc.trim() || null }, reason } });
  };
  return (
    <div style={{ marginTop: 32 }}>
      <Typography.Text strong style={{ color: uiTokens.ink }}>Metric proposals from residents ({rows.length})</Typography.Text>
      <Typography.Paragraph style={{ color: uiTokens.inkSubtle, fontSize: 12, margin: '4px 0 12px' }}>
        Metrics a resident proposed and that wait for a decision. Pack-made metrics are decided on the Packs page. The proposer is notified of the decision.
      </Typography.Paragraph>
      {rows.length === 0
        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No metric proposals waiting" />
        : (
          <Space direction="vertical" style={{ width: '100%' }} size={10}>
            {rows.map((m) => (
              <div key={m.id} style={card}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Space size={8} wrap>
                      <Tag color={uiTokens.primary} style={{ borderColor: 'transparent' }}>{m.status}</Tag>
                      <b>{m.name}</b>{m.unit ? <span style={mono}>({m.unit})</span> : null}
                      <span style={mono}>proposed by {m.proposed_by}</span>
                    </Space>
                    {m.description && <div style={{ fontSize: 13, color: uiTokens.ink, marginTop: 6 }}>{m.description}</div>}
                  </div>
                  {canDecide && (
                    <Space size={6}>
                      <Button size="small" type="primary" loading={act.isPending} onClick={() => act.mutate({ path: `/api/metrics/${m.id}/ratify` })}>Ratify</Button>
                      <Button size="small" onClick={() => begin({ kind: 'modify', m })}>Modify</Button>
                      <Button size="small" danger onClick={() => begin({ kind: 'reject', m })}>Reject</Button>
                    </Space>
                  )}
                </div>
              </div>
            ))}
          </Space>
        )}
      <Modal open={!!open} title={open?.kind === 'reject' ? 'Reject metric proposal' : 'Modify metric definition'} onCancel={() => setOpen(null)}
        okText={open?.kind === 'reject' ? 'Reject and send back' : 'Save'} okButtonProps={{ danger: open?.kind === 'reject', disabled: !reason.trim(), loading: act.isPending }} onOk={submit}>
        {open?.kind === 'modify' && (
          <Space direction="vertical" style={{ width: '100%' }} size={6}>
            <Input value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="Unit (e.g. min, %)" />
            <Input.TextArea rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Definition — what is counted and how" />
          </Space>
        )}
        <div style={{ fontSize: 12, color: uiTokens.inkSubtle, margin: '8px 0 4px' }}>Reason — the proposer reads this.</div>
        <Input.TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Say what must change, or why this is not measurable as proposed." />
      </Modal>
    </div>
  );
}
