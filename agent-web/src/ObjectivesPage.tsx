// An objective is a goal the organization chose, so it has no endorsement/review gate — only okr:write holders can write, otherwise read-only.

import { useState } from 'react';
import { Typography, Button, Input, Select, Tag, Space, Empty, App as AntApp } from 'antd';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';
import { ObjectiveInsights } from './ObjectiveInsights';

type ObjectiveStatus = 'draft' | 'active' | 'closed' | 'archived';
interface Objective {
  id: string; objective_ref: string; title: string; description: string | null;
  quarter: string | null; start_date: string | null; end_date: string | null;
  status: ObjectiveStatus;
  supersedes_objective_id: string | null; supersedes_objective_ref: string | null;
}
interface SupersededOption { id: string; objective_ref: string; title: string; closed_at: number }

const STATUS_COLOR: Record<ObjectiveStatus, string> = {
  active: uiTokens.success, draft: uiTokens.inkSubtle, closed: uiTokens.warning, archived: uiTokens.inkSubtle,
};
const STATUS_OPTS = (['draft', 'active', 'closed', 'archived'] as ObjectiveStatus[]).map(s => ({ value: s, label: s }));

const card: React.CSSProperties = { background: uiTokens.surface1, border: `1px solid ${uiTokens.hairline}`, borderRadius: 8, padding: 16 };
const label: React.CSSProperties = { fontSize: 12, color: uiTokens.inkSubtle, marginBottom: 4 };

