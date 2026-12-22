import { useEffect, useState } from 'react';
import { Drawer, Typography, Button, Input, App as AntApp, Space, Tag, Empty, Popconfirm, Divider, Checkbox, Tooltip, Select } from 'antd';
import { DeleteOutlined, LockOutlined, UnlockOutlined } from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiJson, govCapOf, type Me } from './auth';
import { uiTokens } from './theme';

interface OrgContext {
  mission: { content: string; confidential?: boolean } | null;
  okr: { content: string; quarter: string | null; confidential?: boolean } | null;
  canon: Array<{ id: string; text: string; holder: string | null; confidential?: boolean; canon_type?: 'empirical' | 'normative'; volatility?: 'stable' | 'steady' | 'volatile'; stakes?: 'normal' | 'high' | 'critical' }>;
}

const confidentialHint = 'Hide from contractors / externals (needs governance:confidential to read)';

// The editor is an agent holding a governance capability (not a technical admin) — a section shows only when the matching capability is held.
export function hasAnyGovCap(me: Me): boolean {
  return govCapOf(me, 'mission:write', 'okr:write', 'canon:promote', 'canon:ratify');
}

export function GovernanceDrawer({ open, onClose, me }: { open: boolean; onClose: () => void; me: Me }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { data } = useQuery<OrgContext>({ queryKey: ['org-context'], queryFn: () => apiJson('/api/org/context'), enabled: open });

  const [mission, setMission] = useState('');
  const [missionConf, setMissionConf] = useState(false);
  const [okr, setOkr] = useState('');
  const [quarter, setQuarter] = useState('');
  const [okrConf, setOkrConf] = useState(false);
  const [adoptId, setAdoptId] = useState('');
  const [adoptConf, setAdoptConf] = useState(false);

  useEffect(() => {
    if (data) {
      setMission(data.mission?.content ?? '');
      setMissionConf(data.mission?.confidential ?? false);
      setOkr(data.okr?.content ?? '');
      setQuarter(data.okr?.quarter ?? '');
      setOkrConf(data.okr?.confidential ?? false);
    }
  }, [data]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['org-context'] });
    qc.invalidateQueries({ queryKey: ['pending-canon'] });
    qc.invalidateQueries({ queryKey: ['challenges'] });
  };
  const canMission = govCapOf(me, 'mission:write');
  const canOkr = govCapOf(me, 'okr:write');
  const canCanon = govCapOf(me, 'canon:promote');

  const saveMission = useMutation({
    mutationFn: () => apiJson('/api/org/mission', { method: 'PUT', body: { content: mission, confidential: missionConf } }),
    onSuccess: () => { message.success('Mission saved'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const saveOkr = useMutation({
    mutationFn: () => apiJson('/api/org/okr', { method: 'PUT', body: { content: okr, quarter: quarter || undefined, confidential: okrConf } }),
    onSuccess: () => { message.success('OKR saved'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const adopt = useMutation({
    mutationFn: (id: string) => apiJson('/api/canon/adopt', { method: 'POST', body: { memory_id: id, confidential: adoptConf } }),
    onSuccess: () => { message.success('Promoted to canon'); setAdoptId(''); setAdoptConf(false); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => apiJson('/api/canon/revoke', { method: 'POST', body: { memory_id: id } }),
    onSuccess: () => { message.success('Canon revoked'); invalidate(); },
    onError: (e: Error) => message.error(e.message),
  });
  const setTier = useMutation({
    mutationFn: (v: { id: string; canon_type?: 'empirical' | 'normative'; volatility?: 'stable' | 'steady' | 'volatile'; stakes?: 'normal' | 'high' | 'critical' }) =>
      apiJson(`/api/canon/${encodeURIComponent(v.id)}/tier`, { method: 'PUT', body: { canon_type: v.canon_type, volatility: v.volatility, stakes: v.stakes } }),
    onSuccess: () => invalidate(),
    onError: (e: Error) => message.error(e.message),
  });
  const toggleCanonConf = useMutation({
    mutationFn: ({ id, confidential }: { id: string; confidential: boolean }) =>
      apiJson(`/api/canon/${encodeURIComponent(id)}/confidential`, { method: 'PUT', body: { confidential } }),
    onSuccess: () => invalidate(),
    onError: (e: Error) => message.error(e.message),
  });

  const canon = data?.canon ?? [];

  return (
    <Drawer title="Governance" open={open} onClose={onClose} width={460}>
      {canMission && (
        <>
          <Typography.Text strong>Mission</Typography.Text>
          <Input.TextArea rows={3} value={mission} onChange={e => setMission(e.target.value)} style={{ margin: '6px 0' }} />
          <Space>
            <Button type="primary" size="small" loading={saveMission.isPending} onClick={() => saveMission.mutate()}>Save mission</Button>
            <Tooltip title={confidentialHint}><Checkbox checked={missionConf} onChange={e => setMissionConf(e.target.checked)}>Confidential</Checkbox></Tooltip>
          </Space>
          <Divider style={{ borderColor: uiTokens.hairline }} />
        </>
      )}

      {canOkr && (
        <>
          <Typography.Text strong>Current OKRs</Typography.Text>
          <Space style={{ margin: '6px 0' }}>
            <Typography.Text type="secondary">Quarter</Typography.Text>
            <Input size="small" value={quarter} onChange={e => setQuarter(e.target.value)} placeholder="2026-q2" style={{ width: 120 }} />
          </Space>
          <Input.TextArea rows={6} value={okr} onChange={e => setOkr(e.target.value)} style={{ fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace", fontSize: 12, marginBottom: 6 }} />
          <Space>
            <Button type="primary" size="small" loading={saveOkr.isPending} onClick={() => saveOkr.mutate()}>Save OKRs</Button>
            <Tooltip title={confidentialHint}><Checkbox checked={okrConf} onChange={e => setOkrConf(e.target.checked)}>Confidential</Checkbox></Tooltip>
          </Space>
          <Divider style={{ borderColor: uiTokens.hairline }} />
        </>
      )}


      {canCanon && (
        <>
          <Typography.Text strong>Canon</Typography.Text>
          <div style={{ margin: '8px 0' }}>
            {canon.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No canon" /> : (
              <Space direction="vertical" style={{ width: '100%' }}>
                {canon.map(c => (
                  <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Tag color={uiTokens.success} style={{ borderColor: 'transparent' }}>canon</Tag>
                    <span style={{ flex: 1, minWidth: 140, fontSize: 13 }}>{c.text}</span>
                    <Tooltip title="canon_type: empirical = can be refuted by evidence / normative = a value (changed only by a decision)">
                      <Select
                        size="small" style={{ width: 104 }} value={c.canon_type ?? 'empirical'}
                        onChange={v => setTier.mutate({ id: c.id, canon_type: v })}
                        options={[{ value: 'empirical', label: 'empirical' }, { value: 'normative', label: 'normative' }]}
                      />
                    </Tooltip>
                    <Tooltip title="volatility: expected rate of change → review interval + how hard it is to challenge">
                      <Select
                        size="small" style={{ width: 92 }} value={c.volatility ?? 'steady'}
                        onChange={v => setTier.mutate({ id: c.id, volatility: v })}
                        options={[{ value: 'stable', label: 'stable' }, { value: 'steady', label: 'steady' }, { value: 'volatile', label: 'volatile' }]}
                      />
                    </Tooltip>
                    <Tooltip title="stakes: blast radius → who may resolve (revoke) it (high/critical need governance:critical)">
                      <Select
                        size="small" style={{ width: 92 }} value={c.stakes ?? 'normal'}
                        onChange={v => setTier.mutate({ id: c.id, stakes: v })}
                        options={[{ value: 'normal', label: 'normal' }, { value: 'high', label: 'high' }, { value: 'critical', label: 'critical' }]}
                      />
                    </Tooltip>
                    <Tooltip title={c.confidential ? 'Confidential — click to make public' : confidentialHint}>
                      <Button
                        size="small" type="text"
                        icon={c.confidential ? <LockOutlined style={{ color: uiTokens.primary }} /> : <UnlockOutlined style={{ color: uiTokens.inkSubtle }} />}
                        loading={toggleCanonConf.isPending && toggleCanonConf.variables?.id === c.id}
                        onClick={() => toggleCanonConf.mutate({ id: c.id, confidential: !c.confidential })}
                      />
                    </Tooltip>
                    <Popconfirm title="Demote?" onConfirm={() => revoke.mutate(c.id)}>
                      <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  </div>
                ))}
              </Space>
            )}
          </div>
          <Space.Compact style={{ width: '100%' }}>
            <Input value={adoptId} onChange={e => setAdoptId(e.target.value)} placeholder="belief id to promote" />
            <Button type="primary" loading={adopt.isPending} disabled={!adoptId.trim()} onClick={() => adopt.mutate(adoptId.trim())}>Adopt</Button>
          </Space.Compact>
          <Tooltip title={confidentialHint}>
            <Checkbox checked={adoptConf} onChange={e => setAdoptConf(e.target.checked)} style={{ marginTop: 6 }}>Confidential</Checkbox>
          </Tooltip>
        </>
      )}
    </Drawer>
  );
}