export function ObjectivesPage({ me }: { me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const canWrite = govCapOf(me, 'okr:write');

  const { data } = useQuery<{ objectives: Objective[] }>({ queryKey: ['objectives'], queryFn: () => apiJson('/api/objectives?all=1') });
  const objectives = data?.objectives ?? [];

  const [ref, setRef] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [quarter, setQuarter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [supersedes, setSupersedes] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState<string | null>(null);
  const [openInsights, setOpenInsights] = useState<Set<string>>(new Set());
  const toggleInsights = (id: string) => setOpenInsights(prev => {
    const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next;
  });

  const { data: supData } = useQuery<{ objectives: SupersededOption[] }>({ queryKey: ['objectives-superseded'], queryFn: () => apiJson('/api/objectives/superseded'), enabled: canWrite });
  const superseded = supData?.objectives ?? [];

  const invalidate = () => { qc.invalidateQueries({ queryKey: ['objectives'] }); qc.invalidateQueries({ queryKey: ['objectives-superseded'] }); qc.invalidateQueries({ queryKey: ['org-context'] }); };
  const resetForm = () => { setRef(''); setTitle(''); setDescription(''); setQuarter(''); setStartDate(''); setEndDate(''); setSupersedes(undefined); setEditing(null); };

  const save = useMutation({
    mutationFn: () => apiJson('/api/objectives', { method: 'POST', body: {
      objective_ref: ref.trim(), title: title.trim(),
      description: description.trim() || undefined, quarter: quarter.trim() || undefined,
      start_date: startDate.trim() || undefined, end_date: endDate.trim() || undefined,
      supersedes_objective_id: !editing && supersedes ? supersedes : undefined,
    } }),
    onSuccess: () => { message.success(editing ? 'Objective updated' : 'Objective created'); resetForm(); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const changeStatus = useMutation({
    mutationFn: (v: { objective_ref: string; status: ObjectiveStatus }) => apiJson('/api/objectives/status', { method: 'POST', body: v }),
    onSuccess: () => { message.success('Status changed'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });

  const startEdit = (o: Objective) => {
    setEditing(o.objective_ref); setRef(o.objective_ref); setTitle(o.title);
    setDescription(o.description ?? ''); setQuarter(o.quarter ?? '');
    setStartDate(o.start_date ?? ''); setEndDate(o.end_date ?? '');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div style={{ height: '100%', overflow: 'auto', background: uiTokens.canvas }}>
      <div style={{ maxWidth: 880, margin: '0 auto', padding: '28px 32px 64px' }}>
        <Typography.Title level={3} style={{ color: uiTokens.ink, marginBottom: 4 }}>Objectives</Typography.Title>
        <Typography.Paragraph style={{ color: uiTokens.inkSubtle, marginBottom: 24 }}>
          Quarterly objectives as first-class objects. Only <b>active</b> ones are shown in the team preamble. {!canWrite && '(entering them needs the okr:write permission — read-only for now)'}
        </Typography.Paragraph>

        {canWrite && (
          <div style={{ ...card, marginBottom: 32 }}>
            <Typography.Text strong style={{ color: uiTokens.ink }}>{editing ? `Edit: ${editing}` : 'New objective'}</Typography.Text>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginTop: 12 }}>
              <div>
                <div style={label}>Objective ref (key, e.g. O1)</div>
                <Input value={ref} disabled={!!editing} onChange={e => setRef(e.target.value)} placeholder="O1" />
              </div>
              <div>
                <div style={label}>Quarter</div>
                <Input value={quarter} onChange={e => setQuarter(e.target.value)} placeholder="2026-q3" />
              </div>
              <div style={{ gridColumn: '1 / 3' }}>
                <div style={label}>Title (the objective as a sentence)</div>
                <Input value={title} onChange={e => setTitle(e.target.value)} placeholder="Launch the public beta" />
              </div>
              <div style={{ gridColumn: '1 / 3' }}>
                <div style={label}>Description (optional)</div>
                <Input.TextArea rows={2} value={description} onChange={e => setDescription(e.target.value)} />
              </div>
              <div>
                <div style={label}>Start date</div>
                <Input value={startDate} onChange={e => setStartDate(e.target.value)} placeholder="2026-07-01" />
              </div>
              <div>
                <div style={label}>End date</div>
                <Input value={endDate} onChange={e => setEndDate(e.target.value)} placeholder="2026-09-30" />
              </div>
              {!editing && superseded.length > 0 && (
                <div style={{ gridColumn: '1 / 3' }}>
                  <div style={label}>Supersedes an earlier objective (optional) — when taking over one retired by a challenge</div>
                  <Select
                    style={{ width: '100%' }} value={supersedes} onChange={setSupersedes}
                    allowClear placeholder="None (a new objective)"
                    options={superseded.map(s => ({ value: s.id, label: `↩ ${s.objective_ref} — ${s.title}` }))}
                  />
                  {supersedes && <div style={{ fontSize: 11, color: uiTokens.inkSubtle, marginTop: 4 }}>This objective is recorded as the <b>successor</b> of the one you picked (not inheritance — only a pointer). Lessons from that retrospective are consulted first when this proposal is reviewed.</div>}
                </div>
              )}
            </div>
            <Space style={{ marginTop: 14 }}>
              <Button type="primary" loading={save.isPending} disabled={!ref.trim() || !title.trim()} onClick={() => save.mutate()}>
                {editing ? 'Save changes' : 'Create'}
              </Button>
              {editing && <Button onClick={resetForm}>Cancel</Button>}
            </Space>
            {editing && <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>Only the metadata (title / description / period) is saved. Change the lifecycle (status) in the list below.</Typography.Paragraph>}
          </div>
        )}

        <Typography.Text strong style={{ color: uiTokens.ink }}>Objectives</Typography.Text>
        <div style={{ marginTop: 12 }}>
          {objectives.length === 0
            ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No objectives" />
            : (
              <Space direction="vertical" style={{ width: '100%' }} size={10}>
                {objectives.map(o => (
                  <div key={o.id} style={{ ...card }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <Tag color={STATUS_COLOR[o.status]} style={{ borderColor: 'transparent' }}>{o.status}</Tag>
                          <span style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, color: uiTokens.inkSubtle }}>{o.objective_ref}</span>
                          {o.quarter && <Tag>{o.quarter}</Tag>}
                          {o.supersedes_objective_ref && <Tag color={uiTokens.primary} style={{ borderColor: 'transparent' }} title="Successor of an objective retired by a challenge">↩ successor of {o.supersedes_objective_ref}</Tag>}
                        </div>
                        <div style={{ fontSize: 15, color: uiTokens.ink, marginTop: 6 }}>{o.title}</div>
                        {o.description && <div style={{ fontSize: 13, color: uiTokens.inkSubtle, marginTop: 4 }}>{o.description}</div>}
                        {(o.start_date || o.end_date) && (
                          <div style={{ fontSize: 12, color: uiTokens.inkSubtle, marginTop: 4 }}>{o.start_date ?? '?'} → {o.end_date ?? '?'}</div>
                        )}
                      </div>
                      {canWrite && (
                        <Space direction="vertical" align="end">
                          <Select
                            size="small" style={{ width: 110 }} value={o.status} options={STATUS_OPTS}
                            onChange={v => changeStatus.mutate({ objective_ref: o.objective_ref, status: v })}
                          />
                          <Button size="small" type="text" onClick={() => startEdit(o)}>Edit</Button>
                        </Space>
                      )}
                    </div>
                    <Button
                      size="small" type="link" style={{ paddingLeft: 0, marginTop: 6, height: 'auto' }}
                      onClick={() => toggleInsights(o.id)}
                    >
                      {openInsights.has(o.id) ? '▾ Hide results' : '▸ Results (ROI · Cost · Contribution)'}
                    </Button>
                    {openInsights.has(o.id) && <ObjectiveInsights objectiveId={o.id} />}
                  </div>
                ))}
              </Space>
            )}
        </div>
      </div>
    </div>
  );
}
